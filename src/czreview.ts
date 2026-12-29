// Outbound Deck Customizer -- review routes (2026-11-12, spec 4.1, task 4).
//
// WHY this file exists: a finished job's personalized rows are reviewed
// before anything reaches Instantly. This module pages/filters/searches the
// rows (mockup B), saves inline services/examples edits, rejects rows and
// approves them in bulk. Loadability stays a server decision: every edit
// re-runs czcore.loadable(), so a fixed `examples` line can become loadable
// and a cleared `services` cell never can.
//
// Rules:
//  - Admin-gated in each handler; sameOriginWrite() already ran in the router.
//  - Guards live inside the single UPDATE (D1 has no transactions): a row
//    queued for or already uploaded to Instantly is never edited/approved.
//  - Approve is one UPDATE however many rows it touches (<= 1,000 queries).
import { CZ_PROFILES, isProfile, loadable, parseRaw, renderPreview, type CzExcludeReason } from "./czcore";
import type { Env, SdrUser } from "./types";

export const CZ_REVIEW_PAGE = 100;
export const CZ_FIELD_MAX = 500;
const CZ_APPROVE_MAX_IDS = 1000;
const CZ_Q_MAX = 200;
/** ready, plus loaded* so more rows can be approved and loaded again (spec 7). */
const REVIEWABLE = new Set(["ready", "loaded", "loaded_partial"]);

export const CZ_FILTERS = ["all", "loadable", "excluded", "approved", "rejected", "edited"] as const;
export type CzFilter = (typeof CZ_FILTERS)[number];
const FILTER_SQL: Record<CzFilter, string> = {
  all: "1 = 1", loadable: "loadable = 1", excluded: "loadable = 0",
  approved: "review = 'approved'", rejected: "review = 'rejected'", edited: "edited = 1",
};
/** ?2 is the search term; '' matches every row. Case-insensitive substring. */
const SEARCH_SQL = `(?2 = '' OR instr(lower(company || ' ' || website || ' ' || email || ' ' || services || ' ' || examples), lower(?2)) > 0)`;
const APPROVABLE_SQL = "loadable = 1 AND review = 'pending' AND load_status IS NULL";
const LOCKED = "('queued', 'uploaded')";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Unknown/missing filter -> all, so a stale link never breaks (GAP-CZR-4). */
export function parseFilter(v: string | null | undefined): CzFilter {
  return (CZ_FILTERS as readonly string[]).includes(v ?? "") ? (v as CzFilter) : "all";
}

function cleanQ(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, CZ_Q_MAX) : "";
}

type DbRow = Record<string, unknown>;
type Tpl = { subject: string; body: string };

function tplOf(profile: unknown): Tpl {
  return isProfile(profile) ? CZ_PROFILES[profile].preview : CZ_PROFILES.plq.preview;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The API shape of one row (spec 4.1), preview rendered from the profile template. */
export function rowOut(r: DbRow, tpl: Tpl): Record<string, unknown> {
  return {
    id: Number(r.id), company: str(r.company), website: str(r.website), email: str(r.email), first_name: str(r.first_name),
    services: str(r.services), examples: str(r.examples), elv_result: str(r.elv_result),
    loadable: Number(r.loadable) === 1, exclude_reason: r.exclude_reason ?? null, review: str(r.review),
    edited: Number(r.edited) === 1, edited_by: r.edited_by ?? null, edited_at: r.edited_at ?? null,
    load_status: r.load_status ?? null, loaded_at: r.loaded_at ?? null,
    phone: str(r.phone), phone_flag: r.phone_flag ?? null,
    preview: renderPreview(tpl, {
      first_name: str(r.first_name), company: str(r.company), services: str(r.services), examples: str(r.examples),
    }),
  };
}

const ROW_COLS = `id, company, website, email, first_name, services, examples, elv_result, loadable, exclude_reason, review,
  edited, edited_by, edited_at, load_status, loaded_at, phone, phone_flag`;

async function jobOf(env: Env, id: string): Promise<{ id: string; profile: string; state: string } | null> {
  return env.DB.prepare("SELECT id, profile, state FROM lg_cz_jobs WHERE id = ?").bind(id)
    .first<{ id: string; profile: string; state: string }>();
}

// ── GET /jobs/:id/rows?filter=&q=&page= ───────────────────────────────────
// One grouped count over the whole job (tab counts ignore filter and search;
// `total` and `approvable` are for the current filter + search), then one
// page. A page past the end is clamped to the last page.
export async function handleCustomizerRows(env: Env, user: SdrUser, id: string, url: URL): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const filter = parseFilter(url.searchParams.get("filter"));
  const q = cleanQ(url.searchParams.get("q"));
  const asked = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  const scope = `${FILTER_SQL[filter]} AND ${SEARCH_SQL}`;
  try {
    const job = await jobOf(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    const c = await env.DB.prepare(
      `SELECT COUNT(*) AS rows, COALESCE(SUM(loadable = 1), 0) AS loadable, COALESCE(SUM(loadable = 0), 0) AS excluded,
         COALESCE(SUM(review = 'approved'), 0) AS approved, COALESCE(SUM(review = 'rejected'), 0) AS rejected,
         COALESCE(SUM(edited = 1), 0) AS edited, COALESCE(SUM(load_status = 'uploaded'), 0) AS loaded,
         COALESCE(SUM(CASE WHEN ${scope} THEN 1 ELSE 0 END), 0) AS total,
         COALESCE(SUM(CASE WHEN ${scope} AND ${APPROVABLE_SQL} THEN 1 ELSE 0 END), 0) AS approvable
       FROM lg_cz_rows WHERE job_id = ?1`,
    ).bind(id, q).first<Record<string, number>>();
    const n = (k: string) => Number(c?.[k] ?? 0);
    const total = n("total");
    const pages = Math.max(1, Math.ceil(total / CZ_REVIEW_PAGE));
    const page = Math.min(asked, pages);
    const rows = await env.DB.prepare(
      `SELECT ${ROW_COLS} FROM lg_cz_rows WHERE job_id = ?1 AND ${scope} ORDER BY id LIMIT ${CZ_REVIEW_PAGE} OFFSET ?3`,
    ).bind(id, q, (page - 1) * CZ_REVIEW_PAGE).all<DbRow>();
    const tpl = tplOf(job.profile);
    return json({
      ok: true, filter, q, page, pages, per_page: CZ_REVIEW_PAGE, total, approvable: n("approvable"),
      reviewable: REVIEWABLE.has(job.state),
      counts: {
        all: n("rows"), loadable: n("loadable"), excluded: n("excluded"), approved: n("approved"),
        rejected: n("rejected"), edited: n("edited"), loaded: n("loaded"),
      },
      rows: rows.results.map((r) => rowOut(r, tpl)),
    });
  } catch (err) {
    console.warn("sdr_customizer_rows", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

// ── PATCH /jobs/:id/rows/:rowId ───────────────────────────────────────────
type Patch = { services?: string; examples?: string; review?: "pending" | "rejected" };
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Body -> Patch, or the name of the first bad field. */
export function parsePatch(body: unknown): Patch | { bad: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { bad: "body" };
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b);
  if (!keys.length) return { bad: "body" };
  const out: Patch = {};
  for (const k of keys) {
    const v = b[k];
    if (k === "services" || k === "examples") {
      if (typeof v !== "string" || v.length > CZ_FIELD_MAX || CONTROL.test(v)) return { bad: k };
      out[k] = v.trim();
    } else if (k === "review") {
      if (v !== "pending" && v !== "rejected") return { bad: k };
      out.review = v;
    } else {
      return { bad: k };
    }
  }
  return out;
}

export async function handleCustomizerRowEdit(request: Request, env: Env, user: SdrUser, id: string, rowId: number,
  now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const patch = parsePatch(body);
  if ("bad" in patch) return json({ ok: false, error: "invalid_field", field: patch.bad }, 400);
  try {
    const job = await jobOf(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    if (!REVIEWABLE.has(job.state)) return json({ ok: false, error: "not_reviewable", state: job.state }, 409);
    const row = await env.DB.prepare("SELECT * FROM lg_cz_rows WHERE id = ? AND job_id = ?").bind(rowId, id).first<DbRow>();
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    if (row.load_status === "queued" || row.load_status === "uploaded") return json({ ok: false, error: "already_loaded" }, 409);

    const services = patch.services ?? str(row.services);
    const examples = patch.examples ?? str(row.examples);
    const edited = services !== str(row.services) || examples !== str(row.examples);
    let verdict: { loadable: boolean; exclude_reason: CzExcludeReason | null } = loadable({
      email: str(row.email), services, examples, elv_result: str(row.elv_result), dnc: Number(row.dnc) === 1,
      profile: isProfile(job.profile) ? job.profile : undefined, raw: parseRaw(row.raw_json),
    });
    if (verdict.loadable) verdict = await stillUnique(env, id, row, verdict);
    // An edit that makes the row non-loadable drops its approval (spec 4.1).
    let review = patch.review ?? str(row.review);
    if (!verdict.loadable && review === "approved") review = "pending";
    const reviewChanged = review !== str(row.review);
    const at = now.toISOString();
    const upd = await env.DB.prepare(
      `UPDATE lg_cz_rows SET services = ?1, examples = ?2, loadable = ?3, exclude_reason = ?4, review = ?5,
         edited = CASE WHEN ?6 THEN 1 ELSE edited END,
         edited_by = CASE WHEN ?6 THEN ?7 ELSE edited_by END, edited_at = CASE WHEN ?6 THEN ?8 ELSE edited_at END,
         reviewed_by = CASE WHEN ?9 THEN ?7 ELSE reviewed_by END, reviewed_at = CASE WHEN ?9 THEN ?8 ELSE reviewed_at END
       WHERE id = ?10 AND job_id = ?11 AND (load_status IS NULL OR load_status NOT IN ${LOCKED})
       RETURNING ${ROW_COLS}`,
    ).bind(services, examples, verdict.loadable ? 1 : 0, verdict.exclude_reason, review, edited ? 1 : 0, user.email, at,
      reviewChanged ? 1 : 0, rowId, id).first<DbRow>();
    if (!upd) return json({ ok: false, error: "already_loaded" }, 409);
    return json({ ok: true, row: rowOut(upd, tplOf(job.profile)) });
  } catch (err) {
    console.warn("sdr_customizer_row_edit", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}

/** A row turning loadable must not break one-lead-per-email/company: if another
 *  loadable row of the job already has its email or domain, it stays excluded. */
async function stillUnique(env: Env, id: string, row: DbRow, ok: { loadable: boolean; exclude_reason: CzExcludeReason | null }) {
  const hit = await env.DB.prepare(
    `SELECT CASE WHEN lower(email) = lower(?2) THEN 'duplicate_email' ELSE 'duplicate_domain' END AS reason
     FROM lg_cz_rows WHERE job_id = ?1 AND id != ?3 AND loadable = 1
       AND (lower(email) = lower(?2) OR (?4 != '' AND domain = ?4))
     ORDER BY lower(email) = lower(?2) DESC LIMIT 1`,
  ).bind(id, str(row.email), row.id, str(row.domain)).first<{ reason: CzExcludeReason }>();
  return hit ? { loadable: false, exclude_reason: hit.reason } : ok;
}

// ── POST /jobs/:id/approve ────────────────────────────────────────────────
// {row_ids:[...]} or {filter, q}. One guarded UPDATE: only loadable, pending
// (never rejected, never re-approved), not-yet-loading rows. For row_ids, the
// count of non-loadable ids is reported back (spec 4.1).
export async function handleCustomizerApprove(request: Request, env: Env, user: SdrUser, id: string,
  now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  let body: Record<string, unknown> | null = null;
  try {
    const b = await request.json();
    if (b && typeof b === "object" && !Array.isArray(b)) body = b as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!body) return json({ ok: false, error: "invalid_request" }, 400);
  let scope: string;
  let ids: number[] | null = null;
  let filter: CzFilter | null = null;
  let q = "";
  if (body.row_ids !== undefined) {
    const v = body.row_ids;
    if (!Array.isArray(v) || !v.length || v.length > CZ_APPROVE_MAX_IDS || !v.every((x) => Number.isSafeInteger(x) && x > 0)) {
      return json({ ok: false, error: "invalid_row_ids" }, 400);
    }
    ids = v as number[];
    scope = "id IN (SELECT value FROM json_each(?2))";
  } else {
    const f = body.filter ?? "all";
    if (typeof f !== "string" || !(CZ_FILTERS as readonly string[]).includes(f)) return json({ ok: false, error: "invalid_filter" }, 400);
    filter = f as CzFilter;
    q = cleanQ(body.q);
    scope = `${FILTER_SQL[filter]} AND ${SEARCH_SQL}`;
  }
  try {
    const job = await jobOf(env, id);
    if (!job) return json({ ok: false, error: "not_found" }, 404);
    if (!REVIEWABLE.has(job.state)) return json({ ok: false, error: "not_reviewable", state: job.state }, 409);
    const arg = ids ? JSON.stringify(ids) : q;
    const at = now.toISOString();
    const [skip, upd] = await env.DB.batch([
      // Only an explicit id list reports skips: "approve all" never picked the excluded rows.
      ids ? env.DB.prepare(`SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ?1 AND ${scope} AND loadable = 0`).bind(id, arg)
        : env.DB.prepare("SELECT 0 AS n"),
      env.DB.prepare(
        `UPDATE lg_cz_rows SET review = 'approved', reviewed_by = ?3, reviewed_at = ?4
         WHERE job_id = ?1 AND ${scope} AND ${APPROVABLE_SQL}`,
      ).bind(id, arg, user.email, at),
    ]);
    const approved = Number(upd.meta.changes ?? 0);
    const skipped = Number((skip.results[0] as { n: number } | undefined)?.n ?? 0);
    if (approved > 0) {
      const detail = ids ? { n: approved, by: "ids", skipped_not_loadable: skipped } : { n: approved, by: "filter", filter, q, skipped_not_loadable: skipped };
      await env.DB.prepare("INSERT INTO lg_cz_events (job_id, kind, actor, detail_json, at) VALUES (?, 'approved', ?, ?, ?)")
        .bind(id, user.email, JSON.stringify(detail), at).run();
    }
    return json({ ok: true, approved, skipped_not_loadable: skipped });
  } catch (err) {
    console.warn("sdr_customizer_approve", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}
