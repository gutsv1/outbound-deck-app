// SCORE-U-001..031 for TASK-004-004 -- src/mailboxhealth.ts, the pure
// scoring model: components, weights, the Unrated rule, the hard-fail cap,
// levels, the domain roll-up, fleet HP, the shadow bench rule, damage events
// and badges. No harness: every function is pure. SCORE-U-032..037
// (detectSpamReport) live in mailboxhealth.spam.test.ts; the E1 hp_delta
// case below came with them.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  badgesFor, benchMode, bounceHealth, bounceRate7d, compareByHealth, damageEvents, fleetHp, levelFor,
  type MhEvent, type MhMailboxSignals, type MhSnapshot, resolveWeights, rollupDomain, scoreMailbox, shadowBenchDecision,
} from "../mailboxhealth";
import { MH_DEFAULT_WEIGHTS } from "../types";

const PASS = { spf: "pass", dkim: "pass", dmarc: "pass" } as const;

/** A healthy, rated mailbox; override what the case is about. */
function sig(o: Partial<MhMailboxSignals> = {}): MhMailboxSignals {
  return {
    sent_7d: 100, bounced_7d: 0, spam_14d: 0, sibling_spam: false, threads_gone_7d: 0,
    status: 1, warmup_status: 1, warmup_score: 100, dns: { ...PASS }, ...o,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("mailbox score components", () => {
  it("SCORE-U-001 all components healthy with default weights scores 100 green", () => {
    const r = scoreMailbox(sig());
    expect(r.score).toBe(100);
    expect(r.level).toBe("green");
    expect(r.unrated_components).toEqual([]);
    expect(r.component_levels).toEqual({ bounces: "green", spam: "green", warmup: "green", dns: "green", dead_threads: "green" });
  });

  it("SCORE-U-002 bounce health is 1.0 at <=1 %, 0.0 at >=5 %, linear between", () => {
    expect(bounceHealth(0)).toBe(1);
    expect(bounceHealth(0.005)).toBe(1);
    expect(bounceHealth(0.01)).toBe(1);
    expect(bounceHealth(0.02)).toBeCloseTo(0.75, 9);
    expect(bounceHealth(0.03)).toBeCloseTo(0.5, 9);
    expect(bounceHealth(0.05)).toBe(0);
    expect(bounceHealth(0.09)).toBe(0);
    expect(scoreMailbox(sig({ sent_7d: 100, bounced_7d: 3 })).components.bounces).toBeCloseTo(0.5, 9);
    expect(scoreMailbox(sig({ sent_7d: 100, bounced_7d: 5 })).components.bounces).toBe(0);
  });

  it("SCORE-U-003 bounceRate7d sums the trailing 7 UTC days and never returns NaN", () => {
    const rows = [
      { date: "2026-10-24", sent: 500, bounced: 500 }, // 8 days back: out
      { date: "2026-10-25", sent: 500, bounced: 500 }, // 7 days back: out
      { date: "2026-10-26", sent: 40, bounced: 1 },
      { date: "2026-10-30", sent: 30, bounced: 1 },
      { date: "2026-10-30", sent: 30, bounced: 1 }, // re-read of the same day counts once
      { date: "2026-11-01", sent: 30, bounced: 2 },
      { date: "2026-11-02", sent: 999, bounced: 999 }, // after the window
    ];
    expect(bounceRate7d(rows, "2026-11-01")).toEqual({ sent: 100, bounced: 4, rate: 0.04 });
    const none = bounceRate7d([{ date: "2026-11-01", sent: 0, bounced: 0 }], "2026-11-01");
    expect(none).toEqual({ sent: 0, bounced: 0, rate: null });
    expect(bounceRate7d([], "2026-11-01").rate).toBeNull();
    const junk = bounceRate7d([{ date: "2026-11-01", sent: Number.NaN, bounced: -3 }], "2026-11-01");
    expect(junk).toEqual({ sent: 0, bounced: 0, rate: null });
    // bounced > sent (data glitch): the health clamps to 0, never negative
    const glitch = scoreMailbox(sig({ sent_7d: 20, bounced_7d: 40 }));
    expect(glitch.components.bounces).toBe(0);
    expect(Number.isNaN(glitch.score)).toBe(false);
  });

  it("SCORE-U-004 warmup: score/100, banned/suspended 0, -2 capped at 0.5", () => {
    expect(scoreMailbox(sig({ warmup_score: 80 })).components.warmup).toBeCloseTo(0.8, 9);
    expect(scoreMailbox(sig({ warmup_status: -1, warmup_score: 95 })).components.warmup).toBe(0);
    expect(scoreMailbox(sig({ warmup_status: -3, warmup_score: 95 })).components.warmup).toBe(0);
    expect(scoreMailbox(sig({ warmup_status: -2, warmup_score: 80 })).components.warmup).toBe(0.5);
    expect(scoreMailbox(sig({ warmup_status: -2, warmup_score: 30 })).components.warmup).toBeCloseTo(0.3, 9);
  });

  it("SCORE-U-005 warmup paused with no score is unrated and weights re-normalise", () => {
    const perfect = scoreMailbox(sig({ warmup_status: 0, warmup_score: null }));
    expect(perfect.components.warmup).toBeNull();
    expect(perfect.unrated_components).toEqual(["warmup"]);
    expect(perfect.component_levels.warmup).toBe("unrated");
    expect(perfect.score).toBe(100);
    // bounce 0.5: (30*0.5 + 25 + 15 + 10) / 80 = 81.25 -> 81
    expect(scoreMailbox(sig({ warmup_status: 0, warmup_score: null, bounced_7d: 3 })).score).toBe(81);
  });
});

describe("spam, dns, dead threads, weights", () => {
  it("SCORE-U-006 spam component maps 0/1/>=2 reports to 1.0/0.4/0.0", () => {
    expect(scoreMailbox(sig({ spam_14d: 0 })).components.spam).toBe(1);
    expect(scoreMailbox(sig({ spam_14d: 1 })).components.spam).toBe(0.4);
    expect(scoreMailbox(sig({ spam_14d: 2 })).components.spam).toBe(0);
    expect(scoreMailbox(sig({ spam_14d: 7 })).components.spam).toBe(0);
  });

  it("SCORE-U-007 a spam report on one mailbox caps the siblings' spam component at 0.7", () => {
    const sib = scoreMailbox(sig({ sibling_spam: true }));
    expect(sib.components.spam).toBe(0.7);
    expect(sib.hard_damage).toBe(false); // the sibling itself was not reported
    expect(sib.score).toBe(93); // 30 + 17.5 + 20 + 15 + 10 = 92.5, half up
    expect(scoreMailbox(sig({ sibling_spam: true, spam_14d: 1 })).components.spam).toBe(0.4); // cap never raises
    expect(scoreMailbox(sig({ sibling_spam: false })).components.spam).toBe(1);
  });

  it("SCORE-U-008 DNS component is thirds; DKIM unknown (and all unknown, C4) counts as pass", () => {
    const dns = (spf: string, dkim: string, dmarc: string) =>
      scoreMailbox(sig({ dns: { spf, dkim, dmarc } as MhMailboxSignals["dns"] })).components.dns;
    expect(dns("pass", "pass", "pass")).toBe(1);
    expect(dns("pass", "unknown", "pass")).toBe(1);
    expect(dns("unknown", "unknown", "unknown")).toBe(1);
    expect(dns("pass", "pass", "fail")).toBeCloseTo(2 / 3, 9);
    expect(dns("fail", "unknown", "fail")).toBeCloseTo(1 / 3, 9);
    expect(dns("fail", "fail", "fail")).toBe(0);
  });

  it("SCORE-U-009 dead threads: any thread gone or status -1/-3 -> 0; -2 stays 1.0 (C2)", () => {
    expect(scoreMailbox(sig()).components.dead_threads).toBe(1);
    expect(scoreMailbox(sig({ threads_gone_7d: 1 })).components.dead_threads).toBe(0);
    expect(scoreMailbox(sig({ status: -1 })).components.dead_threads).toBe(0);
    expect(scoreMailbox(sig({ status: -3 })).components.dead_threads).toBe(0);
    expect(scoreMailbox(sig({ status: -2 })).components.dead_threads).toBe(1);
    expect(scoreMailbox(sig({ status: 2 })).components.dead_threads).toBe(1);
    expect(scoreMailbox(sig({ status: 3 })).components.dead_threads).toBe(1);
  });

  it("SCORE-U-010 custom weights from settings change the score exactly as computed by hand", () => {
    const custom = resolveWeights(JSON.stringify({ bounces: 50, spam: 20, warmup: 10, dns: 10, dead_threads: 10 }));
    expect(custom).toEqual({ weights: { bounces: 50, spam: 20, warmup: 10, dns: 10, dead_threads: 10 }, source: "settings", error: null });
    // bounce 0.5, spam 0.4, warmup 0.6, dns 2/3, dead 1.0
    const s = sig({ bounced_7d: 3, spam_14d: 1, warmup_score: 60, dns: { spf: "pass", dkim: "pass", dmarc: "fail" } });
    // 25 + 8 + 6 + 6.667 + 10 = 55.667 -> 56
    expect(scoreMailbox(s, custom.weights).score).toBe(56);
    // defaults: 15 + 10 + 12 + 10 + 10 = 57
    expect(scoreMailbox(s, MH_DEFAULT_WEIGHTS).score).toBe(57);
    expect(scoreMailbox(s).score).toBe(57);
  });

  it("SCORE-U-011 invalid weights fall back to defaults and log weights_invalid", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad: unknown[] = [
      { bounces: 30, spam: 25, warmup: 20, dns: 15, dead_threads: 9 }, // sum 99
      { bounces: 40, spam: 25, warmup: 20, dns: 25, dead_threads: -10 }, // negative
      { bounces: 30, spam: 25, warmup: 20, dns: 25 }, // missing key
      { bounces: 30, spam: 25, warmup: 20, dns: 15, dead_threads: 10, extra: 0 }, // sixth key
      { bounces: "30", spam: 25, warmup: 20, dns: 15, dead_threads: 10 }, // string
      "{not json", "[30,25,20,15,10]", 42,
    ];
    for (const raw of bad) {
      const r = resolveWeights(typeof raw === "object" ? JSON.stringify(raw) : raw);
      expect(r).toEqual({ weights: { ...MH_DEFAULT_WEIGHTS }, source: "default", error: "weights_invalid" });
    }
    expect(warn).toHaveBeenCalledTimes(bad.length);
    for (const call of warn.mock.calls) expect(String(call[0])).toMatch(/^sdr_mailbox_health weights_invalid /);
    warn.mockClear();
    expect(resolveWeights(null).error).toBeNull(); // missing row: defaults, quietly
    expect(resolveWeights("").source).toBe("default");
    expect(warn).not.toHaveBeenCalled();
    expect(resolveWeights({ ...MH_DEFAULT_WEIGHTS }).source).toBe("settings"); // already-parsed object
  });
});

describe("Unrated rule and hard-fail cap", () => {
  it("SCORE-U-012 19 sends with no hard damage is Unrated; 20 sends is rated", () => {
    const u = scoreMailbox(sig({ sent_7d: 19 }));
    expect(u.score).toBeNull();
    expect(u.level).toBe("unrated");
    expect(u.components.bounces).toBeNull();
    expect(u.component_levels.bounces).toBe("unrated");
    expect(scoreMailbox(sig({ sent_7d: null, bounced_7d: null })).level).toBe("unrated");
    const r = scoreMailbox(sig({ sent_7d: 20 }));
    expect(r.score).toBe(100);
    expect(r.level).toBe("green");
  });

  it("SCORE-U-013 each hard-damage signal makes a zero-send mailbox rated, never Unrated", () => {
    const zero = { sent_7d: 0, bounced_7d: 0 };
    const hard: Partial<MhMailboxSignals>[] = [
      { status: -1 }, { status: -3 }, { warmup_status: -1 }, { warmup_status: -3 },
      { spam_14d: 1 }, { threads_gone_7d: 1 },
    ];
    for (const h of hard) {
      const r = scoreMailbox(sig({ ...zero, ...h }));
      expect(r.hard_damage, JSON.stringify(h)).toBe(true);
      expect(r.level, JSON.stringify(h)).not.toBe("unrated");
      expect(typeof r.score).toBe("number");
    }
    // one spam report, zero sends: (10 + 20 + 15 + 10) / 70 = 78.6 -> 79, rated
    expect(scoreMailbox(sig({ ...zero, spam_14d: 1 })).score).toBe(79);
    // -2 is not hard damage (C2): still Unrated with zero sends
    expect(scoreMailbox(sig({ ...zero, status: -2 })).level).toBe("unrated");
  });

  it("SCORE-U-014 dead mailbox with zero sends is capped at 39 red", () => {
    // MH-U-004: status -3, warmup 80, no spam, DNS pass -> (25 + 16 + 15 + 0) / 70 = 80 -> 39
    const r = scoreMailbox(sig({ sent_7d: 0, bounced_7d: 0, status: -3, warmup_score: 80 }));
    expect(r.components.dead_threads).toBe(0);
    expect(r.unrated_components).toEqual(["bounces"]);
    expect(r.score).toBe(39);
    expect(r.level).toBe("red");
    expect(r.capped).toBe(true);
    const banned = scoreMailbox(sig({ sent_7d: 0, bounced_7d: 0, warmup_status: -1, warmup_score: 95 }));
    expect(banned.score).toBe(39);
    expect(banned.level).toBe("red");
  });

  it("SCORE-U-015 hard-fail cap applies only to send/warmup bans and never raises a score", () => {
    // spam x2 + a gone thread, zero sends: (0 + 20 + 15 + 0) / 70 = 50, not capped
    const notBan = scoreMailbox(sig({ sent_7d: 0, bounced_7d: 0, spam_14d: 2, threads_gone_7d: 1 }));
    expect(notBan.score).toBe(50);
    expect(notBan.capped).toBe(false);
    // already below the cap: 15 stays 15
    const low = scoreMailbox(sig({ bounced_7d: 9, status: -1, warmup_status: -1, spam_14d: 2 }));
    expect(low.score).toBe(15);
    expect(low.capped).toBe(false);
    // paused (2) and maintenance (3) are not bans
    expect(scoreMailbox(sig({ status: 2 })).score).toBe(100);
    expect(scoreMailbox(sig({ status: 3 })).score).toBe(100);
  });
});

describe("levels", () => {
  it("SCORE-U-016 level boundaries: 70 green, 69 yellow, 40 yellow, 39 red", () => {
    expect(levelFor(100)).toBe("green");
    expect(levelFor(70)).toBe("green");
    expect(levelFor(69)).toBe("yellow");
    expect(levelFor(40)).toBe("yellow");
    expect(levelFor(39)).toBe("red");
    expect(levelFor(0)).toBe("red");
    expect(levelFor(null)).toBe("unrated");
    expect(levelFor(Number.NaN)).toBe("unrated");
  });

  it("SCORE-U-017 level is derived from the rounded integer score", () => {
    expect(levelFor(69.5)).toBe("green");
    expect(levelFor(69.49)).toBe("yellow");
    expect(levelFor(39.5)).toBe("yellow");
    expect(levelFor(39.49)).toBe("red");
    // custom weights put the raw score at exactly 69.5 -> stored 70 green
    const w = { bounces: 0, spam: 50, warmup: 50, dns: 0, dead_threads: 0 };
    const r = scoreMailbox(sig({ warmup_score: 39 }), w); // (50 + 19.5) / 100
    expect(r.score).toBe(70);
    expect(r.level).toBe("green");
    for (const ws of [0, 13, 37, 61, 88]) {
      const x = scoreMailbox(sig({ warmup_score: ws, bounced_7d: 2 }));
      expect(Number.isInteger(x.score)).toBe(true);
      expect(x.level).toBe(levelFor(x.score));
    }
  });
});

describe("domain roll-up and fleet HP", () => {
  const comp = (b: number, s: number) => ({ bounces: b, spam: s, warmup: 1, dns: 1, dead_threads: 1 });

  it("SCORE-U-018 domain score is the send-weighted mean of rated mailboxes", () => {
    const d = rollupDomain([
      { sent_7d: 100, score: 90, components: comp(1, 1) },
      { sent_7d: 10, score: 20, components: comp(0, 0) },
      { sent_7d: 15, score: null, components: comp(1, 1) }, // unrated: ignored
    ], { ...PASS });
    expect(d.score).toBe(84); // (9000 + 200) / 110 = 83.6
    expect(d.level).toBe("green");
    expect(d.mailboxes).toBe(3);
    expect(d.rated).toBe(2);
    expect(d.components.bounces).toBeCloseTo(100 / 110, 9);
    // D2: a level per component, from the server
    expect(d.component_levels).toEqual({ bounces: "green", spam: "green", warmup: "green", dns: "green", dead_threads: "green" });
    // zero sends weighs 1, not 0
    expect(rollupDomain([{ sent_7d: 0, score: 39 }, { sent_7d: 1, score: 79 }], { ...PASS }).score).toBe(59);
  });

  it("SCORE-U-019 domain with no rated mailbox is Unrated", () => {
    const d = rollupDomain([{ sent_7d: 5, score: null }, { sent_7d: 0, score: null }], { ...PASS });
    expect(d).toMatchObject({ score: null, level: "unrated", mailboxes: 2, rated: 0, dns_capped: false });
    expect(d.component_levels.bounces).toBe("unrated");
    expect(rollupDomain([], { ...PASS }).level).toBe("unrated");
  });

  it("SCORE-U-020 domain missing both SPF and DMARC is capped at 39; only an explicit fail caps (C4)", () => {
    const boxes = [{ sent_7d: 100, score: 90 }, { sent_7d: 10, score: 20 }];
    const capped = rollupDomain(boxes, { spf: "fail", dkim: "pass", dmarc: "fail" });
    expect(capped).toMatchObject({ score: 39, level: "red", dns_capped: true });
    expect(capped.components.dns).toBeCloseTo(1 / 3, 9);
    expect(capped.component_levels.dns).toBe("red");
    expect(rollupDomain(boxes, { spf: "pass", dkim: "pass", dmarc: "fail" }).score).toBe(84);
    expect(rollupDomain(boxes, { spf: "unknown", dkim: "unknown", dmarc: "fail" }).score).toBe(84);
    expect(rollupDomain(boxes, { spf: "unknown", dkim: "unknown", dmarc: "unknown" }).score).toBe(84);
    const low = rollupDomain([{ sent_7d: 50, score: 20 }], { spf: "fail", dkim: "fail", dmarc: "fail" });
    expect(low).toMatchObject({ score: 20, dns_capped: false }); // never raises
    // QA hardening: ONE failing record (the other present) never caps.
    const one = [{ sent_7d: 100, score: 90 }];
    expect(rollupDomain(one, { spf: "fail", dkim: "pass", dmarc: "pass" })).toMatchObject({ score: 90, dns_capped: false });
    expect(rollupDomain(one, { spf: "pass", dkim: "fail", dmarc: "pass" })).toMatchObject({ score: 90, dns_capped: false });
  });

  it("SCORE-U-021 fleet HP averages rated mailboxes only and counts add up", () => {
    const now = "2026-11-01T15:00:00.000Z";
    const seen = "2026-11-01T14:50:00.000Z";
    const f = fleetHp([90, 60, 30, null, null].map((score) => ({ score, last_seen_at: seen })), now);
    expect(f).toEqual({ hp: 60, mailboxes: 5, green: 1, yellow: 1, red: 1, unrated: 2, stale: 0 });
    expect(f.green + f.yellow + f.red + f.unrated).toBe(f.mailboxes);
    const none = fleetHp([{ score: null, last_seen_at: seen }], now);
    expect(none.hp).toBeNull();
    expect(fleetHp([], now)).toEqual({ hp: null, mailboxes: 0, green: 0, yellow: 0, red: 0, unrated: 0, stale: 0 });
  });

  it("SCORE-U-022 fleet stale count uses a strict >45 min boundary", () => {
    const now = "2026-11-01T15:00:00.000Z";
    const at = (s: string | null) => ({ score: 80, last_seen_at: s });
    const f = fleetHp([
      at("2026-11-01T14:15:00.000Z"), // exactly 45 min: fresh
      at("2026-11-01T14:14:59.000Z"), // 45 min 1 s: stale
      at("2026-11-01T14:14:00.000Z"), // 46 min: stale
      at(null), // never seen: stale
    ], now);
    expect(f.stale).toBe(3);
  });

  it("SCORE-U-018 (U3) Unrated sorts after every rated row, worst or best first", () => {
    const rows = [
      { name: "c.com", score: null }, { name: "a.com", score: 80 }, { name: "b.com", score: 31 },
      { name: "d.com", score: 80 }, { name: "a0.com", score: null },
    ];
    const worst = [...rows].sort((x, y) => compareByHealth(x, y)).map((r) => r.name);
    expect(worst).toEqual(["b.com", "a.com", "d.com", "a0.com", "c.com"]);
    const best = [...rows].sort((x, y) => compareByHealth(x, y, "best")).map((r) => r.name);
    expect(best).toEqual(["a.com", "d.com", "b.com", "a0.com", "c.com"]);
  });
});

describe("shadow bench rule", () => {
  const T0 = Date.parse("2026-11-01T00:00:00.000Z");
  const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
  const sweep = (level: "green" | "yellow" | "red" | "unrated", o: { hard?: boolean; status?: number; min?: number } = {}) =>
    ({ level, hard_damage: o.hard ?? false, status: o.status ?? 1, at: at(o.min ?? 0) });

  it("SCORE-U-023 second consecutive red sweep -> would_bench; green clears", () => {
    const s1 = shadowBenchDecision(null, sweep("red"));
    expect(s1).toMatchObject({ bench: "none", red_streak: 1, entered: false, event: false });
    const s2 = shadowBenchDecision(s1, sweep("red", { min: 15 }));
    expect(s2).toMatchObject({ bench: "would_bench", red_streak: 2, entered: true, event: true, reason: "red_sweeps" });
    expect(s2.bench_event_at).toBe(at(15));
    const s3 = shadowBenchDecision(s2, sweep("red", { min: 30 }));
    expect(s3).toMatchObject({ bench: "would_bench", entered: false, event: false }); // stays, no new event
    const s4 = shadowBenchDecision(s3, sweep("yellow", { min: 45 }));
    expect(s4.bench).toBe("would_bench"); // only green clears
    const s5 = shadowBenchDecision(s4, sweep("green", { min: 60 }));
    expect(s5).toMatchObject({ bench: "none", red_streak: 0, entered: false });
  });

  it("SCORE-U-024 hard damage fires immediately; red-yellow-red resets; paused is Benched", () => {
    const hard = shadowBenchDecision(null, sweep("red", { hard: true }));
    expect(hard).toMatchObject({ bench: "would_bench", entered: true, event: true, reason: "hard_damage" });
    // a green sweep that still carries hard damage does not clear it
    expect(shadowBenchDecision(hard, sweep("green", { hard: true, min: 15 })).bench).toBe("would_bench");
    // red -> yellow -> red: the count restarts
    let s = shadowBenchDecision(null, sweep("red"));
    s = shadowBenchDecision(s, sweep("yellow", { min: 15 }));
    expect(s.red_streak).toBe(0);
    s = shadowBenchDecision(s, sweep("red", { min: 30 }));
    expect(s).toMatchObject({ bench: "none", red_streak: 1 });
    s = shadowBenchDecision(s, sweep("red", { min: 45 }));
    expect(s.bench).toBe("would_bench");
    // re-entry within 24 h: state changes, but no second event
    const cleared = shadowBenchDecision(s, sweep("green", { min: 60 }));
    const again = shadowBenchDecision(cleared, sweep("red", { hard: true, min: 75 }));
    expect(again).toMatchObject({ bench: "would_bench", entered: true, event: false });
    expect(again.bench_event_at).toBe(at(45));
    const later = shadowBenchDecision({ ...cleared }, sweep("red", { hard: true, min: 45 + 24 * 60 }));
    expect(later.event).toBe(true);
    // status 2 (a human paused it in Instantly) -> paused; back to 1 -> none
    const paused = shadowBenchDecision(null, sweep("yellow", { status: 2 }));
    expect(paused).toMatchObject({ bench: "paused", entered: false, event: false });
    expect(shadowBenchDecision(paused, sweep("yellow", { min: 15 })).bench).toBe("none");
    expect(shadowBenchDecision(s, sweep("red", { status: 2, min: 15 })).bench).toBe("paused");
  });

  it("SCORE-U-025 MH_BENCH_MODE=active is treated as shadow and logged", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(benchMode("active")).toBe("shadow");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/^sdr_mailbox_health bench_mode_unsupported /);
    warn.mockClear();
    expect(benchMode("shadow")).toBe("shadow");
    expect(benchMode(undefined)).toBe("shadow");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("damage events", () => {
  const C = (o: Partial<Record<string, number | null>> = {}) =>
    ({ bounces: 1, spam: 1, warmup: 0.92, dns: 1, dead_threads: 1, ...o }) as MhSnapshot["components"];
  const snap = (o: Partial<MhSnapshot> = {}): MhSnapshot => ({
    scope: "mailbox", score: 90, level: "green", components: C(), status: 1, warmup_status: 1,
    warmup_score: 92, threads_gone_7d: 0, bounce_rate: 0, dns: { ...PASS }, ...o,
  });
  const kinds = (e: { kind: string }[]) => e.map((x) => x.kind);

  it("SCORE-U-026 warmup drop >=0.25 emits warmup_drop; smaller drops do not", () => {
    const e = damageEvents(snap(), snap({ score: 84, components: C({ warmup: 0.61 }), warmup_score: 61 }));
    expect(e).toEqual([{ kind: "warmup_drop", severity: "damage", hp_delta: -6, detail: "Warmup 92 → 61" }]);
    expect(damageEvents(snap(), snap({ score: 88, components: C({ warmup: 0.8 }), warmup_score: 80 }))).toEqual([]);
    // EC-18: exactly 0.25 emits, 0.24 does not
    const p = snap({ components: C({ warmup: 0.85 }), warmup_score: 85 });
    expect(kinds(damageEvents(p, snap({ components: C({ warmup: 0.6 }), warmup_score: 60 })))).toEqual(["warmup_drop"]);
    expect(damageEvents(p, snap({ components: C({ warmup: 0.61 }), warmup_score: 61 }))).toEqual([]);
  });

  it("SCORE-U-027 bounce spike and hard-damage signals, each with the real HP change (C6)", () => {
    const prev = snap();
    const spike = damageEvents(prev, snap({ score: 75, components: C({ bounces: 0.5 }), bounce_rate: 0.03 }));
    expect(spike).toEqual([{ kind: "bounce_spike", severity: "damage", hp_delta: -15, detail: "Bounce rate 3.0 % (7 d)" }]);
    const dead = damageEvents(prev, snap({ score: 62, status: -3 }));
    expect(dead).toEqual([{ kind: "status_error", severity: "damage", hp_delta: -28, detail: "Instantly: sending error" }]);
    expect(kinds(damageEvents(prev, snap({ status: -2 })))).toEqual(["status_error"]); // C2
    expect(damageEvents(snap({ status: -3 }), snap({ status: -3 }))).toEqual([]); // not a new error
    const banned = damageEvents(prev, snap({ score: 70, warmup_status: -1, components: C({ warmup: 0 }) }));
    expect(banned.map((x) => [x.kind, x.detail])).toEqual([["warmup_drop", "Warmup banned"]]); // one event, not two
    expect(kinds(damageEvents(prev, snap({ threads_gone_7d: 1 })))).toEqual(["thread_gone"]);
    const dns = damageEvents(prev, snap({ score: 85, dns: { spf: "pass", dkim: "unknown", dmarc: "fail" } }));
    expect(dns).toEqual([{ kind: "dns_fail", severity: "damage", hp_delta: -5, detail: "DMARC record missing" }]);
    const fromUnknown = snap({ dns: { spf: "unknown", dkim: "unknown", dmarc: "unknown" } });
    expect(kinds(damageEvents(fromUnknown, snap({ dns: { spf: "fail", dkim: "unknown", dmarc: "unknown" } })))).toEqual(["dns_fail"]);
    for (const e of [...spike, ...dead, ...banned, ...dns]) expect(e.hp_delta as number).toBeLessThan(0);
  });

  it("SCORE-U-028 level transitions emit level_red and healed only on entry", () => {
    const y = snap({ score: 55, level: "yellow" });
    const r = snap({ score: 38, level: "red" });
    const g = snap({ score: 84, level: "green" });
    expect(damageEvents(y, r)).toEqual([{ kind: "level_red", severity: "damage", hp_delta: -17, detail: "Mailbox turned red (38)" }]);
    expect(damageEvents(r, snap({ score: 30, level: "red" }))).toEqual([]); // still red: no repeat
    expect(damageEvents(r, y)).toEqual([]); // red -> yellow: no heal
    expect(damageEvents(r, g)).toEqual([{ kind: "healed", severity: "heal", hp_delta: 46, detail: "Back to green (84)" }]);
    expect(kinds(damageEvents(y, g))).toEqual(["healed"]);
    expect(damageEvents(snap({ score: null, level: "unrated" }), g)).toEqual([]); // rated for the first time: no heal
    const fromUnrated = damageEvents(snap({ score: null, level: "unrated" }), r);
    expect(fromUnrated).toEqual([{ kind: "level_red", severity: "damage", hp_delta: null, detail: "Mailbox turned red (38)" }]);
    const dom = damageEvents({ ...y, scope: "domain" }, { ...r, scope: "domain" });
    expect(dom[0].detail).toBe("Domain turned red (38)");
  });

  it("SCORE-U-029 first sighting and identical snapshots emit no drop/heal noise", () => {
    expect(damageEvents(null, snap())).toEqual([]);
    expect(damageEvents(null, snap({ score: 60, level: "yellow", components: C({ warmup: 0.1 }) }))).toEqual([]);
    // C3: red on first sighting writes level_red, and nothing else
    const first = damageEvents(null, snap({
      score: 39, level: "red", status: -3, threads_gone_7d: 2, dns: { spf: "fail", dkim: "pass", dmarc: "fail" },
    }));
    expect(first).toEqual([{ kind: "level_red", severity: "damage", hp_delta: null, detail: "Mailbox turned red (39)" }]);
    for (const s of [snap(), snap({ score: 39, level: "red", status: -1, threads_gone_7d: 3 }), snap({ score: null, level: "unrated" })]) {
      expect(damageEvents(s, { ...s })).toEqual([]);
    }
  });
  it("E1 one sweep's hp_delta rides on ONE event: level change, else hard fail, else largest weighted loss", () => {
    const carriers = (e: MhEvent[]) => e.filter((x) => x.hp_delta !== null).map((x) => [x.kind, x.hp_delta]);
    // level change wins
    const red = damageEvents(snap(), snap({
      score: 38, level: "red", components: C({ warmup: 0.3, bounces: 0.5 }), warmup_score: 30, bounce_rate: 0.03,
    }));
    expect(kinds(red)).toEqual(["warmup_drop", "bounce_spike", "level_red"]);
    expect(carriers(red)).toEqual([["level_red", -52]]);
    // no level change: bounces 0.5 x 30 = 15 beats warmup 0.32 x 20 = 6.4
    const both = snap({ score: 75, components: C({ warmup: 0.6, bounces: 0.5 }), warmup_score: 60, bounce_rate: 0.03 });
    expect(carriers(damageEvents(snap(), both))).toEqual([["bounce_spike", -15]]);
    // weights decide: warmup 50 -> 16 beats bounces 10 -> 5
    const w = { bounces: 10, spam: 25, warmup: 50, dns: 5, dead_threads: 10 };
    expect(carriers(damageEvents(snap(), both, w))).toEqual([["warmup_drop", -15]]);
    // a hard fail outranks a bigger component loss
    const dead = damageEvents(snap(), snap({ score: 55, level: "yellow", status: -3, components: C({ bounces: 0 }) }));
    expect(kinds(dead)).toEqual(["status_error", "bounce_spike"]);
    expect(carriers(dead)).toEqual([["status_error", -35]]);
    // heal carries the gain; a DNS failure in the same sweep shows no HP
    const heal = damageEvents(snap({ score: 60, level: "yellow" }),
      snap({ score: 80, dns: { spf: "pass", dkim: "pass", dmarc: "fail" } }));
    expect(kinds(heal)).toEqual(["dns_fail", "healed"]);
    expect(carriers(heal)).toEqual([["healed", 20]]);
  });
});

describe("badges and purity", () => {
  it("SCORE-U-030 badgesFor derives Critical / Benched / Shadow bench / DMARC MISSING / Unrated", () => {
    expect(badgesFor({ level: "green", bench: "none", dmarc: "pass" })).toEqual([]);
    expect(badgesFor({ level: "red", bench: "would_bench" })).toEqual(["critical", "shadow_bench"]);
    expect(badgesFor({ level: "yellow", bench: "paused" })).toEqual(["benched"]);
    expect(badgesFor({ level: "unrated" })).toEqual(["unrated"]);
    expect(badgesFor({ level: "yellow", dmarc: "fail" })).toEqual(["dmarc_missing"]); // A3, mockup A
    expect(badgesFor({ level: "yellow", dmarc: "unknown" })).toEqual([]); // unknown is not missing
    // domain card: counts of its mailboxes
    expect(badgesFor({ level: "red", would_bench: 2, paused: 1, dmarc: "fail" }))
      .toEqual(["critical", "shadow_bench", "benched", "dmarc_missing"]);
    expect(badgesFor({ level: "yellow", would_bench: 0, paused: 0 })).toEqual([]);
  });

  it("SCORE-U-031 mailboxhealth.ts is pure and constants live in types.ts", async () => {
    const src = readFileSync(new URL("../mailboxhealth.ts", import.meta.url), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./types"]);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const banned of [/\bfetch\s*\(/, /\.prepare\s*\(/, /\benv\./, /\bnew Date\s*\(/, /\bDate\.now\b/, /\bMath\.random\b/]) {
      expect(code, String(banned)).not.toMatch(banned);
    }
    // no scoring threshold spelled as a literal: they come from types.ts
    for (const n of ["0.01", "0.05", "0.4", "0.7", "0.25", "0.5", "14", "20", "39", "40", "45", "70"]) {
      const re = new RegExp(`(?<![\\w.])${n.replace(".", "\\.")}(?![\\w.])`);
      expect(code, n).not.toMatch(re);
    }
    const t = await import("../types");
    expect({
      min: t.MH_MIN_SENDS, green: t.MH_GREEN_MIN, red: t.MH_RED_BELOW, cap: t.MH_HARD_FAIL_CAP,
      good: t.MH_BOUNCE_GOOD_RATE, bad: t.MH_BOUNCE_BAD_RATE, one: t.MH_SPAM_ONE_REPORT_HEALTH,
      sib: t.MH_SPAM_SIBLING_CAP, ws2: t.MH_WARMUP_STATUS_ERROR_CAP, drop: t.MH_COMPONENT_DROP,
      stale: t.MH_STALE_MINUTES, spamDays: t.MH_SPAM_WINDOW_DAYS, bounceDays: t.MH_BOUNCE_WINDOW_DAYS,
      threadDays: t.MH_THREADS_WINDOW_DAYS, reds: t.MH_BENCH_RED_SWEEPS, evH: t.MH_BENCH_EVENT_HOURS,
    }).toEqual({
      min: 20, green: 70, red: 40, cap: 39, good: 0.01, bad: 0.05, one: 0.4, sib: 0.7, ws2: 0.5, drop: 0.25,
      stale: 45, spamDays: 14, bounceDays: 7, threadDays: 7, reds: 2, evH: 24,
    });
    expect(t.MH_HARD_FAIL_CAP).toBe(t.MH_RED_BELOW - 1); // the cap is always red
  });
});
