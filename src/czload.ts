// Outbound Deck Customizer -- background jobs (2026-11-12).
//
// WHY this file exists: Customizer jobs keep the uploaded export, the host's
// result file and up to 20,000 review rows each. Nothing in them is needed
// after CZ_RETENTION_DAYS, so the 03:00 cron slot prunes them here. The
// Instantly load drain (task 5) lives here too: an admin's Load click only
// queues rows (src/czloadapi.ts); the minute cron sends them.
//
// Rules:
//  - Never throws: a failing job is logged and skipped, the next run retries.
//  - A job whose load is running is never pruned.
//  - Bounded: <= CZ_PRUNE_BATCH jobs per run, 3 D1 statements each, well
//    under the 1,000-query cap.
import { czInputKey, czResultKey, isProfile, leadVars, parseRaw } from "./czcore";
import { addLeads, instantlyKey, type AddLeadInput } from "./instantly";
import { CZ_LOAD_CHUNK, CZ_LOAD_CHUNKS_PER_TICK, CZ_LOAD_MAX_ATTEMPTS, CZ_RETENTION_DAYS, type Env } from "./types";

export const CZ_PRUNE_BATCH = 100;

export async function pruneCustomizer(env: Env, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - CZ_RETENTION_DAYS * 86_400_000).toISOString();
  let ids: string[];
  try {
    const res = await env.DB.prepare(
      `SELECT id FROM lg_cz_jobs WHERE created_at < ? AND (load_state IS NULL OR load_state != 'running')
       ORDER BY created_at LIMIT ${CZ_PRUNE_BATCH}`,
    ).bind(cutoff).all<{ id: string }>();
    ids = res.results.map((r) => r.id);
  } catch (err) {
    console.warn("sdr_customizer_prune", "select", String(err).slice(0, 200));
    return 0;
  }
  let pruned = 0;
  for (const id of ids) {
    try {
      await env.MEDIA.delete([czInputKey(id), czResultKey(id)]);
      // The job row goes last and keeps the running-load guard, so a load
      // requested between the SELECT and here leaves the job in place.
      await env.DB.batch([
        env.DB.prepare("DELETE FROM lg_cz_rows WHERE job_id = ?1 AND EXISTS (SELECT 1 FROM lg_cz_jobs WHERE id = ?1 AND (load_state IS NULL OR load_state != 'running'))").bind(id),
        env.DB.prepare("DELETE FROM lg_cz_events WHERE job_id = ?1 AND EXISTS (SELECT 1 FROM lg_cz_jobs WHERE id = ?1 AND (load_state IS NULL OR load_state != 'running'))").bind(id),
        env.DB.prepare("DELETE FROM lg_cz_jobs WHERE id = ? AND (load_state IS NULL OR load_state != 'running')").bind(id),
      ]);
      pruned++;
    } catch (err) {
      console.warn("sdr_customizer_prune", id, String(err).slice(0, 200));
    }
  }
  if (ids.length) console.log("sdr_customizer_prune", JSON.stringify({ pruned, of: ids.length }));
  return pruned;
}

// ── Instantly load drain (task 5, plan A5-A7) ──────────────────────────────
// POST /jobs/:id/load only marks rows load_status='queued' with a new
// load_run; this minute-cron drain sends them. Per tick: one job, leased so
// overlapping ticks never send the same chunk twice, at most
// CZ_LOAD_CHUNKS_PER_TICK calls of CZ_LOAD_CHUNK rows, each chunk settled in
// D1 right after its call. A chunk is "the next CZ_LOAD_CHUNK queued rows of
// this run by id", so a retry rebuilds the identical array and resends it
// with the same idempotency key: Instantly answers the stored result and
// creates nothing twice. No write key for the workspace -> the job is skipped
// without touching it (no attempt burnt, R-4); it drains once the key is set.

/** A tick holds its job this long (4 calls x the 10 s timeout, with room). */
export const CZ_LOAD_LEASE_MS = 120_000;

interface LoadJob {
  id: string; workspace: string; profile: string; load_run: number; load_campaign_id: string; ready_at: string | null; created_at: string;
}
interface LoadRow {
  id: number; email: string; first_name: string; company: string; website: string; services: string; examples: string;
  raw_json?: string | null;
}

/** cz-<job>-r<run>-<first row id>: unique per chunk, identical on a retry. */
export function czIdempotencyKey(jobId: string, run: number, firstRowId: number): string {
  return `cz-${jobId}-r${run}-${firstRowId}`;
}

/** One lead. The ev_* tags are what the leadgen lead gate's lg_elv.flags()
 *  writes for an ELV `ok` result, dated the day the host verified it (job
 *  ready_at), so lg_sweep sees fresh tags: no ELV re-spend, no move to HOLD.
 *  The profile's other template variables (explanation, ai_subject, ...) come
 *  from the row's raw columns, as legacy_load.py sends them. */
export function czLead(row: LoadRow, evDate: string, profile?: string): AddLeadInput {
  const extra = isProfile(profile) ? leadVars(profile, parseRaw(row.raw_json)) : {};
  return {
    email: row.email, first_name: row.first_name, company_name: row.company, website: row.website,
    custom_variables: {
      ...extra, services: row.services, examples: row.examples,
      ev_status: "ok", ev_date: evDate, ev_ok: 1, ev_catchall: 0, ev_block: 0,
    },
  };
}

/** Job counters always re-derived from the rows (?1 = job id), so a re-load
 *  of failed rows never double-counts. */
const COUNTERS = ["uploaded", "skipped", "failed"]
  .map((s) => `load_${s} = (SELECT COUNT(*) FROM lg_cz_rows WHERE job_id = ?1 AND load_status = '${s}')`).join(", ");

export interface CzLoadTick { job: string | null; calls: number; unconfigured: number }

export async function runCustomizerLoad(env: Env, now: Date = new Date()): Promise<CzLoadTick> {
  const out: CzLoadTick = { job: null, calls: 0, unconfigured: 0 };
  const nowIso = now.toISOString();
  let cands: { id: string; workspace: string }[];
  try {
    cands = (await env.DB.prepare(
      `SELECT id, workspace FROM lg_cz_jobs WHERE load_state IN ('queued', 'running')
       AND (load_lease_until IS NULL OR load_lease_until < ?) ORDER BY load_requested_at, id LIMIT 20`,
    ).bind(nowIso).all<{ id: string; workspace: string }>()).results;
  } catch (err) {
    console.warn("sdr_customizer_load", "select", String(err).slice(0, 200));
    return out;
  }
  for (const c of cands) {
    const key = instantlyKey(env, c.workspace);
    if (!key) {
      out.unconfigured++;
      console.warn("sdr_customizer_load", JSON.stringify({ job: c.id, skip: "instantly_unconfigured", workspace: c.workspace }));
      continue;
    }
    const lease = new Date(now.getTime() + CZ_LOAD_LEASE_MS).toISOString();
    let job: LoadJob | null;
    try {
      job = await env.DB.prepare(
        `UPDATE lg_cz_jobs SET load_state = 'running', load_lease_until = ?2
         WHERE id = ?1 AND load_state IN ('queued', 'running') AND (load_lease_until IS NULL OR load_lease_until < ?3)
         RETURNING id, workspace, profile, load_run, load_campaign_id, ready_at, created_at`,
      ).bind(c.id, lease, nowIso).first<LoadJob>();
    } catch (err) {
      console.warn("sdr_customizer_load", "claim", String(err).slice(0, 200));
      return out;
    }
    if (!job) continue;
    out.job = job.id;
    try {
      out.calls = await drainJob(env, key, job, now);
    } catch (err) {
      console.warn("sdr_customizer_load", job.id, String(err).slice(0, 200));
    } finally {
      await env.DB.prepare("UPDATE lg_cz_jobs SET load_lease_until = NULL WHERE id = ? AND load_lease_until = ?")
        .bind(job.id, lease).run().catch(() => undefined);
    }
    return out;
  }
  return out;
}

/** Sends up to CZ_LOAD_CHUNKS_PER_TICK chunks; returns the Instantly calls made. */
async function drainJob(env: Env, key: string, job: LoadJob, now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const evDate = (job.ready_at || job.created_at || nowIso).slice(0, 10);
  let calls = 0;
  while (calls < CZ_LOAD_CHUNKS_PER_TICK) {
    const rows = (await env.DB.prepare(
      `SELECT id, email, first_name, company, website, services, examples, raw_json FROM lg_cz_rows
       WHERE job_id = ? AND load_status = 'queued' AND load_run = ? ORDER BY id LIMIT ${CZ_LOAD_CHUNK}`,
    ).bind(job.id, job.load_run).all<LoadRow>()).results;
    if (rows.length === 0) break;
    const ids = rows.map((r) => r.id);
    const idem = czIdempotencyKey(job.id, job.load_run, ids[0]);
    const r = await addLeads(env, key, job.load_campaign_id, rows.map((row) => czLead(row, evDate, job.profile)), idem);
    calls++;
    if (r.ok) {
      const created = ids.filter((_, i) => r.data.created.has(i));
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE lg_cz_rows SET load_status = CASE WHEN id IN (SELECT value FROM json_each(?2)) THEN 'uploaded' ELSE 'skipped' END,
           loaded_at = ?3 WHERE job_id = ?1 AND load_status = 'queued' AND id IN (SELECT value FROM json_each(?4))`,
        ).bind(job.id, JSON.stringify(created), nowIso, JSON.stringify(ids)),
        env.DB.prepare(`UPDATE lg_cz_jobs SET load_attempts = 0, ${COUNTERS} WHERE id = ?1`).bind(job.id),
        chunkEvent(env, job, idem, ids.length, created.length, r.data.detail, nowIso),
      ]);
      console.log("sdr_customizer_load", JSON.stringify({ job: job.id, key: idem, rows: ids.length, uploaded: created.length, detail: r.data.detail }));
      continue;
    }
    console.warn("sdr_customizer_load", JSON.stringify({ job: job.id, key: idem, status: r.status, error: r.error, retryable: r.retryable }));
    if (r.retryable) {
      const a = await env.DB.prepare("UPDATE lg_cz_jobs SET load_attempts = load_attempts + 1 WHERE id = ? RETURNING load_attempts")
        .bind(job.id).first<{ load_attempts: number }>();
      // Below the cap: the same rows + key go again next tick. At the cap
      // the chunk fails; either way this tick stops calling a sick API.
      if ((a?.load_attempts ?? 0) >= CZ_LOAD_MAX_ATTEMPTS) await failRows(env, job.id, ids);
      break;
    }
    if (r.error === "scope_missing") {
      // R2: the write key can't create leads. The load fails and its unsent
      // rows go back to approved, so Load works again once the key is fixed.
      await failLoad(env, job, `instantly_${r.error}`, nowIso);
      return calls;
    }
    await failRows(env, job.id, ids);
  }
  await finishLoad(env, job, nowIso);
  return calls;
}

/** A chunk Instantly refused (terminal 4xx, or CZ_LOAD_MAX_ATTEMPTS retries):
 *  its rows are `failed`; Load again re-queues them under a new run/key. */
async function failRows(env: Env, jobId: string, ids: number[]): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE lg_cz_rows SET load_status = 'failed' WHERE job_id = ?1 AND load_status = 'queued'
       AND id IN (SELECT value FROM json_each(?2))`,
    ).bind(jobId, JSON.stringify(ids)),
    env.DB.prepare(`UPDATE lg_cz_jobs SET load_attempts = 0, ${COUNTERS} WHERE id = ?1`).bind(jobId),
  ]);
}

async function failLoad(env: Env, job: LoadJob, error: string, nowIso: string): Promise<void> {
  const [, , done] = await env.DB.batch([
    env.DB.prepare("UPDATE lg_cz_rows SET load_status = NULL WHERE job_id = ? AND load_status = 'queued' AND load_run = ?")
      .bind(job.id, job.load_run),
    env.DB.prepare(
      `UPDATE lg_cz_jobs SET load_state = 'failed', error = ?2, load_finished_at = ?3, load_lease_until = NULL,
       load_attempts = 0, ${COUNTERS} WHERE id = ?1 AND load_state = 'running'`,
    ).bind(job.id, error, nowIso),
    env.DB.prepare("SELECT load_uploaded, load_skipped, load_failed FROM lg_cz_jobs WHERE id = ?").bind(job.id),
  ]);
  await runEvent(env, job, "load_failed", { run: job.load_run, error, ...(done.results[0] as object) }, nowIso).run();
}

/** No queued row left in this run: done (or partial when any row of the job
 *  failed), job state loaded / loaded_partial, and the `loaded` event. */
async function finishLoad(env: Env, job: LoadJob, nowIso: string): Promise<void> {
  const fin = await env.DB.prepare(
    `UPDATE lg_cz_jobs SET load_state = CASE WHEN load_failed > 0 THEN 'partial' ELSE 'done' END,
     state = CASE WHEN load_failed > 0 THEN 'loaded_partial' ELSE 'loaded' END,
     load_finished_at = ?2, load_lease_until = NULL, error = NULL
     WHERE id = ?1 AND load_state = 'running' AND NOT EXISTS (SELECT 1 FROM lg_cz_rows WHERE job_id = ?1 AND load_status = 'queued')
     RETURNING state, load_campaign_id, load_campaign_name, load_uploaded, load_skipped, load_failed`,
  ).bind(job.id, nowIso).first<Record<string, unknown>>();
  if (!fin) return;
  await runEvent(env, job, "loaded", {
    run: job.load_run, campaign_id: fin.load_campaign_id, campaign_name: fin.load_campaign_name,
    uploaded: fin.load_uploaded, skipped: fin.load_skipped, failed: fin.load_failed, state: fin.state,
  }, nowIso).run();
  console.log("sdr_customizer_load", JSON.stringify({ job: job.id, finished: fin.state, uploaded: fin.load_uploaded }));
}

// ── Instantly skip breakdown (plan section 7) ───────────────────────────────
// Each settled chunk writes a `load_chunk` event (inside the chunk's own D1
// batch, so no extra round trip) holding addLeads()' breakdown. The run's
// closing event (loaded / loaded_partial / load_failed) sums them for its run
// in the same INSERT, so a load spread over many cron ticks reports the
// whole run. No migration; `load_chunk` is hidden from the job timeline.

/** Instantly's per-call skip reasons, summed over a load run. */
export const CZ_LOAD_BREAKDOWN = ["skipped_count", "duplicated_leads", "in_blocklist", "invalid_email_count", "duplicate_email_count"] as const;

/** One chunk's tally. Keyed by its idempotency key: never written twice. */
function chunkEvent(
  env: Env, job: LoadJob, idem: string, rows: number, uploaded: number, detail: { [K in (typeof CZ_LOAD_BREAKDOWN)[number]]?: number | null }, nowIso: string,
): D1PreparedStatement {
  const d: Record<string, unknown> = { run: job.load_run, key: idem, rows, uploaded };
  for (const k of CZ_LOAD_BREAKDOWN) d[k] = Number(detail[k]) || 0;
  return env.DB.prepare(
    `INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) SELECT ?1, 'load_chunk', 'system', ?2, ?3
     WHERE NOT EXISTS (SELECT 1 FROM lg_cz_events WHERE job_id = ?1 AND kind = 'load_chunk' AND json_extract(detail_json, '$.key') = ?4)`,
  ).bind(job.id, JSON.stringify(d), nowIso, idem);
}

const BREAKDOWN_SUMS = CZ_LOAD_BREAKDOWN
  .map((k) => `'${k}', COALESCE(SUM(json_extract(detail_json, '$.${k}')), 0)`).join(", ");

/** The run's closing event: `detail` plus the breakdown summed over its chunks. */
function runEvent(env: Env, job: LoadJob, kind: string, detail: Record<string, unknown>, nowIso: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at)
     SELECT ?1, ?2, 'system', json_patch(?3, json_object(${BREAKDOWN_SUMS})), ?4
     FROM lg_cz_events WHERE job_id = ?1 AND kind = 'load_chunk' AND json_extract(detail_json, '$.run') = ?5`,
  ).bind(job.id, kind, JSON.stringify(detail), nowIso, job.load_run);
}
