// Spamhaus DBL ingest for Mailbox Health (2026-11-02).
//
// GET  /api/ingest/mh-dbl -- the domains to check: every domain with a live
//   mailbox in MH_WORKSPACES, sorted.
// POST /api/ingest/mh-dbl -- one chunk (<= MH_DBL_BATCH_MAX) of raw lookups
//   from the leadgen host: { results: [{ domain, status, answers, error }] }.
// Bearer LEADGEN_INGEST_TOKEN (the leadgen host, same principal and pattern
// as /api/ingest/leadgen), above the session gate, fails closed (403).
//
// WHY THE HOST LOOKS IT UP: Spamhaus refuses public resolvers (Cloudflare DoH
// answers 127.255.255.254 for every name) and a Worker cannot send raw DNS,
// so the host digs the authoritative servers (scripts/mh-dbl-check.py).
// What an answer means is parseDblAnswer (mhdns.ts); the stored state and
// the feed events are nextDblRecord / dblEvent (mailboxhealth.ts). Scoring
// reads sdr_mh_dbl on the next sweep. This file only reads and writes D1:
// a POST is 1 read + 1 batch (upsert + events). Log tag `sdr_mh_dbl`.

import { timingSafeEqual } from "./crypto";
import { dblEvent, nextDblRecord, type MhDblRecord, type MhDblState } from "./mailboxhealth";
import { DOMAIN_RE, parseDblAnswer } from "./mhdns";
import { MH_DBL_BATCH_MAX, MH_WORKSPACES_SQL, type Env } from "./types";

const MAX_BODY_BYTES = 256 * 1024;
const LOG = "sdr_mh_dbl";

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

export const DBL_DOMAINS_SQL = `SELECT DISTINCT domain FROM sdr_mh_mailboxes
  WHERE removed_at IS NULL AND workspace IN ${MH_WORKSPACES_SQL} AND domain IS NOT NULL AND domain <> ''
  ORDER BY domain`;

const PREV_SQL = `SELECT domain, state, codes, listed_since FROM sdr_mh_dbl
  WHERE domain IN (SELECT value FROM json_each(?1))`;

const jx = (k: string) => `json_extract(v.value, '$.${k}')`;
const UPSERT_SQL = `INSERT INTO sdr_mh_dbl (domain, state, codes, listed_since, checked_at, error, error_at, updated_at)
  SELECT ${jx("d")}, ${jx("st")}, ${jx("cd")}, ${jx("ls")}, ${jx("ck")}, ${jx("er")}, ${jx("ea")}, ?2
  FROM json_each(?1) AS v WHERE true
  ON CONFLICT(domain) DO UPDATE SET state = excluded.state, codes = excluded.codes,
    listed_since = excluded.listed_since, checked_at = COALESCE(excluded.checked_at, sdr_mh_dbl.checked_at),
    error = excluded.error, error_at = excluded.error_at, updated_at = excluded.updated_at`;

/** Domain-scope feed rows; workspace / lane from the domain row. */
const EVENTS_SQL = `INSERT INTO sdr_mh_events (at, kind, severity, hp_delta, workspace, lane, domain, email, detail, shadow, sweep_id)
  SELECT ?1, ${jx("k")}, ${jx("sv")}, NULL, d.workspace, d.lane, ${jx("d")}, NULL, ${jx("dt")}, 0, NULL
  FROM json_each(?2) AS v LEFT JOIN sdr_mh_domains d ON d.domain = ${jx("d")}`;

interface PrevRow { domain: string; state: MhDblState; codes: string | null; listed_since: string | null }

function codesOf(raw: string | null): string[] {
  try {
    const a: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The bearer-gated DBL ingest. GET lists domains, POST applies a chunk. */
export async function handleMhDblIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  if (request.method === "GET") {
    const r = await env.DB.prepare(DBL_DOMAINS_SQL).all<{ domain: string }>();
    const domains = (r.results ?? []).map((x) => x.domain);
    return json({ ok: true, count: domains.length, batch_max: MH_DBL_BATCH_MAX, domains });
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  const results = body && typeof body === "object" && !Array.isArray(body) ? (body as { results?: unknown }).results : undefined;
  if (!Array.isArray(results) || results.length === 0) return json({ ok: false, error: "no_results" }, 400);
  if (results.length > MH_DBL_BATCH_MAX) return json({ ok: false, error: "too_many_results", max: MH_DBL_BATCH_MAX }, 413);
  return json(await applyDblResults(env, results, now));
}

export interface DblApplyResult {
  ok: true; received: number; applied: number; skipped: number;
  listed: number; clean: number; unknown: number; newly_listed: number; delisted: number;
}

/** Parse, merge with the stored state and write one chunk. A malformed
 *  domain is skipped (counted); the same domain twice keeps the last one. */
export async function applyDblResults(env: Env, results: unknown[], now: Date): Promise<DblApplyResult> {
  const at = now.toISOString();
  const byDomain = new Map<string, unknown>();
  let skipped = 0;
  for (const r of results) {
    const raw = r && typeof r === "object" ? (r as { domain?: unknown }).domain : undefined;
    const d = typeof raw === "string" ? raw.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!DOMAIN_RE.test(d)) { skipped += 1; continue; }
    byDomain.set(d, r);
  }
  const out: DblApplyResult = {
    ok: true, received: results.length, applied: 0, skipped, listed: 0, clean: 0, unknown: 0, newly_listed: 0, delisted: 0,
  };
  if (byDomain.size === 0) return out;
  const names = [...byDomain.keys()];
  const prevRows = await env.DB.prepare(PREV_SQL).bind(JSON.stringify(names)).all<PrevRow>();
  const prev = new Map((prevRows.results ?? []).map((p) => [p.domain, p]));
  const rows: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  for (const d of names) {
    const v = parseDblAnswer(byDomain.get(d) as Parameters<typeof parseDblAnswer>[0]);
    const p = prev.get(d) ?? null;
    const before: MhDblRecord | null = p ? { state: p.state, codes: codesOf(p.codes) } : null;
    const rec = nextDblRecord(before, { state: v.state, codes: v.codes });
    const listed = rec.state === "listed";
    rows.push({
      d, st: rec.state, cd: listed ? rec.codes : null,
      ls: listed ? (p?.state === "listed" && p.listed_since ? p.listed_since : at) : null,
      ck: v.state === "unknown" ? null : at, er: v.reason, ea: v.reason ? at : null,
    });
    out[v.state] += 1;
    const e = dblEvent(before, rec);
    if (e) {
      events.push({ k: e.kind, sv: e.severity, d, dt: e.detail });
      if (e.kind === "dbl_listed") out.newly_listed += 1; else out.delisted += 1;
    }
  }
  const stmts = [env.DB.prepare(UPSERT_SQL).bind(JSON.stringify(rows), at)];
  if (events.length > 0) stmts.push(env.DB.prepare(EVENTS_SQL).bind(at, JSON.stringify(events)));
  await env.DB.batch(stmts);
  out.applied = rows.length;
  console.warn(`${LOG} ingest ${JSON.stringify({ ...out, ok: undefined })}`);
  return out;
}
