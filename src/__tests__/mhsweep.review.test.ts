// Code review fix batch 4 (decisions II4), sweep side:
// - S3  a 200 with an EMPTY account list for a workspace that has live
//       mailboxes is not a complete read: never counts toward removal; one
//       event and one log per workspace per UTC day.
// Miniflare D1 + helpers/instantlystub (GET only).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSweepStatus } from "../mbxfleet";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { SLOW, at, events, fleet, mailboxes, mhEnv, stubFleet, sweeps } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let calls: IxCall[] = [];
let warn: { mock: { calls: unknown[][] } };

beforeEach(async () => {
  h = await createHarness();
  calls = [];
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

async function untilFinished(e: Env, from: number, max = 8): Promise<void> {
  for (let m = from; m < from + max; m++) {
    if ((await runMailboxHealthSweep(e, at(m))).outcome === "finished") return;
  }
  throw new Error(`sweep from minute ${from} not finished in ${max} ticks`);
}

describe("S3 empty account list (code review)", () => {
  it("MH-REV-S3-001 a 200 with no accounts never removes a workspace; one event, one log", async () => {
    env = mhEnv(h, ["westpeak", "pelicaniq"]);
    calls = stubFleet(fleet({ westpeak: 5, pelicaniq: 3 }));
    await untilFinished(env, 0);
    expect(await mailboxes(env, "westpeak")).toHaveLength(5);

    vi.unstubAllGlobals();
    calls = stubFleet({ ...fleet({ pelicaniq: 3 }), westpeak: [] });
    for (const from of [15, 30, 45]) await untilFinished(env, from);

    const wp = await mailboxes(env, "westpeak");
    expect(wp).toHaveLength(5);
    expect(wp.every((m) => m.removed_at === null)).toBe(true);
    const ev = await events(env);
    expect(ev.filter((e) => e.kind === "removed")).toEqual([]);
    expect(ev.filter((e) => e.kind === "empty_list").map((e) => e.workspace)).toEqual(["westpeak"]);
    const logs = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("sweep_empty_list"));
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toMatch(/@/);

    const last = (await sweeps(env)).at(-1)!;
    expect(last.status).toBe("partial");
    expect(last.cursor.workspaces.westpeak).toMatchObject({ phase: "stopped", state: "empty_list" });
    expect(last.cursor.workspaces.pelicaniq).toMatchObject({ phase: "done", state: "ok" });
    const st = await readSweepStatus(env, at(50));
    const ws = st.workspaces.find((w) => w.workspace === "westpeak")!;
    expect(ws.state).toBe("empty_list");
    expect(ws.banner).toMatchObject({ level: "error", text: "westpeak: Instantly listed no mailboxes" });
  }, SLOW);

  it("MH-REV-S3-002 an empty list for a workspace with no live mailboxes is still a clean read", async () => {
    env = mhEnv(h, ["westpeak"]);
    calls = stubFleet({ westpeak: [] });
    await untilFinished(env, 0);
    const s = (await sweeps(env)).at(-1)!;
    expect(s.status).toBe("complete");
    expect(s.cursor.workspaces.westpeak).toMatchObject({ phase: "done", state: "ok" });
    expect((await events(env)).filter((e) => e.kind === "empty_list")).toEqual([]);
  }, SLOW);
});
