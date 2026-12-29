// Outbound Deck Customizer -- machine-facing queue API (2026-12-04).
//
// WHY this file exists: the admin upload route (src/customizer.ts) is gated on
// an ADMIN SESSION, so no external service can queue a job, watch it or collect
// its output. The leadgen host protocol (src/czingest.ts) is queue-side only:
// claim, input, progress, rows, result, complete. Between them there was no
// programmatic way IN. This module is that way in, for the Leads API service.
//
// Rules:
//  - Its OWN bearer (LEADS_API_INGEST_TOKEN), checked BEFORE the body is read,
//    and deliberately NOT LEADGEN_INGEST_TOKEN: that token can push leadgen
//    snapshots and mutate any running job, which is far more blast radius than
//    an external-facing service should hold. No secret configured = 403.
//  - Path-only match, mounted above the /api/ session gate, like every other
//    ingest route (see the R-3 note in src/index.ts). No sameOriginWrite() on
//    the POST: there is no ambient credential to abuse -- a browser cannot
//    attach this bearer on its own -- so a cross-origin form post is already
//    unauthenticated (CZ-API-001 covers it).
//  - Ownership: a job is visible here only when created_by starts with "api:".
//    Admin uploads stay invisible to this surface and it cannot cancel them.
//  - Every rule about what a valid upload IS comes from src/czcore.ts -- this
//    file re-implements none of it, so the two entry points cannot drift.
import { timingSafeEqual } from "./crypto";
import {
  CZ_JOB_ID, CZ_PROFILES, countRows, czInputKey, czResultKey, findColumns, isUploadProfile,
  looksSemicolonDelimited, newJobId, parseCsv, sniffSource, type CzProfile, type CzSource,
} from "./czcore";
import { CZ_MAX_ROWS, CZ_MAX_UPLOAD_BYTES, type Env } from "./types";

export const API_PREFIX = "/api/ingest/leads/";
/** Ownership marker. Anything not created through this file is untouchable here. */
export const API_CREATED_BY = "api:";
const STATUS_COLS = `id, filename, profile, source, workspace, state, stage, stage_done, stage_total,
  input_rows, result_rows, error, created_by, created_at, claimed_at, heartbeat_at, ready_at, attempt`;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function authorized(request: Request, env: Env): boolean {
  const secret = env.LEADS_API_INGEST_TOKEN;
  if (!secret) return false; // fail closed, like every other ingest route
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

/** The display filename: last path segment, no control characters, bounded. */
function cleanFilename(v: string | null): string {
  const base = (v ?? "").split(/[\\/]/).pop() ?? "";
  const s = base.replace(/[\u0000-\u001f\u007f"]+/g, "").trim().slice(0, 200);
  return s || `leads-api-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
}

/** Who sent it, for the jobs screen. Bounded and stripped like any user input. */
function caller(v: string | null): string {
  const s = (v ?? "").replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 48);
  return API_CREATED_BY + (s || "leads-api");
}

type JobRow = Record<string, unknown> & { id: string; state: string; created_by: string };

function summary(j: JobRow): Record<string, unknown> {
  const done = Number(j.stage_done ?? 0);
  const total = Number(j.stage_total ?? j.input_rows ?? 0);
  return {
    id: j.id, filename: j.filename, profile: j.profile, source: j.source, workspace: j.workspace,
    state: j.state, stage: j.stage ?? null,
    progress: { done, total, percent: total ? Math.round((1000 * done) / total) / 10 : 0 },
    input_rows: j.input_rows, result_rows: j.result_rows, error: j.error ?? null,
    created_by: j.created_by, created_at: j.created_at,
    claimed_at: j.claimed_at ?? null, ready_at: j.ready_at ?? null, attempt: j.attempt ?? 0,
  };
}

async function ownedJob(env: Env, id: string): Promise<JobRow | null> {
  if (!CZ_JOB_ID.test(id)) return null;
  return env.DB.prepare(`SELECT ${STATUS_COLS} FROM lg_cz_jobs WHERE id = ? AND created_by LIKE ?`)
    .bind(id, API_CREATED_BY + "%").first<JobRow>();
}

function event(env: Env, jobId: string, kind: string, detail: unknown, at: string, actor: string) {
  return env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, ?, ?, ?, ?)")
    .bind(jobId, kind, actor, JSON.stringify(detail), at);
}

// ── create ──────────────────────────────────────────────────────────────────
async function createJob(request: Request, env: Env, url: URL, now: Date): Promise<Response> {
  const profile = url.searchParams.get("profile");
  if (!isUploadProfile(profile)) {
    return json({ ok: false, error: "invalid_profile", allowed: Object.keys(CZ_PROFILES) }, 400);
  }
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > CZ_MAX_UPLOAD_BYTES) return json({ ok: false, error: "too_large" }, 413);
  const buf = await request.arrayBuffer();
  if (buf.byteLength > CZ_MAX_UPLOAD_BYTES) return json({ ok: false, error: "too_large" }, 413);
  if (buf.byteLength === 0) return json({ ok: false, error: "empty_file" }, 400);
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

  const id = newJobId(now);
  const filename = cleanFilename(url.searchParams.get("filename"));
  const createdBy = caller(url.searchParams.get("client"));
  const nowIso = now.toISOString();
  try {
    await env.MEDIA.put(czInputKey(id), buf, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
  } catch (err) {
    console.warn("sdr_customizer_api", "r2", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO lg_cz_jobs (id, filename, profile, source, workspace, state, input_rows, stage_total, created_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?6, ?7, ?8)`,
      ).bind(id, filename, profile as CzProfile, source as CzSource,
        CZ_PROFILES[profile as CzProfile].workspace, rows, createdBy, nowIso),
      event(env, id, "uploaded", { filename, profile, source, rows, api: true }, nowIso, createdBy.slice(4)),
    ]);
  } catch (err) {
    console.warn("sdr_customizer_api", "d1", String(err).slice(0, 200));
    await env.MEDIA.delete(czInputKey(id)).catch(() => undefined);
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
  console.log("sdr_customizer_api_create", JSON.stringify({ id, profile, source, rows, by: createdBy }));
  return json({
    ok: true,
    job: { id, state: "queued", profile, source, workspace: CZ_PROFILES[profile as CzProfile].workspace,
      input_rows: rows, filename, created_by: createdBy },
  }, 201);
}

// ── status / result / cancel ────────────────────────────────────────────────
async function status(env: Env, id: string): Promise<Response> {
  const job = await ownedJob(env, id);
  if (!job) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: true, job: summary(job) });
}

async function result(env: Env, id: string): Promise<Response> {
  const job = await ownedJob(env, id);
  if (!job) return json({ ok: false, error: "not_found" }, 404);
  if (job.state !== "ready") {
    return json({ ok: false, error: "not_ready", state: job.state, progress: summary(job).progress }, 409);
  }
  const obj = await env.MEDIA.get(czResultKey(id));
  if (!obj) return json({ ok: false, error: "result_missing", state: job.state }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${String(job.filename).replace(/\.csv$/i, "")}_personalized.csv"`,
      "Cache-Control": "no-store",
      "X-Cz-Rows": String(job.result_rows ?? ""),
    },
  });
}

/** Release a stuck job so it stops holding one of the host's CZ_MAX_RUNNING slots. */
async function cancel(env: Env, id: string, nowIso: string): Promise<Response> {
  const job = await ownedJob(env, id);
  if (!job) return json({ ok: false, error: "not_found" }, 404);
  if (job.state !== "queued" && job.state !== "running") {
    return json({ ok: false, error: "not_cancellable", state: job.state }, 409);
  }
  const res = await env.DB.prepare(
    "UPDATE lg_cz_jobs SET state = 'cancelled', error = 'cancelled by api caller' WHERE id = ? AND state IN ('queued','running')",
  ).bind(id).run();
  if (!res.meta.changes) {
    const after = await ownedJob(env, id);
    return json({ ok: false, error: "not_cancellable", state: after?.state ?? "unknown" }, 409);
  }
  await event(env, id, "cancelled", { by: job.created_by }, nowIso, job.created_by.slice(4)).run();
  return json({ ok: true, job: summary((await ownedJob(env, id)) as JobRow) });
}

export async function handleLeadsApiIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const path = new URL(request.url).pathname;
  const m = request.method;
  try {
    if (path === `${API_PREFIX}jobs`) {
      if (m !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
      return await createJob(request, env, new URL(request.url), now);
    }
    const hit = path.slice(API_PREFIX.length).match(/^jobs\/([^/]+)(?:\/(result|cancel))?$/);
    if (!hit || !CZ_JOB_ID.test(hit[1])) return json({ ok: false, error: "not_found" }, 404);
    const [, id, action] = hit;
    if (!action) {
      if (m !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
      return await status(env, id);
    }
    if (action === "result") {
      if (m !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
      return await result(env, id);
    }
    if (m !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
    return await cancel(env, id, now.toISOString());
  } catch (err) {
    console.warn("sdr_customizer_api", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}
