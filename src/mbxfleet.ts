// Mailbox Health read routes: sweep status, workspace banners, fleet HP
// (spec 6, mockups A/C/G, decisions S2/S3/U1).
//
// WHY THIS FILE EXISTS: the screen must say, without guessing, whether the
// numbers it shows are fresh. That judgement (workspace state, banner
// wording and fix, stale flags, "6 min ago") is made HERE from the sweep
// rows; the SPA only paints it.
// - Only MH_WORKSPACES are listed: a stale cursor entry or row naming any
//   other workspace (inlume / bryt, folded into westpeak 2026-11-02;
//   salescanyon_ws2, dropped 2026-11-02) is never shown or counted
//   (MH_WORKSPACES_SQL in every MH read).
// - Workspace state: no read key -> unconfigured (S3: never a
//   failure). Else the state the RUNNING sweep already settled for it
//   (phase done|stopped), else the last finished sweep's, else ok.
// - last_ok_at: newest finished sweep (of the last MH_LAST_OK_SWEEPS) where
//   the workspace read cleanly; if none, the newest last_seen_at of its
//   live mailboxes (the last time its accounts were read).
// - A workspace is STALE when last_ok_at is missing or older than its own
//   threshold: staleMinutesFor(cadence) (S1/II3: a workspace read every 30
//   min is not stale between its own reads); every card / mailbox of a stale
//   workspace is stale. Counts use the same rule as the rows (S9).
// - S2: workspaces_keyed counts only workspaces with a key.
// Two statements for the sweep status, one for fleet counts. D1 only.

import { instantlyReadKey } from "./instantly";
import { roundHp } from "./mailboxhealth";
import { agoText, utcText } from "./mbxfeed";
import { parseCursor, staleMinutesFor, type MhSweepCursor, type MhWsCursor, type MhWsState } from "./mhsweep";
import { mhLaneFor } from "./mhlane";
import {
  MH_BAR_ACCOUNTS_PCT, MH_BAR_ANALYTICS_FROM_PCT, MH_DAILY_CALLS_PER_WORKSPACE, MH_LAST_OK_SWEEPS, MH_SWEEP_MINUTES, MH_WORKSPACES,
  MH_WORKSPACES_SQL, type Env,
} from "./types";

export interface MhBanner { level: "error" | "warn"; text: string; fix: string }

export interface WsStatus {
  workspace: string; lane: string; state: MhWsState; calls_today: number;
  last_ok_at: string | null; stale: boolean; stale_mailboxes: number; banner: MhBanner | null;
  /** S1: minutes between this workspace's reads, its stale threshold, and
   *  the words for both ("read every 30 min"). */
  cadence_min: number; stale_after_min: number; cadence_text: string;
}

export interface SweepStatus {
  status: "never" | "running" | "complete" | "partial";
  last_status: "complete" | "partial" | null;
  ever_completed: boolean;
  started_at: string | null;
  completed_at: string | null;
  ago_text: string | null;
  time_text: string | null;
  progress: { done: number; total: number; workspaces: { workspace: string; phase: string; read: number; bar_pct: number }[] } | null;
  workspaces: WsStatus[];
  workspaces_keyed: number;
  workspaces_ok: number;
  calls_today: number;
  /** S1: workspaces read less often than every sweep, e.g. "westpeak read
   *  every 30 min (daily call budget)"; null when all read every sweep. */
  cadence_text: string | null;
}

/** Server-written banner per non-ok workspace (mockup G, R12). */
export function bannerFor(
  ws: string, lane: string, state: MhWsState, lastOkAt: string | null, staleMailboxes: number,
  httpStatus: number | null, now: Date, cadenceMin: number = MH_SWEEP_MINUTES,
): MhBanner | null {
  const retry = `the next sweep retries in ${cadenceMin} min`;
  const since = utcText(lastOkAt, now);
  const sinceText = since ? `data not refreshed since ${since}` : "no data read yet";
  const shown = `${staleMailboxes} mailbox${staleMailboxes === 1 ? "" : "es"} shown as stale`;
  switch (state) {
    case "ok":
      return null;
    case "unconfigured":
      return {
        level: "warn",
        text: `${lane} lane (${ws} workspace): no Instantly key, so its mailboxes are not monitored`,
        fix: `Set INSTANTLY_READ_KEY_${ws.toUpperCase()} (wrangler secret put); see DEPLOY.md.`,
      };
    case "scope_missing":
      return {
        level: "error",
        text: `${ws}: key lacks accounts:read`,
        fix: `${sinceText} (${shown}). An Instantly admin must add the scope or mint a read key; see DEPLOY.md.`,
      };
    case "empty_list":
      return {
        level: "error",
        text: `${ws}: Instantly listed no mailboxes`,
        fix: `Last values kept and nothing marked removed (${shown}). Check that the read key belongs to the ${ws} workspace; see DEPLOY.md.`,
      };
    case "budget_exhausted":
      return {
        level: "warn",
        text: `${ws}: daily Instantly call budget reached (${MH_DAILY_CALLS_PER_WORKSPACE.toLocaleString("en-US")})`,
        fix: `Resumes 00:00 UTC.${since ? ` Scores for ${ws} are from ${since}.` : ""}`,
      };
    case "rate_limited":
      return {
        level: "warn",
        text: `${ws}: Instantly rate limit hit`,
        fix: `Reading stopped for this sweep; ${retry} (${shown}).`,
      };
    default:
      return {
        level: "warn",
        text: `${ws}: Instantly error${httpStatus ? ` (HTTP ${httpStatus})` : ""}`,
        fix: `Reading stopped for this sweep; ${retry} (${shown}).`,
      };
  }
}

interface SweepDb { id: number; started_at: string; finished_at: string | null; status: string; cursor_json: string }
interface WsDb {
  ws: string; calls_today: number | null; sweep_ok_at: string | null; seen_at: string | null;
  live: number | null; old_mailboxes: number | null;
}

const SWEEPS_SQL = `SELECT id, started_at, finished_at, status, cursor_json FROM sdr_mh_sweeps
  WHERE id = (SELECT MAX(id) FROM sdr_mh_sweeps)
     OR id = (SELECT MAX(id) FROM sdr_mh_sweeps WHERE status IN ('complete', 'partial'))
  ORDER BY id DESC`;

// The json path is built from MH_WORKSPACES literals (json_each of a
// constant list of [workspace, stale cut]), never from the request.
// old_mailboxes = seen before the workspace's own cut; a stale workspace
// counts all its live rows (S9: the rule rowStale() applies to a row).
const WS_SQL = `SELECT w.ws AS ws,
  (SELECT c.calls FROM sdr_mh_calls c WHERE c.workspace = w.ws AND c.day = ?1) AS calls_today,
  (SELECT MAX(s.finished_at) FROM sdr_mh_sweeps s WHERE s.id > ?2 AND s.status IN ('complete', 'partial')
     AND json_extract(s.cursor_json, '$.workspaces.' || w.ws || '.phase') = 'done'
     AND json_extract(s.cursor_json, '$.workspaces.' || w.ws || '.state') = 'ok') AS sweep_ok_at,
  (SELECT MAX(m.last_seen_at) FROM sdr_mh_mailboxes m
     WHERE m.workspace = w.ws AND m.removed_at IS NULL) AS seen_at,
  (SELECT COUNT(*) FROM sdr_mh_mailboxes m WHERE m.workspace = w.ws AND m.removed_at IS NULL) AS live,
  (SELECT COUNT(*) FROM sdr_mh_mailboxes m
     WHERE m.workspace = w.ws AND m.removed_at IS NULL AND m.last_seen_at < w.cut) AS old_mailboxes
  FROM (SELECT json_extract(value, '$[0]') AS ws, json_extract(value, '$[1]') AS cut FROM json_each(?3)) AS w`;

const SETTLED = new Set(["done", "stopped", "resting"]);

/** One workspace's first-scan bar, 0-100 (QA fix batch 3). done / stopped =
 *  full; accounts = MH_BAR_ACCOUNTS_PCT; analytics = MH_BAR_ANALYTICS_FROM_PCT
 *  plus its share of addresses read, at most 99 until done; else empty. */
function barPct(w: Partial<MhWsCursor> | undefined): number {
  const phase = w?.phase ?? "stopped";
  if (SETTLED.has(phase)) return 100;
  if (phase === "accounts") return MH_BAR_ACCOUNTS_PCT;
  if (phase !== "analytics") return 0;
  const total = Number(w?.accounts ?? 0);
  const share = total > 0 ? Math.min(1, Math.max(0, Number(w?.analytics_read ?? 0) / total)) : 0;
  return Math.min(99, Math.round(MH_BAR_ANALYTICS_FROM_PCT + (100 - MH_BAR_ANALYTICS_FROM_PCT) * share));
}

/** Latest sweep + per-workspace state/freshness/banner. 2 statements. */
export async function readSweepStatus(env: Env, now: Date): Promise<SweepStatus> {
  const db = env.DB;
  const sweeps = (await db.prepare(SWEEPS_SQL).all<SweepDb>()).results ?? [];
  const latest = sweeps[0] ?? null;
  const fin = sweeps.find((s) => s.status === "complete" || s.status === "partial") ?? null;
  const run = latest && latest.status === "running" ? latest : null;
  const runCur: MhSweepCursor | null = run ? parseCursor(run.cursor_json) : null;
  const finCur: MhSweepCursor | null = fin ? parseCursor(fin.cursor_json) : null;
  // S1: each workspace's cadence comes from the newest cursor that has one.
  const latestCur: MhSweepCursor | null = runCur ?? (latest ? parseCursor(latest.cursor_json) : null);
  const cadenceOf = (ws: string): number => {
    const c = Number(latestCur?.workspaces?.[ws]?.cadence_min ?? finCur?.workspaces?.[ws]?.cadence_min);
    return Number.isFinite(c) && c >= MH_SWEEP_MINUTES ? c : MH_SWEEP_MINUTES;
  };
  const afterOf = (ws: string) => staleMinutesFor(cadenceOf(ws));
  const cuts = MH_WORKSPACES.map((ws) => [ws, new Date(now.getTime() - afterOf(ws) * 60_000).toISOString()]);
  const rows = (await db.prepare(WS_SQL).bind(
    now.toISOString().slice(0, 10), (latest?.id ?? 0) - MH_LAST_OK_SWEEPS, JSON.stringify(cuts),
  ).all<WsDb>()).results ?? [];
  const byWs = new Map(rows.map((r) => [r.ws, r]));

  const workspaces: WsStatus[] = MH_WORKSPACES.map((ws) => {
    const r = byWs.get(ws);
    const lane = mhLaneFor(ws);
    const runWs = runCur?.workspaces?.[ws];
    const src = runWs && SETTLED.has(runWs.phase) ? runWs : finCur?.workspaces?.[ws] ?? runWs ?? null;
    let state: MhWsState = src?.state ?? "ok";
    if (instantlyReadKey(env, ws) === null) state = "unconfigured";
    else if (state === "unconfigured") state = "ok"; // key added since: first read pending
    const cadence = cadenceOf(ws);
    const after = afterOf(ws);
    const lastOk = r?.sweep_ok_at ?? r?.seen_at ?? null;
    const okMs = lastOk ? Date.parse(lastOk) : NaN;
    const stale = !Number.isFinite(okMs) || now.getTime() - okMs > after * 60_000;
    // S9: a stale workspace renders every live row stale, so it counts them all.
    const staleMailboxes = stale ? Number(r?.live ?? 0) : Number(r?.old_mailboxes ?? 0);
    return {
      workspace: ws, lane, state, calls_today: Number(r?.calls_today ?? 0), last_ok_at: lastOk, stale,
      stale_mailboxes: staleMailboxes,
      banner: bannerFor(ws, lane, state, lastOk, staleMailboxes, src?.http_status ?? null, now, cadence),
      cadence_min: cadence, stale_after_min: after,
      cadence_text: `read every ${cadence} min \u00b7 stale after ${after} min`,
    };
  });
  const slow = workspaces.filter((w) => w.state !== "unconfigured" && w.cadence_min > MH_SWEEP_MINUTES);
  const cadenceText = slow.length
    ? `${slow.map((w) => `${w.workspace} read every ${w.cadence_min} min`).join(", ")} (daily call budget)`
    : null;

  const progress = runCur
    ? {
        done: MH_WORKSPACES.filter((ws) => SETTLED.has(runCur.workspaces?.[ws]?.phase ?? "")).length,
        total: MH_WORKSPACES.length,
        workspaces: MH_WORKSPACES.map((ws) => ({
          workspace: ws, phase: runCur.workspaces?.[ws]?.phase ?? "stopped", read: Number(runCur.workspaces?.[ws]?.accounts ?? 0),
          bar_pct: barPct(runCur.workspaces?.[ws]),
        })),
      }
    : null;
  const lastStatus = fin ? (fin.status as "complete" | "partial") : null;
  const keyed = workspaces.filter((w) => w.state !== "unconfigured");
  return {
    status: run ? "running" : lastStatus ?? "never",
    last_status: lastStatus,
    ever_completed: fin !== null,
    started_at: latest?.started_at ?? null,
    completed_at: fin?.finished_at ?? null,
    ago_text: agoText(fin?.finished_at, now),
    time_text: utcText(fin?.finished_at, now),
    progress,
    workspaces,
    workspaces_keyed: keyed.length,
    workspaces_ok: keyed.filter((w) => w.state === "ok").length,
    calls_today: workspaces.reduce((a, w) => a + w.calls_today, 0),
    cadence_text: cadenceText,
  };
}

/** One workspace's freshness for cards / rows: stale, and the minutes after
 *  which one of its mailboxes is stale (S1: follows the cadence). */
export interface WsFresh { stale: boolean; after_min: number }
export type StaleMap = Map<string, WsFresh>;

/** Workspace -> freshness, for cards / rows. */
export const staleMap = (s: SweepStatus): StaleMap =>
  new Map(s.workspaces.map((w) => [w.workspace, { stale: w.stale, after_min: w.stale_after_min }]));
/** Unknown workspace = stale (we cannot vouch for it). */
export const isStale = (m: StaleMap, ws: string | null): boolean => (ws ? m.get(ws)?.stale ?? true : true);
/** Minutes after which a mailbox of `ws` is stale. */
export const staleAfterMin = (m: StaleMap, ws: string | null): number =>
  (ws ? m.get(ws)?.after_min : undefined) ?? staleMinutesFor(MH_SWEEP_MINUTES);

export interface FleetCounts {
  hp: number | null; mailboxes: number; domains: number;
  green: number; yellow: number; red: number; unrated: number; stale: number;
  /** Distinct lanes of live mailboxes (sorted), for the lane filter: one
   *  workspace can hold several lanes (westpeak: westi, inlu, bry). */
  lanes: string[];
  /** Spamhaus DBL (2026-11-02): listed domains with a live mailbox, their
   *  live mailboxes, and the newest answered lookup (null = never checked). */
  dbl_listed: number; dbl_mailboxes: number; dbl_checked_at: string | null; dbl_checked_text: string | null;
}

// stale = what the rows render (S9): seen before the workspace's own cut,
// or any row of a stale / unknown workspace (cut '9999').
const FLEET_SQL = `SELECT COUNT(*) AS mailboxes, COUNT(DISTINCT domain) AS domains,
  SUM(level = 'green') AS green, SUM(level = 'yellow') AS yellow, SUM(level = 'red') AS red,
  SUM(level = 'unrated') AS unrated, SUM(CASE WHEN level <> 'unrated' THEN score END) AS score_sum,
  SUM(last_seen_at < COALESCE(
    (SELECT json_extract(c.value, '$[1]') FROM json_each(?1) AS c WHERE json_extract(c.value, '$[0]') = workspace),
    '9999')) AS stale,
  (SELECT json_group_array(lane) FROM (SELECT DISTINCT lane FROM sdr_mh_mailboxes
     WHERE removed_at IS NULL AND workspace IN ${MH_WORKSPACES_SQL} ORDER BY lane)) AS lanes_json,
  COUNT(DISTINCT CASE WHEN domain IN (SELECT b.domain FROM sdr_mh_dbl b WHERE b.state = 'listed') THEN domain END) AS dbl_listed,
  SUM(domain IN (SELECT b.domain FROM sdr_mh_dbl b WHERE b.state = 'listed')) AS dbl_mailboxes,
  (SELECT MAX(b.checked_at) FROM sdr_mh_dbl b) AS dbl_checked_at
  FROM sdr_mh_mailboxes WHERE removed_at IS NULL AND workspace IN ${MH_WORKSPACES_SQL}`;

/** Per-workspace stale cut for FLEET_SQL. */
function fleetCuts(s: SweepStatus | null, now: Date): string {
  const base = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const list = s
    ? s.workspaces.map((w) => [w.workspace, w.stale ? "9999" : base(w.stale_after_min)])
    : MH_WORKSPACES.map((ws) => [ws, base(staleMinutesFor(MH_SWEEP_MINUTES))]);
  return JSON.stringify(list);
}

function parseLanes(v: unknown): string[] {
  try {
    const a: unknown = JSON.parse(typeof v === "string" ? v : "[]");
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string" && x !== "") : [];
  } catch {
    return [];
  }
}

/** Fleet HP = mean of rated live mailboxes (fleetHp() in SQL); removed
 *  mailboxes count nowhere (UI-RT-014). One statement. Pass the sweep
 *  status so `stale` agrees with the rendered rows (S9). */
export async function readFleetCounts(env: Env, now: Date, sweep: SweepStatus | null = null): Promise<FleetCounts> {
  const r = await env.DB.prepare(FLEET_SQL).bind(fleetCuts(sweep, now))
    .first<Record<string, number | string | null>>();
  const n = (k: string) => Number(r?.[k] ?? 0);
  const rated = n("green") + n("yellow") + n("red");
  const dblAt = typeof r?.dbl_checked_at === "string" ? r.dbl_checked_at : null;
  return {
    hp: rated > 0 ? roundHp(n("score_sum") / rated) : null,
    mailboxes: n("mailboxes"), domains: n("domains"),
    green: n("green"), yellow: n("yellow"), red: n("red"), unrated: n("unrated"), stale: n("stale"),
    lanes: parseLanes(r?.lanes_json),
    dbl_listed: n("dbl_listed"), dbl_mailboxes: n("dbl_mailboxes"),
    dbl_checked_at: dblAt, dbl_checked_text: utcText(dblAt, now),
  };
}
