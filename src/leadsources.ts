// Lead source mix ingest (2026-11-03, Pedro: "60% of leads need to be Store
// Leads", for every brand). POST /api/ingest/lead-sources from the leadgen
// host, bearer LEADGEN_INGEST_TOKEN, above the session gate. Body:
//   { rows: [{ day: "YYYY-MM-DD", brand, source, added, contacted }] }
// Each row REPLACES its (day, brand, source) cell: the host recomputes the
// recent days from its own first-seen ledger and pushes them whole.

import { timingSafeEqual } from "./crypto";
import { isBrand } from "./funnel";
import { json } from "./obshared";
import type { Env } from "./types";

const LOG = "sdr_lead_sources";
const MAX_ROWS = 2000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const LEAD_SOURCES = ["storeleads", "builtwith", "other"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

function authorized(request: Request, env: Env): boolean {
  const secret = env.LEADGEN_INGEST_TOKEN;
  const header = request.headers.get("Authorization") ?? "";
  if (!secret || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9 ? v : null;

export interface SourceRow { day: string; brand: string; source: LeadSource; added: number; contacted: number }

export function parseSourceRow(r: unknown): SourceRow | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  if (typeof o.day !== "string" || !DAY_RE.test(o.day) || Number.isNaN(Date.parse(o.day + "T00:00:00Z"))) return null;
  if (!isBrand(o.brand)) return null;
  if (typeof o.source !== "string" || !(LEAD_SOURCES as readonly string[]).includes(o.source)) return null;
  const added = count(o.added ?? 0), contacted = count(o.contacted ?? 0);
  if (added === null || contacted === null) return null;
  return { day: o.day, brand: o.brand, source: o.source as LeadSource, added, contacted };
}

const UPSERT_SQL = `INSERT INTO sdr_lead_sources (day, brand, source, added, contacted, updated_at)
  SELECT json_extract(v.value, '$.day'), json_extract(v.value, '$.brand'), json_extract(v.value, '$.source'),
    json_extract(v.value, '$.added'), json_extract(v.value, '$.contacted'), ?2
  FROM json_each(?1) AS v WHERE true
  ON CONFLICT (day, brand, source) DO UPDATE SET added = excluded.added, contacted = excluded.contacted,
    updated_at = excluded.updated_at`;

export async function handleLeadSourcesIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  let body: { rows?: unknown };
  try { body = (await request.json()) as { rows?: unknown }; } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || !Array.isArray(body.rows)) return json({ ok: false, error: "no_rows" }, 400);
  if (body.rows.length > MAX_ROWS) return json({ ok: false, error: "too_many_rows", max: MAX_ROWS }, 413);
  const rows = body.rows.map(parseSourceRow).filter((r): r is SourceRow => r !== null);
  if (rows.length) await env.DB.prepare(UPSERT_SQL).bind(JSON.stringify(rows), now.toISOString()).run();
  console.log(`${LOG} ingest ${JSON.stringify({ received: body.rows.length, applied: rows.length })}`);
  return json({ ok: true, received: body.rows.length, applied: rows.length });
}
