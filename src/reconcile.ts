// The nightly reconcile (Layer 2): Pipedrive's view of the SDR
// owner's deals, diffed against what the bots reported into sdr_deals.
//
// THE INVARIANT: this job may NEVER make the budget problem worse, and may
// never throw out of scheduled(). It spends at most RECONCILE_MAX_PAGES
// subrequests a night, only when quotaLevel() says `ok`, and every outcome --
// including "did nothing" -- is a row in sdr_reconcile_runs so the tab can say
// how old its findings are rather than presenting stale ones as fresh.
//
// Sweeps by OWNER, every pipeline (clarifications.md GAP-A: 13 pipelines had
// open deals under 1000107; 12 and 63 are ~80%). Lane attribution for a deal
// the bots never reported comes from sdr_lanes.pipeline_id, and only when
// exactly one lane claims that pipeline -- 63 is shared, so it is null there.
//
// Log tag: sdr_reconcile.

import type { DriftKind, Env, ReconcileOutcome, SdrLane, SdrUser } from "./types";
import { RECONCILE_CRON, SDR_OWNER_ID } from "./types";
import { listDealsByOwner, probeQuota, type PipedriveDeal } from "./pipedrive";
import {
  isFresh,
  quotaLevel,
  quotaPercent,
  readQuota,
  recordQuotaError,
  type QuotaLevel,
  type QuotaRow,
} from "./quota";
import { pruneEvents } from "./sdrevents";

const TAG = "sdr_reconcile";

export const RECONCILE_MIN_INTERVAL_HOURS = 20;
export const RECONCILE_PAGE_SIZE = 500;
/** <= 20 subrequests, 10,000 deals. The owner had ~2,000 open at last check. */
export const RECONCILE_MAX_PAGES = 20;
/** An open deal the bots have not touched in this long is `untouched`. */
export const UNTOUCHED_DAYS = 7;
export const RECONCILE_RUNS_KEEP = 60;
/** Statements per D1 batch on the write path. Each batch is atomic on its
 *  own; the run is made visible only by the flip that closes the last one. */
export const RECONCILE_BATCH_STATEMENTS = 100;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// ── The diff -- pure ────────────────────────────────────────────────────────

/** What diffDeals() needs from an sdr_deals row. */
export interface SdrDealLite {
  deal_id: number;
  lane: string;
  status: string;
  last_event_at: string | null;
  pd_stage_id: number | null;
}

export interface DriftItem {
  deal_id: number;
  kind: DriftKind;
  lane: string | null;
  bot_value: string | null;
  pipedrive_value: string | null;
  pd_title: string | null;
  pd_stage_id: number | null;
}

export interface DiffResult {
  items: DriftItem[];
  drift_status: number;
  drift_stage: number;
  untouched: number;
  /** null when the scan was truncated: orphans are NOT computed (plan A10). */
  orphans: number | null;
}

/** Lane for a pipeline, only when exactly one active lane claims it. */
export function laneForPipeline(lanes: Pick<SdrLane, "key" | "pipeline_id">[], pipelineId: number | null): string | null {
  if (pipelineId === null) return null;
  const hits = lanes.filter((l) => l.pipeline_id === pipelineId);
  return hits.length === 1 ? hits[0].key : null;
}

function daysBetween(fromIso: string, now: Date): number {
  const ms = Date.parse(fromIso);
  if (Number.isNaN(ms)) return Number.POSITIVE_INFINITY;
  return (now.getTime() - ms) / 86_400_000;
}

/** One finding per deal, priority status > stage > untouched > orphan (the
 *  drift table is keyed on deal_id). `handoff` is read as `open` for the
 *  status comparison, and a `handoff` row absent from Pipedrive is NOT an
 *  orphan: the bot handed it to an AE, the owner changed, and dropping out of
 *  the owner sweep is the correct outcome (GAP-8, RECON-U-015/016).
 *
 *  `complete = false` is a TRUNCATED sweep (page cap): "absent from `pd`"
 *  then means "not reached", not "gone", so no orphan is written and
 *  `orphans` is null (plan A10, RECON-U-011b). The per-deal findings for
 *  what WAS scanned stay valid. */
export function diffDeals(
  pd: PipedriveDeal[],
  sdr: SdrDealLite[],
  lanes: Pick<SdrLane, "key" | "pipeline_id">[],
  now: Date,
  complete = true,
): DiffResult {
  const byId = new Map(sdr.map((r) => [r.deal_id, r]));
  const seen = new Set<number>();
  const out: DiffResult = { items: [], drift_status: 0, drift_stage: 0, untouched: 0, orphans: complete ? 0 : null };

  for (const deal of pd) {
    seen.add(deal.id);
    const row = byId.get(deal.id);
    if (row) {
      const botStatus = row.status === "handoff" ? "open" : row.status;
      if (botStatus !== deal.status) {
        out.drift_status += 1;
        out.items.push({
          deal_id: deal.id, kind: "status", lane: row.lane, bot_value: row.status,
          pipedrive_value: deal.status, pd_title: deal.title, pd_stage_id: deal.stage_id,
        });
        continue;
      }
      if (row.pd_stage_id !== null && deal.stage_id !== null && row.pd_stage_id !== deal.stage_id) {
        out.drift_stage += 1;
        out.items.push({
          deal_id: deal.id, kind: "stage", lane: row.lane, bot_value: `stage ${row.pd_stage_id}`,
          pipedrive_value: `stage ${deal.stage_id}`, pd_title: deal.title, pd_stage_id: deal.stage_id,
        });
        continue;
      }
    }
    if (deal.status === "open") {
      const idle = !row || row.last_event_at === null || daysBetween(row.last_event_at, now) > UNTOUCHED_DAYS;
      if (idle) {
        out.untouched += 1;
        const age = deal.update_time ? Math.floor(daysBetween(deal.update_time, now)) : null;
        out.items.push({
          deal_id: deal.id, kind: "untouched",
          lane: row?.lane ?? laneForPipeline(lanes, deal.pipeline_id),
          bot_value: row?.last_event_at ?? null,
          pipedrive_value: `open · stage ${deal.stage_id ?? "?"}${age === null ? "" : ` · ${age}d`}`,
          pd_title: deal.title, pd_stage_id: deal.stage_id,
        });
      }
    }
  }

  if (!complete) return out;
  for (const row of sdr) {
    if (seen.has(row.deal_id) || row.status !== "open") continue;
    out.orphans = (out.orphans ?? 0) + 1;
    out.items.push({
      deal_id: row.deal_id, kind: "orphan", lane: row.lane, bot_value: row.status,
      pipedrive_value: "not under SDR owner", pd_title: null, pd_stage_id: null,
    });
  }
  return out;
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface ReconcileResult {
  outcome: "done" | "skipped" | "failed";
  skip_reason: string | null;
  deals_scanned: number;
  pages: number;
  last_error: string | null;
  /** null unless a sweep ran; false when it stopped early (page_cap). */
  scan_complete: boolean | null;
  /** Computed only on a complete sweep; null otherwise (plan A10). */
  orphans: number | null;
}

interface RunRow {
  started_at: string;
  finished_at: string | null;
  outcome: ReconcileOutcome;
  skip_reason: string | null;
  quota_level: QuotaLevel | null;
  quota_percent: number | null;
  pages: number;
  deals_scanned: number;
  in_scope: number;
  drift_status: number;
  drift_stage: number;
  untouched: number;
  orphans: number | null;
  last_error: string | null;
  /** 1 / 0 / null, see migration 0012. */
  scan_complete: number | null;
}

const RUN_COLUMNS = [
  "started_at", "finished_at", "outcome", "skip_reason", "quota_level", "quota_percent", "pages",
  "deals_scanned", "in_scope", "drift_status", "drift_stage", "untouched", "orphans", "last_error",
  "scan_complete",
] as const;

const INSERT_RUN =
  `INSERT INTO sdr_reconcile_runs (${RUN_COLUMNS.join(", ")}) VALUES (${RUN_COLUMNS.map(() => "?").join(", ")})`;

/** Guarded on `running`: the flip can only ever move a row forward once, so a
 *  row abandoned by a crashed isolate cannot be resurrected by a late batch. */
const UPDATE_RUN =
  `UPDATE sdr_reconcile_runs SET ${RUN_COLUMNS.slice(1).map((c) => `${c} = ?`).join(", ")} ` +
  "WHERE id = ? AND outcome = 'running'";

function runValues(r: RunRow): unknown[] {
  return RUN_COLUMNS.map((c) => r[c]);
}

/** A whole row in one INSERT: the skip paths, and a failure before any run
 *  row exists. */
async function recordRun(env: Env, r: RunRow): Promise<void> {
  try {
    await env.DB.prepare(INSERT_RUN).bind(...runValues(r)).run();
  } catch (err) {
    console.warn(`${TAG}_run_write_failed ${String(err).slice(0, 160)}`);
  }
}

/** The flip statement (plan A8): the LAST statement of the LAST batch. */
function flipRunStmt(env: Env, id: number, r: RunRow): D1PreparedStatement {
  return env.DB.prepare(UPDATE_RUN).bind(...runValues(r).slice(1), id);
}

/** The failure path for a run that already has a row: mark it, then drop
 *  whatever drift it managed to write. Sequential `.run()`s, not a batch --
 *  a broken batch() is exactly the case this handles (RECON-U-026). The
 *  previous done run's drift is never touched here. */
async function failRun(env: Env, id: number, r: RunRow): Promise<void> {
  try {
    await flipRunStmt(env, id, { ...r, outcome: "failed" }).run();
    await env.DB.prepare("DELETE FROM sdr_deal_drift WHERE run_id = ?").bind(id).run();
  } catch (err) {
    console.warn(`${TAG}_run_write_failed ${String(err).slice(0, 160)}`);
  }
}

/** A `running` row older than this is a crashed isolate, not a sweep in
 *  flight (a sweep is <= RECONCILE_MAX_PAGES requests). Marked failed so the
 *  panel's last_run does not say "running" for ever. */
export const RECONCILE_ABANDON_MINUTES = 60;

async function abandonStaleRuns(env: Env, now: Date): Promise<void> {
  const before = new Date(now.getTime() - RECONCILE_ABANDON_MINUTES * 60_000).toISOString();
  await env.DB.prepare(
    "UPDATE sdr_reconcile_runs SET outcome = 'failed', last_error = 'abandoned', finished_at = ? " +
      "WHERE outcome = 'running' AND started_at < ?",
  ).bind(now.toISOString(), before).run();
}

/** Newest-N, the RUN_SAMPLE_KEEP shape. */
async function pruneRuns(env: Env): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM sdr_reconcile_runs WHERE id NOT IN " +
      "(SELECT id FROM sdr_reconcile_runs ORDER BY id DESC LIMIT ?)",
  )
    .bind(RECONCILE_RUNS_KEEP)
    .run();
}

/** The data gate: a DONE run within the interval holds it; a skip does not. */
async function reconcileDue(env: Env, now: Date): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT MAX(started_at) AS at FROM sdr_reconcile_runs WHERE outcome = 'done'",
  ).first<{ at: string | null }>();
  if (!row?.at) return true;
  const age = now.getTime() - Date.parse(row.at);
  return Number.isNaN(age) || age >= RECONCILE_MIN_INTERVAL_HOURS * 3_600_000;
}

/** Next 03:00 UTC strictly after `from`. Computed from RECONCILE_CRON's hour
 *  so the two cannot drift apart. */
export function nextDueAt(from: Date): string {
  const hour = Number(RECONCILE_CRON.split(" ")[1]);
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour));
  if (d.getTime() <= from.getTime()) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

/** A cached budget reading older than this is re-probed before a gate trusts
 *  it (F67). A red reading skips the very work whose responses would refresh
 *  it, so without an age limit one bad reading at 03:00 kept the intent audit
 *  dead until the next 03:00 reconcile. 15 min = at most one probe per
 *  ~1.5 audit ticks, against a multi-million daily allowance. */
export const QUOTA_STALE_MINUTES = 15;

export interface BudgetReading {
  quota: QuotaRow | null;
  level: QuotaLevel;
  /** The probe's detail when it ran and failed, else null. */
  probe_error: string | null;
}

/** THE budget gate, shared by the reconcile, the intent-audit tick and the
 *  audit backfill route: read the cache; when it is unknown OR older than
 *  QUOTA_STALE_MINUTES, probe once (GET /users/me) and read again.
 *
 *  Age is `checked_at` through isFresh(): a future timestamp counts as stale,
 *  and a FAILED probe moves `checked_at` via recordQuotaError() (quota.ts
 *  rule 2), so a rejected token is re-probed once per window, not per tick.
 *  At most one probe per call. Red/amber semantics stay with the caller. */
export async function budgetGate(env: Env, now: Date): Promise<BudgetReading> {
  let quota = await readQuota(env);
  let level = quotaLevel(quota?.daily_remaining ?? null, quota?.daily_limit ?? null);
  let probeError: string | null = null;
  if (level === "unknown" || !isFresh(quota, now.getTime(), QUOTA_STALE_MINUTES * 60)) {
    const probe = await probeQuota(env);
    if (!probe.ok) {
      probeError = probe.detail;
      await recordQuotaError(env, probe.detail, now);
    }
    quota = await readQuota(env);
    level = quotaLevel(quota?.daily_remaining ?? null, quota?.daily_limit ?? null);
  }
  return { quota, level, probe_error: probeError };
}

/** NEVER THROWS. `force` is the manual trigger: it bypasses the too-soon
 *  gate and nothing else -- the budget gate is the whole point. */
export async function runSdrReconcile(
  env: Env,
  now: Date = new Date(),
  force = false,
): Promise<ReconcileResult> {
  const started = now.toISOString();
  const base: RunRow = {
    started_at: started, finished_at: started, outcome: "skipped", skip_reason: null,
    quota_level: null, quota_percent: null, pages: 0, deals_scanned: 0, in_scope: 0,
    drift_status: 0, drift_stage: 0, untouched: 0, orphans: null, last_error: null, scan_complete: null,
  };
  const skip = async (reason: string, extra: Partial<RunRow> = {}): Promise<ReconcileResult> => {
    await recordRun(env, { ...base, ...extra, outcome: "skipped", skip_reason: reason, finished_at: new Date().toISOString() });
    return { outcome: "skipped", skip_reason: reason, deals_scanned: 0, pages: 0, last_error: extra.last_error ?? null, scan_complete: null, orphans: null };
  };

  // Hoisted so the catch can record how far the sweep got.
  const deals: PipedriveDeal[] = [];
  let pages = 0;
  /** The run row's id once it exists (plan A8); null until the budget gate
   *  has passed, so a skip never leaves a `running` row. */
  let runId: number | null = null;

  try {
    if (!force && !(await reconcileDue(env, now))) return skip("too_soon");
    if (!env.PIPEDRIVE_API_TOKEN) return skip("unconfigured");

    // ── Budget gate ──
    const { quota, level, probe_error: probeError } = await budgetGate(env, now);
    const percent = quotaPercent(quota?.daily_remaining ?? null, quota?.daily_limit ?? null);
    base.quota_level = level;
    base.quota_percent = percent;
    if (level !== "ok") return skip(`quota_${level}`, { last_error: probeError });

    // ── The run row, FIRST (plan A8) ──
    // Inserted as `running` so every later write carries its id. Nothing
    // written below is visible to a reader until the final flip to `done`.
    await abandonStaleRuns(env, now);
    const inserted = await env.DB.prepare(INSERT_RUN)
      .bind(...runValues({ ...base, outcome: "running", finished_at: null }))
      .run();
    runId = Number(inserted.meta.last_row_id);

    // ── Page loop ──
    let start = 0;
    let pageError: string | null = null;
    while (pages < RECONCILE_MAX_PAGES) {
      const page = await listDealsByOwner(env, SDR_OWNER_ID, start, RECONCILE_PAGE_SIZE);
      pages += 1;
      if (!page.ok) {
        pageError = page.detail;
        break;
      }
      deals.push(...page.data.deals.filter((d) => d.owner_id === null || d.owner_id === SDR_OWNER_ID));
      if (!page.data.more || page.data.next_start === null) break;
      start = page.data.next_start;
      if (pages === RECONCILE_MAX_PAGES) pageError = "page_cap";
    }
    if (pageError !== null && pageError !== "page_cap") {
      // A failed page leaves the previous findings untouched.
      await failRun(env, runId, {
        ...base, outcome: "failed", pages, deals_scanned: deals.length, last_error: pageError,
        scan_complete: 0, finished_at: new Date().toISOString(),
      });
      return { outcome: "failed", skip_reason: null, deals_scanned: deals.length, pages, last_error: pageError, scan_complete: false, orphans: null };
    }
    // Only a sweep whose last page said "no more" has seen every deal; a
    // page-capped one must not invent orphans (plan A10, RECON-U-011b).
    const complete = pageError === null;

    // ── Diff ──
    const lanes = (await env.DB.prepare("SELECT key, pipeline_id FROM sdr_lanes WHERE active = 1")
      .all<Pick<SdrLane, "key" | "pipeline_id">>()).results ?? [];
    const sdr = (await env.DB.prepare(
      "SELECT deal_id, lane, status, last_event_at, pd_stage_id FROM sdr_deals",
    ).all<SdrDealLite>()).results ?? [];
    const diff = diffDeals(deals, sdr, lanes, now, complete);
    const finished = new Date().toISOString();

    // ── The write (plan A8): drift tagged by run, pd_* refresh, then the flip ──
    // The statements are chunked into batches of RECONCILE_BATCH_STATEMENTS;
    // only the flip makes any of it visible, and it is the LAST statement of
    // the LAST batch. A batch that throws leaves this run `failed` (catch
    // below) and the previous done run's findings intact.
    const known = new Set(sdr.map((r) => r.deal_id));
    const stmts: D1PreparedStatement[] = [];
    for (const it of diff.items) {
      stmts.push(
        env.DB.prepare(
          "INSERT INTO sdr_deal_drift (run_id, deal_id, kind, lane, bot_value, pipedrive_value, " +
            "pd_title, pd_stage_id, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(runId, it.deal_id, it.kind, it.lane, it.bot_value, it.pipedrive_value, it.pd_title, it.pd_stage_id, finished),
      );
    }
    for (const d of deals) {
      if (!known.has(d.id)) continue;
      stmts.push(
        env.DB.prepare(
          "UPDATE sdr_deals SET pd_status = ?, pd_stage_id = ?, pd_pipeline_id = ?, pd_owner_id = ?, " +
            "pd_title = ?, pd_updated_at = ?, pd_seen_at = ? WHERE deal_id = ?",
        ).bind(d.status, d.stage_id, d.pipeline_id, d.owner_id, d.title, d.update_time, finished, d.id),
      );
    }
    const runRow: RunRow = {
      ...base, outcome: "done", pages, deals_scanned: deals.length, in_scope: deals.length,
      drift_status: diff.drift_status, drift_stage: diff.drift_stage, untouched: diff.untouched,
      orphans: diff.orphans, last_error: pageError, finished_at: finished, scan_complete: complete ? 1 : 0,
    };
    // THE COMMIT POINT. Pushed last, so it closes the final batch.
    stmts.push(flipRunStmt(env, runId, runRow));
    for (let i = 0; i < stmts.length; i += RECONCILE_BATCH_STATEMENTS) {
      await env.DB.batch(stmts.slice(i, i + RECONCILE_BATCH_STATEMENTS));
    }

    // Only after the flip: the previous run's findings are superseded, so
    // its rows (and any leftovers of failed runs) can go. Best-effort -- a
    // reader keys on run_id, so a stale row is invisible either way.
    try {
      await env.DB.prepare("DELETE FROM sdr_deal_drift WHERE run_id <> ?").bind(runId).run();
      await pruneEvents(env, now);
      await pruneRuns(env);
    } catch (err) {
      console.warn(`${TAG}_prune_failed ${String(err).slice(0, 160)}`);
    }
    console.log(`${TAG} ${JSON.stringify({ outcome: "done", pages, deals: deals.length, ...diff, items: undefined })}`);
    return { outcome: "done", skip_reason: null, deals_scanned: deals.length, pages, last_error: pageError, scan_complete: complete, orphans: diff.orphans };
  } catch (err) {
    const detail = String(err).slice(0, 200);
    console.warn(`${TAG}_failed ${detail}`);
    const failed: RunRow = {
      ...base, outcome: "failed", pages, deals_scanned: deals.length, last_error: detail,
      scan_complete: null, finished_at: new Date().toISOString(),
    };
    // With a run row, mark IT failed (and drop its partial drift); without
    // one, the failure was before the budget gate and gets its own row.
    if (runId === null) await recordRun(env, failed);
    else await failRun(env, runId, failed);
    return { outcome: "failed", skip_reason: null, deals_scanned: deals.length, pages, last_error: detail, scan_complete: null, orphans: null };
  }
}

/** Set while a manual run is paging; the cron path does not use it. */
let reconcileInFlight = false;

/** POST /api/admin/reconcile/run -- the manual trigger. Admin-gated here,
 *  like handleAgents(). Bypasses the too-soon gate only; a budget skip is
 *  reported back as such rather than overridden. */
export async function handleReconcileRun(env: Env, user: SdrUser): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  // One at a time per isolate: a second click while a sweep is paging would
  // double the Pipedrive spend for nothing (SPA handoff item 7: 409).
  if (reconcileInFlight) return json({ ok: false, error: "reconcile_running" }, 409);
  reconcileInFlight = true;
  let result: ReconcileResult;
  try {
    result = await runSdrReconcile(env, new Date(), true);
  } finally {
    reconcileInFlight = false;
  }
  const row = await env.DB.prepare("SELECT * FROM sdr_reconcile_runs ORDER BY id DESC LIMIT 1")
    .first<Record<string, unknown>>()
    .catch(() => null);
  // `run` is what the page reads (`run.outcome`, counts, last_error); the
  // result fields are merged over the stored row so the answer is right even
  // when the run-row write was swallowed. `result` stays for callers/tests.
  const run = { ...(row ?? {}), ...result };
  return json({ ok: true, result, run });
}
