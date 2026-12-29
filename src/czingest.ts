// Outbound Deck Customizer -- leadgen host pull protocol (2026-11-12, plan A1-A3).
//
// WHY this file exists: the Worker cannot reach the leadgen VM, so the host
// PULLS work: it claims a queued job, downloads the CSV, runs the legacy
// pipeline, reports progress and posts the personalized rows back. Every
// route sits under /api/ingest/customizer/ in block 1 of src/index.ts (above
// the session gate) on the same bearer as the host's other pushes,
// LEADGEN_INGEST_TOKEN.
//
// Rules:
//  - Auth before the body is read; no secret configured = 403 (R-4).
//  - The claim is ONE guarded UPDATE: never more than CZ_MAX_RUNNING jobs
//    running, even for concurrent claims (CZ-U-008). A stale job still holds
//    its slot until an admin requeues or cancels it.
//  - Stage is forward-only by rank inside the UPDATE; a lower stage is only
//    a heartbeat.
//  - Rows: one INSERT OR IGNORE ... FROM json_each per chunk, idempotent on
//    (job_id, seq, idx); loadable() is decided in TS before the insert.
//  - complete: count check, then duplicate email/domain marking over the
//    whole job, then ready. Two mismatches fail the job.
import { timingSafeEqual } from "./crypto";
import { CZ_JOB_ID, CZ_PROFILES, cleanHeaderName, czInputKey, czResultKey, hostFilenameToken, isProfile, isUploadProfile, newJobId, loadable, normalizeDomain, type CzProfile, type CzSource } from "./czcore";
import { bestPhone, isNamePlaceholder } from "./czphone";
import {
  CZ_MAX_HOST_JSON_BYTES, CZ_MAX_RESULT_BYTES, CZ_MAX_ROWS, CZ_MAX_RUNNING, CZ_ROW_CHUNK, CZ_STAGES, type Env,
} from "./types";

const PREFIX = "/api/ingest/customizer/";
const MAX_FIELD = 2000;
const MAX_RAW_KEYS = 40;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function authorized(request: Request, env: Env): boolean {
  const secret = env.LEADGEN_INGEST_TOKEN;
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await request.text();
  if (text.length > CZ_MAX_HOST_JSON_BYTES) return json({ ok: false, error: "too_large" }, 413);
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // falls through to the 400
  }
  return json({ ok: false, error: "invalid_json" }, 400);
}

function intIn(v: unknown, lo: number, hi: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
}

/** Host liveness for the jobs screen; `running` only comes with a claim. */
function stampHost(env: Env, nowIso: string, running: number | null): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO lg_cz_host (id, last_seen_at, running) VALUES (1, ?1, COALESCE(?2, 0))
     ON CONFLICT(id) DO UPDATE SET last_seen_at = ?1, running = COALESCE(?2, lg_cz_host.running)`,
  ).bind(nowIso, running);
}

function event(env: Env, jobId: string, kind: string, detail: unknown, nowIso: string): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, ?, 'host', ?, ?)")
    .bind(jobId, kind, JSON.stringify(detail), nowIso);
}

export async function handleCustomizerIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const path = new URL(request.url).pathname;
  const m = request.method;
  try {
    if (path === `${PREFIX}claim`) {
      return m === "POST" ? await claim(request, env, now) : json({ ok: false, error: "method_not_allowed" }, 405);
    }
    if (path === `${PREFIX}import`) {
      return m === "POST" ? await importJob(request, env, now) : json({ ok: false, error: "method_not_allowed" }, 405);
    }
    const hit = path.slice(PREFIX.length).match(/^jobs\/([^/]+)\/(input|progress|rows|result|complete)$/);
    if (!hit || !CZ_JOB_ID.test(hit[1])) return json({ ok: false, error: "not_found" }, 404);
    const [, id, op] = hit;
    const want = op === "input" ? "GET" : op === "result" ? "PUT" : "POST";
    if (m !== want) return json({ ok: false, error: "method_not_allowed" }, 405);
    if (op === "input") return await input(env, id, now);
    if (op === "progress") return await progress(request, env, id, now);
    if (op === "rows") return await rows(request, env, id, now);
    if (op === "result") return await result(request, env, id, now);
    return await complete(request, env, id, now);
  } catch (err) {
    console.warn("sdr_customizer_ingest", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

async function jobState(env: Env, id: string): Promise<{ state: string; stage: string | null } | null> {
  return env.DB.prepare("SELECT state, stage FROM lg_cz_jobs WHERE id = ?").bind(id).first<{ state: string; stage: string | null }>();
}

/** The answer when a job-scoped call finds the job not running. */
function notRunning(row: { state: string } | null): Response {
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  if (row.state === "cancelled") return json({ ok: true, cancel: true, state: "cancelled" });
  return json({ ok: false, error: "not_running", state: row.state }, 409);
}

// ── claim ───────────────────────────────────────────────────────────────────
const CLAIM_SQL = `UPDATE lg_cz_jobs
  SET state = 'running', claimed_at = ?1, heartbeat_at = ?1, stage = NULL, stage_done = 0,
      stage_total = input_rows, complete_mismatches = 0, error = NULL
  WHERE id = (SELECT id FROM lg_cz_jobs WHERE state = 'queued' ORDER BY created_at, id LIMIT 1)
    AND (SELECT COUNT(*) FROM lg_cz_jobs WHERE state = 'running') < ?2
  RETURNING id, profile, source, input_rows, attempt`;

async function claim(request: Request, env: Env, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const nowIso = now.toISOString();
  const host = typeof body.host === "string" ? body.host.slice(0, 64) : "leadgen";
  const running = intIn(body.running, 0, 100);
  await stampHost(env, nowIso, running).run();
  const job = await env.DB.prepare(CLAIM_SQL).bind(nowIso, CZ_MAX_RUNNING)
    .first<{ id: string; profile: CzProfile; source: CzSource; input_rows: number; attempt: number }>();
  if (!job) {
    const q = await env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs WHERE state = 'queued'").first<{ n: number }>();
    return json({ ok: true, job: null, reason: (q?.n ?? 0) > 0 ? "at_capacity" : "none_queued" });
  }
  await event(env, job.id, "claimed", { host, attempt: job.attempt }, nowIso).run();
  return json({
    ok: true,
    job: {
      id: job.id, profile: job.profile, source: job.source,
      filename_token: hostFilenameToken(job.profile, job.source), input_rows: job.input_rows,
    },
  });
}

// ── import ────────────────────────────────────────────────────────────────
// An ALREADY-personalized legacy batch (2026-11-13): the host creates the job
// straight in `running` (no input, no pipeline), then posts result + rows +
// complete exactly like a pipeline job, so loadability, DNC and dedupe are
// decided by the same code. Source is `cleaned` (a prepared list). It skips
// the CZ_MAX_RUNNING gate: it holds a slot only for the seconds of its upload.
async function importJob(request: Request, env: Env, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (!isUploadProfile(body.profile)) return json({ ok: false, error: "invalid_profile" }, 400);
  const rowsN = intIn(body.rows, 1, CZ_MAX_ROWS);
  if (rowsN === null) return json({ ok: false, error: "invalid_rows", max: CZ_MAX_ROWS }, 400);
  const base = (typeof body.filename === "string" ? body.filename : "").split(/[\\/]/).pop() ?? "";
  const filename = base.replace(/[\u0000-\u001f\u007f"]+/g, "").trim().slice(0, 200) || "import.csv";
  const host = typeof body.host === "string" && body.host.trim() ? body.host.trim().slice(0, 64) : "leadgen";
  const profile = body.profile;
  const source: CzSource = "cleaned";
  const id = newJobId(now);
  const nowIso = now.toISOString();
  await stampHost(env, nowIso, null).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO lg_cz_jobs (id, filename, profile, source, workspace, state, input_rows, stage_total, created_by, created_at,
         claimed_at, heartbeat_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6, ?6, ?7, ?8, ?8, ?8)`,
    ).bind(id, filename, profile, source, CZ_PROFILES[profile].workspace, rowsN, `host-import:${host}`, nowIso),
    event(env, id, "uploaded", { filename, profile, source, rows: rowsN, import: true }, nowIso),
    event(env, id, "claimed", { host, attempt: 0, import: true }, nowIso),
  ]);
  console.log("sdr_customizer_import", JSON.stringify({ id, profile, rows: rowsN, host }));
  return json({
    ok: true,
    job: { id, profile, source, filename_token: hostFilenameToken(profile, source), input_rows: rowsN, filename },
  }, 201);
}

// ── input ───────────────────────────────────────────────────────────────────
async function input(env: Env, id: string, now: Date): Promise<Response> {
  await stampHost(env, now.toISOString(), null).run();
  const row = await jobState(env, id);
  if (!row || row.state !== "running") return json({ ok: false, error: "not_found" }, 404);
  const obj = await env.MEDIA.get(czInputKey(id));
  if (!obj) return json({ ok: false, error: "not_found" }, 404);
  return new Response(obj.body, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ── progress ────────────────────────────────────────────────────────────────
const RANK = `CASE %s ${CZ_STAGES.map((s, i) => `WHEN '${s}' THEN ${i + 1}`).join(" ")} ELSE 0 END`;
const NEW_RANK = RANK.replace("%s", "?2");
const OLD_RANK = RANK.replace("%s", "stage");
const PROGRESS_SQL = `UPDATE lg_cz_jobs
  SET heartbeat_at = ?1,
      stage_done = CASE WHEN ${NEW_RANK} >= ${OLD_RANK} THEN ?3 ELSE stage_done END,
      stage_total = CASE WHEN ${NEW_RANK} >= ${OLD_RANK} THEN ?4 ELSE stage_total END,
      stage = CASE WHEN ${NEW_RANK} >= ${OLD_RANK} THEN ?2 ELSE stage END
  WHERE id = ?5 AND state = 'running'
  RETURNING stage`;

async function progress(request: Request, env: Env, id: string, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const stage = body.stage;
  if (typeof stage !== "string" || !(CZ_STAGES as readonly string[]).includes(stage)) {
    return json({ ok: false, error: "invalid_stage" }, 400);
  }
  const done = intIn(body.done, 0, 10_000_000);
  const total = intIn(body.total, 0, 10_000_000);
  if (done === null || total === null) return json({ ok: false, error: "invalid_progress" }, 400);
  const nowIso = now.toISOString();
  await stampHost(env, nowIso, null).run();
  const before = await jobState(env, id);
  if (!before || before.state !== "running") return notRunning(before);
  const after = await env.DB.prepare(PROGRESS_SQL).bind(nowIso, stage, done, total, id).first<{ stage: string }>();
  if (!after) return notRunning(await jobState(env, id));
  if (after.stage !== before.stage) await event(env, id, "stage", { stage: after.stage, done, total }, nowIso).run();
  return json({ ok: true, cancel: false, stage: after.stage });
}

// ── rows ────────────────────────────────────────────────────────────────────
const HEARTBEAT_SQL = "UPDATE lg_cz_jobs SET heartbeat_at = ? WHERE id = ? AND state = 'running' RETURNING id, profile";
const COLS = ["company", "website", "domain", "email", "first_name", "services", "examples", "elv_result", "raw_json", "dnc", "loadable", "exclude_reason", "phone", "phone_flag"];
const INSERT_ROWS_SQL = `INSERT OR IGNORE INTO lg_cz_rows (job_id, seq, idx, ${COLS.join(", ")})
  SELECT ?1, ?2, json_extract(value, '$.idx'), ${COLS.map((c) => `json_extract(value, '$.${c}')`).join(", ")}
  FROM json_each(?3)`;

const str = (v: unknown): string =>
  (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v)).trim().slice(0, MAX_FIELD);

/** One host row -> the stored shape, or null when it has no usable idx. With
 *  the job's profile, loadability also checks its template variables. */
export function normalizeHostRow(v: unknown, profile?: CzProfile): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const idx = intIn(r.idx, 0, 10_000_000);
  if (idx === null) return null;
  const raw: Record<string, string> = {};
  if (r.raw && typeof r.raw === "object" && !Array.isArray(r.raw)) {
    for (const [k, val] of Object.entries(r.raw as Record<string, unknown>).slice(0, MAX_RAW_KEYS)) {
      raw[k.slice(0, 200)] = str(val);
    }
  }
  const row = {
    idx, company: str(r.company), website: str(r.website), email: str(r.email), first_name: str(r.first_name),
    services: str(r.services), examples: str(r.examples), elv_result: str(r.elv_result), dnc: r.dnc === true,
  };
  // "Ask for Decision maker" is a dial instruction, not a name: kept as the
  // contact_name (Cold Calling shows it), never greeted as {{firstName}}.
  if (isNamePlaceholder(row.first_name)) {
    if (!raw.contact_name) raw.contact_name = row.first_name;
    row.first_name = "";
  }
  const ph = bestPhone([str(r.phone), ...RAW_PHONE_KEYS.map((k) => rawField(raw, k))], rawField(raw, "country"));
  // cznorm already blanked an unusable phone on the host and said so.
  if (!ph.phone && !ph.flag && rawField(raw, "phone_flag") === "invalid") ph.flag = "invalid";
  const verdict = loadable({ ...row, profile, raw });
  return {
    ...row, domain: normalizeDomain(row.website), raw_json: JSON.stringify(raw), dnc: row.dnc ? 1 : 0,
    loadable: verdict.loadable ? 1 : 0, exclude_reason: verdict.exclude_reason, phone: ph.phone, phone_flag: ph.flag,
  };
}

/** Phone columns a host row may carry in raw (older agents send no `phone`). */
const RAW_PHONE_KEYS = ["phone", "phone_1", "phone_2", "phone_3", "phone_number", "telephone", "mobile"];

function rawField(raw: Record<string, string>, key: string): string {
  for (const [k, v] of Object.entries(raw)) if (cleanHeaderName(k) === key && v) return v;
  return "";
}


async function rows(request: Request, env: Env, id: string, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const seq = intIn(body.seq, 0, 1_000_000);
  if (seq === null) return json({ ok: false, error: "invalid_seq" }, 400);
  if (!Array.isArray(body.rows)) return json({ ok: false, error: "invalid_rows" }, 400);
  if (body.rows.length > CZ_ROW_CHUNK) return json({ ok: false, error: "too_many_rows", max: CZ_ROW_CHUNK }, 400);
  const nowIso = now.toISOString();
  await stampHost(env, nowIso, null).run();
  const live = await env.DB.prepare(HEARTBEAT_SQL).bind(nowIso, id).first<{ id: string; profile: string }>();
  if (!live) return notRunning(await jobState(env, id));
  const profile = isProfile(live.profile) ? live.profile : undefined;
  const out: Record<string, unknown>[] = [];
  for (const r of body.rows) {
    const n = normalizeHostRow(r, profile);
    if (!n) return json({ ok: false, error: "invalid_row", at: out.length }, 400);
    out.push(n);
  }
  if (out.length === 0) return json({ ok: true, inserted: 0 });
  const res = await env.DB.prepare(INSERT_ROWS_SQL).bind(id, seq, JSON.stringify(out)).run();
  return json({ ok: true, inserted: res.meta.changes ?? 0 });
}

// ── result ──────────────────────────────────────────────────────────────────
async function result(request: Request, env: Env, id: string, now: Date): Promise<Response> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > CZ_MAX_RESULT_BYTES) return json({ ok: false, error: "too_large" }, 413);
  const nowIso = now.toISOString();
  await stampHost(env, nowIso, null).run();
  const live = await env.DB.prepare(HEARTBEAT_SQL).bind(nowIso, id).first<{ id: string }>();
  if (!live) return notRunning(await jobState(env, id));
  const buf = await request.arrayBuffer();
  if (buf.byteLength > CZ_MAX_RESULT_BYTES) return json({ ok: false, error: "too_large" }, 413);
  await env.MEDIA.put(czResultKey(id), buf, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
  return json({ ok: true, bytes: buf.byteLength });
}

// ── complete ────────────────────────────────────────────────────────────────
// First occurrence wins, in the host's row order (seq, idx), among rows that
// are still loadable: email first, then one lead per company (ab_load.py).
const dupSql = (col: "email" | "domain", reason: string) => `UPDATE lg_cz_rows
  SET loadable = 0, exclude_reason = '${reason}'
  WHERE job_id = ?1 AND loadable = 1 AND ${col === "domain" ? "domain != '' AND " : ""}id NOT IN (
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY lower(${col}) ORDER BY seq, idx) AS rn
      FROM lg_cz_rows WHERE job_id = ?1 AND loadable = 1${col === "domain" ? " AND domain != ''" : ""}
    ) WHERE rn = 1)`;
const DUP_EMAIL_SQL = dupSql("email", "duplicate_email");
const DUP_DOMAIN_SQL = dupSql("domain", "duplicate_domain");
const READY_SQL = `UPDATE lg_cz_jobs SET state = 'ready', ready_at = ?1, heartbeat_at = ?1, result_rows = ?2
  WHERE id = ?3 AND state = 'running'`;
const FAIL_SQL = `UPDATE lg_cz_jobs SET state = 'failed', error = ?1, heartbeat_at = ?2
  WHERE id = ?3 AND state = 'running'`;
const MISMATCH_SQL = `UPDATE lg_cz_jobs
  SET complete_mismatches = complete_mismatches + 1,
      state = CASE WHEN complete_mismatches + 1 >= 2 THEN 'failed' ELSE state END,
      error = CASE WHEN complete_mismatches + 1 >= 2 THEN 'rows_mismatch' ELSE error END,
      heartbeat_at = ?1
  WHERE id = ?2 AND state = 'running'
  RETURNING state`;

/** A host error message: one line, no control characters, bounded. */
function cleanError(v: unknown): string {
  const s = (typeof v === "string" ? v : "pipeline_failed").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return (s || "pipeline_failed").slice(0, 500);
}

/** The host's per-list funnel (rows with / without an email, failed verification,
 *  re-crawled, ...): small non-negative integers under plain keys. Anything else
 *  is dropped, so a newer or broken agent can never fail `complete`. */
export function cleanFunnel(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 40)) {
    if (/^[a-z][a-z0-9_]{0,39}$/.test(k) && intIn(val, 0, 10_000_000) !== null) out[k] = val as number;
  }
  return Object.keys(out).length ? out : null;
}

async function complete(request: Request, env: Env, id: string, now: Date): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (typeof body.ok !== "boolean") return json({ ok: false, error: "invalid_ok" }, 400);
  const want = body.ok ? intIn(body.rows, 0, 10_000_000) : 0;
  if (want === null) return json({ ok: false, error: "invalid_rows" }, 400);
  const nowIso = now.toISOString();
  await stampHost(env, nowIso, null).run();
  const before = await jobState(env, id);
  if (!before || before.state !== "running") return notRunning(before);

  if (!body.ok) {
    const error = cleanError(body.error);
    const res = await env.DB.prepare(FAIL_SQL).bind(error, nowIso, id).run();
    if (!res.meta.changes) return notRunning(await jobState(env, id));
    await event(env, id, "failed", { error }, nowIso).run();
    return json({ ok: true, state: "failed" });
  }

  const have = (await env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ?").bind(id)
    .first<{ n: number }>())?.n ?? 0;
  if (have !== want) {
    const after = await env.DB.prepare(MISMATCH_SQL).bind(nowIso, id).first<{ state: string }>();
    if (after?.state === "failed") await event(env, id, "failed", { error: "rows_mismatch", have, want }, nowIso).run();
    return json({ ok: false, error: "rows_mismatch", have, want, state: after?.state ?? before.state }, 409);
  }

  await env.DB.batch([
    env.DB.prepare(DUP_EMAIL_SQL).bind(id),
    env.DB.prepare(DUP_DOMAIN_SQL).bind(id),
  ]);
  const res = await env.DB.prepare(READY_SQL).bind(nowIso, have, id).run();
  if (!res.meta.changes) return notRunning(await jobState(env, id));
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ? AND loadable = 1").bind(id)
    .first<{ n: number }>();
  const chunks = intIn(body.chunks, 0, 1_000_000);
  await event(env, id, "ready", { rows: have, loadable: n?.n ?? 0, chunks }, nowIso).run();
  const funnel = cleanFunnel(body.funnel);
  if (funnel) {
    try {
      await event(env, id, "funnel", funnel, nowIso).run();
    } catch (err) {
      console.warn("sdr_customizer_funnel", id, String(err).slice(0, 200));
    }
  }
  return json({ ok: true, state: "ready", rows: have, loadable: n?.n ?? 0 });
}
