// Outbound control center (slice 1): the helpers its three route modules
// share -- src/obkeywords.ts, src/obblock.ts, src/obcampaigns.ts.
//
// WHY: every Outbound route is admin-only (the same first-line gate as
// src/mailboxes.ts) and must never 500 on a D1 hiccup -- the sourcing jobs
// read the block list export, so a failure has to be a stable error code.
// Rules: member -> 403 admin_required; thrown error -> 503
// outbound_unavailable; every answer Cache-Control: no-store.
// Log tag: sdr_outbound (codes only, never row data).

import type { SdrUser } from "./types";

export const LOG = "sdr_outbound";

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const bad = (error: string, extra: Record<string, unknown> = {}) => json({ ok: false, error, ...extra }, 400);

/** Admin gate + the 503 boundary every Outbound route shares. */
export async function guarded(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "outbound_unavailable" }, 503);
  }
}

/** JSON object body or null (bad JSON, array, > 256 KB). */
export async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text().catch(() => "");
  if (!text || text.length > 262_144) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const nowIso = (now = new Date()) => now.toISOString();
