// Outbound keyword bank (slice 1): GET / POST / PATCH /api/outbound/keywords.
//
// WHY: the phrases the sourcing jobs search with used to live in Usman's
// sheet. Outbound Deck is now the source of truth (Pedro's rule), so every add,
// edit and drop is validated here and written to lg_keyword_log.
// Rules:
// - admin only (obshared.guarded); D1 only, no upstream call.
// - phrase is normalized (trim, lower-case, single spaces) before the
//   UNIQUE(bucket, phrase) check, so "Auto  Body" == "auto body".
// - a duplicate is 409 duplicate, never a silent overwrite.
// - "drop" is a status, not a DELETE: the history stays.

import { bad, guarded, json, nowIso, readBody } from "./obshared";
import type { Env, SdrUser } from "./types";

export const KW_BUCKETS = ["cloudpeak", "inlume", "pelican"] as const;
export const KW_STATUSES = ["keep", "drop", "test"] as const;
export const KW_RISKS = ["low", "medium", "high"] as const;
const PHRASE_MAX = 80;
const NOTE_MAX = 500;
const COLS = "id, phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at";

/** trim + lower-case + collapse whitespace; null when empty/too long/control chars. */
export function normPhrase(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const p = v.trim().toLowerCase().replace(/\s+/g, " ");
  // eslint-disable-next-line no-control-regex
  if (p.length < 2 || p.length > PHRASE_MAX || /[\u0000-\u001f\u007f]/.test(p)) return null;
  return p;
}

const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null =>
  typeof v === "string" && (list as readonly string[]).includes(v.trim().toLowerCase()) ? (v.trim().toLowerCase() as T) : null;

type Fields = Record<string, string | number | null>;

/** Validates the optional fields present in `b`. Returns fields or an error code. */
function optionalFields(b: Record<string, unknown>): Fields | string {
  const f: Fields = {};
  if ("status" in b) { const s = oneOf(KW_STATUSES, b.status); if (!s) return "invalid_status"; f.status = s; }
  if ("api_ok" in b) { if (typeof b.api_ok !== "boolean") return "invalid_api_ok"; f.api_ok = b.api_ok ? 1 : 0; }
  if ("fit_rate" in b) {
    const n = b.fit_rate;
    if (n !== null && (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1)) return "invalid_fit_rate";
    f.fit_rate = n as number | null;
  }
  if ("fit_risk" in b) {
    const r = b.fit_risk === null ? null : oneOf(KW_RISKS, b.fit_risk);
    if (b.fit_risk !== null && !r) return "invalid_fit_risk";
    f.fit_risk = r;
  }
  if ("sites_found" in b) {
    const n = b.sites_found;
    if (n !== null && (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 10_000_000)) return "invalid_sites_found";
    f.sites_found = n as number | null;
  }
  if ("note" in b) {
    if (b.note !== null && typeof b.note !== "string") return "invalid_note";
    const n = typeof b.note === "string" ? b.note.trim() : "";
    if (n.length > NOTE_MAX) return "invalid_note";
    f.note = n || null;
  }
  return f;
}

/** The fit meter, judged here: measured fit_rate wins, else the sheet's risk word. */
export function fitFor(rate: unknown, risk: unknown): { pct: number | null; level: string; label: string } {
  if (typeof rate === "number" && Number.isFinite(rate)) {
    const pct = Math.round(rate * 100);
    return { pct, level: pct >= 70 ? "green" : pct >= 40 ? "yellow" : "red", label: `${pct}% fit` };
  }
  if (risk === "low") return { pct: 85, level: "green", label: "low risk" };
  if (risk === "medium") return { pct: 55, level: "yellow", label: "medium risk" };
  if (risk === "high") return { pct: 25, level: "red", label: "high risk" };
  return { pct: null, level: "unrated", label: "not measured" };
}

const withFit = (r: Record<string, unknown> | undefined | null) => (r ? { ...r, fit: fitFor(r.fit_rate, r.fit_risk) } : null);

const logStmt = (env: Env, action: string, actor: string, diff: unknown, at: string, where: string, ...binds: unknown[]) =>
  env.DB.prepare(
    `INSERT INTO lg_keyword_log (keyword_id, action, actor, diff_json, at)
     SELECT id, ?1, ?2, ?3, ?4 FROM lg_keywords WHERE ${where} AND changes() = 1`,
  ).bind(action, actor, JSON.stringify(diff), at, ...binds);

/** GET /api/outbound/keywords: every row + per-bucket counts (server-side). */
export async function handleKeywordsList(env: Env, user: SdrUser): Promise<Response> {
  return guarded(user, "keywords_list", async () => {
    const { results } = await env.DB.prepare(`SELECT ${COLS} FROM lg_keywords ORDER BY bucket, status = 'drop', phrase`).all();
    const counts: Record<string, Record<string, number>> = {};
    for (const b of KW_BUCKETS) counts[b] = { total: 0, keep: 0, test: 0, drop: 0 };
    for (const r of results as Record<string, unknown>[]) {
      const c = counts[String(r.bucket)];
      if (c) { c.total += 1; c[String(r.status)] = (c[String(r.status)] ?? 0) + 1; }
    }
    return json({ ok: true, buckets: KW_BUCKETS, statuses: KW_STATUSES, counts, total: results.length, keywords: (results as Record<string, unknown>[]).map(withFit) });
  });
}

/** POST /api/outbound/keywords {phrase, bucket, status?, ...} -> 201 | 400 | 409. */
export async function handleKeywordCreate(request: Request, env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guarded(user, "keywords_create", async () => {
    const b = await readBody(request);
    if (!b) return bad("invalid_json");
    const phrase = normPhrase(b.phrase);
    if (!phrase) return bad("invalid_phrase");
    const bucket = oneOf(KW_BUCKETS, b.bucket);
    if (!bucket) return bad("invalid_bucket");
    const f = optionalFields(b);
    if (typeof f === "string") return bad(f);
    const at = nowIso(now);
    const row = { status: "test", api_ok: 0, fit_rate: null, fit_risk: null, sites_found: null, note: null, ...f };
    const [ins] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'manual', ?9, ?10, ?10) ON CONFLICT (bucket, phrase) DO NOTHING RETURNING ${COLS}`,
      ).bind(phrase, bucket, row.status, row.api_ok, row.fit_rate, row.fit_risk, row.sites_found, row.note, user.email, at),
      logStmt(env, "add", user.email, { phrase, bucket, ...row }, at, "bucket = ?5 AND phrase = ?6", bucket, phrase),
    ]);
    const created = (ins.results as Record<string, unknown>[])[0];
    if (!created) return json({ ok: false, error: "duplicate" }, 409);
    return json({ ok: true, keyword: withFit(created) }, 201);
  });
}

/** PATCH /api/outbound/keywords[/:id] {id?, phrase?, bucket?, status?, ...}.
 *  Only the named fields change; the diff goes to lg_keyword_log. */
export async function handleKeywordUpdate(request: Request, env: Env, user: SdrUser, pathId: number | null, now = new Date()): Promise<Response> {
  return guarded(user, "keywords_update", async () => {
    const b = await readBody(request);
    if (!b) return bad("invalid_json");
    const id = pathId ?? (typeof b.id === "number" && Number.isInteger(b.id) && b.id > 0 ? b.id : null);
    if (!id) return bad("invalid_id");
    const f = optionalFields(b);
    if (typeof f === "string") return bad(f);
    if ("phrase" in b) { const p = normPhrase(b.phrase); if (!p) return bad("invalid_phrase"); f.phrase = p; }
    if ("bucket" in b) { const k = oneOf(KW_BUCKETS, b.bucket); if (!k) return bad("invalid_bucket"); f.bucket = k; }
    const keys = Object.keys(f);
    if (keys.length === 0) return bad("nothing_to_update");
    const before = await env.DB.prepare(`SELECT ${COLS} FROM lg_keywords WHERE id = ?1`).bind(id).first<Record<string, unknown>>();
    if (!before) return json({ ok: false, error: "not_found" }, 404);
    const diff: Record<string, [unknown, unknown]> = {};
    for (const k of keys) if (before[k] !== f[k]) diff[k] = [before[k], f[k]];
    if (Object.keys(diff).length === 0) return json({ ok: true, keyword: withFit(before), changed: false });
    const at = nowIso(now);
    const sets = keys.map((k, i) => `${k} = ?${i + 4}`).join(", ");
    try {
      const [upd] = await env.DB.batch([
        env.DB.prepare(`UPDATE lg_keywords SET ${sets}, updated_by = ?2, updated_at = ?3 WHERE id = ?1 RETURNING ${COLS}`)
          .bind(id, user.email, at, ...keys.map((k) => f[k])),
        logStmt(env, f.status === "drop" ? "drop" : "edit", user.email, diff, at, "id = ?5", id),
      ]);
      return json({ ok: true, keyword: withFit((upd.results as Record<string, unknown>[])[0]), changed: true });
    } catch (err) {
      if (/UNIQUE/i.test(String(err))) return json({ ok: false, error: "duplicate" }, 409);
      throw err;
    }
  });
}
