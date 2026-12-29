// DRILL-INT-001..005, 013, 014, 016 (test-plan-drilldown.md) for TASK-004-014:
// GET /api/mailboxes/domains/:domain through the real router. Rows seeded
// straight into D1 as mockup D (westpeakorder.example); D1 only, so the
// outbound trap must stay empty.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import {
  ago, dayAgo, seedDomain, seedEvent, seedHistory, seedMailbox, seedSweepDone, trapOutbound, withKeys,
} from "./helpers/mbxfx";
import { actionRow } from "../mbxactions";

const SLOW = 30_000;
const D = "westpeakorder.example";
let h: AuthHarness;
let admin: string;
let member: string;
let outbound: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  withKeys(h);
  outbound = trapOutbound();
  await seedSweepDone(h.env);
  await seedMockupD();
}, SLOW);

afterEach(async () => {
  expect(outbound).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
}, SLOW);

type Body = Record<string, any>;
const get = (path: string, cookie: string | null = admin) => h.api("GET", path, { cookie });
async function body(path: string): Promise<Body> {
  const res = await get(path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as Body;
}

const comps = (b: number, s: number, w: number) => JSON.stringify({ bounces: b, spam: s, warmup: w, dns: 0.67, dead_threads: 1 });

/** Mockup D: SPF pass, DKIM unknown, DMARC fail; 3 rated + 1 unrated mailbox. */
async function seedMockupD(): Promise<void> {
  await seedDomain(h.env, D, {
    score: 39, spf: "pass", dkim: "unknown", dmarc: "fail", dns_detail: "no _dmarc TXT record", dns_checked_at: ago(600),
    components_json: comps(0.5, 0.2, 0.6),
  });
  await seedMailbox(h.env, `landon.rhodes@${D}`, {
    first_name: "Landon", score: 30, bench: "would_bench", sent_7d: 184, bounced_7d: 9, spam_14d: 2, warmup_score: 45,
    components_json: comps(0.03, 0, 0.45),
    component_levels_json: JSON.stringify({ bounces: "red", spam: "red", warmup: "yellow", dns: "yellow", dead_threads: "green" }),
  });
  await seedMailbox(h.env, `owen.blake@${D}`, { first_name: "Owen", score: 46, components_json: comps(0.6, 1, 0.5) });
  await seedMailbox(h.env, `grace.miller@${D}`, { first_name: "Grace", score: 42, bench: "would_bench", threads_gone_7d: 1 });
  await seedMailbox(h.env, `ella.ward@${D}`, {
    first_name: "Ella", score: null, sent_7d: 12, components_json: JSON.stringify({ bounces: null, spam: 1, warmup: 0.8, dns: 0.67, dead_threads: 1 }),
  });
  await seedMailbox(h.env, `amy.gone@${D}`, { score: 5, removed_at: ago(30) });
  await seedMailbox(h.env, `zed@x${D}`, { score: 10 });
}

describe("drill-down", () => {
  it("DRILL-INT-001: full domain, mailbox and history shape; components null or 0..1; levels from the server (D2)", async () => {
    const res = await get(`/api/mailboxes/domains/${D}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const b = (await res.json()) as Body;
    expect(b.ok).toBe(true);
    expect(b.domain).toMatchObject({
      domain: D, workspace: "westpeak", lane: "westi", score: 39, level: "red", mailboxes: 4, rated: 3, stale: false,
      badges: ["critical", "shadow_bench", "dmarc_missing"],
      dns: { spf: "pass", dkim: "unknown", dmarc: "fail", checked_at: expect.any(String), detail: "no _dmarc TXT record" },
      history_30d: [],
    });
    expect(Object.keys(b.domain.component_levels).sort()).toEqual(["bounces", "dead_threads", "dns", "spam", "warmup"]);
    const landon = (b.mailboxes as Body[])[0];
    expect(landon).toMatchObject({
      email: `landon.rhodes@${D}`, first_name: "Landon", score: 30, level: "red",
      components: { bounces: 0.03, spam: 0, warmup: 0.45, dns: 0.67, dead_threads: 1 },
      component_levels: { bounces: "red", spam: "red", warmup: "yellow", dns: "yellow", dead_threads: "green" },
      unrated_components: [], sent_7d: 184, bounce_rate: 0.049, spam_14d: 2, threads_gone_7d: 0,
      status: "active", warmup_status: "active", bench: "would_bench", stale: false, history_30d: [],
    });
    const ella = (b.mailboxes as Body[]).find((m) => m.first_name === "Ella")!;
    expect(ella.unrated_components).toEqual(["bounces"]);
    expect(ella.component_levels.bounces).toBe("unrated");
    // Levels computed server-side when scoring stored none (owen): 0.6 -> yellow, 1 -> green.
    expect((b.mailboxes as Body[]).find((m) => m.first_name === "Owen")!.component_levels).toMatchObject({ bounces: "yellow", spam: "green" });
    for (const m of b.mailboxes as Body[]) {
      for (const v of Object.values(m.components)) expect(v === null || ((v as number) >= 0 && (v as number) <= 1)).toBe(true);
    }
    expect(b.events).toEqual([]);
  }, SLOW);

  it("DRILL-INT-002: bad or unknown domains are a clean 404; mixed case works", async () => {
    const mixed = await body("/api/mailboxes/domains/WestpeakOrder.example");
    expect(mixed.domain.domain).toBe(D);
    for (const bad of ["BAD..domain", "a".repeat(254), "a_b.com", "%3Cscript%3E", "nosuch.example", "%E0%A4%A", ".lead.com", "x.com."]) {
      const res = await get(`/api/mailboxes/domains/${bad}`);
      expect(res.status, bad).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: "not_found" });
    }
  }, SLOW);

  it("DRILL-INT-003: exactly this domain's live mailboxes, worst first, unrated last, ties by email", async () => {
    await seedMailbox(h.env, `aaron@${D}`, { score: 42 });
    const b = await body(`/api/mailboxes/domains/${D}`);
    expect((b.mailboxes as Body[]).map((m) => m.email)).toEqual([
      `landon.rhodes@${D}`, `aaron@${D}`, `grace.miller@${D}`, `owen.blake@${D}`, `ella.ward@${D}`,
    ]);
    expect(b.domain.mailboxes).toBe(5);
  }, SLOW);
});

describe("drill-down history, feed, access", () => {
  it("DRILL-INT-004: <= 30 days, ascending, ending today; unrated day = null; gaps stay gaps", async () => {
    for (let d = 39; d >= 0; d--) {
      if (d === 5) continue; // a day with no row
      await seedHistory(h.env, "domain", D, dayAgo(d), 80 - d, d === 3 ? "unrated" : undefined);
      if (d % 2 === 0) await seedHistory(h.env, "mailbox", `landon.rhodes@${D}`, dayAgo(d), 50 - d);
    }
    await seedHistory(h.env, "domain", "other.test", dayAgo(0), 1);
    const b = await body(`/api/mailboxes/domains/${D}`);
    const days = (b.domain.history_30d as Body[]).map((p) => p.day);
    expect(days).toHaveLength(29);
    expect(days[0]).toBe(dayAgo(29));
    expect(days[days.length - 1]).toBe(dayAgo(0));
    expect([...days].sort()).toEqual(days);
    expect(days).not.toContain(dayAgo(5));
    expect((b.domain.history_30d as Body[]).find((p) => p.day === dayAgo(3))!.score).toBeNull();
    expect((b.domain.history_30d as Body[]).at(-1)).toEqual({ day: dayAgo(0), score: 80 });
    const lh = (b.mailboxes as Body[])[0].history_30d as Body[];
    expect(lh).toHaveLength(15);
    expect(lh.at(-1)).toEqual({ day: dayAgo(0), score: 50 });
  }, SLOW);

  it("DRILL-INT-005: feed = this domain, last 24 h, newest first, <= 50, incl. would_bench and spam_report", async () => {
    await seedEvent(h.env, { domain: D, kind: "would_bench", severity: "info", shadow: 1, at: ago(30) });
    await seedEvent(h.env, { domain: D, kind: "spam_report", at: ago(10) });
    await seedEvent(h.env, { domain: D, kind: "level_red", at: ago(25 * 60) });
    await seedEvent(h.env, { domain: `x${D}`, kind: "level_red", at: ago(5) });
    for (let i = 0; i < 55; i++) await seedEvent(h.env, { domain: D, kind: "healed", severity: "heal", at: ago(120 + i) });
    const ev = (await body(`/api/mailboxes/domains/${D}`)).events as Body[];
    expect(ev).toHaveLength(50);
    expect(ev.slice(0, 2).map((e) => e.kind)).toEqual(["spam_report", "would_bench"]);
    expect(ev.every((e) => e.domain === D)).toBe(true);
    expect(ev.map((e) => e.at)).toEqual([...ev.map((e) => e.at)].sort().reverse());
  }, SLOW);

  it("DRILL-INT-013: admin-only, no-store, D1 only; a dropped sdr_mh_mailboxes is 503", async () => {
    expect((await get(`/api/mailboxes/domains/${D}`, null)).status).toBe(401);
    const m = await get(`/api/mailboxes/domains/${D}`, member);
    expect(m.status).toBe(403);
    expect(await m.json()).toEqual({ ok: false, error: "admin_required" });
    await h.env.DB.prepare("DROP TABLE sdr_mh_mailboxes").run();
    const res = await get(`/api/mailboxes/domains/${D}`);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "mailboxes_unavailable" });
  }, SLOW);

  it("DRILL-INT-014: collection, item and actions paths stay apart", async () => {
    const list = await body("/api/mailboxes/domains");
    expect(Object.keys(list).sort()).toEqual(["domains", "ok", "total_domains"]);
    expect((await body("/api/mailboxes/domains/")).total_domains).toBe(list.total_domains);
    expect((await body(`/api/mailboxes/domains/${D}/`)).domain.domain).toBe(D);
    expect((await get("/api/mailboxes/domains/nosuch.example")).status).toBe(404);
    expect((await get(`/api/mailboxes/domains/${D}/extra`)).status).toBe(404);
    expect((await body("/api/mailboxes/actions")).counts).toBeDefined();
    expect((await body("/api/mailboxes/table")).rows).toBeDefined();
    expect((await get("/api/mailboxes/nope")).status).toBe(404);
    expect((await h.api("POST", "/api/mailboxes", { cookie: admin })).status).toBe(404);
  }, SLOW);

  it("DRILL-INT-016: a stale workspace's domain is stale in the drill-down, a fresh one is not", async () => {
    // pelicaniq last read cleanly 70 min ago; since then every sweep lost its scope.
    await h.env.DB.prepare("DELETE FROM sdr_mh_sweeps").run();
    await seedSweepDone(h.env, 70);
    await seedSweepDone(h.env, 3, { pelicaniq: { phase: "stopped", state: "scope_missing", http_status: 403 } }, "partial");
    await seedDomain(h.env, "inv.test", { workspace: "pelicaniq", score: 60 });
    await seedMailbox(h.env, "a@inv.test", { workspace: "pelicaniq", score: 60, last_seen_at: ago(60) });
    await seedMailbox(h.env, "b@inv.test", { workspace: "pelicaniq", score: 61, last_seen_at: ago(60) });
    const s = await body("/api/mailboxes/domains/inv.test");
    expect(s.domain.stale).toBe(true);
    expect((s.mailboxes as Body[]).map((m) => m.stale)).toEqual([true, true]);
    const f = await body(`/api/mailboxes/domains/${D}`);
    expect(f.domain.stale).toBe(false);
    expect((f.mailboxes as Body[]).every((m) => m.stale === false)).toBe(true);
  }, SLOW);
});

describe("TASK-004-017 server texts (the browser has no clock and no rating floor, MH-UI-U-007)", () => {
  it("drill-down carries today, dns.checked_text and an unrated mailbox's rate_note; actions rows a time_text (GAP-D7)", async () => {
    const b = await body(`/api/mailboxes/domains/${D}`);
    expect(b.today).toBe(new Date().toISOString().slice(0, 10));
    expect(b.domain.dns.checked_text).toMatch(/^(\d{1,2} [A-Z][a-z]{2} )?\d{2}:\d{2} UTC$/);
    const by = Object.fromEntries((b.mailboxes as Body[]).map((m) => [m.email.split("@")[0], m]));
    expect(by["ella.ward"].level).toBe("unrated");
    expect(by["ella.ward"].rate_note).toBe("needs 20 to rate");
    expect(by["landon.rhodes"].rate_note).toBeNull();
    const now = new Date("2026-11-01T15:00:00Z");
    const row = (at: string) => actionRow({ id: 1, src: "g", at, type: "right_mailbox", decision: "would_block" } as never, now);
    expect(row("2026-11-01T14:45:12Z").time_text).toBe("14:45 UTC");
    expect(row("2026-10-31T22:10:00Z").time_text).toBe("31 Oct 22:10 UTC");
    expect(row("garbage").time_text).toBeNull();
  }, SLOW);
});
