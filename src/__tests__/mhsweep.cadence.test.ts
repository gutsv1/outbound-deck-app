// Code review S1 (decision II3): adaptive per-workspace cadence. A sweep
// starts every 15 min, but a workspace is read only every `cadence` minutes
// so its projected daily Instantly calls stay <= 80% of 3,000; its stale
// threshold follows the cadence. Miniflare D1 + helpers/instantlystub (GET only).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSweepStatus } from "../mbxfleet";
import { cadenceMinutes, estimateReadCalls, runMailboxHealthSweep, staleMinutesFor } from "../mhsweep";
import { MH_BUDGET_TARGET_FRACTION, MH_DAILY_CALLS_PER_WORKSPACE, type Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { at, callsFor, dayCalls, fleet, mhEnv, stubFleet, sweeps } from "./helpers/mhsweepfx";

const TARGET = MH_DAILY_CALLS_PER_WORKSPACE * MH_BUDGET_TARGET_FRACTION; // 2,400

let h: Harness;
let env: Env;
let calls: IxCall[] = [];

beforeEach(async () => {
  h = await createHarness();
  calls = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

describe("S1 cadence math (II3)", () => {
  it("MH-CAD-U-001 cadence is the smallest multiple of 15 min that keeps a day <= 80% of 3,000", () => {
    expect(estimateReadCalls(0)).toBe(1);
    expect(estimateReadCalls(2600)).toBe(27 + 13);
    expect(cadenceMinutes(estimateReadCalls(1000))).toBe(15);
    expect(cadenceMinutes(estimateReadCalls(2600))).toBe(30);
    expect(cadenceMinutes(estimateReadCalls(6200))).toBe(60);
    for (let n = 0; n <= 20_000; n += 100) {
      const per = estimateReadCalls(n);
      const cad = cadenceMinutes(per);
      expect(cad % 15, String(n)).toBe(0);
      expect(per * (1440 / cad), String(n)).toBeLessThanOrEqual(TARGET);
      if (cad > 15) expect(per * (1440 / (cad - 15)), String(n)).toBeGreaterThan(TARGET);
    }
    expect(staleMinutesFor(15)).toBe(45);
    expect(staleMinutesFor(30)).toBe(60);
    expect(staleMinutesFor(undefined)).toBe(45);
  });
});

describe("S1 cadence: a 2,600-mailbox workspace (II3)", () => {
  it("MH-CAD-INT-001 never runs past 80% of the daily budget, never shows stale between its own reads", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet(fleet({ westpeak: 2600 }));
    const MINUTES = 180;
    let firstOk = -1;
    const staleAt: string[] = [];
    for (let m = 0; m < MINUTES; m++) {
      await runMailboxHealthSweep(env, at(m));
      const st = await readSweepStatus(env, at(m));
      const wp = st.workspaces.find((w) => w.workspace === "westpeak")!;
      if (firstOk < 0 && wp.last_ok_at) firstOk = m;
      if (firstOk >= 0 && (wp.stale || wp.stale_mailboxes !== 0)) staleAt.push(`${m}:${wp.stale_mailboxes}`);
    }
    expect(firstOk).toBeGreaterThanOrEqual(0);
    expect(staleAt).toEqual([]);

    // Reads (sweeps that did not leave westpeak resting) are >= 30 min apart.
    const all = await sweeps(env);
    const reads = all.filter((s) => s.cursor.workspaces.westpeak.phase !== "resting");
    const starts = reads.map((s) => Date.parse(s.started_at));
    const gaps = starts.slice(1).map((t, i) => (t - starts[i]) / 60_000);
    expect(gaps.length).toBeGreaterThanOrEqual(4);
    for (const g of gaps.slice(1)) expect(g).toBeGreaterThanOrEqual(30);
    expect(all.every((s) => s.status !== "partial")).toBe(true);

    // Calls: per read <= the estimate's cadence budget; the day projects <= 2,400.
    const perRead = Math.max(...reads.map((s) => Number(s.cursor.workspaces.westpeak.calls)));
    const cadence = Number(all[all.length - 1].cursor.workspaces.westpeak.cadence_min);
    expect(cadence).toBe(30);
    expect(perRead * (1440 / cadence)).toBeLessThanOrEqual(TARGET);
    const used = (await dayCalls(env, "westpeak")) ?? 0;
    expect(used).toBe(callsFor(calls, "westpeak").length);
    expect(used).toBeLessThanOrEqual(TARGET * (MINUTES / 1440) + perRead);

    // The workspace status shows the cadence.
    const st = await readSweepStatus(env, at(MINUTES));
    const wp = st.workspaces.find((w) => w.workspace === "westpeak")!;
    expect(wp).toMatchObject({ cadence_min: 30, stale_after_min: 60, cadence_text: "read every 30 min · stale after 60 min" });
    expect(st.cadence_text).toBe("westpeak read every 30 min (daily call budget)");
  }, 600_000);
});
