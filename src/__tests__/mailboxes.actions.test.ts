// DRILL-INT-007..013 (actions half) (test-plan-drilldown.md) for TASK-004-014:
// GET /api/mailboxes/actions - shadow benches (sdr_mh_events would_bench)
// merged with guard would_block|blocked rows, lane filter (D1), combined
// (at, source, id) cursor (D3), real send outcome via sent_reply_id (T3),
// "Blocked" in active mode (G6). Real router, rows seeded into D1.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { ago, seedEvent, seedGuard, seedSentReply, seedSweepDone, trapOutbound, withKeys } from "./helpers/mbxfx";

const SLOW = 60_000;
const DAY = 24 * 60;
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
const keys = (b: Body) => (b.rows as Body[]).map((r) => r.key as string);

const bench = (min: number, o: Record<string, string | number | null> = {}) => seedEvent(h.env, {
  kind: "would_bench", severity: "info", shadow: 1, at: ago(min), workspace: "westpeak", lane: "westi",
  domain: "westpeakorder.example", email: "landon.rhodes@westpeakorder.example", detail: "Would pause (red 2 sweeps)", ...o,
});
const guard = (min: number, o: Record<string, string | number | null> = {}) => seedGuard(h.env, { created_at: ago(min), ...o });

/** Every decision kind over 40 days (DRILL-INT-007/009). */
async function seedWindow(): Promise<void> {
  await bench(60);
  await bench(3 * DAY, { lane: "saleout", workspace: "salescanyon" });
  await bench(20 * DAY);
  await bench(40 * DAY);
  await guard(30);
  await guard(2 * DAY, { lane: "bry", workspace: "bryt" });
  await guard(25 * DAY);
  await guard(90, { guard: "persona_name", expected: "emily", observed: "benjamin", eaccount: "emily.carter@salescanyonteam.example" });
  for (const decision of ["pass", "pass", "unknown", "no_signoff"]) await guard(10, { decision });
  await guard(10, { decision: "pass", guard: "persona_name" });
  await guard(8 * DAY, { decision: "pass" });
}

describe("actions", () => {
  it("DRILL-INT-007: only would-have-acted decisions, by type and window, newest first", async () => {
    await seedWindow();
    const all = await body("/api/mailboxes/actions");
    expect((all.rows as Body[]).map((r) => r.type)).toEqual(["right_mailbox", "bench", "persona_name", "right_mailbox", "bench"]);
    expect((all.rows as Body[]).every((r) => ["would_bench", "would_block", "blocked"].includes(r.decision))).toBe(true);
    const ats = (all.rows as Body[]).map((r) => r.at);
    expect(ats).toEqual([...ats].sort().reverse());
    expect((await body("/api/mailboxes/actions?type=bench")).rows.map((r: Body) => r.type)).toEqual(["bench", "bench"]);
    expect((await body("/api/mailboxes/actions?type=right_mailbox")).rows).toHaveLength(2);
    expect((await body("/api/mailboxes/actions?type=persona_name")).rows).toHaveLength(1);
    expect((await body("/api/mailboxes/actions?days=1")).rows).toHaveLength(3);
    const d30 = await body("/api/mailboxes/actions?days=30");
    expect(d30.rows).toHaveLength(7); // 20 d and 25 d in, 40 d out
    await bench(29 * DAY);
    await bench(31 * DAY);
    expect((await body("/api/mailboxes/actions?days=30&type=bench")).rows).toHaveLength(4);
  }, SLOW);

  it("DRILL-INT-008: junk query values fall back to defaults, never 400/500; lane=westi is exact", async () => {
    await seedWindow();
    const dflt = keys(await body("/api/mailboxes/actions"));
    for (const q of ["type=xyz", "days=5", "days=-1", "limit=100000", "before=abc", "lane=%27%20OR%201%3D1", "before=" + btoa("x|g|1")]) {
      const b = await body(`/api/mailboxes/actions?${q}`);
      expect(keys(b), q).toEqual(dflt);
      expect(b.filters.days, q).toBe(7);
    }
    expect((await body("/api/mailboxes/actions?limit=100000")).filters.limit).toBe(200);
    expect((await body("/api/mailboxes/actions?type=xyz")).filters.type).toBe("all");
    const westi = await body("/api/mailboxes/actions?lane=westi");
    expect((westi.rows as Body[]).map((r) => r.lane)).toEqual(["westi", "westi", "westi"]);
    expect((await body("/api/mailboxes/actions?lane=bry")).rows.map((r: Body) => r.lane)).toEqual(["bry"]);
  }, SLOW);

  it("DRILL-INT-009: counts follow window + lane (not type); passed counted; actions_open matches", async () => {
    await seedWindow();
    const b = await body("/api/mailboxes/actions");
    expect(b.counts).toEqual({ bench: 2, right_mailbox: 2, persona_name: 1, passed: 3 });
    expect(b.counts.bench + b.counts.right_mailbox + b.counts.persona_name).toBe(b.rows.length);
    expect((await body("/api/mailboxes/actions?type=bench")).counts).toEqual(b.counts);
    expect((await body("/api/mailboxes/actions?days=30")).counts).toMatchObject({ bench: 3, right_mailbox: 3, persona_name: 1 });
    expect((await body("/api/mailboxes/actions?lane=bry")).counts).toEqual({ bench: 0, right_mailbox: 1, persona_name: 0, passed: 0 });
    expect((await body("/api/mailboxes")).actions_open).toBe(5);
  }, SLOW);
});

describe("actions paging and rows", () => {
  it("DRILL-INT-010: 120 interleaved decisions, shared seconds and colliding ids: 50 + 50 + 20, no skip, no repeat", async () => {
    const base = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
    const want: string[] = [];
    for (let i = 0; i < 120; i++) {
      // Three rows share each timestamp, sources alternate: ids 1..60 exist in BOTH tables.
      const at = new Date(base - Math.floor(i / 3) * 60_000).toISOString();
      const id = i % 2 === 0
        ? await seedEvent(h.env, { kind: "would_bench", severity: "info", shadow: 1, at, lane: "westi", email: `m${i}@x.test` })
        : await seedGuard(h.env, { created_at: at });
      want.push(`${i % 2 === 0 ? "e" : "g"}:${id}`);
    }
    const got: string[] = [];
    const sizes: number[] = [];
    let before: string | null = null;
    do {
      const b: Body = await body(`/api/mailboxes/actions?days=30&limit=50${before ? `&before=${encodeURIComponent(before)}` : ""}`);
      sizes.push(b.rows.length);
      got.push(...keys(b));
      before = b.next_before;
    } while (before);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(got).size).toBe(120);
    expect([...got].sort()).toEqual([...want].sort());
    // Time order across pages, ties: guard before bench, then id descending.
    const all = keys(await body("/api/mailboxes/actions?days=30&limit=200"));
    expect(got).toEqual(all);
  }, SLOW);

  it("DRILL-INT-011: rows carry what the tab shows; modes from MH_GUARD_MODE, bench always shadow", async () => {
    await bench(5, { detail: "Red on 2 sweeps (HP 30) · 2 spam reports" });
    await guard(10, { expected: "mark.sutton@brytservices.example", sent_reply_id: await seedSentReply(h.env, 1) });
    await guard(15, { guard: "persona_name", expected: "emily", observed: "benjamin", eaccount: "emily.carter@salescanyonteam.example", lane: "saleout" });
    const b = await body("/api/mailboxes/actions");
    const [bn, rm, pn] = b.rows as Body[];
    expect(bn).toMatchObject({
      source: "bench", type: "bench", decision: "would_bench", decision_label: "Would bench", lane: "westi",
      workspace: "westpeak", eaccount: "landon.rhodes@westpeakorder.example", domain: "westpeakorder.example", deal_id: null,
      reason: "Red on 2 sweeps (HP 30) · 2 spam reports", sent: null, what_happened: "Not paused (shadow)",
    });
    expect(rm).toMatchObject({
      source: "guard", type: "right_mailbox", decision: "would_block", decision_label: "Would block", agent: "westi",
      lane: "westi", deal_id: 88123, eaccount: "igor.v@westpeak.example", expected: "mark.sutton@brytservices.example",
      reason: "Expected mark.sutton@brytservices.example (the lead wrote to it)", sent: true, what_happened: "Sent anyway (shadow)",
    });
    expect(pn).toMatchObject({ type: "persona_name", lane: "saleout", reason: "Signed “Benjamin”, mailbox persona is Emily", expected: null });
    expect(b.modes).toEqual({ guards: "shadow", bench: "shadow" });
    for (const [mode, want] of [["active", "active"], ["Active", "shadow"], [" active ", "shadow"]]) {
      (h.env as unknown as Record<string, string>).MH_GUARD_MODE = mode;
      (h.env as unknown as Record<string, string>).MH_BENCH_MODE = "active";
      expect((await body("/api/mailboxes/actions")).modes, mode).toEqual({ guards: want, bench: "shadow" });
    }
  }, SLOW);
});

describe("actions outcome and access", () => {
  it("DRILL-INT-012 (T3): sent reflects the linked sdr_sent_replies row; no link is null, never true", async () => {
    await guard(10, { sent_reply_id: await seedSentReply(h.env, 1) });
    await guard(20, { sent_reply_id: await seedSentReply(h.env, 0) });
    await guard(30, { sent_reply_id: null });
    await guard(40, { sent_reply_id: 99999 });
    const rows = (await body("/api/mailboxes/actions")).rows as Body[];
    expect(rows.map((r) => r.sent)).toEqual([true, false, null, null]);
    expect(rows.map((r) => r.what_happened)).toEqual([
      "Sent anyway (shadow)", "Not sent (refused by another guard)",
      "No send recorded (duplicate or guard error)", "No send recorded (duplicate or guard error)",
    ]);
  }, SLOW);

  it("G6: active-mode decisions read Blocked, shadow ones Would block", async () => {
    await guard(10, { mode: "active", decision: "blocked", sent_reply_id: await seedSentReply(h.env, 0) });
    await guard(20);
    const rows = (await body("/api/mailboxes/actions")).rows as Body[];
    expect(rows.map((r) => [r.decision, r.decision_label])).toEqual([["blocked", "Blocked"], ["would_block", "Would block"]]);
    expect(rows[0]).toMatchObject({ sent: false, what_happened: "Blocked (not sent)" });
    expect((await body("/api/mailboxes/actions")).counts.right_mailbox).toBe(2);
  }, SLOW);

  it("DRILL-INT-013 (actions): admin-only, no-store, D1 only; dropped sdr_mh_guard_events is 503", async () => {
    await seedWindow();
    expect((await get("/api/mailboxes/actions", null)).status).toBe(401);
    const m = await get("/api/mailboxes/actions", member);
    expect(m.status).toBe(403);
    expect(await m.json()).toEqual({ ok: false, error: "admin_required" });
    const ok = await get("/api/mailboxes/actions");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    await h.env.DB.prepare("DROP TABLE sdr_mh_guard_events").run();
    const res = await get("/api/mailboxes/actions");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: false, error: "mailboxes_unavailable" });
  }, SLOW);
});
