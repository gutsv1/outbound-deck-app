// Spamhaus DBL through a real scoring sweep (2026-11-02): DBL-INT-001/002.
// Same fixture as mhsweep.scoring.test.ts (Miniflare D1, GET-only Instantly stub).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall } from "./helpers/instantlystub";
import { SLOW, at, events, mhEnv, stubFleet } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let stubs: IxCall[][] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h, ["westpeak"]);
  stubs = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of stubs) expect(nonGetCalls(c)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

function world(emails: string[]): void {
  vi.unstubAllGlobals();
  stubs.push(stubFleet({ westpeak: emails.map((e) => rawAccount(e)) },
    { daily: { westpeak: emails.map((e) => rawDaily(e, "2026-11-01", 100, 0)) } }));
}
async function sweep(from: number): Promise<void> {
  for (let m = from; m < from + 15; m++) if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") return;
  throw new Error("no sweep finished");
}
const row = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<Record<string, any>>())!;
const setDbl = (domain: string, state: string) => env.DB.prepare(
  "INSERT INTO sdr_mh_dbl (domain, state, codes, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(domain) DO UPDATE SET state = excluded.state",
).bind(domain, state, state === "listed" ? '["127.0.1.2"]' : null, at(0).toISOString()).run();

describe("scoring reads sdr_mh_dbl", () => {
  it("DBL-INT-001: a listed domain and its healthy mailboxes are capped at 20 (red), badged, and would-bench", async () => {
    await setDbl("listed.test", "listed");
    await setDbl("fine.test", "clean");
    world(["a@listed.test", "b@listed.test", "c@fine.test"]);
    await sweep(0);
    expect(await row("SELECT score, level, bench, badges_json FROM sdr_mh_mailboxes WHERE email = ?", "a@listed.test"))
      .toMatchObject({ score: 20, level: "red", bench: "would_bench" });
    expect(JSON.parse((await row("SELECT badges_json FROM sdr_mh_mailboxes WHERE email = ?", "a@listed.test")).badges_json))
      .toEqual(["critical", "dbl_listed", "shadow_bench"]);
    const d = await row("SELECT score, level, badges_json FROM sdr_mh_domains WHERE domain = ?", "listed.test");
    expect(d).toMatchObject({ score: 20, level: "red" });
    expect(JSON.parse(d.badges_json)).toContain("dbl_listed");
    expect(await row("SELECT level FROM sdr_mh_mailboxes WHERE email = ?", "c@fine.test")).toMatchObject({ level: "green" });
    const bench = (await events(env)).filter((e) => e.kind === "would_bench" && e.email === "a@listed.test");
    expect(bench.map((e) => [e.detail, e.shadow])).toEqual([["Would pause (domain on Spamhaus DBL)", 1]]);
    expect((await row("SELECT COUNT(*) AS n FROM sdr_mh_mailboxes WHERE bench = 'paused'")).n).toBe(0);
  }, SLOW);

  it("DBL-INT-002: once delisted, the next sweep scores the domain on its own merits again (green, bench cleared)", async () => {
    await setDbl("listed.test", "listed");
    world(["a@listed.test"]);
    await sweep(0);
    await setDbl("listed.test", "clean");
    world(["a@listed.test"]);
    await sweep(30);
    expect(await row("SELECT level, bench FROM sdr_mh_mailboxes WHERE email = ?", "a@listed.test")).toMatchObject({ level: "green", bench: "none" });
    expect(await row("SELECT level FROM sdr_mh_domains WHERE domain = ?", "listed.test")).toMatchObject({ level: "green" });
  }, SLOW);
});
