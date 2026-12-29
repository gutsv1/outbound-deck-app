// TASK-004-008 -- 25-call slicing, analytics batching and the 3,000/day
// workspace budget (SWEEP-SL-001/002/004/005/006, SWEEP-BUD-001..004,
// MH-SW-U-004/005/010/014). Miniflare D1 + helpers/instantlystub (GET only);
// every case ends with nonGetCalls(calls) empty (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMailboxDomains } from "../mailboxes";
import { newTick, runMailboxHealthSweep, spendCall } from "../mhsweep";
import type { SdrUser } from "../types";
import type { Env } from "../types";
import { countingD1 } from "./helpers/d1count";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import {
  KEYED, SLOW, T0, analyticsReqs, at, callsFor, dayCalls, events, fleet, mailboxes, mhEnv, setDayCalls, stubFleet, sweepCalls, sweeps,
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

async function untilFinished(e: Env, from = 0, max = 12): Promise<number[]> {
  const per: number[] = [];
  for (let m = from; m < from + max; m++) {
    const r = await runMailboxHealthSweep(e, at(m));
    per.push(r.calls);
    if (r.outcome === "finished") return per;
  }
  throw new Error(`sweep not finished in ${max} ticks: ${per.join(",")}`);
}

describe("25-call slicing", () => {
  it("SWEEP-SL-001 / MH-SW-U-004: a 3,500-mailbox workspace completes in 3 ticks, never more than 25 calls per tick", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    const per = await untilFinished(env);
    // TASK-004-009: 3,500 mailboxes = 35 scoring pages, so scoring spills into one more tick (0 calls).
    expect(per).toEqual([25, 25, 3, 0]);
    expect(Math.max(...per)).toBeLessThanOrEqual(25);
    expect(await mailboxes(env)).toHaveLength(3500);
  }, SLOW);

  it("SWEEP-SL-002: the 25-call cap is shared by all workspaces in a tick (round-robin: 3 workspaces, 9/8/8)", async () => {
    calls = stubFleet(fleet(Object.fromEntries(KEYED.map((ws) => [ws, 1000]))));
    const r = await runMailboxHealthSweep(env, T0);
    expect(r.calls).toBe(25);
    expect(sweepCalls(calls)).toHaveLength(25);
    expect(KEYED.map((ws) => callsFor(calls, ws).length).sort()).toEqual([8, 8, 9]);
    const per = await untilFinished(env, 1);
    expect(Math.max(...per)).toBeLessThanOrEqual(25);
    // 10 pages each; analytics batches also respect the URL cap.
    expect(sweepCalls(calls).filter((c) => c.path === "/api/v2/accounts")).toHaveLength(10 * KEYED.length);
    expect(analyticsReqs(calls).every((c) => c.query.emails.split(",").length <= 200)).toBe(true);
    const mb = await mailboxes(env);
    expect(mb).toHaveLength(1000 * KEYED.length);
    expect(mb.every((m) => m.sent_7d === 20)).toBe(true);
  }, SLOW);

  it("SWEEP-SL-004: analytics batches <= 200 addresses over the 7 UTC days ending the sweep's start day", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 450 }));
    await untilFinished(env);
    const reqs = analyticsReqs(calls);
    expect(reqs.map((c) => c.query.emails.split(",").length)).toEqual([200, 200, 50]);
    for (const c of reqs) expect([c.query.start_date, c.query.end_date]).toEqual(["2026-10-26", "2026-11-01"]);
    const mb = await mailboxes(env);
    expect(mb.every((m) => m.sent_7d === 20 && m.bounced_7d === 2)).toBe(true);
  }, SLOW);

  it("SWEEP-SL-005 / MH-SW-U-014: a 414 on a long emails= URL halves the batch (stored in the cursor) and the sweep still completes", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 450 }), { maxUrlLength: 3000 });
    await untilFinished(env);
    const sizes = analyticsReqs(calls).map((c) => c.query.emails.split(",").length);
    expect(sizes).toEqual([200, 100, 100, 100, 100, 50]);
    const [s] = await sweeps(env);
    expect(s.status).toBe("complete");
    expect(s.cursor.workspaces.westpeak).toMatchObject({ phase: "done", state: "ok", batch: 100 });
    expect((await mailboxes(env)).every((m) => m.sent_7d === 20)).toBe(true);
  }, SLOW);

  it("SWEEP-SL-005b: a 400 on a multi-address batch halves too; a 400 on a single address stops the workspace", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3 }), {
      faults: (c) => (c.path.endsWith("/daily") ? new Response("{}", { status: 400 }) : undefined),
    });
    await untilFinished(env);
    expect(analyticsReqs(calls).map((c) => c.query.emails.split(",").length)).toEqual([3, 1]);
    const [s] = await sweeps(env);
    expect(s.status).toBe("partial");
    expect(s.cursor.workspaces.westpeak).toMatchObject({ phase: "stopped", state: "upstream_error", error: "http_400" });
  }, SLOW);

  it("SWEEP-SL-006 / MH-SW-U-010: D1 statements per tick stay <= 150 (counted), on clean and on all-fault ticks", async () => {
    const counter = countingD1(h.env.DB);
    env = { ...mhEnv(h), DB: counter.db } as Env;
    calls = stubFleet(fleet(Object.fromEntries(KEYED.map((ws) => [ws, 1000]))));
    for (let m = 0; m < 6; m++) {
      counter.reset();
      const r = await runMailboxHealthSweep(env, at(m));
      expect(counter.count).toBeLessThanOrEqual(150);
      expect(r.statements).toBe(counter.count);
      if (r.outcome === "finished") break;
    }
    expect(nonGetCalls(calls)).toEqual([]);
    vi.unstubAllGlobals();
    calls = stubFleet(fleet({}), { faults: () => new Response("{}", { status: 403 }) });
    counter.reset();
    const r = await runMailboxHealthSweep(env, at(30));
    expect(r.outcome).toBe("finished");
    expect(counter.count).toBeLessThanOrEqual(150);
  }, SLOW);
});

describe("daily budget 3,000 per workspace", () => {
  const mixed = () => fleet({ westpeak: 500, salescanyon: 10, pelicaniq: 10, salescanyon_ws2: 10 });

  it("SWEEP-BUD-001 / MH-SW-U-005: reaching 3,000 stops that workspace for the UTC day with ONE budget_exhausted event", async () => {
    calls = stubFleet(mixed());
    await setDayCalls(env, "westpeak", 2998);
    await untilFinished(env);
    expect(callsFor(calls, "westpeak")).toHaveLength(2);
    expect(await dayCalls(env, "westpeak")).toBe(3000);
    const s1 = (await sweeps(env))[0];
    expect(s1.status).toBe("partial");
    expect(s1.cursor.workspaces.westpeak).toMatchObject({ phase: "stopped", state: "budget_exhausted" });
    await untilFinished(env, 15);
    expect(callsFor(calls, "westpeak")).toHaveLength(2);
    const ev = (await events(env)).filter((e) => e.kind === "budget_exhausted");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ severity: "info", workspace: "westpeak", lane: "westi", sweep_id: s1.id });
    expect(String(ev[0].detail)).toContain("3,000");
  }, SLOW);

  it("SWEEP-BUD-002: claim-before-call -- 20 concurrent claims at 2,990 grant exactly 10; the counter never passes 3,000", async () => {
    await setDayCalls(env, "salescanyon", 2990);
    const res = await Promise.all(Array.from({ length: 20 }, () => spendCall(newTick(env, T0), "salescanyon")));
    expect(res.filter((r) => r === "ok")).toHaveLength(10);
    expect(res.filter((r) => r === "budget")).toHaveLength(10);
    expect(await dayCalls(env, "salescanyon")).toBe(3000);
    const spent = { ...newTick(env, T0), callsLeft: 0 };
    expect(await spendCall(spent, "westpeak")).toBe("tick");
    expect(spent.stmts).toBe(0);
  }, SLOW);

  it("SWEEP-BUD-003: the budget resets at 00:00 UTC", async () => {
    calls = stubFleet(mixed());
    await setDayCalls(env, "westpeak", 3000);
    const late = new Date("2026-11-01T23:50:00.000Z");
    expect((await runMailboxHealthSweep(env, late)).outcome).toBe("finished");
    expect(callsFor(calls, "westpeak").length).toBe(0);
    const next = new Date("2026-11-02T00:05:00.000Z");
    expect((await runMailboxHealthSweep(env, next)).outcome).toBe("finished");
    expect(callsFor(calls, "westpeak")).toHaveLength(8);
    expect(await dayCalls(env, "westpeak", "2026-11-02")).toBe(8);
    expect((await sweeps(env)).map((s) => s.status)).toEqual(["partial", "complete"]);
  }, SLOW);

  it("SWEEP-BUD-004: the budget is per workspace -- pelicaniq exhausted, the others complete, the sweep is partial", async () => {
    calls = stubFleet(mixed());
    await setDayCalls(env, "pelicaniq", 3000);
    await untilFinished(env);
    expect(callsFor(calls, "pelicaniq")).toHaveLength(0);
    expect(await mailboxes(env, "pelicaniq")).toHaveLength(0);
    for (const ws of ["westpeak", "salescanyon"]) {
      expect((await mailboxes(env, ws)).length).toBeGreaterThan(0);
    }
    const [s] = await sweeps(env);
    expect(s.status).toBe("partial");
    expect(Object.entries(s.cursor.workspaces).map(([w, c]) => `${w}:${c.state}`)).toEqual([
      "westpeak:ok", "salescanyon:ok", "pelicaniq:budget_exhausted",
    ]);
    // ws2 has accounts in the stub but is not an MH workspace: never read.
    expect(callsFor(calls, "salescanyon_ws2")).toHaveLength(0);
    expect(await mailboxes(env, "salescanyon_ws2")).toHaveLength(0);
    expect(await dayCalls(env, "salescanyon_ws2")).toBeNull();
    expect((await events(env)).map((e) => `${e.kind}:${e.workspace}`)).toEqual(["budget_exhausted:pelicaniq"]);
  }, SLOW);

  it("SWEEP-BUD-004 (QA hardening): an exhausted workspace keeps its last values and the routes show it stale", async () => {
    calls = stubFleet(mixed());
    await untilFinished(env);
    const cols = "email, score, level, last_seen_at, last_scored_sweep_id, snapshot_json";
    const before = (await env.DB.prepare(`SELECT ${cols} FROM sdr_mh_mailboxes WHERE workspace = 'pelicaniq' ORDER BY email`).all()).results;
    expect(before).toHaveLength(10);
    await setDayCalls(env, "pelicaniq", 3000);
    const per = await untilFinished(env, 60);
    const end = 60 + per.length;
    expect((await sweeps(env)).map((s) => s.status)).toEqual(["complete", "partial"]);
    const after = (await env.DB.prepare(`SELECT ${cols} FROM sdr_mh_mailboxes WHERE workspace = 'pelicaniq' ORDER BY email`).all()).results;
    expect(after).toEqual(before);
    const admin = { id: 1, email: "a@x.test", name: null, role: "admin", client_id: null, status: "active" } as unknown as SdrUser;
    const res = await handleMailboxDomains(env, admin, new URL("https://outbound-deck.test/api/mailboxes/domains?limit=100"), at(end));
    const cards = ((await res.json()) as { domains: { domain: string; workspace: string; stale: boolean }[] }).domains;
    const pq = cards.filter((c) => c.workspace === "pelicaniq");
    expect(pq.length).toBe(3);
    expect(pq.every((c) => c.stale)).toBe(true);
    expect(cards.filter((c) => c.workspace === "westpeak").every((c) => !c.stale)).toBe(true);
  }, SLOW);
});
