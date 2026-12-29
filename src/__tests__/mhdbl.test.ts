// Spamhaus DBL (2026-11-02), pure rules: DBL-U-001..004 answer parsing
// (codes, refused vs listed), DBL-U-010..014 scoring cap / bench / badge,
// DBL-U-020..023 state merge and feed events. No D1, no fetch.
import { describe, expect, it } from "vitest";
import {
  badgesFor, dblEvent, nextDblRecord, rollupDomain, scoreMailbox, shadowBenchDecision, type MhMailboxSignals,
} from "../mailboxhealth";
import { parseDblAnswer } from "../mhdns";

const NOERR = (...answers: string[]) => ({ status: "NOERROR", answers });
const UNK = { spf: "unknown", dkim: "unknown", dmarc: "unknown" } as const;
const sig = (x: Partial<MhMailboxSignals> = {}): MhMailboxSignals => ({
  sent_7d: 100, bounced_7d: 0, spam_14d: 0, sibling_spam: false, threads_gone_7d: 0, status: 1,
  warmup_status: 1, warmup_score: 98, dns: { ...UNK }, ...x,
});

describe("parseDblAnswer", () => {
  it("DBL-U-001: every listing code is listed; NXDOMAIN is clean", () => {
    for (const c of ["127.0.1.2", "127.0.1.4", "127.0.1.5", "127.0.1.6", "127.0.1.102", "127.0.1.104", "127.0.1.106"]) {
      expect(parseDblAnswer(NOERR(c))).toEqual({ state: "listed", codes: [c], reason: null });
    }
    expect(parseDblAnswer(NOERR("127.0.1.5", "127.0.1.2", "127.0.1.2")).codes).toEqual(["127.0.1.2", "127.0.1.5"]);
    expect(parseDblAnswer({ status: "NXDOMAIN", answers: [] })).toEqual({ state: "clean", codes: [], reason: null });
    expect(parseDblAnswer({ status: "nxdomain" }).state).toBe("clean");
  });

  it("DBL-U-002: 127.255.255.x is a refusal, never listed (even beside a code)", () => {
    for (const r of ["127.255.255.252", "127.255.255.254", "127.255.255.255"]) {
      expect(parseDblAnswer(NOERR(r))).toEqual({ state: "unknown", codes: [], reason: "refused" });
    }
    expect(parseDblAnswer(NOERR("127.0.1.2", "127.255.255.254")).state).toBe("unknown");
  });

  it("DBL-U-003: transport errors, other rcodes and empty answers are unknown", () => {
    expect(parseDblAnswer({ error: "timeout" })).toMatchObject({ state: "unknown", reason: "timeout" });
    expect(parseDblAnswer({ status: "SERVFAIL" })).toMatchObject({ state: "unknown", reason: "servfail" });
    expect(parseDblAnswer({ status: "REFUSED" })).toMatchObject({ state: "unknown", reason: "refused" });
    expect(parseDblAnswer(NOERR())).toMatchObject({ state: "unknown", reason: "no_answer" });
    expect(parseDblAnswer({})).toMatchObject({ state: "unknown", reason: "no_status" });
    expect(parseDblAnswer(null)).toMatchObject({ state: "unknown", reason: "bad_result" });
  });

  it("DBL-U-004: an unknown 127.x code or junk is unknown, not listed", () => {
    expect(parseDblAnswer(NOERR("127.0.1.3"))).toMatchObject({ state: "unknown", reason: "unknown_code" });
    expect(parseDblAnswer(NOERR("127.0.0.2"))).toMatchObject({ state: "unknown", reason: "unknown_code" });
    expect(parseDblAnswer(NOERR("not-an-ip"))).toMatchObject({ state: "unknown", reason: "bad_answer" });
  });
});

describe("scoring cap, bench trigger and badge", () => {
  it("DBL-U-010: a listed domain caps a healthy mailbox at 20 (red); unlisted stays green", () => {
    expect(scoreMailbox(sig()).level).toBe("green");
    const s = scoreMailbox(sig({ dbl_listed: true }));
    expect(s).toMatchObject({ score: 20, level: "red", dbl_capped: true, hard_damage: true });
    const low = scoreMailbox(sig({ dbl_listed: true, status: -3 })); // 39 cap first, then 20
    expect(low).toMatchObject({ score: 20, capped: true, dbl_capped: true });
  });

  it("DBL-U-011: a listed mailbox with too few sends is still rated (red), never Unrated", () => {
    expect(scoreMailbox(sig({ sent_7d: 3 })).level).toBe("unrated");
    expect(scoreMailbox(sig({ sent_7d: 3, dbl_listed: true }))).toMatchObject({ score: 20, level: "red" });
  });

  it("DBL-U-012: the domain roll-up is capped at 20, even with no rated mailbox", () => {
    const mbs = [{ sent_7d: 100, score: 95, components: null }];
    expect(rollupDomain(mbs, { ...UNK }).score).toBe(95);
    expect(rollupDomain(mbs, { ...UNK }, { dbl_listed: true })).toMatchObject({ score: 20, level: "red", dbl_capped: true });
    expect(rollupDomain([{ sent_7d: 0, score: null }], { ...UNK }, { dbl_listed: true })).toMatchObject({ score: 20, level: "red" });
    expect(rollupDomain(mbs, { ...UNK }, { dbl_listed: false }).dbl_capped).toBe(false);
  });

  it("DBL-U-013: a listing is a shadow-bench trigger with its own reason and does not clear while listed", () => {
    const at = "2026-11-02T12:00:00.000Z";
    const d = shadowBenchDecision(null, { level: "red", hard_damage: true, status: 1, at, dbl_listed: true });
    expect(d).toMatchObject({ bench: "would_bench", entered: true, event: true, reason: "dbl_listed" });
    const keep = shadowBenchDecision(d, { level: "green", hard_damage: false, status: 1, at, dbl_listed: true });
    expect(keep.bench).toBe("would_bench");
    expect(shadowBenchDecision(d, { level: "green", hard_damage: false, status: 1, at }).bench).toBe("none");
    expect(shadowBenchDecision(null, { level: "red", hard_damage: true, status: 2, at, dbl_listed: true }).bench).toBe("paused");
  });

  it("DBL-U-014: badge dbl_listed sits right after critical", () => {
    expect(badgesFor({ level: "red", dbl: true, would_bench: 1 })).toEqual(["critical", "dbl_listed", "shadow_bench"]);
    expect(badgesFor({ level: "green", dbl: false })).toEqual([]);
  });
});

describe("state merge and feed events", () => {
  const L = (codes = ["127.0.1.2"]) => ({ state: "listed" as const, codes });
  const C = { state: "clean" as const, codes: [] };
  const U = { state: "unknown" as const, codes: [] };

  it("DBL-U-020: an unknown lookup keeps the stored state; answers replace it", () => {
    expect(nextDblRecord(L(), U)).toEqual(L());
    expect(nextDblRecord(C, U)).toEqual(C);
    expect(nextDblRecord(null, U)).toEqual(U);
    expect(nextDblRecord(L(), C)).toEqual(C);
    expect(nextDblRecord(C, L(["127.0.1.4"]))).toEqual(L(["127.0.1.4"]));
  });

  it("DBL-U-021: newly listed (first check included) -> one dbl_listed damage event naming the code", () => {
    for (const prev of [null, C, U]) {
      expect(dblEvent(prev, L())).toEqual({
        kind: "dbl_listed", severity: "damage", hp_delta: null, detail: "Spamhaus DBL listed: spam (127.0.1.2)",
      });
    }
    expect(dblEvent(null, L(["127.0.1.2", "127.0.1.104"]))?.detail).toBe("Spamhaus DBL listed: spam (127.0.1.2), abused legit phish (127.0.1.104)");
  });

  it("DBL-U-022: listed -> clean is one dbl_delisted heal event", () => {
    expect(dblEvent(L(), C)).toEqual({ kind: "dbl_delisted", severity: "heal", hp_delta: null, detail: "No longer on the Spamhaus DBL" });
  });

  it("DBL-U-023: no transition, no event (still listed, code change, still clean, refused)", () => {
    expect(dblEvent(L(), L())).toBeNull();
    expect(dblEvent(L(), L(["127.0.1.5"]))).toBeNull();
    expect(dblEvent(C, C)).toBeNull();
    expect(dblEvent(null, C)).toBeNull();
    expect(dblEvent(L(), nextDblRecord(L(), U))).toBeNull();
  });
});
