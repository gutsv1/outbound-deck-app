// TASK-004-008 -- sweep lifecycle & cursor (SWEEP-LC-001..007, MH-SW-U-001/
// 002/008/009). runMailboxHealthSweep() against Miniflare D1 (all migrations)
// with Instantly stubbed by helpers/instantlystub (GET only). Every case
// ends with nonGetCalls(calls) empty (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import {
  KEYED, SLOW, T0, accountPages, analyticsReqs, at, callsFor, fleet, mailboxes, mhEnv, seedSweep, stubFleet, sweepCalls, sweeps,
} from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let calls: IxCall[] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h);
  calls = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const small = () => fleet(Object.fromEntries(KEYED.map((ws) => [ws, 3])));
/** Every starting_after value requested at most once per workspace. */
function noRepeatedPages(cs: IxCall[]): void {
  const seen = accountPages(cs).map((c) => `${c.ws}|${c.query.starting_after ?? ""}`);
  expect(new Set(seen).size).toBe(seen.length);
  const emails = analyticsReqs(cs).flatMap((c) => c.query.emails.split(",").map((e) => `${c.ws}|${e}`));
  expect(new Set(emails).size).toBe(emails.length);
}

describe("sweep lifecycle", () => {
  it("SWEEP-LC-001 / MH-SW-U-001: the first tick starts a sweep; a tick 5 min later does not start a second", async () => {
    calls = stubFleet(small());
    const r1 = await runMailboxHealthSweep(env, T0);
    expect(r1).toMatchObject({ outcome: "finished", status: "complete" });
    const r2 = await runMailboxHealthSweep(env, at(5));
    expect(r2.outcome).toBe("idle");
    expect(await sweeps(env)).toHaveLength(1);
    expect(sweepCalls(calls)).toHaveLength(r1.calls);
  }, SLOW);

  it("SWEEP-LC-002 / MH-SW-U-002: 15-minute start boundary -- 14:59 after the last start no start, 15:00 starts", async () => {
    calls = stubFleet(small());
    await runMailboxHealthSweep(env, T0);
    const before = sweepCalls(calls).length;
    expect((await runMailboxHealthSweep(env, new Date(at(15).getTime() - 1000))).outcome).toBe("idle");
    expect(sweepCalls(calls)).toHaveLength(before);
    const r = await runMailboxHealthSweep(env, at(15));
    expect(r.outcome).toBe("finished");
    const s = await sweeps(env);
    expect(s.map((x) => x.started_at)).toEqual([T0.toISOString(), at(15).toISOString()]);
  }, SLOW);

  it("SWEEP-LC-003 / MH-SW-U-008: a running sweep < 30 min old is continued, never duplicated -- also under concurrent ticks", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    const [a, b] = await Promise.all([runMailboxHealthSweep(env, T0), runMailboxHealthSweep(env, T0)]);
    expect([a.outcome, b.outcome].sort()).toEqual(["idle", "progress"]);
    const [c, d] = await Promise.all([runMailboxHealthSweep(env, at(1)), runMailboxHealthSweep(env, at(1))]);
    expect([c.outcome, d.outcome].sort()).toEqual(["busy", "progress"]);
    expect(c.calls + d.calls).toBe(25);
    // TASK-004-009: 3,500 mailboxes = 35 scoring pages, so scoring spills into one more tick (0 calls).
    expect((await runMailboxHealthSweep(env, at(2))).outcome).toBe("progress");
    expect((await runMailboxHealthSweep(env, at(3))).outcome).toBe("finished");
    const s = await sweeps(env);
    expect(s.map((x) => x.status)).toEqual(["complete"]);
    noRepeatedPages(calls);
  }, SLOW);

  it("SWEEP-LC-004 / MH-SW-U-009: a running sweep aged 29:59 continues; at 30:00 it is abandoned and a new one starts", async () => {
    calls = stubFleet(small());
    const { initialCursor } = await import("../mhsweep");
    const old = at(-30);
    const id = await seedSweep(env, new Date(old.getTime() + 1000), "running", JSON.stringify(initialCursor(env, old)));
    const r = await runMailboxHealthSweep(env, T0);
    expect(r).toMatchObject({ sweep_id: id, outcome: "finished" });
    expect((await sweeps(env)).map((x) => x.status)).toEqual(["complete"]);

    const id2 = await seedSweep(env, at(30), "running", JSON.stringify(initialCursor(env, at(30))));
    const r2 = await runMailboxHealthSweep(env, at(60));
    const s = await sweeps(env);
    expect(s.find((x) => x.id === id2)).toMatchObject({ status: "abandoned", finished_at: at(60).toISOString() });
    expect(s.find((x) => x.id === id2)?.notes).toMatch(/abandoned/);
    expect(r2.sweep_id).not.toBe(id2);
    expect(s.filter((x) => x.status === "running" || x.started_at === at(60).toISOString())).toHaveLength(1);
  }, SLOW);

  it("SWEEP-LC-005 (unit): a tick killed mid-sweep holds the lease until it expires; then the sweep resumes from cursor_json with no re-reads", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    expect((await runMailboxHealthSweep(env, T0)).outcome).toBe("progress");
    // The isolate dies mid-tick at +1 (deploy): its lease is left behind.
    await env.DB.prepare("UPDATE sdr_mh_sweeps SET cursor_json = json_set(cursor_json, '$.lease_by', 'dead', '$.lease_until', ?)")
      .bind(at(6).toISOString()).run();
    const n = sweepCalls(calls).length;
    expect((await runMailboxHealthSweep(env, at(2))).outcome).toBe("busy");
    expect(sweepCalls(calls)).toHaveLength(n);
    expect((await runMailboxHealthSweep(env, at(6))).outcome).toBe("progress");
    // TASK-004-009: 3,500 mailboxes = 35 scoring pages, so scoring spills into one more tick (0 calls).
    expect((await runMailboxHealthSweep(env, at(7))).outcome).toBe("progress");
    expect((await runMailboxHealthSweep(env, at(8))).outcome).toBe("finished");
    noRepeatedPages(calls);
    expect(accountPages(calls)).toHaveLength(35);
    const mb = await mailboxes(env);
    expect(mb).toHaveLength(3500);
    expect(mb.every((m) => m.sent_7d === 20 && m.bounced_7d === 2)).toBe(true);
  }, SLOW);

  it("SWEEP-LC-006: cursor_json walks accounts -> analytics -> done per workspace", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    const ws = async () => (await sweeps(env))[0].cursor.workspaces;
    await runMailboxHealthSweep(env, T0);
    expect((await ws()).westpeak).toMatchObject({ phase: "accounts", state: "ok", pages: 25, accounts: 2500, starting_after: "m2500@westpeak-d0.test", calls: 25 });
    expect((await ws()).salescanyon).toMatchObject({ phase: "stopped", state: "unconfigured", lane: "saleout" });
    // inlume / bryt are not workspaces: never in the cursor
    expect(Object.keys(await ws()).sort()).toEqual(["pelicaniq", "salescanyon", "westpeak"]);
    await runMailboxHealthSweep(env, at(1));
    expect((await ws()).westpeak).toMatchObject({ phase: "analytics", pages: 35, accounts: 3500, starting_after: null, analytics_after: "m3000@westpeak-d2.test", batch: 200 });
    // QA fix batch 3: addresses read in analytics, for the per-workspace bar.
    const mid = (await ws()).westpeak as unknown as { calls: number; pages: number; analytics_read: number };
    expect(mid.analytics_read).toBe((mid.calls - mid.pages) * 200);
    expect(mid.analytics_read).toBeGreaterThan(0);
    expect(mid.analytics_read).toBeLessThan(3500);
    await runMailboxHealthSweep(env, at(2));
    expect((await ws()).westpeak).toMatchObject({ phase: "done", state: "ok", calls: 53, error: null, analytics_read: 3500 });
  }, SLOW);

  it.each([1, 2])("SWEEP-LC-005b: when D1 refuses %i write(s), the tick gives its lease back and the next minute continues", async (refusals) => {
    env = mhEnv(h, ["westpeak"]);
    stubFleet(fleet({ westpeak: 700 }));
    let left = 0;
    const fail = () => { if (left > 0) { left--; throw new Error("D1_ERROR: database is locked: SQLITE_BUSY"); } };
    const real = env.DB;
    const flaky = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          if (sql.includes("json_set(cursor_json, '$.lease_by', NULL")) fail();
          return real.prepare(sql);
        },
        batch: async (st: D1PreparedStatement[]) => { left = left || refusals; fail(); return real.batch(st); },
      } as unknown as D1Database,
    };
    expect((await runMailboxHealthSweep(flaky, at(0))).outcome).toBe("error");
    const s = (await sweeps(env))[0];
    expect(s.status).toBe("running");
    expect(s.cursor.lease_by).toBeNull();
    expect(["progress", "finished"]).toContain((await runMailboxHealthSweep(env, at(1))).outcome);
  }, 60_000);

  it("SWEEP-LC-007: the finishing tick marks the sweep complete with finished_at, the calls total, and no lease", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    const per = [] as number[];
    // TASK-004-009: 3,500 mailboxes = 35 scoring pages, so scoring spills into one more tick (0 calls).
    for (const m of [0, 1, 2, 3]) per.push((await runMailboxHealthSweep(env, at(m))).calls);
    expect(per).toEqual([25, 25, 3, 0]);
    const [s] = await sweeps(env);
    expect(s).toMatchObject({ status: "complete", finished_at: at(3).toISOString(), calls: 53 });
    expect(s.cursor.lease_by).toBeNull();
    expect(sweepCalls(calls)).toHaveLength(53);
    expect(callsFor(calls, "westpeak")).toHaveLength(53);
  }, SLOW);
});
