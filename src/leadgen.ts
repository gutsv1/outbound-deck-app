// Leadgen loader visibility (2026-10-27).
//
// POST /api/ingest/leadgen -- the processing host pushes one snapshot per
//   loader run. Bearer-gated on LEADGEN_INGEST_TOKEN, its own secret: the
//   host is a different principal from the dashboard and the SDR agents.
// GET /api/ingest/leadgen/settings -- the host reads the knobs (same bearer).
//   The admin Leadgen screen and its GET/PUT /api/leadgen{,/settings} were
//   removed 2026-11-13 (Customizer is the official flow); the stored settings
//   row stays as last saved and the host keeps reading it here.
//
// The Worker stores the snapshot as-is and does no Instantly calls: the host
// owns the loader and its numbers; this is the read-only window onto them.
import type { Env } from "./types";
import { timingSafeEqual } from "./crypto";

const MAX_BODY_BYTES = 512 * 1024;
const KEEP_ROWS = 50;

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

export async function handleLeadgenIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO leadgen_snapshots (received_at, body) VALUES (?, ?)").bind(now.toISOString(), text),
    env.DB.prepare(
      "DELETE FROM leadgen_snapshots WHERE id NOT IN (SELECT id FROM leadgen_snapshots ORDER BY id DESC LIMIT ?)",
    ).bind(KEEP_ROWS),
  ]);
  return json({ ok: true });
}

// ── Settings ──────────────────────────────────────────────────────────────
export interface LeadgenSettings {
  enabled: boolean;
  max_backlog_days: number;
  max_bad_rows_pct: number;
  daily_cap_wp: number;
  daily_cap_plq: number;
  disabled_campaigns: string[];
}
export const LEADGEN_DEFAULTS: LeadgenSettings = {
  enabled: true, max_backlog_days: 21, max_bad_rows_pct: 10, daily_cap_wp: 0, daily_cap_plq: 0, disabled_campaigns: [],
};
const CAMPAIGN_KEY = /^(wp|plq):[0-9a-f]{8}$/;

function intIn(v: unknown, lo: number, hi: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
}

/** The whole object or an error code naming the first bad field. */
export function validateSettings(b: unknown): LeadgenSettings | string {
  if (!b || typeof b !== "object" || Array.isArray(b)) return "invalid_json";
  const o = b as Record<string, unknown>;
  if (typeof o.enabled !== "boolean") return "bad_enabled";
  const days = intIn(o.max_backlog_days, 1, 90);
  if (days === null) return "bad_max_backlog_days";
  const pct = intIn(o.max_bad_rows_pct, 0, 50);
  if (pct === null) return "bad_max_bad_rows_pct";
  const wp = intIn(o.daily_cap_wp, 0, 500000);
  if (wp === null) return "bad_daily_cap_wp";
  const plq = intIn(o.daily_cap_plq, 0, 500000);
  if (plq === null) return "bad_daily_cap_plq";
  const dc = o.disabled_campaigns;
  if (!Array.isArray(dc) || dc.length > 200 || !dc.every((k) => typeof k === "string" && CAMPAIGN_KEY.test(k))) {
    return "bad_disabled_campaigns";
  }
  return { enabled: o.enabled, max_backlog_days: days, max_bad_rows_pct: pct, daily_cap_wp: wp, daily_cap_plq: plq,
    disabled_campaigns: Array.from(new Set(dc as string[])).sort() };
}

async function readSettings(env: Env): Promise<{ settings: LeadgenSettings; updated_by: string | null; updated_at: string | null }> {
  const row = await env.DB.prepare("SELECT body, updated_by, updated_at FROM leadgen_settings WHERE id = 1")
    .first<{ body: string; updated_by: string; updated_at: string }>();
  if (!row) return { settings: LEADGEN_DEFAULTS, updated_by: null, updated_at: null };
  const v = validateSettings(JSON.parse(row.body));
  return { settings: typeof v === "string" ? LEADGEN_DEFAULTS : v, updated_by: row.updated_by, updated_at: row.updated_at };
}

export async function handleLeadgenSettingsIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  return json({ ok: true, ...(await readSettings(env)) });
}
