// TASK-004-008 -- the sweep inside the REAL scheduled() (SWEEP-CRON-001/002,
// SWEEP-ERR-006, SWEEP-RO-003, SWEEP-LC-005 integration, SWEEP-SL-007,
// MH-SW-U-013). h.tick() drives worker.scheduled and awaits its waitUntils.
// GET /api/v2/api-keys answers {items:[]} so the key guard never DELETEs;
// every case ends with nonGetCalls(calls) empty (R1).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import { AUDIT_CRON, RECONCILE_CRON, type Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import {
  KEYED, KEYS, SLOW, share, accountPages, analyticsReqs, at, fleet, mailboxes, stubFleet, sweepCalls, sweeps,
} from "./helpers/mhsweepfx";

let h: Harness;
let calls: IxCall[] = [];
let warns: string[] = [];

/** Put Instantly keys on the harness's own env (the one h.tick() passes). */
function keyHarness(wss: string[] = KEYED): Env {
  for (const ws of wss) (h.env as unknown as Record<string, string>)[`INSTANTLY_KEY_${ws.toUpperCase()}`] = KEYS[ws];
  return h.env;
}

beforeEach(async () => {
  h = await createHarness();
  calls = [];
  warns = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(" ")); });
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.doUnmock("../mhsweep");
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

describe("cron wiring", () => {
  it("SWEEP-CRON-001: the minute cron runs the sweep; the reconcile and audit cron strings do not", async () => {
    keyHarness();
    calls = stubFleet(fleet({ westpeak: 5 }));
    await h.tick(RECONCILE_CRON);
    await h.tick(AUDIT_CRON);
    expect(await sweeps(h.env)).toEqual([]);
    expect(sweepCalls(calls)).toEqual([]);
    await h.tick();
    const s = await sweeps(h.env);
    expect(s).toHaveLength(1);
    expect(s[0].status).toBe("complete");
    expect(accountPages(calls).length).toBe(KEYED.length);
    expect(await mailboxes(h.env)).toHaveLength(5);
  }, SLOW);

  it("SWEEP-CRON-002 / MH-SW-U-013: own waitUntil + try/catch, registered after the booking drain and before runFleetSampling", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const pos = (s: string) => src.indexOf(s);
    expect(pos("await runMailboxHealthSweep(env)")).toBeGreaterThan(pos("if (controller.cron === AUDIT_CRON)"));
    expect(pos("await runBookingDrain(env)")).toBeLessThan(pos("await runMailboxHealthSweep(env)"));
    expect(pos("await runMailboxHealthSweep(env)")).toBeLessThan(pos("await runFleetSampling(env)"));
    expect(src.match(/runMailboxHealthSweep\(/g)).toHaveLength(1);
    expect(src).toMatch(
      /ctx\.waitUntil\(\s*\(async \(\) => \{\s*try \{\s*await runMailboxHealthSweep\(env\);\s*\} catch \(err\) \{\s*console\.warn\("mailbox health sweep failed:"/,
    );
  });

  it("SWEEP-ERR-006 / R17: a sweep that throws does not stop the other scheduled() jobs", async () => {
    keyHarness();
    calls = stubFleet(fleet({}));
    vi.resetModules();
    vi.doMock("../mhsweep", () => ({ runMailboxHealthSweep: async () => { throw new Error("boom"); } }));
    const worker = (await import("../index")).default;
    const deferred: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { deferred.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
    await worker.scheduled!({ cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => {} } as unknown as ScheduledController, h.env, ctx);
    await expect(Promise.all(deferred)).resolves.toBeDefined();
    expect(warns.some((w) => w.startsWith("mailbox health sweep failed:") && w.includes("boom"))).toBe(true);
    // The key guard (its own waitUntil) still ran: one api-keys GET per keyed workspace.
    expect(calls.filter((c) => c.path === "/api/v2/api-keys")).toHaveLength(KEYED.length);
  }, SLOW);

  it("SWEEP-RO-003 / MH-SW-U-003: real scheduled() ticks make zero non-GET Instantly calls", async () => {
    keyHarness();
    calls = stubFleet(fleet(Object.fromEntries(KEYED.map((ws) => [ws, 3000 / KEYED.length]))));
    for (let i = 0; i < 6 && (await sweeps(h.env))[0]?.status !== "complete"; i++) await h.tick();
    expect((await sweeps(h.env))[0].status).toBe("complete");
    expect(nonGetCalls(calls)).toEqual([]);
    expect(calls.some((c) => c.path === "/api/v2/api-keys")).toBe(true);
    expect(await mailboxes(h.env)).toHaveLength(3000);
  }, SLOW);

  it("SWEEP-LC-005 (integration): a deploy mid-sweep (fresh module graph) resumes from cursor_json with no re-reads", async () => {
    keyHarness(["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 3500 }));
    await h.tick();
    const [s1] = await sweeps(h.env);
    expect(s1).toMatchObject({ status: "running", calls: 25 });
    vi.resetModules(); // the new isolate: nothing survives but D1
    const fresh = (await import("../index")).default;
    const deferred: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { deferred.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
    // Two read ticks + one more scoring tick (TASK-004-009: 35 scoring pages).
    for (let i = 0; i < 3; i++) {
      await fresh.scheduled!({ cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => {} } as unknown as ScheduledController, h.env, ctx);
      await Promise.all(deferred.splice(0));
    }
    const s = await sweeps(h.env);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ id: s1.id, status: "complete", calls: 53 });
    const pages = accountPages(calls).map((c) => c.query.starting_after ?? "");
    expect(new Set(pages).size).toBe(35);
    expect(pages).toHaveLength(35);
    expect(analyticsReqs(calls)).toHaveLength(18);
  }, SLOW);

  it("SWEEP-SL-007: every account of a 6,200-mailbox fleet has a sdr_mh_mailboxes row within 20 minutes", async () => {
    const env = keyHarness();
    const world = fleet(Object.fromEntries(KEYED.map((ws, i) => [ws, share(6200, i)])));
    calls = stubFleet(world);
    let finishedAt = -1;
    for (let m = 0; m <= 20 && finishedAt < 0; m++) {
      if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") finishedAt = m;
    }
    expect(finishedAt).toBeGreaterThanOrEqual(0);
    expect(finishedAt).toBeLessThanOrEqual(20);
    const rows = await mailboxes(env);
    expect(rows).toHaveLength(6200);
    expect(new Set(rows.map((r) => r.email))).toEqual(new Set(Object.values(world).flat().map((a) => a.email)));
    expect(rows.every((r) => r.sent_7d === 20 && r.lane !== "unmapped")).toBe(true);
  }, 120_000);
});
