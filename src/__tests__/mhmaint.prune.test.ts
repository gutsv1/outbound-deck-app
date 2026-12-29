// TASK-004-011 -- the sweep tick's daily prune (src/mhmaint.ts pruneStep):
//   SWEEP-HIST-003 / MH-SW-U-011  history, events, guard events, alerts and
//     call counters older than MH_HISTORY_DAYS (30) go, newer stay; pending
//     alerts stay; a REMOVED mailbox row is kept 30 d (spec 9)
//   P2  finished sdr_mh_sweeps older than 30 d go, never the
//     running, the newest, or the newest finished complete/partial one (A2)
//   once per UTC day  the CAS on sdr_settings runs it once; the next UTC
//     day runs it again; re-running the cutoffs is a no-op (idempotent)
// No Instantly key: zero Instantly calls (nonGetCalls empty, R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAlertBaseline } from "../mhalerts";
import { PRUNE_KEY, pruneStep } from "../mhmaint";
import { newTick, runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { SLOW, T0, at, mhEnv, stubFleet } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let ix: IxCall[];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h, []);
  ix = stubFleet({});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  expect(ix).toHaveLength(0);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const DAY = 1440;
const iso = (m: number) => at(m).toISOString();
const q = async (sql: string): Promise<Record<string, unknown>[]> => (await env.DB.prepare(sql).all()).results ?? [];
const col = async (sql: string) => (await q(sql)).map((r) => Object.values(r)[0]);

/** One row per table at `ageMin` minutes before T0, tagged `tag`. */
async function seedAged(tag: string, ageMin: number, day: string): Promise<void> {
  const t = iso(-ageMin);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sdr_mh_history (scope, key, day, score, level) VALUES ('mailbox', ?1, ?2, 50, 'yellow')").bind(tag, day),
    env.DB.prepare("INSERT INTO sdr_mh_events (at, kind, severity, detail, shadow) VALUES (?1, 'healed', 'heal', ?2, 0)").bind(t, tag),
    env.DB.prepare("INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision, reason) VALUES (?1, 'persona_name', 'shadow', 'pass', ?2)").bind(t, tag),
    env.DB.prepare("INSERT INTO sdr_mh_alerts (dedupe_key, kind, payload_json, created_at, state) VALUES (?1, 'spam_report', '{}', ?2, 'sent')").bind(`sent:${tag}`, t),
    // Pending and held by an in-flight flush, so this tick's flush leaves it pending.
    env.DB.prepare(`INSERT INTO sdr_mh_alerts (dedupe_key, kind, payload_json, created_at, claimed_by, claimed_until)
      VALUES (?1, 'spam_report', '{}', ?2, 'other-tick', '2099-01-01T00:00:00.000Z')`).bind(`pending:${tag}`, t),
    env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES (?1, ?2, 5)").bind(tag, day),
    env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, first_seen_at, last_seen_at, updated_at, removed_at)
      VALUES (?1, 'westpeak', 'x.test', ?2, ?2, ?2, ?2)`).bind(`removed-${tag}@x.test`, t),
    env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, first_seen_at, last_seen_at, updated_at)
      VALUES (?1, 'westpeak', 'x.test', ?2, ?2, ?2)`).bind(`live-${tag}@x.test`, t),
  ]);
}
const tags = async () => ({
  history: await col("SELECT key FROM sdr_mh_history WHERE scope = 'mailbox' ORDER BY key"),
  events: await col("SELECT detail FROM sdr_mh_events ORDER BY detail"),
  guard: await col("SELECT reason FROM sdr_mh_guard_events ORDER BY reason"),
  alerts: await col("SELECT dedupe_key FROM sdr_mh_alerts ORDER BY dedupe_key"),
  calls: await col("SELECT workspace FROM sdr_mh_calls ORDER BY workspace"),
  mailboxes: await col("SELECT email FROM sdr_mh_mailboxes ORDER BY email"),
});

const KEPT = {
  history: ["new"], events: ["new"], guard: ["new"],
  alerts: ["pending:new", "pending:old", "sent:new"], calls: ["new"],
  mailboxes: ["live-new@x.test", "live-old@x.test", "removed-new@x.test"],
};

describe("SWEEP-HIST-003 / MH-SW-U-011: daily prune > 30 days", () => {
  it("SWEEP-HIST-003: deletes rows older than 30 days, keeps newer, keeps pending alerts and recently removed mailboxes", async () => {
    await seedAged("old", 30 * DAY + 1, "2026-10-01");
    await seedAged("new", 30 * DAY - 1, "2026-10-02");
    await runMailboxHealthSweep(env, T0);
    expect(await tags()).toEqual(KEPT);
    expect(await col(`SELECT value FROM sdr_settings WHERE key = '${PRUNE_KEY}'`)).toEqual(["2026-11-01"]);
  }, SLOW);

  it("SWEEP-HIST-003: runs once per UTC day; the next UTC day prunes again", async () => {
    await runMailboxHealthSweep(env, T0);
    await seedAged("old", 30 * DAY + 1, "2026-10-01");
    // Same UTC day: later ticks leave the (now old) rows alone.
    for (const m of [1, 60, 11 * 60 + 59]) await runMailboxHealthSweep(env, at(m));
    expect((await tags()).history).toEqual(["old"]);
    expect((await tags()).events).toEqual(["old"]);
    // 2026-11-02T00:00Z: a new UTC day.
    await runMailboxHealthSweep(env, at(12 * 60));
    const after = await tags();
    expect(after.history).toEqual([]);
    expect(after.events).toEqual([]);
    expect(after.alerts).toEqual(["pending:old"]);
    expect(await col(`SELECT value FROM sdr_settings WHERE key = '${PRUNE_KEY}'`)).toEqual(["2026-11-02"]);
  }, SLOW);

  it("SWEEP-HIST-003: two overlapping ticks prune once; a forced re-run of the same cutoffs deletes nothing more", async () => {
    await seedAged("old", 30 * DAY + 1, "2026-10-01");
    await seedAged("new", 30 * DAY - 1, "2026-10-02");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    await Promise.all([runMailboxHealthSweep(env, T0), runMailboxHealthSweep(env, T0)]);
    expect(logs.filter((l) => l.includes(" pruned "))).toHaveLength(1);
    expect(await tags()).toEqual(KEPT);
    await env.DB.prepare(`UPDATE sdr_settings SET value = '2026-10-31' WHERE key = '${PRUNE_KEY}'`).run();
    await runMailboxHealthSweep(env, at(1));
    expect(logs.filter((l) => l.includes(" pruned "))).toHaveLength(2);
    expect(await tags()).toEqual(KEPT);
  }, SLOW);
});

describe("P2: the daily prune also drops finished sweeps older than 30 days", () => {
  async function sweep(tag: string, status: string, finishedAgoMin: number | null): Promise<void> {
    const fin = finishedAgoMin === null ? null : iso(-finishedAgoMin);
    const start = iso(-(finishedAgoMin ?? 40 * DAY) - 20);
    await env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, finished_at, status, notes) VALUES (?1, ?2, ?3, ?4)")
      .bind(start, fin, status, tag).run();
  }
  const notes = async () => (await col("SELECT notes FROM sdr_mh_sweeps ORDER BY id")) as string[];

  it("SWEEP-HIST-003 / P2: old finished sweeps go; running, newest, newest clean and recent stay; A2 unchanged", async () => {
    await sweep("old-complete", "complete", 40 * DAY);
    await sweep("old-running", "running", null);
    await sweep("old-abandoned", "abandoned", 35 * DAY);
    await sweep("old-newest-clean", "partial", 31 * DAY);
    await sweep("recent-abandoned", "abandoned", 30 * DAY - 1);
    await sweep("old-newest", "abandoned", 31 * DAY);
    const r = await pruneStep(newTick(env, T0));
    expect(r?.sweeps).toBe(2);
    expect(await notes()).toEqual(["old-running", "old-newest-clean", "recent-abandoned", "old-newest"]);
    // A later scored sweep is still NOT a baseline: the newest clean sweep survived (A2).
    expect(await isAlertBaseline(env, 1_000)).toBe(false);
  }, SLOW);

  it("P2: through the real tick, a month of finished sweeps shrinks to the last 30 days", async () => {
    for (let d = 45; d >= 1; d -= 1) await sweep(`day-${d}`, "complete", d * DAY);
    await runMailboxHealthSweep(env, T0);
    const left = (await notes()).filter((n) => n?.startsWith("day-"));
    expect(left).toEqual(Array.from({ length: 30 }, (_, i) => `day-${30 - i}`));
  }, SLOW);
});
