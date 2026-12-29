// F112 (fix round 7b, TASK-005-112 R1): a tick in flight when the mode is
// switched to shadow kept creating every row it had already read as due --
// the mode was read once per tick. verifyRow now re-reads it in the same
// statement as the pre-POST ownership check, so no POST starts after the
// switch commits. Also the switch history (sdr_settings_log, 0019) and
// GET /api/audit's mode.history.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These tests are written on a 30-minute grace timeline; the production
// value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { handleAuditList, handleAuditMode, runIntentAudit, verifyAndAct } from "../audit";
import { utcDay } from "../acnotes";
import type { SdrUser } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { envelope, rawDeal, stubPipedrive } from "./helpers/acstub";
import { countingD1 } from "./helpers/d1count";

const SLOW = 30_000;
const DEALS = [801362, 801375, 801376, 801377, 801388];
const ADMIN = { id: 1, email: "qa-admin@westpeak.example", role: "admin", client_id: null } as unknown as SdrUser;
let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

/** Five due PHONE_REQUEST rows on five deals, notes 40 min before t0. */
async function seed(t0: Date, mode = "active"): Promise<void> {
  const iso = (ms: number) => new Date(t0.getTime() + ms).toISOString();
  await h.env.DB.prepare("UPDATE sdr_settings SET value = ? WHERE key = 'intent_audit.mode'").bind(mode).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES ('ac_notes', ?, 0, 'caught_up', ?)",
  ).bind(utcDay(t0), utcDay(t0)).run();
  for (const [i, deal] of DEALS.entries()) {
    await h.env.DB.prepare(
      "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, check_after, verbatim) " +
        "VALUES (?, 'PHONE_REQUEST', ?, 583001, 'westi', ?, ?, ?, 'call me 555 123 4567')",
    ).bind(deal, i + 1, iso(-40 * 60_000), iso(-39 * 60_000), iso((-10 + i) * 60_000 - 60_000)).run();
  }
}

const switchTo = (mode: string, now: Date) =>
  handleAuditMode(h.env, ADMIN, new Request("https://outbound-deck.test/api/audit/mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }),
  }), now);

const rows = async () =>
  (await h.env.DB.prepare("SELECT deal_id, action, created_activity_id FROM sdr_intent_audit ORDER BY deal_id").all<Record<string, unknown>>()).results ?? [];

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
}

describe("F112: a switch to shadow stops an in-flight tick", () => {
  it("F112: switch to shadow while the tick's first POST is slow => 0 POSTs start after the switch commits; the rest settle would_create", async () => {
    const t0 = new Date();
    await seed(t0);
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    let committed = false;
    const posts: { deal: number; afterSwitch: boolean }[] = [];
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      createActivity: (async (body: Record<string, unknown>) => {
        posts.push({ deal: Number(body.deal_id), afterSwitch: committed });
        if (posts.length === 1) await slow; // the slow Pipedrive of TASK-005-112 C1
        return envelope({ id: 7000000 + posts.length });
      }) as never,
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const tick = runIntentAudit(h.env, t0);
    await until(() => posts.length === 1); // parked inside POST #1
    const res = await switchTo("shadow", new Date(t0.getTime() + 2_000));
    expect(res.status).toBe(200);
    committed = true;
    release();
    const out = await tick;

    expect(posts.filter((p) => p.afterSwitch)).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(out.verify).toMatchObject({ checked: 5, created: 1, would_create: 4, failed: 0, retried: 0 });
    expect(await rows()).toEqual([
      { deal_id: DEALS[0], action: "created", created_activity_id: 7000001 },
      ...DEALS.slice(1).map((d) => ({ deal_id: d, action: "would_create", created_activity_id: null })),
    ]);
    // The next tick, in shadow, creates nothing either.
    const t1 = new Date(t0.getTime() + 10 * 60_000);
    await h.seedQuota(3_000_000, 4_130_000, t1.toISOString());
    await runIntentAudit(h.env, t1);
    expect(posts).toHaveLength(1);
  }, SLOW);

  it("F112: a mode row that is unreadable or unknown mid-tick reads shadow (never active)", async () => {
    const t0 = new Date();
    await seed(t0);
    let posts = 0;
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: (async () => {
        // Between the tick's mode read and the first POST: an unknown value.
        await h.env.DB.prepare("UPDATE sdr_settings SET value = 'ACTIVE' WHERE key = 'intent_audit.mode'").run();
        return envelope([]);
      }) as never,
      createActivity: () => { posts += 1; return envelope({ id: 7100000 + posts }); },
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const out = await runIntentAudit(h.env, t0);
    expect(out.mode).toBe("active");
    expect(posts).toBe(0);
    expect(out.verify).toMatchObject({ created: 0, would_create: 5 });
  }, SLOW);
});

describe("F112: mode switch history (sdr_settings_log)", () => {
  it("F112: every real switch is logged who/when/from/to; a same-value PUT logs nothing; GET /api/audit lists them newest first", async () => {
    const t = (min: number) => new Date(Date.UTC(2026, 9, 7, 2, min));
    expect((await switchTo("active", t(10))).status).toBe(200);
    expect((await switchTo("active", t(11))).status).toBe(200); // no-op
    expect((await switchTo("shadow", t(13))).status).toBe(200);
    const list = await handleAuditList(h.env, ADMIN, new URL("https://outbound-deck.test/api/audit"), t(14));
    const body = (await list.json()) as { mode: Record<string, unknown> };
    expect(body.mode).toEqual({
      value: "shadow", updated_by: ADMIN.email, updated_at: t(13).toISOString(),
      history: [
        { from: "active", to: "shadow", by: ADMIN.email, at: t(13).toISOString() },
        { from: "shadow", to: "active", by: ADMIN.email, at: t(10).toISOString() },
      ],
    });
  }, SLOW);

  it("F112: a missing history table never blocks the switch (the mode is the safety-critical write)", async () => {
    await h.env.DB.prepare("DROP TABLE sdr_settings_log").run();
    await h.env.DB.prepare("UPDATE sdr_settings SET value = 'active' WHERE key = 'intent_audit.mode'").run();
    const res = await switchTo("shadow", new Date());
    expect(res.status).toBe(200);
    expect(((await res.json()) as { mode: { value: string } }).mode.value).toBe("shadow");
    const list = await handleAuditList(h.env, ADMIN, new URL("https://outbound-deck.test/api/audit"));
    expect(list.status).toBe(200);
    expect(((await list.json()) as { mode: { history: unknown[] } }).mode.history).toEqual([]);
  }, SLOW);
});

// F123 (fix round 7d, TASK-005-238 N1): the mirror of F112. A SHADOW tick in
// flight when the admin switches to active settled its remaining rows as
// would_create AFTER the switch's reopen had run, so nothing ever reopened
// them. The shadow settle now re-reads the mode in the same statement and
// hands the row back pending, due now, when it reads 'active'.
describe("F123: a switch to active during a shadow tick strands nothing", () => {
  it("F123: switch to active while the shadow tick checks row 2 => every row is created exactly once by the next active tick", async () => {
    const t0 = new Date();
    await seed(t0, "shadow");
    let reopened: number | null = null;
    const posts: number[] = [];
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: (async (id: number) => {
        if (id === DEALS[1] && reopened === null) {
          const res = await switchTo("active", new Date(t0.getTime() + 2_000));
          reopened = ((await res.json()) as { backfill: { rows_reopened: number } }).backfill.rows_reopened;
        }
        return envelope([]);
      }) as never,
      createActivity: ((body: Record<string, unknown>) => {
        posts.push(Number(body.deal_id));
        return envelope({ id: 7200000 + posts.length });
      }) as never,
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const out = await runIntentAudit(h.env, t0);

    expect(out.mode).toBe("shadow");
    expect(reopened).toBe(1); // row 1 had settled would_create before the switch
    expect(posts).toEqual([]);
    expect(out.verify).toMatchObject({ checked: 5, would_create: 1, released: 4, created: 0, failed: 0, retried: 0 });
    expect((await rows()).map((r) => r.action)).toEqual(["pending", "pending", "pending", "pending", "pending"]);

    const t1 = new Date(t0.getTime() + 10 * 60_000);
    await h.seedQuota(3_000_000, 4_130_000, t1.toISOString());
    const next = await runIntentAudit(h.env, t1);
    expect(next.verify).toMatchObject({ mode: "active", checked: 5, created: 5 });
    expect([...posts].sort()).toEqual(DEALS);
    expect((await rows()).map((r) => r.action)).toEqual(DEALS.map(() => "created"));
    // And no later tick adds a second task.
    const t2 = new Date(t0.getTime() + 20 * 60_000);
    await h.seedQuota(3_000_000, 4_130_000, t2.toISOString());
    await runIntentAudit(h.env, t2);
    expect(posts).toHaveLength(5);
  }, SLOW);

  it("F123: only the literal 'active' releases; an unknown mode value mid shadow tick still settles would_create", async () => {
    const t0 = new Date();
    await seed(t0, "shadow");
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: (async () => {
        await h.env.DB.prepare("UPDATE sdr_settings SET value = 'ACTIVE' WHERE key = 'intent_audit.mode'").run();
        return envelope([]);
      }) as never,
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const out = await runIntentAudit(h.env, t0);
    expect(out.verify).toMatchObject({ checked: 5, would_create: 5, released: 0 });
    expect((await rows()).map((r) => r.action)).toEqual(DEALS.map(() => "would_create"));
  }, SLOW);

  it("F123: the mode re-check rides on the shadow settle -- a shadow batch costs exactly what it did before (CR-8)", async () => {
    const t0 = new Date();
    await seed(t0, "shadow");
    stubPipedrive({ deal: (id) => rawDeal(id, 12), activities: () => envelope([]) });
    const c = countingD1(h.env.DB);
    h.env.DB = c.db;
    const v = await verifyAndAct(h.env, t0, "shadow");
    expect(v).toMatchObject({ checked: 5, would_create: 5 });
    // DUE read + per row: claim, activities' quota record, deal GET's quota
    // record, deal status write-back, settle -- 26, the same as before F123
    // (measured on e9b16b1): the mode is read inside the settle itself.
    expect(c.count).toBe(1 + DEALS.length * 5);
  }, SLOW);
});
