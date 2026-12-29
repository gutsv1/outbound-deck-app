// TASK-004-007 -- checkSendSpike / checkSendStall / isAlertBaseline over the
// real tables (sdr_sent_replies 0021+0029, sdr_reply_deadlines 0027+0029) in
// Miniflare D1, Slack stubbed by origin. ALERT-SPIKE-INT-001..003,
// ALERT-STALL-INT-001..002, MH-AL-U-002/003, the October outage replay, A2.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSendSpike, checkSendStall, flushAlerts, isAlertBaseline } from "../mhalerts";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { MH_HOOK, stubSlack } from "./helpers/slackstub";

/** Fresh Miniflare per case (~2 s alone); the replay runs ~120 ticks. */
const SLOW = 30_000;
let h: Harness;
let env: Env;
const T0 = new Date("2026-11-01T12:05:00.000Z");
const ago = (min: number, from = T0) => new Date(from.getTime() - min * 60_000).toISOString();
const later = (min: number, from = T0) => new Date(from.getTime() + min * 60_000);

beforeEach(async () => {
  h = await createHarness();
  env = { ...h.env, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK };
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

interface Send { ws: string; at: string; sent?: 0 | 1; error?: string | null; action?: string }
/** One sdr_sent_replies row per entry, shaped like sendreply.ts writes them:
 *  sent (1, no error), failed (0 + error), refused/draft (0, no error). */
async function sends(list: Send[]): Promise<void> {
  for (const s of list) {
    await h.env.DB.prepare(
      `INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, error, created_at)
       VALUES (1, 'lane', ?, ?, 'igor@westpeak.example', 'sha', ?, ?, ?, ?)`,
    ).bind(s.ws, crypto.randomUUID(), s.action ?? "send", s.sent ?? 0, s.error ?? null, s.at).run();
  }
}
const n = (count: number, mk: (i: number) => Send): Send[] => Array.from({ length: count }, (_, i) => mk(i));
const ok = (ws: string, min: number): Send => ({ ws, at: ago(min), sent: 1 });
const fail = (ws: string, min: number, code = "instantly_404"): Send => ({ ws, at: ago(min), error: `${code}: thread gone` });
const refused = (ws: string, min: number): Send => ({ ws, at: ago(min), action: "block_link" });

async function deadline(ws: string, receivedAt: string, state = "open"): Promise<void> {
  await h.env.DB.prepare(
    `INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(ws, `${crypto.randomUUID()}@lead.com`, crypto.randomUUID(), receivedAt, receivedAt, state, receivedAt).run();
}
async function alerts(): Promise<{ dedupe_key: string; kind: string; payload_json: string }[]> {
  return (await h.env.DB.prepare("SELECT dedupe_key, kind, payload_json FROM sdr_mh_alerts ORDER BY id")
    .all<{ dedupe_key: string; kind: string; payload_json: string }>()).results ?? [];
}

describe("checkSendSpike", () => {
  it("ALERT-SPIKE-INT-001 / MH-AL-U-002: >= 10 attempts AND >= 30 % failed in 60 min (10/3 yes, 10/2 no, 9/9 no, 14/9 yes)", async () => {
    await sends([
      ...n(7, (i) => ok("westpeak", i + 1)), ...n(3, (i) => fail("westpeak", i + 1)),
      ...n(8, (i) => ok("pelicaniq", i + 1)), ...n(2, (i) => fail("pelicaniq", i + 1)),
      ...n(9, (i) => fail("inlume", i + 1)),
      ...n(5, (i) => ok("salescanyon", i + 1)), ...n(7, (i) => fail("salescanyon", i + 1)),
      ...n(2, (i) => fail("salescanyon", i + 20, "instantly_500")),
    ]);
    const res = await checkSendSpike(env, T0);
    const by = Object.fromEntries(res.map((r) => [r.workspace, [r.attempts, r.failed, r.spike, r.queued]]));
    expect(by).toEqual({
      westpeak: [10, 3, true, true], pelicaniq: [10, 2, false, false],
      inlume: [9, 9, false, false], salescanyon: [14, 9, true, true],
    });
    expect((await alerts()).map((a) => a.dedupe_key).sort()).toEqual([
      "spike:salescanyon:2026-11-01T12", "spike:westpeak:2026-11-01T12",
    ]);
    const posts = stubSlack();
    expect((await flushAlerts(env, T0)).outcome).toBe("sent");
    expect(posts[0].text).toContain(
      "• *SPIKE* salescanyon — 9 of 14 sends failed in the last hour (instantly_404 ×7, instantly_500 ×2)");
  }, SLOW);

  it("ALERT-SPIKE-INT-002: only real attempts inside the window count, per workspace (61-min-old failures, refusals)", async () => {
    await sends([
      ...n(8, (i) => ok("westpeak", i + 1)), ...n(2, (i) => fail("westpeak", i + 1)),
      ...n(5, () => fail("westpeak", 61)),
      ...n(7, (i) => ok("pelicaniq", i + 1)), ...n(3, () => fail("pelicaniq", 59)),
      ...n(6, (i) => ok("inlume", i + 1)), ...n(3, (i) => fail("inlume", i + 1)), ...n(12, (i) => refused("inlume", i + 1)),
      ...n(3, (i) => ok("salescanyon", i + 1)), ...n(2, (i) => fail("salescanyon", i + 1)),
      ...n(3, (i) => ok("salescanyon_ws2", i + 1)), ...n(2, (i) => fail("salescanyon_ws2", i + 1)),
    ]);
    const res = await checkSendSpike(env, T0);
    const by = Object.fromEntries(res.map((r) => [r.workspace, [r.attempts, r.failed, r.spike]]));
    expect(by).toEqual({
      westpeak: [10, 2, false],
      pelicaniq: [10, 3, true],
      inlume: [9, 3, false],
      // WS 2 sends are recorded as salescanyon (sendreply.ts): one sender group.
      salescanyon: [10, 4, true],
    });
  }, SLOW);

  it("ALERT-SPIKE-INT-003: queued and flushed in the same tick; at most once per workspace per UTC 2-hour bucket", async () => {
    const posts = stubSlack();
    const at1205 = T0;
    const at1355 = new Date("2026-11-01T13:55:00.000Z");
    const at1400 = new Date("2026-11-01T14:00:00.000Z");
    const results: boolean[] = [];
    for (const now of [at1205, at1355, at1400]) {
      await sends(n(10, (i) => ({ ws: "salescanyon", at: ago(i + 1, now), error: "instantly_404: x" })));
      results.push((await checkSendSpike(env, now))[0].queued);
      await flushAlerts(env, now);
    }
    expect(results).toEqual([true, false, true]);
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([
      "spike:salescanyon:2026-11-01T12", "spike:salescanyon:2026-11-01T14",
    ]);
    expect(posts).toHaveLength(2);
  }, SLOW);
});

describe("checkSendStall", () => {
  it("ALERT-STALL-INT-001: >= 3 warm replies waiting and zero sends for 6 h (5h59m no, exactly 6 h yes, 2 open no)", async () => {
    for (const m of [352, 100, 30]) await deadline("salescanyon", ago(m));
    await sends([ok("salescanyon", 361)]);
    for (const m of [300, 100, 30]) await deadline("westpeak", ago(m));
    await sends([ok("westpeak", 359)]);
    await deadline("pelicaniq", ago(90));
    await deadline("pelicaniq", ago(80));
    await deadline("pelicaniq", ago(70), "skipped");
    await deadline("pelicaniq", ago(60), "answered");
    await deadline("inlume", ago(400), "overdue");
    await deadline("inlume", ago(40));
    await deadline("inlume", ago(20));
    await sends([ok("inlume", 360), fail("inlume", 10), refused("inlume", 5)]);
    const res = await checkSendStall(env, T0);
    const by = Object.fromEntries(res.map((r) => [r.workspace, [r.open, r.stall, r.queued]]));
    expect(by).toEqual({
      salescanyon: [3, true, true], westpeak: [3, false, false], inlume: [3, true, true],
    });
    const posts = stubSlack();
    await flushAlerts(env, T0);
    expect(posts[0].text).toContain(
      "• *STALL* salescanyon — 0 replies sent in 6 h while 3 warm replies are waiting (oldest 5 h 52 min)");
    expect(posts[0].text.split("\n")[0]).toBe(":rotating_light: *Mailbox health — 2 send stalls*");
  }, SLOW);

  it("ALERT-STALL-INT-002 / MH-AL-U-003: once per workspace per UTC day; a successful send clears it", async () => {
    for (const m of [400, 300, 200]) await deadline("salescanyon", ago(m));
    const q = async (now: Date) => (await checkSendStall(env, now)).find((r) => r.workspace === "salescanyon");
    expect(await q(T0)).toMatchObject({ stall: true, queued: true });
    expect(await q(later(60))).toMatchObject({ stall: true, queued: false });
    const day2 = new Date("2026-11-02T00:00:00.000Z");
    expect(await q(day2)).toMatchObject({ stall: true, queued: true });
    await sends([{ ws: "salescanyon", at: "2026-11-02T00:10:00.000Z", sent: 1 }]);
    expect(await q(new Date("2026-11-02T00:20:00.000Z"))).toMatchObject({ stall: false, queued: false });
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([
      "stall:salescanyon:2026-11-01", "stall:salescanyon:2026-11-02",
    ]);
  }, SLOW);

  it("October outage replay (2.5 days, SalesCanyon): exactly 3 alerts, all stalls, one per UTC day, first within 6 h", async () => {
    const posts = stubSlack();
    const start = new Date("2026-10-14T09:00:00.000Z");
    const end = new Date("2026-10-16T21:00:00.000Z");
    await sends([{ ws: "salescanyon", at: start.toISOString(), sent: 1 },
      ...n(4, (i) => ({ ws: "salescanyon", at: later(10 + i * 10, start).toISOString(), error: "instantly_404: gone" }))]);
    let firstAlertAt: Date | null = null;
    for (let t = later(30, start); t <= end; t = later(30, t)) {
      if ((t.getTime() - start.getTime()) % (2 * 3_600_000) === 30 * 60_000) await deadline("salescanyon", t.toISOString());
      await checkSendSpike(env, t);
      const st = await checkSendStall(env, t);
      if (!firstAlertAt && st.some((s) => s.queued)) firstAlertAt = t;
      await flushAlerts(env, t);
    }
    const rows = await alerts();
    expect(rows.map((r) => [r.kind, r.dedupe_key])).toEqual([
      ["send_stall", "stall:salescanyon:2026-10-14"],
      ["send_stall", "stall:salescanyon:2026-10-15"],
      ["send_stall", "stall:salescanyon:2026-10-16"],
    ]);
    expect(posts).toHaveLength(3);
    expect(firstAlertAt?.toISOString()).toBe("2026-10-14T15:00:00.000Z");
  }, 120_000);
});

describe("isAlertBaseline (A2)", () => {
  it("the first scored sweep is the baseline; running/abandoned sweeps never end it; D1 failure = baseline", async () => {
    const add = async (status: string, finished: string | null) =>
      (await h.env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, finished_at, status) VALUES (?, ?, ?)")
        .bind(T0.toISOString(), finished, status).run()).meta.last_row_id as number;
    const s1 = await add("abandoned", null);
    const s2 = await add("running", null);
    expect(await isAlertBaseline(env, s2)).toBe(true);
    await h.env.DB.prepare("UPDATE sdr_mh_sweeps SET status = 'partial', finished_at = ? WHERE id = ?")
      .bind(T0.toISOString(), s2).run();
    const s3 = await add("running", null);
    expect(await isAlertBaseline(env, s1)).toBe(true);
    expect(await isAlertBaseline(env, s2)).toBe(true);
    expect(await isAlertBaseline(env, s3)).toBe(false);
    const broken = { ...env, DB: { prepare: () => { throw new Error("no such table"); } } } as unknown as Env;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await isAlertBaseline(broken, 99)).toBe(true);
  }, SLOW);
});
