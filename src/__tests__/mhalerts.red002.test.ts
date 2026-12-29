// ALERT-RED-INT-002 (QA follow-up) -- domain_red alerts through
// the REAL sweep tick, judged against decision A2 (first sweep = baseline):
//   sweep 1  15 red domains on first sighting: level_red feed events, ZERO
//            alert rows, zero Slack POSTs (A2; the QA text expecting a POST
//            on the first sweep is superseded)
//   sweep 2  12 green domains turn red: ONE digest after 15 min, 10 lines +
//            "...and 2 more"; already-red domains and unrated ones never alert
//   sweep 3  partial (salescanyon analytics 429): its domain is frozen, no row
//   sweep 4  recovered: that domain turns red, exactly ONE new row + digest;
//            every red episode alerts once
// Every stub: nonGetCalls() empty (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall, type IxStubOpts } from "./helpers/instantlystub";
import { at, mhEnv, stubFleet, sweeps } from "./helpers/mhsweepfx";
import { MH_HOOK, stubSlack, type SlackPost } from "./helpers/slackstub";

let h: Harness;
let env: Env;
let stubs: IxCall[][] = [];
let posts: SlackPost[] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h, ["westpeak", "salescanyon"], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
  stubs = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  for (const c of stubs) expect(nonGetCalls(c)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Row = Record<string, unknown>;
interface Acct { a: Record<string, unknown>; d: Record<string, unknown>[] }
const DEAD = { status: -3 };
const acct = (email: string, extra: Record<string, unknown> = {}, sent = 100): Acct =>
  ({ a: rawAccount(email, extra), d: [rawDaily(email, "2026-11-01", sent, 0)] });
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const redRows = () => q("SELECT dedupe_key, state FROM sdr_mh_alerts WHERE kind = 'domain_red' ORDER BY id");
const domLevel = async (d: string) => (await q("SELECT level FROM sdr_mh_domains WHERE domain = ?", d))[0]?.level;
const pad = (n: number) => String(n).padStart(2, "0");
const BASE_RED = Array.from({ length: 15 }, (_, i) => `r${pad(i + 1)}.test`);
const TURN = Array.from({ length: 12 }, (_, i) => `g${pad(i + 1)}.test`);
const UNRATED = "unr.test";
const STURN = "sturn.test";

/** The fleet: westpeak has the base reds, the turners and one unrated domain,
 *  salescanyon one domain that dies when `sturnDead`. */
function world(turned: boolean, sturnDead: boolean, opts: Partial<IxStubOpts> = {}): void {
  vi.unstubAllGlobals();
  const wp: Acct[] = [
    ...BASE_RED.map((d) => acct(`x@${d}`, DEAD, 0)),
    ...TURN.map((d) => (turned ? acct(`t@${d}`, DEAD, 0) : acct(`t@${d}`))),
    acct(`u@${UNRATED}`, {}, 3),
  ];
  const sc: Acct[] = [sturnDead ? acct(`s@${STURN}`, DEAD, 0) : acct(`s@${STURN}`)];
  const spec: Record<string, Acct[]> = { westpeak: wp, salescanyon: sc };
  const accounts = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.map((x) => x.a)]));
  const daily = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.flatMap((x) => x.d)]));
  stubs.push(stubFleet(accounts, { daily, ...opts }));
  posts = stubSlack();
}

/** Tick each minute from `from` until a sweep finishes; returns that minute. */
async function sweep(from: number, max = 20): Promise<number> {
  for (let m = from; m < from + max; m++) {
    if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") return m;
  }
  throw new Error(`no sweep finished from minute ${from}`);
}
/** Plain ticks over [from, to] (flush runs on every tick). */
async function ticks(from: number, to: number): Promise<void> {
  for (let m = from; m <= to; m++) await runMailboxHealthSweep(env, at(m));
}
const redLines = (p: SlackPost) => p.text.split("\n").filter((l) => l.startsWith("• *RED* "));

describe("ALERT-RED-INT-002: domain_red skips unrated and stale domains; the batch is one message", () => {
  it("ALERT-RED-INT-002: baseline sweep -> 0 alerts; 12 turn red -> one digest; partial freezes; one alert per red episode", async () => {
    let earlier = 0; // POSTs seen under previous stubs (world() re-stubs Slack)
    // Sweep 1 = baseline (A2): 15 red on first sighting -> feed events only.
    world(false, false);
    const s1 = await sweep(0);
    expect((await sweeps(env))[0].status).toBe("complete");
    const baseRed = await q("SELECT domain FROM sdr_mh_events WHERE kind = 'level_red' AND email IS NULL ORDER BY domain");
    expect(baseRed.map((r) => r.domain)).toEqual(BASE_RED);
    expect(await domLevel(UNRATED)).toBe("unrated");
    await ticks(s1 + 1, 14);
    expect(await redRows()).toEqual([]);
    expect(posts).toEqual([]);

    // Sweep 2: 12 green domains die. The base reds stay red (same episode).
    earlier += posts.length;
    world(true, false);
    const s2 = await sweep(15);
    const rows2 = await redRows();
    expect(rows2).toHaveLength(12);
    expect(rows2.every((r) => r.state === "pending")).toBe(true);
    expect(rows2.map((r) => String(r.dedupe_key).split(":")[1]).sort()).toEqual(TURN);
    await ticks(s2 + 1, s2 + 14);
    expect(posts).toHaveLength(0);
    await ticks(s2 + 15, s2 + 15);
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("12 domains red");
    expect(redLines(posts[0])).toHaveLength(10);
    expect(posts[0].text).toContain("…and 2 more");
    expect(posts[0].text).not.toContain(UNRATED);
    expect(BASE_RED.some((d) => posts[0].text.includes(d))).toBe(false);
    expect((await redRows()).every((r) => r.state === "sent")).toBe(true);
    const settled = await sweep(s2 + 16); // finish any sweep the flush ticks started

    // Sweep 3: partial -- salescanyon analytics 429, so sturn.test is stale and frozen (C5).
    earlier += posts.length;
    world(true, true, { faults: (c) => (c.ws === "salescanyon" && c.path.endsWith("/daily") ? new Response("{}", { status: 429 }) : undefined) });
    const s3 = await sweep(settled + 1);
    const all3 = await sweeps(env);
    expect(all3[all3.length - 1].status).toBe("partial");
    expect(await domLevel(STURN)).toBe("green");
    expect(await redRows()).toHaveLength(12);
    await ticks(s3 + 1, s3 + 16);
    expect(earlier + posts.length).toBe(1);

    // Sweep 4: recovered -> sturn.test turns red: exactly ONE new row, one more digest.
    earlier += posts.length;
    world(true, true);
    const s4 = await sweep(s3 + 17);
    expect(await domLevel(STURN)).toBe("red");
    const rows4 = await redRows();
    expect(rows4).toHaveLength(13);
    expect(String(rows4[12].dedupe_key)).toMatch(/^domain_red:sturn\.test:/);
    await ticks(s4 + 1, s4 + 15);
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain(STURN);
    expect(earlier + posts.length).toBe(2);
    // Unrated never alerts; every red episode alerted once.
    expect(rows4.some((r) => String(r.dedupe_key).includes(UNRATED))).toBe(false);
    expect(new Set(rows4.map((r) => String(r.dedupe_key).split(":")[1])).size).toBe(13);
  }, 180_000);
});

// Code review S4 (II4): the first time a DOMAIN is scored is its baseline,
// whichever sweep that is (a workspace keyed later, or stale on sweep 1).
describe("domain_red baseline per domain (code review S4)", () => {
  it("MH-REV-S4-001 a workspace scored for the first time later sends no burst of red alerts", async () => {
    const LATE_RED = Array.from({ length: 6 }, (_, i) => `late${i + 1}.test`);
    const LATE_TURN = "lateturn.test";
    const late = (turned: boolean): void => {
      vi.unstubAllGlobals();
      const spec: Record<string, Acct[]> = {
        westpeak: [acct("w@ok.test")],
        salescanyon: [...LATE_RED.map((d) => acct(`x@${d}`, DEAD, 0)), turned ? acct(`t@${LATE_TURN}`, DEAD, 0) : acct(`t@${LATE_TURN}`)],
      };
      const accounts = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.map((x) => x.a)]));
      const daily = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.flatMap((x) => x.d)]));
      stubs.push(stubFleet(accounts, { daily }));
      posts = stubSlack();
    };
    // Sweep 1: only westpeak keyed (salescanyon's key arrives later).
    env = mhEnv(h, ["westpeak"], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
    late(false);
    const s1 = await sweep(0);
    // Sweep 2: salescanyon keyed: 6 domains red on their FIRST sighting.
    env = mhEnv(h, ["westpeak", "salescanyon"], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
    late(false);
    const s2 = await sweep(Math.max(s1 + 1, 15));
    for (const d of LATE_RED) expect(await domLevel(d)).toBe("red");
    expect(await redRows()).toEqual([]);
    const ev = await q("SELECT domain FROM sdr_mh_events WHERE kind = 'level_red' AND domain LIKE 'late%'");
    expect(ev.length).toBeGreaterThanOrEqual(LATE_RED.length);
    // Sweep 3: a domain that was green turns red: that one alerts.
    late(true);
    await sweep(Math.max(s2 + 1, 30));
    expect(await domLevel(LATE_TURN)).toBe("red");
    const rows = await redRows();
    expect(rows.map((r) => String(r.dedupe_key).split(":")[1])).toEqual([LATE_TURN]);
  }, 180_000);
});
