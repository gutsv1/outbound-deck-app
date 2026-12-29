// Outbound block lists (slice 1): GET / POST / DELETE /api/outbound/blocklist
// and GET /api/outbound/blocklist/export (plain text, one value per line).
//
// WHY: the sourcing jobs must skip current clients and do-not-contact
// addresses. The list lives here, not in a sheet (Pedro's rule). Paste is the
// only import in slice 1.
// Rules:
// - kind client|dnc; value = a full email (lower-case) or a ROOT domain
//   (scheme/www/path/port stripped, sub-domains folded: mail.acme.co.uk ->
//   acme.co.uk). normBlockValue() is the one normalizer.
// - a paste inserts with one json_each statement (D1 query cap), duplicates
//   are counted, never errors; invalid lines come back in `invalid`.
// - export: admin session, or Bearer LEADGEN_INGEST_TOKEN for the jobs (the leadgen host's own principal)
//   (fails closed when the secret is unset). Read-only.

import { timingSafeEqual } from "./crypto";
import { bad, guarded, json, nowIso, readBody } from "./obshared";
import type { Env, SdrUser } from "./types";

export const BL_KINDS = ["client", "dnc"] as const;
export type BlKind = (typeof BL_KINDS)[number];
export const BL_PASTE_MAX = 5000;
const BL_PAGE = 100;
const REASON_MAX = 200;
/** Two-label public suffixes whose root domain keeps a third label. */
const SECOND_LEVEL = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "com.au", "net.au", "org.au", "co.nz", "org.nz",
  "co.za", "com.br", "com.mx", "co.jp", "co.in", "com.sg", "com.hk", "com.tr", "co.il", "com.ar", "com.co", "co.kr",
]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Root domain of a host, or null when it is not a domain. */
export function rootDomain(host: string): string | null {
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || !/^[a-z]{2,}$/.test(labels[labels.length - 1])) return null;
  const last2 = labels.slice(-2).join(".");
  return SECOND_LEVEL.has(last2) && labels.length >= 3 ? labels.slice(-3).join(".") : last2;
}

/** One pasted value -> normalized email or root domain, else null. */
export function normBlockValue(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let v = raw.trim().toLowerCase().replace(/^mailto:/, "").replace(/^[<"'(]+|[>"'),.]+$/g, "");
  if (!v || v.length > 254) return null;
  if (v.includes("@")) {
    const m = v.match(/^([a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64})@([a-z0-9.-]+)$/);
    if (!m || m[1].startsWith(".") || m[1].endsWith(".") || m[1].includes("..")) return null;
    return rootDomain(m[2]) ? `${m[1]}@${m[2]}` : null;
  }
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  return rootDomain(v.replace(/^www\./, ""));
}

/** Splits a pasted blob on newlines, commas, semicolons, tabs and spaces. */
export function splitPaste(v: unknown): string[] {
  const parts = Array.isArray(v) ? v.filter((x) => typeof x === "string") : typeof v === "string" ? [v] : [];
  return parts.flatMap((p: string) => p.split(/[\s,;]+/)).filter(Boolean);
}

const kindOf = (v: unknown): BlKind | null =>
  typeof v === "string" && (BL_KINDS as readonly string[]).includes(v) ? (v as BlKind) : null;

/** GET /api/outbound/blocklist?kind&q&offset -> page of 100 + counts per kind. */
export async function handleBlocklistList(env: Env, user: SdrUser, url: URL): Promise<Response> {
  return guarded(user, "blocklist_list", async () => {
    const kind = kindOf(url.searchParams.get("kind"));
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 100);
    const off = Number(url.searchParams.get("offset"));
    const offset = Number.isInteger(off) && off > 0 ? Math.min(off, 1_000_000) : 0;
    const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const where = "(?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR value LIKE ?2 ESCAPE '\\')";
    const [rows, total, counts] = await env.DB.batch([
      env.DB.prepare(`SELECT id, kind, value, reason, added_by, created_at FROM lg_blocklist WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT ${BL_PAGE} OFFSET ?3`).bind(kind, like, offset),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM lg_blocklist WHERE ${where}`).bind(kind, like),
      env.DB.prepare("SELECT kind, COUNT(*) AS n FROM lg_blocklist GROUP BY kind"),
    ]);
    const byKind: Record<string, number> = { client: 0, dnc: 0 };
    for (const r of counts.results as { kind: string; n: number }[]) byKind[r.kind] = r.n;
    return json({
      ok: true, kinds: BL_KINDS, filters: { kind, q, offset }, limit: BL_PAGE,
      total: (total.results[0] as { n: number }).n, counts: byKind, items: rows.results,
    });
  });
}

/** POST /api/outbound/blocklist {kind, values: string|string[], reason?}. */
export async function handleBlocklistAdd(request: Request, env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guarded(user, "blocklist_add", async () => {
    const b = await readBody(request);
    if (!b) return bad("invalid_json");
    const kind = kindOf(b.kind);
    if (!kind) return bad("invalid_kind");
    if (b.reason !== undefined && b.reason !== null && typeof b.reason !== "string") return bad("invalid_reason");
    const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim().slice(0, REASON_MAX) : null;
    const raw = splitPaste(b.values);
    if (raw.length === 0) return bad("no_values");
    if (raw.length > BL_PASTE_MAX) return bad("too_many_values", { max: BL_PASTE_MAX });
    const valid = new Set<string>(); const invalid: string[] = [];
    for (const r of raw) { const n = normBlockValue(r); if (n) valid.add(n); else invalid.push(r.slice(0, 100)); }
    let added = 0;
    if (valid.size > 0) {
      const at = nowIso(now);
      const r = await env.DB.prepare(
        `INSERT INTO lg_blocklist (kind, value, reason, added_by, created_at, updated_at)
         SELECT ?1, j.value, ?2, ?3, ?4, ?4 FROM json_each(?5) j WHERE true
         ON CONFLICT (kind, value) DO NOTHING`,
      ).bind(kind, reason, user.email, at, JSON.stringify([...valid])).run();
      added = r.meta.changes ?? 0;
    }
    return json({
      ok: true, kind, received: raw.length, normalized: valid.size, added,
      duplicates: valid.size - added, invalid_count: invalid.length, invalid: invalid.slice(0, 50),
    });
  });
}

/** DELETE /api/outbound/blocklist/:id, or DELETE /api/outbound/blocklist {ids:[...]} (<= 500). */
export async function handleBlocklistDelete(request: Request, env: Env, user: SdrUser, pathId: number | null): Promise<Response> {
  return guarded(user, "blocklist_delete", async () => {
    let ids: number[];
    if (pathId) ids = [pathId];
    else {
      const b = await readBody(request);
      const list = b && Array.isArray(b.ids) ? b.ids : null;
      if (!list || list.length === 0 || list.length > 500 || !list.every((x) => Number.isInteger(x) && (x as number) > 0)) {
        return bad("invalid_ids");
      }
      ids = list as number[];
    }
    const r = await env.DB.prepare("DELETE FROM lg_blocklist WHERE id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(ids)).run();
    const deleted = r.meta.changes ?? 0;
    if (pathId && deleted === 0) return json({ ok: false, error: "not_found" }, 404);
    console.log(`sdr_outbound blocklist_delete ${JSON.stringify({ by: user.id, deleted })}`);
    return json({ ok: true, deleted });
  });
}

/** Bearer LEADGEN_INGEST_TOKEN check for the export (fails closed). */
export function exportBearerOk(request: Request, env: Env): boolean {
  const m = (request.headers.get("Authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  return !!env.LEADGEN_INGEST_TOKEN && !!m && timingSafeEqual(m[1].trim(), env.LEADGEN_INGEST_TOKEN);
}

/** The export body: `kind=client|dnc` filters, default both; one value per line, sorted. */
export async function blocklistExport(env: Env, url: URL): Promise<Response> {
  try {
    const kind = kindOf(url.searchParams.get("kind"));
    const { results } = await env.DB.prepare(
      "SELECT DISTINCT value FROM lg_blocklist WHERE (?1 IS NULL OR kind = ?1) ORDER BY value",
    ).bind(kind).all<{ value: string }>();
    const text = results.map((r) => r.value).join("\n");
    return new Response(text ? `${text}\n` : "", {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Row-Count": String(results.length) },
    });
  } catch (err) {
    console.warn("sdr_outbound blocklist_export_failed", String(err).slice(0, 200));
    return json({ ok: false, error: "outbound_unavailable" }, 503);
  }
}

/** GET /api/outbound/blocklist/export behind a session: admin only. */
export async function handleBlocklistExport(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  return blocklistExport(env, url);
}
