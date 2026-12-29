// Outbound Deck Customizer -- admin routes (2026-11-12, spec 4.1).
//
// WHY this file exists: an admin hands Outbound Deck a raw BuiltWith or
// StoreLeads export and picks a template profile; this module validates it,
// keeps the file in R2 and queues the job the leadgen host pulls
// (src/czingest.ts). Task 1 shipped the upload; task 3 adds the jobs list,
// detail, cancel, requeue and the three downloads behind the Jobs screen.
//
// Rules:
//  - Admin-gated in the handler; sameOriginWrite() already ran in the router.
//  - Content-Length is checked before the body is read; the 20,000-row cap
//    is counted with the single-pass countRows(), never a full parse (R4).
//  - R2 first, then the job + `uploaded` event in one D1 batch; a D1 failure
//    is 503 customizer_unavailable and the orphan object is deleted.
import {
  CZ_PROFILES, countRows, csvLine, czInputKey, czResultKey, findColumns, isStale, isUploadProfile, looksSemicolonDelimited, newJobId,
  parseCsv, sniffSource, unnamedColumns,
} from "./czcore";
import { CZ_HEARTBEAT_STALE_MINUTES, CZ_MAX_ROWS, CZ_MAX_RUNNING, CZ_MAX_UPLOAD_BYTES, type Env, type SdrUser } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The display name: last path segment, no control characters, bounded. */
export function cleanFilename(v: string | null): string {
  const base = (v ?? "").split(/[\\/]/).pop() ?? "";
  const s = base.replace(/[\u0000-\u001f\u007f"]+/g, "").trim().slice(0, 200);
  return s || "upload.csv";
}

export async function handleCustomizerUpload(request: Request, env: Env, user: SdrUser, url: URL,
  now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const profile = url.searchParams.get("profile");
  if (!isUploadProfile(profile)) return json({ ok: false, error: "invalid_profile" }, 400);
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > CZ_MAX_UPLOAD_BYTES) return json({ ok: false, error: "too_large" }, 413);
  const buf = await request.arrayBuffer();
  if (buf.byteLength > CZ_MAX_UPLOAD_BYTES) return json({ ok: false, error: "too_large" }, 413);
  const text = new TextDecoder().decode(buf);

  const { header } = parseCsv(text, 1);
  const source = sniffSource(header);
  if (!source) {
    return json({
      ok: false, error: "unknown_source", header: header.slice(0, 20),
      ...(looksSemicolonDelimited(header) ? { hint: "export as comma CSV" } : {}),
    }, 400);
  }
  const rows = countRows(text);
  if (rows === 0) return json({ ok: false, error: "empty_file" }, 400);
  if (rows > CZ_MAX_ROWS) return json({ ok: false, error: "too_many_rows", rows, max: CZ_MAX_ROWS }, 400);
  const missing = findColumns(source, header);
  if (missing.length) return json({ ok: false, error: "missing_columns", missing }, 400);

  // Cleaned lists with blank header cells: report what the host will name
  // them (phone / contact_name / title), from the first 200 rows.
  const columns = source === "cleaned" && header.some((h) => h.trim() === "")
    ? unnamedColumns(header, parseCsv(text, 201).rows).map(({ column, role }) => ({ column, role }))
    : [];

  const id = newJobId(now);
  const filename = cleanFilename(url.searchParams.get("filename"));
  const nowIso = now.toISOString();
  try {
    await env.MEDIA.put(czInputKey(id), buf, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
  } catch (err) {
    console.warn("sdr_customizer_upload", "r2", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO lg_cz_jobs (id, filename, profile, source, workspace, state, input_rows, stage_total, created_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?6, ?7, ?8)`,
      ).bind(id, filename, profile, source, CZ_PROFILES[profile].workspace, rows, user.email, nowIso),
      env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, 'uploaded', ?, ?, ?)")
        .bind(id, user.email, JSON.stringify({ filename, profile, source, rows, ...(columns.length ? { columns } : {}) }), nowIso),
    ]);
  } catch (err) {
    console.warn("sdr_customizer_upload", "d1", String(err).slice(0, 200));
    await env.MEDIA.delete(czInputKey(id)).catch(() => undefined);
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  console.log("sdr_customizer_upload", JSON.stringify({ id, profile, source, rows, by: user.email }));
  return json({ ok: true, job: { id, state: "queued", profile, source, input_rows: rows, filename }, columns }, 201);
}

// ── Jobs list / detail (task 3, spec 4.1) ──────────────────────────────────
const CZ_LIST_LIMIT = 50;
const CZ_EVENTS_LIMIT = 200;
/** Keyset page size for the reviewed CSV, so a 20,000-row job is 10 reads. */
export const CZ_REVIEWED_PAGE = 2000;

type JobRow = Record<string, unknown> & {
  id: string; state: string; heartbeat_at: string | null; claimed_at: string | null; created_at: string;
};
interface RowCounts { rows: number; loadable: number; approved: number; rejected: number; loaded: number }
const ZERO_COUNTS: RowCounts = { rows: 0, loadable: 0, approved: 0, rejected: 0, loaded: 0 };

const COUNTS_SQL = `SELECT job_id, COUNT(*) AS rows, COALESCE(SUM(loadable), 0) AS loadable,
  COALESCE(SUM(review = 'approved'), 0) AS approved, COALESCE(SUM(review = 'rejected'), 0) AS rejected,
  COALESCE(SUM(load_status = 'uploaded'), 0) AS loaded FROM lg_cz_rows`;

/** The host funnel stored by `complete` (lg_cz_events kind 'funnel'); null for
 *  jobs finished by an older agent. */
function parseFunnel(text: unknown): Record<string, number> | null {
  try {
    const v = JSON.parse(String(text ?? ""));
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, number> : null;
  } catch {
    return null;
  }
}

function summary(j: JobRow, counts: RowCounts | undefined, now: Date, funnel: Record<string, number> | null = null): Record<string, unknown> {
  return {
    funnel,
    id: j.id, filename: j.filename, profile: j.profile, source: j.source, workspace: j.workspace, state: j.state,
    stage: j.stage, progress: { done: j.stage_done, total: j.stage_total }, input_rows: j.input_rows,
    result_rows: j.result_rows, attempt: j.attempt, error: j.error, counts: counts ?? ZERO_COUNTS,
    created_by: j.created_by, created_at: j.created_at, claimed_at: j.claimed_at, heartbeat_at: j.heartbeat_at,
    ready_at: j.ready_at, load_state: j.load_state, stale: isStale(j, now),
    load: {
      run: j.load_run, campaign_id: j.load_campaign_id, campaign_name: j.load_campaign_name,
      requested_by: j.load_requested_by, requested_at: j.load_requested_at, finished_at: j.load_finished_at,
      uploaded: j.load_uploaded, skipped: j.load_skipped, failed: j.load_failed,
    },
  };
}

function countsOf(r: Record<string, unknown>): RowCounts {
  return { rows: Number(r.rows), loadable: Number(r.loadable), approved: Number(r.approved), rejected: Number(r.rejected), loaded: Number(r.loaded) };
}

export async function handleCustomizerList(env: Env, user: SdrUser, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const newest = `SELECT id FROM lg_cz_jobs ORDER BY created_at DESC, id DESC LIMIT ${CZ_LIST_LIMIT}`;
    const [jobs, counts, host, busy, funnels] = await env.DB.batch([
      env.DB.prepare(`SELECT * FROM lg_cz_jobs ORDER BY created_at DESC, id DESC LIMIT ${CZ_LIST_LIMIT}`),
      env.DB.prepare(`${COUNTS_SQL} WHERE job_id IN (${newest}) GROUP BY job_id`),
      env.DB.prepare("SELECT last_seen_at, running FROM lg_cz_host WHERE id = 1"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs WHERE state = 'running'"),
      env.DB.prepare(`SELECT job_id, detail_json FROM lg_cz_events WHERE kind = 'funnel' AND job_id IN (${newest}) ORDER BY id`),
    ]);
    const funnelOf = new Map((funnels.results as Record<string, unknown>[]).map((r) => [String(r.job_id), parseFunnel(r.detail_json)]));
    const byJob = new Map((counts.results as Record<string, unknown>[]).map((r) => [String(r.job_id), countsOf(r)]));
    const h = (host.results[0] ?? {}) as { last_seen_at?: string | null; running?: number };
    return json({
      ok: true,
      jobs: (jobs.results as JobRow[]).map((j) => summary(j, byJob.get(j.id), now, funnelOf.get(j.id) ?? null)),
      host: {
        last_seen_at: h.last_seen_at ?? null, running: Number(h.running ?? 0),
        busy: Number((busy.results[0] as { n: number }).n), slots: CZ_MAX_RUNNING,
      },
      stale_minutes: CZ_HEARTBEAT_STALE_MINUTES,
    });
  } catch (err) {
    console.warn("sdr_customizer_list", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

async function loadJob(env: Env, id: string): Promise<JobRow | null> {
  return env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<JobRow>();
}

export async function handleCustomizerJob(env: Env, user: SdrUser, id: string, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const job = await loadJob(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    const [counts, events] = await env.DB.batch([
      env.DB.prepare(`${COUNTS_SQL} WHERE job_id = ? GROUP BY job_id`).bind(id),
      env.DB.prepare(`SELECT kind, actor, detail_json, at FROM lg_cz_events WHERE job_id = ? AND kind NOT IN ('load_chunk', 'funnel') ORDER BY id DESC LIMIT ${CZ_EVENTS_LIMIT}`).bind(id),
    ]);
    const c = counts.results[0] as Record<string, unknown> | undefined;
    const [input, result] = await Promise.all([env.MEDIA.head(czInputKey(id)), env.MEDIA.head(czResultKey(id))]);
    const rows = c ? countsOf(c) : ZERO_COUNTS;
    return json({
      ok: true,
      job: summary(job, rows, now),
      events: (events.results as Record<string, unknown>[]).reverse().map((e) => ({
        kind: e.kind, actor: e.actor, at: e.at, detail: parseDetail(e.detail_json),
      })),
      downloads: { input: !!input, result: !!result, reviewed: rows.rows > 0 },
    });
  } catch (err) {
    console.warn("sdr_customizer_job", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

function parseDetail(v: unknown): unknown {
  if (typeof v !== "string" || !v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

// ── Cancel / requeue ─────────────────────────────────────────────────────
// The state guard lives in the statement itself (D1 has no transactions), so
// a host claim or complete racing the click can never be overwritten. A
// refused transition is 409 with the current state.
async function refused(env: Env, id: string, error: string): Promise<Response> {
  const job = await env.DB.prepare("SELECT state FROM lg_cz_jobs WHERE id = ?").bind(id).first<{ state: string }>();
  if (!job) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: false, error, state: job.state }, 409);
}

async function audit(env: Env, id: string, kind: string, actor: string, detail: unknown, at: string): Promise<void> {
  await env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, kind, actor, JSON.stringify(detail), at).run();
}

export async function handleCustomizerCancel(env: Env, user: SdrUser, id: string, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const hit = await env.DB.prepare(
      "UPDATE lg_cz_jobs SET state = 'cancelled' WHERE id = ? AND state IN ('queued', 'running') RETURNING stage",
    ).bind(id).first<{ stage: string | null }>();
    if (!hit) return refused(env, id, "not_cancellable");
    await audit(env, id, "cancelled", user.email, { stage: hit.stage }, now.toISOString());
    return json({ ok: true, state: "cancelled" });
  } catch (err) {
    console.warn("sdr_customizer_cancel", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

/** failed, or running with no heartbeat for CZ_HEARTBEAT_STALE_MINUTES (same rule as isStale). */
const REQUEUEABLE = `id = ?1 AND (state = 'failed' OR (state = 'running' AND COALESCE(heartbeat_at, claimed_at, '') < ?2))`;

export async function handleCustomizerRequeue(env: Env, user: SdrUser, id: string, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const cutoff = new Date(now.getTime() - CZ_HEARTBEAT_STALE_MINUTES * 60_000).toISOString();
  try {
    // One atomic batch: the old attempt's rows go only if the UPDATE's guard
    // also holds, so a refused requeue never loses rows.
    const [, upd] = await env.DB.batch([
      env.DB.prepare(`DELETE FROM lg_cz_rows WHERE job_id = ?1 AND EXISTS (SELECT 1 FROM lg_cz_jobs WHERE ${REQUEUEABLE})`).bind(id, cutoff),
      env.DB.prepare(
        `UPDATE lg_cz_jobs SET state = 'queued', attempt = attempt + 1, stage = NULL, stage_done = 0, error = NULL,
           claimed_at = NULL, heartbeat_at = NULL, ready_at = NULL, result_rows = NULL, complete_mismatches = 0
         WHERE ${REQUEUEABLE} RETURNING attempt`,
      ).bind(id, cutoff),
    ]);
    const row = upd.results[0] as { attempt: number } | undefined;
    if (!row) return refused(env, id, "not_requeueable");
    await env.MEDIA.delete(czResultKey(id)).catch(() => undefined);
    await audit(env, id, "requeued", user.email, { attempt: row.attempt }, now.toISOString());
    return json({ ok: true, state: "queued", attempt: row.attempt });
  } catch (err) {
    console.warn("sdr_customizer_requeue", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

// ── Downloads ────────────────────────────────────────────────────────────
// input/result are the exact R2 bytes. reviewed is generated from D1, one
// keyset page of CZ_REVIEWED_PAGE rows per pull, so a 20,000-row job never
// sits in memory as one string.
export const CZ_REVIEWED_COLUMNS = [
  "company", "website", "email", "first_name", "services", "examples", "elv_result", "exclude_reason", "edited",
  "review", "loadable", "load_status", "loaded_at",
  // SDR lead lists (2026-11-16): appended, so existing column order holds.
  "phone", "phone_flag",
] as const;

function attachment(filename: string, suffix: string): string {
  const stem = filename.replace(/\.csv$/i, "").replace(/[^\x20-\x7e]+/g, "_").replace(/["\\]/g, "_") || "customizer";
  return `attachment; filename="${stem}${suffix}"`;
}

function csvHeaders(disposition: string): HeadersInit {
  return { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": disposition, "Cache-Control": "no-store" };
}

function reviewedStream(env: Env, id: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let after = 0;
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!started) {
          started = true;
          controller.enqueue(enc.encode(csvLine(CZ_REVIEWED_COLUMNS)));
        }
        const page = await env.DB.prepare(
          `SELECT id, ${CZ_REVIEWED_COLUMNS.join(", ")} FROM lg_cz_rows WHERE job_id = ? AND id > ? ORDER BY id LIMIT ${CZ_REVIEWED_PAGE}`,
        ).bind(id, after).all<Record<string, string | number | null>>();
        const rows = page.results;
        if (rows.length) {
          after = Number(rows[rows.length - 1].id);
          controller.enqueue(enc.encode(rows.map((r) => csvLine(CZ_REVIEWED_COLUMNS.map((c) => r[c]))).join("")));
        }
        if (rows.length < CZ_REVIEWED_PAGE) controller.close();
      } catch (err) {
        console.warn("sdr_customizer_download", "reviewed", String(err).slice(0, 200));
        controller.error(err);
      }
    },
  });
}

export async function handleCustomizerDownload(env: Env, user: SdrUser, id: string, url: URL): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const kind = url.searchParams.get("kind");
  if (kind !== "input" && kind !== "result" && kind !== "reviewed") return json({ ok: false, error: "invalid_kind" }, 400);
  try {
    const job = await loadJob(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    const filename = String(job.filename);
    if (kind === "reviewed") return new Response(reviewedStream(env, id), { headers: csvHeaders(attachment(filename, ".reviewed.csv")) });
    const obj = await env.MEDIA.get(kind === "input" ? czInputKey(id) : czResultKey(id));
    if (!obj) return json({ ok: false, error: "not_found" }, 404);
    return new Response(obj.body, { headers: csvHeaders(attachment(filename, kind === "input" ? ".csv" : ".result.csv")) });
  } catch (err) {
    console.warn("sdr_customizer_download", kind, String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}
