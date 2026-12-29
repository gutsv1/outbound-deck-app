// Mailbox Health sweep (spec 9 "Sweep", 10.1, 10.4, 20; TASK-004-008).
//
// WHY THIS FILE EXISTS: read every mailbox of every Instantly workspace
// (accounts pages, then 7-day daily analytics) every 15 minutes WITHOUT
// ever bursting a workspace's shared rate limit, WITHOUT ever writing to
// Instantly, and WITHOUT holding any state in the Worker between ticks.
//
// Rules (each pinned by mhsweep*.test.ts):
// - GET ONLY. Every Instantly request goes through the instantly.ts readers
//   (verb fixed to GET there). This file names no HTTP verb, calls no fetch
//   and imports no write helper (source-scanned by SWEEP-RO-001).
// - Lifecycle in D1 (sdr_mh_sweeps). A sweep STARTS when no sweep is running
//   and the last one started >= MH_SWEEP_MINUTES ago -- one guarded INSERT,
//   so two ticks can never start two. A running sweep is CONTINUED from
//   cursor_json (a deploy loses nothing, nothing is re-read). A running
//   sweep aged >= MH_ABANDON_MINUTES is ABANDONED and a new one starts.
// - Tick lease in cursor_json (lease_by/lease_until, CAS UPDATE): an
//   overlapping tick stays out instead of repeating the same page. Every
//   cursor save is guarded by the lease token.
// - Per tick <= MH_CALLS_PER_TICK Instantly calls shared by ALL workspaces
//   (round-robin, one call each per turn). The spam resolve in mhmaint.ts
//   draws on the same `tick.callsLeft` via spendCall (L3).
// - Per workspace per UTC day <= MH_DAILY_CALLS_PER_WORKSPACE, CLAIMED before
//   each call by one upsert whose WHERE holds the cap (changes === 1), so
//   concurrent sweeps cannot exceed it. The day key resets at 00:00 UTC.
// - D1 statements per tick <= MH_D1_STATEMENTS_PER_TICK (counted, not
//   guessed): this phase stops at SWEEP_STMTS_CAP so the tick maintenance
//   (mhmaint.ts: dns, spam resolve, spike/stall, flush, prune) keeps its
//   alert reserve; a call is only made if its writes still fit.
// - Faults stop THAT workspace for THIS sweep, never the others:
//   401/403 scope_missing, 429 rate_limited, 5xx/network/timeout
//   upstream_error, budget budget_exhausted; no key = unconfigured (not a
//   failure: S2/S3). scope_missing and budget_exhausted write
//   ONE info event per workspace per UTC day (S4). Each state lives in the
//   sweep's cursor, so the next clean sweep clears it.
// - A 414 (or a 400 on a multi-address batch) halves the analytics batch
//   and stores it in the cursor (R2/R8); no data is lost.
// - Per-workspace completion is in the cursor (`phase` done vs stopped):
//   scoring (task 9) must count absences only for `completedWorkspaces()`
//   (S1). Scoring runs through `scoreSweepStep()` once every workspace is
//   done|stopped; the sweep is finished only when it reports done. Scoring
//   is paged across ticks via cursor.scoring so a 6,200-mailbox fleet stays
//   under the statement cap (decision recorded at the scoring section below).
// - Never throws; a missing table (migration 0029 not applied, R15) logs
//   once per isolate and returns.
//
// Log tag: sdr_mailbox_health (payloads: sweep id, workspace, codes; never a
// key, never an address list).

import {
  ACCOUNTS_PAGE_LIMIT,
  analyticsBatches,
  dailyAccountAnalytics,
  instantlyReadKey,
  listAccounts,
  type InstantlyAccount,
  type InstantlyRead,
} from "./instantly";
import {
  badgesFor, benchMode, bounceRate7d, damageEvents, fleetHp, levelFor, resolveWeights, rollupDomain, scoreMailbox,
  shadowBenchDecision, type MhBench, type MhComponents, type MhDns, type MhDnsState, type MhLevel, type MhSnapshot,
} from "./mailboxhealth";
import { alertKeys, isAlertBaseline, queueAlert, shouldAlertDomainRed, type DomainRedPayload } from "./mhalerts";
import { SWEEP_STMTS_CAP, runTickMaintenance } from "./mhmaint";
import { mhLaneFor } from "./mhlane";
import {
  MH_ABANDON_MINUTES,
  MH_ANALYTICS_BATCH,
  MH_BENCH_RED_SWEEPS,
  MH_BOUNCE_GOOD_RATE,
  MH_BOUNCE_WINDOW_DAYS,
  MH_BUDGET_TARGET_FRACTION,
  MH_CALLS_PER_TICK,
  MH_DAILY_CALLS_PER_WORKSPACE,
  MH_EVENT_DETAIL_MAX,
  MH_MIN_SENDS,
  MH_REMOVED_SWEEPS,
  MH_SPAM_WINDOW_DAYS,
  MH_STALE_MINUTES,
  MH_SWEEP_LEASE_MINUTES,
  MH_SWEEP_MINUTES,
  MH_THREADS_WINDOW_DAYS,
  MH_WORKSPACES,
  type Env,
  type MhWeights,
} from "./types";

export type MhWsState =
  | "ok" | "scope_missing" | "rate_limited" | "upstream_error" | "budget_exhausted" | "unconfigured"
  /** S3: a 200 with no accounts for a workspace that has live mailboxes. */
  | "empty_list";
/** resting = not due this sweep (S1 cadence): nothing read, values kept,
 *  never counted as missing, never makes the sweep partial. */
export type MhWsPhase = "accounts" | "analytics" | "done" | "stopped" | "resting";

/** One workspace's progress inside a sweep (cursor_json.workspaces[ws]). */
export interface MhWsCursor {
  phase: MhWsPhase;
  state: MhWsState;
  lane: string;
  /** Accounts keyset (last page's next_starting_after). */
  starting_after: string | null;
  /** Analytics keyset: last address already read (addresses sorted). */
  analytics_after: string | null;
  /** Analytics batch size; halved on a 414 (R2). */
  batch: number;
  calls: number;
  pages: number;
  accounts: number;
  /** Addresses whose analytics are written this sweep (QA fix batch 3: the
   *  first-scan bar). Absent on cursors saved before it and until the first
   *  analytics batch lands; read as 0. */
  analytics_read?: number;
  /** Upstream error code / status of the stop, else null. */
  error: string | null;
  http_status: number | null;
  /** S1 cadence (II3): minutes between this workspace's reads (a multiple of
   *  MH_SWEEP_MINUTES), the start of the sweep that last read it and the
   *  calls its last full read took. Carried sweep to sweep; absent on cursors
   *  saved before it (read as every sweep, never read, 0). */
  cadence_min?: number;
  read_at?: string | null;
  calls_last?: number;
}

export interface MhSweepCursor {
  /** Last day (YYYY-MM-DD UTC) of the analytics window, fixed at start. */
  window_end: string;
  workspaces: Record<string, MhWsCursor>;
  /** Task 9 scoring sub-phase state; opaque here. */
  scoring?: Record<string, unknown>;
  lease_by?: string | null;
  lease_until?: string | null;
}

export interface MhSweepRow {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: "running" | "complete" | "partial" | "abandoned";
  calls: number;
  cursor: MhSweepCursor;
}

/** Shared by everything one tick does (task 11: spam resolve uses callsLeft). */
export interface MhTick {
  env: Env;
  now: Date;
  nowIso: string;
  day: string;
  token: string;
  callsLeft: number;
  stmts: number;
}

export interface MhSweepResult {
  outcome: "unmigrated" | "idle" | "busy" | "progress" | "finished" | "error";
  sweep_id: number | null;
  status: MhSweepRow["status"] | null;
  calls: number;
  statements: number;
}

const LOG = "sdr_mailbox_health";
const MIN_MS = 60_000;
/** Writes one Instantly call can cost: budget claim + key-set read + the
 *  data write + the cursor save (batched with it). */
const STMTS_PER_CALL = 4;
/** Kept back for the finishing writes and events of the tick. */
const STMTS_RESERVE = 12;
const isoMinus = (now: Date, min: number) => new Date(now.getTime() - min * MIN_MS).toISOString();
const isoPlus = (now: Date, min: number) => new Date(now.getTime() + min * MIN_MS).toISOString();
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

// ── D1 helpers: every statement this module runs is counted on the tick ──
function stmt(t: MhTick, sql: string, ...binds: unknown[]): D1PreparedStatement {
  return t.env.DB.prepare(sql).bind(...binds);
}
async function first<T>(t: MhTick, sql: string, ...binds: unknown[]): Promise<T | null> {
  t.stmts += 1;
  return stmt(t, sql, ...binds).first<T>();
}
async function run(t: MhTick, sql: string, ...binds: unknown[]): Promise<D1Result> {
  t.stmts += 1;
  return stmt(t, sql, ...binds).run();
}
async function all<T>(t: MhTick, sql: string, ...binds: unknown[]): Promise<T[]> {
  t.stmts += 1;
  return (await stmt(t, sql, ...binds).all<T>()).results ?? [];
}
async function batch(t: MhTick, stmts: D1PreparedStatement[]): Promise<D1Result[]> {
  t.stmts += stmts.length;
  return t.env.DB.batch(stmts);
}
const changed = (r: D1Result | undefined) => (r?.meta?.changes ?? 0) === 1;

// -- S1 cadence (II3, code review) --------------------------------------
// A sweep starts every MH_SWEEP_MINUTES, but a big workspace cannot be read
// that often: ~1.5 calls per 100 mailboxes x 96 sweeps/day passes 3,000
// calls/day at ~2,100 mailboxes. Each workspace is therefore read every
// `cadence` minutes (15, 30, 45 ...), the smallest multiple whose projected
// daily calls <= MH_BUDGET_TARGET_FRACTION x the daily budget. Calls per read
// = the larger of its last full read and the estimate from its live mailbox
// count. A sweep that is not due for a workspace leaves it `resting`. Its
// stale threshold follows: cadence + (MH_STALE_MINUTES - MH_SWEEP_MINUTES).

/** Instantly calls one full read of `mailboxes` takes: accounts pages (one
 *  more when the count is a page multiple) + analytics batches. */
export function estimateReadCalls(mailboxes: number): number {
  const n = Math.max(0, Math.floor(Number(mailboxes) || 0));
  return Math.floor(n / ACCOUNTS_PAGE_LIMIT) + 1 + Math.ceil(n / MH_ANALYTICS_BATCH);
}

/** Minutes between reads of a workspace whose read costs `callsPerRead`. */
export function cadenceMinutes(callsPerRead: number): number {
  const target = MH_DAILY_CALLS_PER_WORKSPACE * MH_BUDGET_TARGET_FRACTION;
  const atBase = Math.max(0, Number(callsPerRead) || 0) * (1440 / MH_SWEEP_MINUTES);
  return MH_SWEEP_MINUTES * Math.max(1, Math.ceil(atBase / target));
}

/** A workspace read every `cadence` minutes is stale after this many. */
export function staleMinutesFor(cadence: number | null | undefined): number {
  const c = Number(cadence) >= MH_SWEEP_MINUTES ? Number(cadence) : MH_SWEEP_MINUTES;
  return c + MH_STALE_MINUTES - MH_SWEEP_MINUTES;
}

/** The sweep before this one (for the cadence carry). */
export interface MhPrevSweep { started_at: string; cursor: MhSweepCursor }

/** Fresh cursor: keyed workspaces queued (or resting when their cadence is
 *  not due yet, S1), unkeyed ones unconfigured. `prev` = the latest sweep,
 *  `live` = live mailboxes per workspace (both optional: all due). */
export function initialCursor(
  env: Env, now: Date, prev: MhPrevSweep | null = null, live: Record<string, number> = {},
): MhSweepCursor {
  const workspaces: Record<string, MhWsCursor> = {};
  for (const ws of MH_WORKSPACES) {
    const keyed = instantlyReadKey(env, ws) !== null;
    const p = prev?.cursor.workspaces?.[ws];
    let readAt: string | null = null;
    let callsLast = 0;
    if (p && p.phase === "resting") {
      readAt = p.read_at ?? null;
      callsLast = Number(p.calls_last ?? 0);
    } else if (p && p.state !== "unconfigured") {
      readAt = prev!.started_at;
      callsLast = p.phase === "done" ? Number(p.calls ?? 0) : Number(p.calls_last ?? p.calls ?? 0);
    }
    const cadence = cadenceMinutes(Math.max(callsLast, estimateReadCalls(live[ws] ?? 0)));
    const readMs = readAt ? Date.parse(readAt) : NaN;
    const due = !Number.isFinite(readMs) || now.getTime() - readMs >= cadence * MIN_MS;
    const rest = keyed && !due && p !== undefined;
    workspaces[ws] = {
      phase: !keyed ? "stopped" : rest ? "resting" : "accounts",
      state: !keyed ? "unconfigured" : rest ? p.state : "ok",
      lane: mhLaneFor(ws), starting_after: null, analytics_after: null,
      batch: MH_ANALYTICS_BATCH, calls: 0, pages: 0, accounts: 0,
      error: rest ? p.error : null, http_status: rest ? p.http_status : null,
      cadence_min: cadence, read_at: rest ? readAt : null, calls_last: callsLast,
    };
  }
  return { window_end: utcDay(now), workspaces, lease_by: null, lease_until: null };
}

/** True when the cursor reads at least one workspace. */
export const readsAny = (c: MhSweepCursor): boolean =>
  Object.values(c.workspaces).some((w) => w.phase === "accounts" || w.phase === "analytics");

export function parseCursor(raw: unknown): MhSweepCursor | null {
  try {
    const c = JSON.parse(String(raw ?? "")) as MhSweepCursor;
    return c && typeof c === "object" && c.workspaces && typeof c.window_end === "string" ? c : null;
  } catch {
    return null;
  }
}

/** Workspaces whose sweep finished (phase done): the only ones whose
 *  absent mailboxes may count as missing (S1). */
export function completedWorkspaces(c: MhSweepCursor): string[] {
  return Object.entries(c.workspaces).filter(([, w]) => w.phase === "done").map(([ws]) => ws);
}

/** complete = every KEYED workspace done and ok; unconfigured never makes
 *  a sweep partial (S3). */
export function sweepOutcome(c: MhSweepCursor): "complete" | "partial" {
  const keyed = Object.values(c.workspaces).filter((w) => w.state !== "unconfigured" && w.phase !== "resting");
  return keyed.every((w) => w.phase === "done" && w.state === "ok") ? "complete" : "partial";
}

export function newTick(env: Env, now: Date = new Date()): MhTick {
  return {
    env, now, nowIso: now.toISOString(), day: utcDay(now),
    token: crypto.randomUUID(), callsLeft: MH_CALLS_PER_TICK, stmts: 0,
  };
}

/** Spend one Instantly call: the tick's share (MH_CALLS_PER_TICK) and the
 *  workspace's UTC-day budget, CLAIMED in one upsert whose WHERE holds the
 *  cap -- never a JS check on a stale read (SWEEP-BUD-002). Returns
 *  "tick" when the tick is spent, "budget" when the day is, else "ok".
 *  Task 11 calls this before each spam-resolve GET. */
export async function spendCall(t: MhTick, ws: string): Promise<"ok" | "tick" | "budget"> {
  if (t.callsLeft <= 0) return "tick";
  const r = await run(
    t,
    `INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES (?1, ?2, 1)
     ON CONFLICT(workspace, day) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`,
    ws, t.day, MH_DAILY_CALLS_PER_WORKSPACE,
  );
  if (!changed(r)) return "budget";
  t.callsLeft -= 1;
  return "ok";
}

const ONCE_COLUMN = {
  scope_missing: "scope_event_at", budget_exhausted: "budget_event_at", empty_list: "empty_event_at",
} as const;

/** One info event per workspace per UTC day (S4), stamped on the
 *  sdr_mh_calls row; insert + stamp in one batch (atomic). */
async function eventOncePerDay(
  t: MhTick, sweepId: number, ws: string, kind: keyof typeof ONCE_COLUMN, lane: string, detail: string,
): Promise<boolean> {
  const col = ONCE_COLUMN[kind];
  await run(t, "INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES (?1, ?2, 0) ON CONFLICT(workspace, day) DO NOTHING", ws, t.day);
  const res = await batch(t, [
    stmt(t, `INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, detail, shadow, sweep_id)
             SELECT ?1, ?2, 'info', ?3, ?4, ?5, 0, ?6
             WHERE EXISTS (SELECT 1 FROM sdr_mh_calls WHERE workspace = ?3 AND day = ?7 AND ${col} IS NULL)`,
      t.nowIso, kind, ws, lane, detail.slice(0, MH_EVENT_DETAIL_MAX), sweepId, t.day),
    stmt(t, `UPDATE sdr_mh_calls SET ${col} = ?1 WHERE workspace = ?2 AND day = ?3 AND ${col} IS NULL`,
      t.nowIso, ws, t.day),
  ]);
  return changed(res[1]);
}

function stateFor(r: { status: number; error: string }): MhWsState {
  if (r.error === "scope_missing") return "scope_missing";
  if (r.error === "rate_limited") return "rate_limited";
  return "upstream_error";
}

class LeaseLost extends Error {}

/** Persist the cursor (lease-guarded) in ONE batch with the step's data
 *  writes, so a crash never leaves data ahead of or behind the cursor. */
async function save(t: MhTick, sweep: MhSweepRow, writes: D1PreparedStatement[]): Promise<void> {
  const res = await batch(t, [
    ...writes,
    stmt(t, `UPDATE sdr_mh_sweeps SET cursor_json = ?1, calls = ?2
             WHERE id = ?3 AND status = 'running' AND json_extract(cursor_json, '$.lease_by') = ?4`,
      JSON.stringify(sweep.cursor), sweep.calls, sweep.id, t.token),
  ]);
  if (!changed(res[res.length - 1])) throw new LeaseLost();
}

/** After a failed tick (a D1 write refused, say) give the lease back, so the
 *  next minute continues from the last saved cursor instead of waiting
 *  MH_SWEEP_LEASE_MINUTES. Only this tick's own lease; tried twice, because
 *  the usual cause is a database that is busy for a moment. Never throws:
 *  if both tries fail, the lease expires by itself. */
async function releaseLease(t: MhTick, sweepId: number): Promise<void> {
  for (let i = 0; i < 2; i++) {
    try {
      await run(
        t,
        `UPDATE sdr_mh_sweeps SET cursor_json = json_set(cursor_json, '$.lease_by', NULL, '$.lease_until', NULL)
         WHERE id = ?1 AND status = 'running' AND json_extract(cursor_json, '$.lease_by') = ?2`,
        sweepId, t.token,
      );
      return;
    } catch (e) {
      console.warn(`${LOG} lease_release_failed ${JSON.stringify({ sweep_id: sweepId, error: String(e).slice(0, 120) })}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const DETAIL = {
  scope_missing: (ws: string, s: number | null) =>
    `Instantly key for ${ws} was refused (HTTP ${s ?? "?"}): it needs accounts:read; its mailboxes are not refreshed`,
  empty_list: (ws: string, n: number) =>
    `Instantly listed no mailboxes for ${ws} (it has ${n}); last values kept, nothing marked removed`,
  budget_exhausted: (ws: string) =>
    `${ws} reached ${MH_DAILY_CALLS_PER_WORKSPACE.toLocaleString("en-US")} Instantly calls today (UTC); sweeps resume at 00:00 UTC`,
};

async function stop(
  t: MhTick, sweep: MhSweepRow, ws: string, state: MhWsState, error: string | null, status: number | null,
): Promise<void> {
  const w = sweep.cursor.workspaces[ws];
  w.phase = "stopped"; w.state = state; w.error = error; w.http_status = status;
  if (state !== "empty_list") console.warn(`${LOG} sweep_ws_stopped ${JSON.stringify({ sweep_id: sweep.id, workspace: ws, state, error, status })}`);
  await save(t, sweep, []);
  if (state === "scope_missing") await eventOncePerDay(t, sweep.id, ws, state, w.lane, DETAIL.scope_missing(ws, status));
  if (state === "budget_exhausted") await eventOncePerDay(t, sweep.id, ws, state, w.lane, DETAIL.budget_exhausted(ws));
}

const UPSERT_SQL = `INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, first_name, last_name,
    status, warmup_status, warmup_score, provider_code, daily_limit, instantly_created_at,
    seen_sweep_id, missing_sweeps, removed_at, first_seen_at, last_seen_at, updated_at)
  SELECT json_extract(value, '$.e'), ?1, json_extract(value, '$.d'), json_extract(value, '$.ln'), json_extract(value, '$.f'),
    json_extract(value, '$.l'), json_extract(value, '$.s'), json_extract(value, '$.w'),
    json_extract(value, '$.sc'), json_extract(value, '$.p'), json_extract(value, '$.dl'),
    json_extract(value, '$.c'), ?2, 0, NULL, ?3, ?3, ?3
  FROM json_each(?4) WHERE true
  ON CONFLICT(email) DO UPDATE SET
    -- L2/HIST-006: keep the old workspace for the scorer's moved event. SET
    -- reads the OLD row; same-sweep double sightings never count as a move.
    prev_workspace = CASE WHEN sdr_mh_mailboxes.workspace <> excluded.workspace
        AND (sdr_mh_mailboxes.seen_sweep_id IS NULL OR sdr_mh_mailboxes.seen_sweep_id < excluded.seen_sweep_id)
      THEN sdr_mh_mailboxes.workspace ELSE sdr_mh_mailboxes.prev_workspace END,
    workspace = excluded.workspace, domain = excluded.domain,
    lane = excluded.lane, first_name = excluded.first_name, last_name = excluded.last_name,
    status = excluded.status, warmup_status = excluded.warmup_status,
    warmup_score = excluded.warmup_score, provider_code = excluded.provider_code,
    daily_limit = excluded.daily_limit, instantly_created_at = excluded.instantly_created_at,
    seen_sweep_id = excluded.seen_sweep_id, missing_sweeps = 0, removed_at = NULL,
    last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`;

/** One upsert row. `ln` = the mailbox's own lane (mhLaneFor: in westpeak the
 *  domain decides inlu / bry / westi), not the workspace's. */
function accountRow(ws: string, a: InstantlyAccount) {
  const d = a.email.slice(a.email.lastIndexOf("@") + 1);
  return {
    e: a.email, d, ln: mhLaneFor(ws, d), f: a.first_name, l: a.last_name,
    s: a.status, w: a.warmup_status, sc: a.stat_warmup_score, p: a.provider_code,
    dl: a.daily_limit, c: a.timestamp_created,
  };
}

async function accountsCall(t: MhTick, sweep: MhSweepRow, ws: string, key: string): Promise<void> {
  const w = sweep.cursor.workspaces[ws];
  const r = await listAccounts(t.env, key, w.starting_after);
  if (!r.ok) return stop(t, sweep, ws, stateFor(r), r.error, r.status || null);
  // S3: an OK first page with no accounts while the workspace has live
  // mailboxes (an Instantly glitch, a key of the wrong workspace) is not a
  // complete read: stop it, so it never counts toward removal (S1).
  if (w.pages === 0 && !w.starting_after && r.data.items.length === 0) {
    const live = await first<{ n: number }>(t,
      "SELECT COUNT(*) AS n FROM sdr_mh_mailboxes WHERE workspace = ?1 AND removed_at IS NULL", ws);
    const n = Number(live?.n ?? 0);
    if (n > 0) {
      await stop(t, sweep, ws, "empty_list", "empty_account_list", 200);
      if (await eventOncePerDay(t, sweep.id, ws, "empty_list", w.lane, DETAIL.empty_list(ws, n))) {
        console.warn(`${LOG} sweep_empty_list ${JSON.stringify({ sweep_id: sweep.id, workspace: ws, live: n })}`);
      }
      return;
    }
  }
  const items = r.data.items.filter((a) => a.email.includes("@"));
  const writes = items.length > 0
    ? [stmt(t, UPSERT_SQL, ws, sweep.id, t.nowIso, JSON.stringify(items.map((a) => accountRow(ws, a))))]
    : [];
  const next = r.data.next_starting_after;
  w.pages += 1;
  w.accounts += items.length;
  // An empty page or a cursor that does not move ends the list (no loop).
  if (!next || r.data.items.length === 0 || next === w.starting_after) {
    w.starting_after = null;
    w.phase = "analytics";
  } else {
    w.starting_after = next;
  }
  await save(t, sweep, writes);
}

/** The analytics window: MH_BOUNCE_WINDOW_DAYS days ending window_end. */
export function analyticsWindow(c: MhSweepCursor): { start: string; end: string } {
  const end = c.window_end;
  const start = new Date(Date.parse(`${end}T00:00:00Z`) - (MH_BOUNCE_WINDOW_DAYS - 1) * 86_400_000)
    .toISOString().slice(0, 10);
  return { start, end };
}

/** Next analytics batch of this sweep's sightings in `ws` (address keyset),
 *  or null when the workspace is through. */
async function nextAnalyticsBatch(t: MhTick, sweep: MhSweepRow, ws: string): Promise<string[] | null> {
  const w = sweep.cursor.workspaces[ws];
  const rows = await all<{ email: string }>(
    t,
    `SELECT email FROM sdr_mh_mailboxes WHERE workspace = ?1 AND seen_sweep_id = ?2 AND email > ?3
     ORDER BY email LIMIT ?4`,
    ws, sweep.id, w.analytics_after ?? "", w.batch,
  );
  if (rows.length === 0) return null;
  const { start, end } = analyticsWindow(sweep.cursor);
  return analyticsBatches(t.env, rows.map((r) => r.email), start, end, w.batch)[0] ?? null;
}

const ANALYTICS_SQL = `UPDATE sdr_mh_mailboxes SET sent_7d = j.s, bounced_7d = j.b, updated_at = ?1
  FROM (SELECT json_extract(value, '$.e') AS e, json_extract(value, '$.s') AS s,
               json_extract(value, '$.b') AS b FROM json_each(?2)) AS j
  WHERE sdr_mh_mailboxes.email = j.e`;

async function analyticsCall(t: MhTick, sweep: MhSweepRow, ws: string, key: string, emails: string[]): Promise<void> {
  const w = sweep.cursor.workspaces[ws];
  const { start, end } = analyticsWindow(sweep.cursor);
  const r = await dailyAccountAnalytics(t.env, key, emails, start, end);
  if (!r.ok) {
    // R2/R8: a too-long emails= list (414, or a 400 on a multi-address
    // batch) halves the batch for the rest of this sweep; nothing is lost.
    if ((r.error === "batch_too_large" || r.status === 400) && emails.length > 1) {
      w.batch = Math.max(1, Math.floor(emails.length / 2));
      console.warn(`${LOG} sweep_batch_halved ${JSON.stringify({ sweep_id: sweep.id, workspace: ws, batch: w.batch })}`);
      return save(t, sweep, []);
    }
    return stop(t, sweep, ws, stateFor(r), r.error, r.status || null);
  }
  const byEmail = new Map<string, typeof r.data>();
  for (const row of r.data) {
    const list = byEmail.get(row.email);
    if (list) list.push(row); else byEmail.set(row.email, [row]);
  }
  // Every address of the batch is written: no rows = 0 sent this week.
  const payload = emails.map((e) => {
    const b = bounceRate7d(byEmail.get(e) ?? [], end);
    return { e, s: b.sent, b: b.bounced };
  });
  w.analytics_after = emails[emails.length - 1];
  w.analytics_read = (w.analytics_read ?? 0) + emails.length;
  await save(t, sweep, [stmt(t, ANALYTICS_SQL, t.nowIso, JSON.stringify(payload))]);
}

/** One Instantly call (or a no-call phase change) for `ws`. */
async function step(t: MhTick, sweep: MhSweepRow, ws: string): Promise<"called" | "nocall" | "tick_spent"> {
  const w = sweep.cursor.workspaces[ws];
  const key = instantlyReadKey(t.env, ws);
  if (!key) {
    w.phase = "stopped"; w.state = "unconfigured";
    await save(t, sweep, []);
    return "nocall";
  }
  let emails: string[] | null = null;
  if (w.phase === "analytics") {
    emails = await nextAnalyticsBatch(t, sweep, ws);
    if (!emails) {
      w.phase = "done";
      await save(t, sweep, []);
      return "nocall";
    }
  }
  const spent = await spendCall(t, ws);
  if (spent === "tick") return "tick_spent";
  if (spent === "budget") {
    await stop(t, sweep, ws, "budget_exhausted", "budget_exhausted", null);
    return "nocall";
  }
  sweep.calls += 1;
  w.calls += 1;
  if (emails) await analyticsCall(t, sweep, ws, key, emails);
  else await accountsCall(t, sweep, ws, key);
  return "called";
}

const active = (w: MhWsCursor) => w.phase === "accounts" || w.phase === "analytics";

type SweepDbRow = { id: number; started_at: string; finished_at: string | null; status: MhSweepRow["status"]; calls: number; cursor_json: string };
const SWEEP_COLS = "id, started_at, finished_at, status, calls, cursor_json";
const toSweep = (r: SweepDbRow, cursor: MhSweepCursor): MhSweepRow =>
  ({ id: r.id, started_at: r.started_at, finished_at: r.finished_at, status: r.status, calls: r.calls, cursor });

/** Latest sweep of any status with its parsed cursor (routes, task 14). */
export async function readLatestSweep(env: Env): Promise<MhSweepRow | null> {
  const r = await env.DB.prepare(`SELECT ${SWEEP_COLS} FROM sdr_mh_sweeps ORDER BY id DESC LIMIT 1`).first<SweepDbRow>();
  const c = r ? parseCursor(r.cursor_json) : null;
  return r && c ? toSweep(r, c) : null;
}

/** IDLE -> RUNNING: one INSERT guarded by "nothing running" and "no start
 *  in the last MH_SWEEP_MINUTES" (a start exactly 15:00 ago allows it,
 *  14:59 does not). Born holding this tick's lease. */
async function startSweep(t: MhTick): Promise<MhSweepRow | null> {
  // S1: the cadence needs the latest sweep's cursor and the live counts.
  // Read only when a start is possible at all (2 statements, idle ticks).
  const last = await first<SweepDbRow>(t, `SELECT ${SWEEP_COLS} FROM sdr_mh_sweeps ORDER BY id DESC LIMIT 1`);
  if (last && (last.status === "running" || last.started_at > isoMinus(t.now, MH_SWEEP_MINUTES))) return null;
  const prevCursor = last ? parseCursor(last.cursor_json) : null;
  const counts = await all<{ workspace: string; n: number }>(
    t, "SELECT workspace, COUNT(*) AS n FROM sdr_mh_mailboxes WHERE removed_at IS NULL GROUP BY workspace",
  );
  const live = Object.fromEntries(counts.map((r) => [r.workspace, Number(r.n)]));
  const cursor = initialCursor(t.env, t.now, last && prevCursor ? { started_at: last.started_at, cursor: prevCursor } : null, live);
  // Nothing due (every keyed workspace resting): no sweep row at all, so a
  // finished sweep always read something (A2 baseline, last_ok_at).
  const keyedAny = Object.values(cursor.workspaces).some((w) => w.state !== "unconfigured");
  if (keyedAny && !readsAny(cursor)) return null;
  cursor.lease_by = t.token;
  cursor.lease_until = isoPlus(t.now, MH_SWEEP_LEASE_MINUTES);
  const r = await first<SweepDbRow>(
    t,
    `INSERT INTO sdr_mh_sweeps (started_at, status, cursor_json, calls)
     SELECT ?1, 'running', ?2, 0
     WHERE NOT EXISTS (SELECT 1 FROM sdr_mh_sweeps WHERE status = 'running')
       AND NOT EXISTS (SELECT 1 FROM sdr_mh_sweeps WHERE started_at > ?3)
     RETURNING ${SWEEP_COLS}`,
    t.nowIso, JSON.stringify(cursor), isoMinus(t.now, MH_SWEEP_MINUTES),
  );
  if (!r) return null;
  const cadence = Object.fromEntries(Object.entries(cursor.workspaces).map(([ws, w]) => [ws, w.cadence_min]));
  const resting = Object.keys(cursor.workspaces).filter((ws) => cursor.workspaces[ws].phase === "resting");
  console.warn(`${LOG} sweep_started ${JSON.stringify({ sweep_id: r.id, cadence, resting })}`);
  return toSweep(r, cursor);
}

/** RUNNING (continued): take the tick lease by CAS, or stay out. */
async function continueSweep(t: MhTick): Promise<MhSweepRow | "busy" | null> {
  const r = await first<SweepDbRow>(t, `SELECT ${SWEEP_COLS} FROM sdr_mh_sweeps WHERE status = 'running' ORDER BY id LIMIT 1`);
  if (!r) return null;
  const cursor = parseCursor(r.cursor_json);
  if (!cursor) {
    await run(t, "UPDATE sdr_mh_sweeps SET status = 'abandoned', finished_at = ?1, notes = 'unreadable cursor' WHERE id = ?2", t.nowIso, r.id);
    return null;
  }
  const until = isoPlus(t.now, MH_SWEEP_LEASE_MINUTES);
  const res = await run(
    t,
    `UPDATE sdr_mh_sweeps SET cursor_json = json_set(cursor_json, '$.lease_by', ?1, '$.lease_until', ?2)
     WHERE id = ?3 AND status = 'running'
       AND (json_extract(cursor_json, '$.lease_until') IS NULL OR json_extract(cursor_json, '$.lease_until') <= ?4)`,
    t.token, until, r.id, t.nowIso,
  );
  if (!changed(res)) return "busy";
  cursor.lease_by = t.token;
  cursor.lease_until = until;
  return toSweep(r, cursor);
}

// ── Scoring sub-phase (TASK-004-009; spec 5, 8, 9, 10.1) ─────────────────
//
// Runs in the ticks after no workspace is reading. Stages, each keyset-paged
// and budgeted against SWEEP_STMTS_CAP (plan decision 5: a
// 6,200-mailbox fleet is SPREAD OVER TICKS via cursor.scoring, the cap is
// never raised; pinned by SWEEP-SL-006):
//   mailboxes (100/page) -> removal (1 batch) -> domains (100/page) -> fleet -> done
// - Only mailboxes of completedWorkspaces() (phase done) are scored and only
//   they advance level, prev_level, bench counters and events (C5). Stale
//   workspaces keep every stored value (frozen), and their domains too.
// - Every rule is mailboxhealth.ts's (scoreMailbox, rollupDomain, fleetHp,
//   shadowBenchDecision, damageEvents with the configured weights (F2),
//   badgesFor); this code only reads inputs and persists outputs.
// - prev = snapshot_json, the MhSnapshot the last scoring wrote (migration
//   0029, ex-0031): the accounts upsert overwrites the raw status columns first.
//   NULL = first sighting (C3). A domain snapshot carries the effective DNS
//   = last NON-unknown value per record (H2).
// - Removal: absent from MH_REMOVED_SWEEPS COMPLETE sweeps of its own
//   workspace (S1). Moved: prev_workspace from the upsert (L2).
// - domain_red alerts via isAlertBaseline/shouldAlertDomainRed (A2, K4); the
//   first scored sweep queues none, level_red feed events still land (C3).
// - Timestamps of one scoring run come from cursor.scoring.at, so a tick
//   retried after a failed batch writes the same level_since (same alert key).
// - Writes are batched with the lease-guarded cursor save; replays are
//   no-ops (last_scored_sweep_id, snapshot.sweep, event NOT EXISTS guard).

type ScoreStage = "mailboxes" | "removal" | "domains" | "fleet" | "done";
interface ScoringCursor {
  stage: ScoreStage;
  after: string;
  at: string;
  day: string;
  completed: string[];
  weights: MhWeights;
  baseline: boolean;
  scored: number;
  domains: number;
  events: number;
  alerts: number;
}

/** Rows per json_each statement (spec 7 write cost). */
const SCORE_PAGE = 100;
/** Read + events + update + history + cursor save. */
const MAILBOX_PAGE_COST = 5;
/** Three reads; then events + upsert + history + save (+1 per alert). */
const DOMAIN_READS = 3;
const DOMAIN_WRITES = 4;
/** The finishing UPDATE (or the lease release) of runMailboxHealthSweep. */
const FINISH_RESERVE = 2;
const fits = (t: MhTick, n: number) => t.stmts + n + FINISH_RESERVE <= SWEEP_STMTS_CAP;
const DAY_MIN = 1440;
const DNS_KEYS = ["spf", "dkim", "dmarc"] as const;

/** Snapshot as stored: MhSnapshot plus the sweep that wrote it. */
type StoredSnapshot = MhSnapshot & { sweep?: number };

function parseJson<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** H2: a record's current state unless unknown, else the last known one. */
function effectiveDns(cur: Partial<Record<keyof MhDns, string | null>> | null, snap: StoredSnapshot | null): MhDns {
  const out = {} as MhDns;
  for (const k of DNS_KEYS) {
    const v = (cur?.[k] ?? "unknown") as MhDnsState;
    out[k] = v !== "unknown" ? v : snap?.dns?.[k] ?? "unknown";
  }
  return out;
}

const SAME = (col: string) => `${col} IN (m.email, lower(m.email))`;
/** One page of this sweep's sightings in completed workspaces, not yet
 *  scored, with their D1-side signals and the domain's DNS row. */
export const SCORE_MB_SQL = `SELECT m.email, m.workspace, m.domain, m.lane, m.status, m.warmup_status, m.warmup_score,
    m.sent_7d, m.bounced_7d, m.level, m.level_since, m.red_streak, m.bench, m.bench_since, m.bench_event_at,
    m.snapshot_json, m.prev_workspace,
    (SELECT COUNT(*) FROM sdr_mh_spam_reports r WHERE ${SAME("r.eaccount")} AND r.received_at >= ?3) AS spam_14d,
    (SELECT COUNT(*) FROM sdr_mh_spam_reports r WHERE r.received_at >= ?3
       AND (r.eaccount IS NULL OR NOT ${SAME("r.eaccount")})
       AND (r.domain = m.domain OR substr(r.eaccount, instr(r.eaccount, '@') + 1) = m.domain)
       AND (r.attribution IS NULL OR r.attribution <> 'unattributed')) AS sibling_spam,
    (SELECT COUNT(*) FROM sdr_sent_replies s WHERE ${SAME("s.eaccount")} AND s.created_at >= ?4
       AND s.error LIKE 'instantly_404%') AS threads_gone_7d,
    d.spf, d.dkim, d.dmarc, d.snapshot_json AS domain_snapshot,
    (SELECT b.state FROM sdr_mh_dbl b WHERE b.domain = m.domain) AS dbl_state
  FROM sdr_mh_mailboxes m LEFT JOIN sdr_mh_domains d ON d.domain = m.domain
  WHERE m.seen_sweep_id = ?1 AND m.email > ?2 AND m.removed_at IS NULL
    AND m.workspace IN (SELECT value FROM json_each(?5))
    AND (m.last_scored_sweep_id IS NULL OR m.last_scored_sweep_id <> ?1)
  ORDER BY m.email LIMIT ?6`;

const jx = (k: string) => `json_extract(value, '$.${k}')`;
const SCORE_MB_UPDATE_SQL = `UPDATE sdr_mh_mailboxes SET spam_14d = j.s14, threads_gone_7d = j.tg, score = j.sc,
    level = j.lv, prev_level = j.pl, level_since = j.ls, components_json = j.c, component_levels_json = j.cl,
    snapshot_json = j.sn, badges_json = j.bg, red_streak = j.rs, bench = j.b, bench_since = j.bs,
    bench_event_at = j.be, prev_workspace = NULL, last_scored_sweep_id = ?1, updated_at = ?2
  FROM (SELECT ${jx("e")} AS e, ${jx("s14")} AS s14, ${jx("tg")} AS tg, ${jx("sc")} AS sc, ${jx("lv")} AS lv,
          ${jx("pl")} AS pl, ${jx("ls")} AS ls, ${jx("c")} AS c, ${jx("cl")} AS cl, ${jx("sn")} AS sn,
          ${jx("bg")} AS bg, ${jx("rs")} AS rs, ${jx("b")} AS b, ${jx("bs")} AS bs, ${jx("be")} AS be
        FROM json_each(?3)) AS j
  WHERE sdr_mh_mailboxes.email = j.e
    AND (sdr_mh_mailboxes.last_scored_sweep_id IS NULL OR sdr_mh_mailboxes.last_scored_sweep_id <> ?1)`;

/** Last value of the UTC day per (scope, key) (HIST-001/002). */
const HISTORY_SQL = `INSERT INTO sdr_mh_history (scope, key, day, score, level)
  SELECT ?1, ${jx("k")}, ?2, ${jx("sc")}, ${jx("lv")} FROM json_each(?3) WHERE true
  ON CONFLICT(scope, key, day) DO UPDATE SET score = excluded.score, level = excluded.level`;

/** Feed rows; a replayed batch of the same sweep inserts nothing twice. */
const EVENTS_SQL = `INSERT INTO sdr_mh_events (at, kind, severity, hp_delta, workspace, lane, domain, email, detail, shadow, sweep_id)
  SELECT ?1, ${jx("k")}, ${jx("sv")}, ${jx("hp")}, ${jx("ws")}, ${jx("ln")}, ${jx("d")}, ${jx("e")}, ${jx("dt")}, ${jx("sh")}, ?2
  FROM json_each(?3) AS v
  WHERE NOT EXISTS (SELECT 1 FROM sdr_mh_events x WHERE x.domain = json_extract(v.value, '$.d')
    AND x.sweep_id = ?2 AND x.kind = json_extract(v.value, '$.k') AND x.email IS json_extract(v.value, '$.e'))`;

const DOMAIN_UPSERT_SQL = `INSERT INTO sdr_mh_domains (domain, workspace, lane, mailboxes, rated, score, level, prev_level,
    level_since, components_json, component_levels_json, snapshot_json, badges_json, updated_at)
  SELECT ${jx("d")}, ${jx("ws")}, ${jx("ln")}, ${jx("n")}, ${jx("r")}, ${jx("sc")}, ${jx("lv")}, ${jx("pl")},
    ${jx("ls")}, ${jx("c")}, ${jx("cl")}, ${jx("sn")}, ${jx("bg")}, ?1 FROM json_each(?2) WHERE true
  ON CONFLICT(domain) DO UPDATE SET workspace = excluded.workspace, lane = excluded.lane,
    mailboxes = excluded.mailboxes, rated = excluded.rated, score = excluded.score, level = excluded.level,
    prev_level = excluded.prev_level, level_since = excluded.level_since, components_json = excluded.components_json,
    component_levels_json = excluded.component_levels_json, snapshot_json = excluded.snapshot_json,
    badges_json = excluded.badges_json, updated_at = excluded.updated_at`;

async function startScoring(t: MhTick, sweep: MhSweepRow): Promise<ScoringCursor> {
  const w = await first<{ value: string }>(t, "SELECT value FROM sdr_settings WHERE key = 'mailbox_health.weights'");
  const weights = resolveWeights(w?.value ?? null).weights;
  benchMode(t.env.MH_BENCH_MODE); // v1: always shadow; logs bench_mode_unsupported (SWEEP-RO-004)
  t.stmts += 1; // isAlertBaseline's own SELECT
  const baseline = await isAlertBaseline(t.env, sweep.id);
  const sc: ScoringCursor = {
    stage: "mailboxes", after: "", at: t.nowIso, day: t.day, completed: completedWorkspaces(sweep.cursor),
    weights: { ...weights }, baseline, scored: 0, domains: 0, events: 0, alerts: 0,
  };
  sweep.cursor.scoring = sc as unknown as Record<string, unknown>;
  return sc;
}

interface ScoreMbRow {
  email: string; workspace: string; domain: string; lane: string;
  status: number | null; warmup_status: number | null; warmup_score: number | null;
  sent_7d: number | null; bounced_7d: number | null; level: MhLevel; level_since: string | null;
  red_streak: number; bench: MhBench; bench_since: string | null; bench_event_at: string | null;
  snapshot_json: string | null; prev_workspace: string | null;
  spam_14d: number; sibling_spam: number; threads_gone_7d: number;
  spf: string | null; dkim: string | null; dmarc: string | null; domain_snapshot: string | null;
  /** sdr_mh_dbl.state of the domain, null when never checked. */
  dbl_state: string | null;
}

type EventRow = { k: string; sv: string; hp: number | null; ws: string | null; ln: string | null; d: string; e: string | null; dt: string; sh: 0 | 1 };

const benchText = (reason: string | null) =>
  reason === "red_sweeps" ? `Would pause (red ${MH_BENCH_RED_SWEEPS} sweeps)`
    : reason === "dbl_listed" ? "Would pause (domain on Spamhaus DBL)" : "Would pause (hard damage)";

/** Score one mailbox row with the pure model; return its writes. */
function scoreOne(sc: ScoringCursor, r: ScoreMbRow) {
  const prev = parseJson<StoredSnapshot>(r.snapshot_json);
  const dns = effectiveDns(r, parseJson<StoredSnapshot>(r.domain_snapshot));
  const dbl = r.dbl_state === "listed";
  const s = scoreMailbox({
    sent_7d: r.sent_7d, bounced_7d: r.bounced_7d, spam_14d: r.spam_14d, sibling_spam: r.sibling_spam > 0,
    threads_gone_7d: r.threads_gone_7d, status: r.status, warmup_status: r.warmup_status,
    warmup_score: r.warmup_score, dns, dbl_listed: dbl,
  }, sc.weights);
  const next: MhSnapshot = {
    scope: "mailbox", score: s.score, level: s.level, components: s.components, status: r.status,
    warmup_status: r.warmup_status, warmup_score: r.warmup_score, threads_gone_7d: r.threads_gone_7d,
    bounce_rate: s.bounce_rate,
  };
  const bench = shadowBenchDecision(
    prev ? { bench: r.bench, red_streak: r.red_streak, bench_event_at: r.bench_event_at } : null,
    { level: s.level, hard_damage: s.hard_damage, status: r.status, at: sc.at, dbl_listed: dbl },
  );
  const ev = (k: string, sv: string, hp: number | null, dt: string, sh: 0 | 1 = 0): EventRow =>
    ({ k, sv, hp, ws: r.workspace, ln: r.lane, d: r.domain, e: r.email, dt: dt.slice(0, MH_EVENT_DETAIL_MAX), sh });
  const events: EventRow[] = damageEvents(prev, next, sc.weights).map((e) => ev(e.kind, e.severity, e.hp_delta, e.detail));
  if (bench.event) events.push(ev("would_bench", "info", null, benchText(bench.reason), 1));
  if (r.prev_workspace && r.prev_workspace !== r.workspace) {
    events.push(ev("moved", "info", null, `Moved from ${r.prev_workspace} to ${r.workspace}`));
  }
  const upd = {
    e: r.email, s14: r.spam_14d, tg: r.threads_gone_7d, sc: s.score, lv: s.level, pl: prev ? prev.level : null,
    ls: !prev || prev.level !== s.level ? sc.at : r.level_since ?? sc.at,
    c: s.components, cl: s.component_levels, sn: next, bg: badgesFor({ level: s.level, bench: bench.bench, dbl }),
    rs: bench.red_streak, b: bench.bench, bs: bench.bench === r.bench ? r.bench_since : bench.bench === "none" ? null : sc.at,
    be: bench.bench_event_at,
  };
  return { upd, hist: { k: r.email, sc: s.score, lv: s.level }, events };
}

async function scoreMailboxPage(t: MhTick, sweep: MhSweepRow, sc: ScoringCursor): Promise<boolean> {
  if (!fits(t, MAILBOX_PAGE_COST)) return false;
  const at = new Date(sc.at);
  const rows = await all<ScoreMbRow>(
    t, SCORE_MB_SQL, sweep.id, sc.after, isoMinus(at, MH_SPAM_WINDOW_DAYS * DAY_MIN),
    isoMinus(at, MH_THREADS_WINDOW_DAYS * DAY_MIN), JSON.stringify(sc.completed), SCORE_PAGE,
  );
  if (rows.length === 0) {
    sc.stage = "removal"; sc.after = "";
    return true;
  }
  const out = rows.map((r) => scoreOne(sc, r));
  const events = out.flatMap((o) => o.events);
  sc.after = rows[rows.length - 1].email;
  sc.scored += rows.length;
  sc.events += events.length;
  if (rows.length < SCORE_PAGE) { sc.stage = "removal"; sc.after = ""; }
  const writes = events.length > 0 ? [stmt(t, EVENTS_SQL, t.nowIso, sweep.id, JSON.stringify(events))] : [];
  writes.push(
    stmt(t, SCORE_MB_UPDATE_SQL, sweep.id, t.nowIso, JSON.stringify(out.map((o) => o.upd))),
    stmt(t, HISTORY_SQL, "mailbox", sc.day, JSON.stringify(out.map((o) => o.hist))),
  );
  await save(t, sweep, writes);
  return true;
}

/** S1: a mailbox of a COMPLETED workspace that this sweep did not see counts
 *  one more missing sweep; at MH_REMOVED_SWEEPS it is removed (kept, hidden)
 *  with one info event. Failed workspaces never count (HIST-005). */
async function removalStep(t: MhTick, sweep: MhSweepRow, sc: ScoringCursor): Promise<boolean> {
  if (!fits(t, 3)) return false;
  const missing = `workspace IN (SELECT value FROM json_each(?1)) AND removed_at IS NULL
    AND (seen_sweep_id IS NULL OR seen_sweep_id <> ?2)
    AND (last_scored_sweep_id IS NULL OR last_scored_sweep_id <> ?2)`;
  const ws = JSON.stringify(sc.completed);
  const detail = `Not in its Instantly workspace for ${MH_REMOVED_SWEEPS} complete sweeps: removed`;
  sc.stage = "domains"; sc.after = "";
  await save(t, sweep, [
    stmt(t, `INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, domain, email, detail, shadow, sweep_id)
             SELECT ?3, 'removed', 'info', workspace, lane, domain, email, ?4, 0, ?2 FROM sdr_mh_mailboxes
             WHERE ${missing} AND missing_sweeps + 1 >= ?5`, ws, sweep.id, t.nowIso, detail, MH_REMOVED_SWEEPS),
    stmt(t, `UPDATE sdr_mh_mailboxes SET missing_sweeps = missing_sweeps + 1, last_scored_sweep_id = ?2,
             removed_at = CASE WHEN missing_sweeps + 1 >= ?4 THEN ?3 ELSE NULL END, updated_at = ?3
             WHERE ${missing}`, ws, sweep.id, sc.at, MH_REMOVED_SWEEPS),
  ]);
  return true;
}

interface DomMbRow {
  domain: string; workspace: string; lane: string; status: number | null; sent_7d: number | null;
  bounced_7d: number | null; score: number | null; components_json: string | null; bench: MhBench;
  spam_14d: number; threads_gone_7d: number; dbl_state: string | null;
}
interface DomRow {
  domain: string; workspace: string | null; lane: string; level_since: string | null;
  spf: string | null; dkim: string | null; dmarc: string | null; snapshot_json: string | null;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Short human reasons for a domain_red alert (mockup F wording). */
function redReasons(mbs: DomMbRow[], dns: MhDns, badges: string[]): string[] {
  const out: string[] = [];
  if (badges.includes("dbl_listed")) out.push("on the Spamhaus DBL");
  const sum = (f: (m: DomMbRow) => number | null) => mbs.reduce((a, m) => a + (f(m) ?? 0), 0);
  const spam = sum((m) => m.spam_14d);
  if (spam > 0) out.push(plural(spam, "spam report"));
  const sent = sum((m) => m.sent_7d);
  const bounced = sum((m) => m.bounced_7d);
  if (sent >= MH_MIN_SENDS && bounced / sent > MH_BOUNCE_GOOD_RATE) {
    out.push(`bounce ${(Math.round((bounced / sent) * 1000) / 10).toFixed(1)} % (7 d)`);
  }
  const gone = sum((m) => m.threads_gone_7d);
  if (gone > 0) out.push(`${plural(gone, "thread")} gone`);
  const dead = mbs.filter((m) => m.status === -1 || m.status === -3).length;
  if (dead > 0) out.push(`${dead} ${dead === 1 ? "mailbox" : "mailboxes"} cannot send`);
  if (dns.spf === "fail") out.push("SPF missing");
  if (dns.dkim === "fail") out.push("DKIM missing");
  if (badges.includes("dmarc_missing")) out.push("DMARC missing");
  return out;
}

/** The domain's workspace = most common among its mailboxes (ties: name). */
function majority(domain: string, mbs: DomMbRow[], fallback: string | null): { ws: string | null; lane: string | null } {
  const n = new Map<string, number>();
  for (const m of mbs) n.set(m.workspace, (n.get(m.workspace) ?? 0) + 1);
  const ws = [...n.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? fallback;
  const lane = mbs.find((m) => m.workspace === ws)?.lane ?? (ws ? mhLaneFor(ws, domain) : null);
  return { ws, lane };
}

/** Roll up one page of domains touched by this sweep (scored or removal-
 *  counted mailboxes). A domain whose workspace did not finish stays frozen
 *  (C5). Alerts are queued BEFORE the batch (same key on a retry) and the
 *  page is cut short when its alerts would cross the tick's budget. */
async function scoreDomainPage(t: MhTick, sweep: MhSweepRow, sc: ScoringCursor): Promise<boolean> {
  if (!fits(t, DOMAIN_READS + DOMAIN_WRITES + 1)) return false;
  const names = (await all<{ domain: string }>(
    t, `SELECT DISTINCT domain FROM sdr_mh_mailboxes WHERE last_scored_sweep_id = ?1 AND domain > ?2
        ORDER BY domain LIMIT ?3`, sweep.id, sc.after, SCORE_PAGE,
  )).map((r) => r.domain);
  if (names.length === 0) {
    sc.stage = "fleet"; sc.after = "";
    return true;
  }
  const list = JSON.stringify(names);
  const mbs = await all<DomMbRow>(
    t, `SELECT domain, workspace, lane, status, sent_7d, bounced_7d, score, components_json, bench, spam_14d,
          threads_gone_7d, (SELECT b.state FROM sdr_mh_dbl b WHERE b.domain = sdr_mh_mailboxes.domain) AS dbl_state
          FROM sdr_mh_mailboxes WHERE domain IN (SELECT value FROM json_each(?1)) AND removed_at IS NULL`, list,
  );
  const doms = new Map((await all<DomRow>(
    t, `SELECT domain, workspace, lane, level_since, spf, dkim, dmarc, snapshot_json FROM sdr_mh_domains
        WHERE domain IN (SELECT value FROM json_each(?1))`, list,
  )).map((d) => [d.domain, d]));
  const byDomain = new Map<string, DomMbRow[]>();
  for (const m of mbs) (byDomain.get(m.domain) ?? byDomain.set(m.domain, []).get(m.domain)!).push(m);

  const ups: Record<string, unknown>[] = [];
  const hist: Record<string, unknown>[] = [];
  const events: EventRow[] = [];
  const alerts: { key: string; payload: DomainRedPayload }[] = [];
  let last = sc.after;
  for (const name of names) {
    const dom = doms.get(name) ?? null;
    const list2 = byDomain.get(name) ?? [];
    const prev = parseJson<StoredSnapshot>(dom?.snapshot_json);
    const { ws, lane } = majority(name, list2, dom?.workspace ?? null);
    const stale = ws !== null && !sc.completed.includes(ws);
    if (stale || prev?.sweep === sweep.id) { last = name; continue; }
    const dns = effectiveDns(dom, prev);
    const dbl = list2.some((m) => m.dbl_state === "listed");
    const roll = rollupDomain(
      list2.map((m) => ({ sent_7d: m.sent_7d, score: m.score, components: parseJson<MhComponents>(m.components_json) })), dns,
      { dbl_listed: dbl },
    );
    const next: StoredSnapshot = { scope: "domain", score: roll.score, level: roll.level, components: roll.components, dns, sweep: sweep.id };
    const prevLevel = prev ? prev.level : null;
    const since = !prev || prev.level !== roll.level ? sc.at : dom?.level_since ?? sc.at;
    const badges = badgesFor({
      level: roll.level, dmarc: dns.dmarc, dbl,
      would_bench: list2.filter((m) => m.bench === "would_bench").length, paused: list2.filter((m) => m.bench === "paused").length,
    });
    const alert = shouldAlertDomainRed({ level: roll.level, prevLevel, rated: roll.rated > 0, stale, baseline: sc.baseline });
    if (!fits(t, DOMAIN_WRITES + alerts.length + (alert ? 1 : 0))) break;
    if (alert) {
      alerts.push({ key: alertKeys.domainRed(name, since), payload: { domain: name, lane, workspace: ws, score: roll.score, reasons: redReasons(list2, dns, badges) } });
    }
    for (const e of damageEvents(prev, next, sc.weights)) {
      events.push({ k: e.kind, sv: e.severity, hp: e.hp_delta, ws, ln: lane, d: name, e: null, dt: e.detail.slice(0, MH_EVENT_DETAIL_MAX), sh: 0 });
    }
    ups.push({
      d: name, ws, ln: lane ?? "unmapped", n: roll.mailboxes, r: roll.rated, sc: roll.score, lv: roll.level, pl: prevLevel,
      ls: since, c: roll.components, cl: roll.component_levels, sn: next, bg: badges,
    });
    hist.push({ k: name, sc: roll.score, lv: roll.level });
    last = name;
  }
  if (last === sc.after) return false; // not even one domain fits: next tick
  for (const a of alerts) {
    t.stmts += 1; // queueAlert's own INSERT
    if (await queueAlert(t.env, "domain_red", a.key, a.payload, t.now)) sc.alerts += 1;
  }
  sc.after = last;
  sc.domains += ups.length;
  sc.events += events.length;
  if (names.length < SCORE_PAGE && last === names[names.length - 1]) { sc.stage = "fleet"; sc.after = ""; }
  const writes = events.length > 0 ? [stmt(t, EVENTS_SQL, t.nowIso, sweep.id, JSON.stringify(events))] : [];
  if (ups.length > 0) {
    writes.push(
      stmt(t, DOMAIN_UPSERT_SQL, t.nowIso, JSON.stringify(ups)),
      stmt(t, HISTORY_SQL, "domain", sc.day, JSON.stringify(hist)),
    );
  }
  await save(t, sweep, writes);
  return true;
}

/** Fleet HP over every non-removed mailbox (frozen ones keep their score),
 *  one history row per UTC day. */
async function scoreFleetStep(t: MhTick, sweep: MhSweepRow, sc: ScoringCursor): Promise<boolean> {
  if (!fits(t, 2)) return false;
  const rows = await all<{ score: number | null; last_seen_at: string | null }>(
    t, "SELECT score, last_seen_at FROM sdr_mh_mailboxes WHERE removed_at IS NULL",
  );
  const f = fleetHp(rows, t.nowIso);
  sc.stage = "done";
  await save(t, sweep, [stmt(t, HISTORY_SQL, "fleet", sc.day, JSON.stringify([{ k: "fleet", sc: f.hp, lv: levelFor(f.hp) }]))]);
  console.warn(`${LOG} sweep_scored ${JSON.stringify({
    sweep_id: sweep.id, scored: sc.scored, domains: sc.domains, events: sc.events, alerts: sc.alerts,
    baseline: sc.baseline, frozen: Object.keys(sweep.cursor.workspaces).filter((ws) => !sc.completed.includes(ws)),
    hp: f.hp, red: f.red, yellow: f.yellow, green: f.green, unrated: f.unrated,
  })}`);
  return true;
}

const SCORE_STAGES: Record<Exclude<ScoreStage, "done">, (t: MhTick, s: MhSweepRow, sc: ScoringCursor) => Promise<boolean>> = {
  mailboxes: scoreMailboxPage, removal: removalStep, domains: scoreDomainPage, fleet: scoreFleetStep,
};

/** The SCORING sub-phase, called once per tick after every
 *  workspace is done|stopped. Works stage by stage while the tick's D1
 *  budget allows (progress in sweep.cursor.scoring, saved with each page)
 *  and returns true once the fleet row is written; the sweep then
 *  completes. Only completedWorkspaces() advance (C5, S1). */
export async function scoreSweepStep(t: MhTick, sweep: MhSweepRow): Promise<boolean> {
  let sc = sweep.cursor.scoring as unknown as ScoringCursor | undefined;
  if (!sc || typeof sc.stage !== "string") {
    if (!fits(t, 2 + MAILBOX_PAGE_COST)) return false;
    sc = await startScoring(t, sweep);
  }
  while (sc.stage !== "done") {
    if (!(await SCORE_STAGES[sc.stage](t, sweep, sc))) return false;
  }
  return true;
}

/** Lease-guarded cursor save for the scoring hook (task 9). */
export const saveSweep = save;

let unmigratedLogged = false;

/** The minute-cron entry point (own waitUntil in index.ts). Never throws.
 *  The read/scoring phase first (capped at SWEEP_STMTS_CAP), then the
 *  tick maintenance of mhmaint.ts on the SAME tick (shared call share and
 *  statement count): dns, spam resolve, spike, stall, flush, prune, each
 *  isolated. Skipped only when the tables are missing (R15). */
export async function runMailboxHealthSweep(env: Env, now: Date = new Date()): Promise<MhSweepResult> {
  const t = newTick(env, now);
  const r = await sweepPhase(t);
  if (r.outcome !== "unmigrated") await runTickMaintenance(t, spendCall);
  return { ...r, calls: MH_CALLS_PER_TICK - t.callsLeft, statements: t.stmts };
}

async function sweepPhase(t: MhTick): Promise<MhSweepResult> {
  const now = t.now;
  let sweep: MhSweepRow | null = null;
  const result = (outcome: MhSweepResult["outcome"]): MhSweepResult => ({
    outcome, sweep_id: sweep?.id ?? null, status: sweep?.status ?? null,
    calls: MH_CALLS_PER_TICK - t.callsLeft, statements: t.stmts,
  });
  try {
    // RUNNING -> ABANDONED at MH_ABANDON_MINUTES (29 min still continues).
    const ab = await run(
      t,
      `UPDATE sdr_mh_sweeps SET status = 'abandoned', finished_at = ?1, notes = 'abandoned: running ${MH_ABANDON_MINUTES} min'
       WHERE status = 'running' AND started_at <= ?2`,
      t.nowIso, isoMinus(now, MH_ABANDON_MINUTES),
    );
    if ((ab.meta?.changes ?? 0) > 0) console.warn(`${LOG} sweep_abandoned ${JSON.stringify({ n: ab.meta.changes })}`);
    const cont = await continueSweep(t);
    if (cont === "busy") return result("busy");
    sweep = cont ?? (await startSweep(t));
    if (!sweep) return result("idle");
    const s = sweep;

    const order = Object.keys(s.cursor.workspaces);
    tick: for (;;) {
      const live = order.filter((ws) => active(s.cursor.workspaces[ws]));
      if (live.length === 0) break;
      for (const ws of live) {
        if (t.callsLeft <= 0) break tick;
        if (t.stmts + STMTS_PER_CALL + STMTS_RESERVE > SWEEP_STMTS_CAP) break tick;
        if ((await step(t, s, ws)) === "tick_spent") break tick;
      }
    }

    const reading = order.some((ws) => active(s.cursor.workspaces[ws]));
    if (!reading && (await scoreSweepStep(t, s))) {
      s.status = sweepOutcome(s.cursor);
      s.finished_at = t.nowIso;
      s.cursor.lease_by = null;
      s.cursor.lease_until = null;
      const fin = await run(
        t,
        `UPDATE sdr_mh_sweeps SET status = ?1, finished_at = ?2, cursor_json = ?3, calls = ?4
         WHERE id = ?5 AND status = 'running' AND json_extract(cursor_json, '$.lease_by') = ?6`,
        s.status, s.finished_at, JSON.stringify(s.cursor), s.calls, s.id, t.token,
      );
      if (!changed(fin)) throw new LeaseLost();
      console.warn(`${LOG} sweep_finished ${JSON.stringify({ sweep_id: s.id, status: s.status, calls: s.calls })}`);
      return result("finished");
    }
    // Hand the lease back so the next tick need not wait for it to expire.
    s.cursor.lease_by = null;
    s.cursor.lease_until = null;
    await save(t, s, []);
    return result("progress");
  } catch (e) {
    if (e instanceof LeaseLost) return result("busy");
    const msg = String(e);
    if (/no such table/i.test(msg)) {
      if (!unmigratedLogged) {
        unmigratedLogged = true;
        console.warn(`${LOG} sweep_unmigrated ${JSON.stringify({ error: msg.slice(0, 120) })}`);
      }
      return result("unmigrated");
    }
    console.warn(`${LOG} sweep_failed ${JSON.stringify({ error: msg.slice(0, 200) })}`);
    if (sweep) await releaseLease(t, sweep.id);
    return result("error");
  }
}
