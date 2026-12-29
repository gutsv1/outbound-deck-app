// SDR Ops -> AE Reminders (2026-12-11): the audit screen for
// ae_demo_reminders (src/aereminders.ts). Every reminder the tick recorded:
// sent (with Gmail's message id), shadow (would have sent), skipped (and
// why), failed (retrying or final, with the error).
//
// Rules:
// - Admin only (first line of the handler). D1 only, no outbound call. A D1
//   failure is 503 reminders_unavailable, never a 500.
// - Bad filter values fall back to the defaults, so a stale URL still loads.
// - `settings` shows the switch; `configured` says whether the service
//   account secrets are set. Neither ever echoes a secret.
// Log tag `sdr_ae_reminders_admin`.

import type { Env, SdrUser } from "./types";
import { parseSettings } from "./aereminders";

const STATUSES = ["all", "sent", "shadow", "skipped", "failed"] as const;
const MODES = ["all", "live", "shadow"] as const;
const DAYS = [1, 7, 30, 90] as const;
const LIMIT = 300;

export const SKIP_LABELS: Readonly<Record<string, string>> = {
  other_domain: "AE is not on westpeak.example",
  ae_not_allowed: "Not an active AE in the roster",
  internal_invitee: "Internal (westpeak.example) invitee",
  bad_invitee_email: "Invitee email is not valid",
  booked_late: "Booked under 2h before the demo",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const pick = <T extends string>(list: readonly T[], v: string | null, dflt: T): T =>
  (list as readonly string[]).includes(v ?? "") ? (v as T) : dflt;

export interface ReminderFilters { status: string; mode: string; days: number; ae: string }

export function parseFilters(url: URL): ReminderFilters {
  const q = url.searchParams;
  const d = Number(q.get("days"));
  const ae = (q.get("ae") ?? "").trim().toLowerCase();
  return {
    status: pick(STATUSES, q.get("status"), "all"),
    mode: pick(MODES, q.get("mode"), "all"),
    days: (DAYS as readonly number[]).includes(d) ? d : 7,
    ae: /^[^\s@]+@[^\s@]+$/.test(ae) ? ae : "all",
  };
}

interface Row {
  id: number; kind: string; mode: string; status: string; dead: number; skip_reason: string | null;
  ae_email: string; ae_name: string | null; invitee_email: string; invitee_name: string | null;
  start_time: string; subject: string | null; gmail_id: string | null; attempts: number;
  last_error: string | null; created_at: string; sent_at: string | null; next_attempt_at: string | null;
  route_key: string | null; booking_event_id: number;
}

const WHERE = `r.created_at >= ?1 AND (?2 = 'all' OR r.mode = ?2) AND (?3 = 'all' OR r.ae_email = ?3)`;

/** GET /api/ae-reminders?status=&mode=&days=&ae= */
export async function handleAeRemindersList(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const f = parseFilters(url);
  const since = new Date(Date.now() - f.days * 86_400_000).toISOString();
  try {
    const [settingsRes, countsRes, rowsRes, aesRes] = await env.DB.batch([
      env.DB.prepare("SELECT key, value FROM sdr_settings WHERE key LIKE 'ae_reminders.%'"),
      env.DB.prepare(`SELECT r.status, r.dead, count(*) AS n FROM ae_demo_reminders r WHERE ${WHERE} GROUP BY r.status, r.dead`)
        .bind(since, f.mode, f.ae),
      env.DB.prepare(
        `SELECT r.id, r.kind, r.mode, r.status, r.dead, r.skip_reason, r.ae_email, ro.name AS ae_name,
                r.invitee_email, e.invitee_name, r.start_time, r.subject, r.gmail_id, r.attempts, r.last_error,
                r.created_at, r.sent_at, r.next_attempt_at, r.route_key, r.booking_event_id
           FROM ae_demo_reminders r
           LEFT JOIN ae_roster ro ON ro.email = r.ae_email
           LEFT JOIN sdr_booking_events e ON e.id = r.booking_event_id
          WHERE ${WHERE} AND (?4 = 'all' OR r.status = ?4)
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT ${LIMIT}`,
      ).bind(since, f.mode, f.ae, f.status),
      env.DB.prepare(
        `SELECT DISTINCT r.ae_email AS email, ro.name AS name FROM ae_demo_reminders r
           LEFT JOIN ae_roster ro ON ro.email = r.ae_email WHERE r.ae_email <> '' ORDER BY coalesce(ro.name, r.ae_email)`,
      ),
    ]);

    const counts = { sent: 0, shadow: 0, skipped: 0, failed: 0, retrying: 0, sending: 0 };
    for (const c of (countsRes.results ?? []) as { status: string; dead: number; n: number }[]) {
      if (c.status === "failed") counts[c.dead ? "failed" : "retrying"] += c.n;
      else if (c.status in counts) counts[c.status as keyof typeof counts] += c.n;
    }
    const s = parseSettings((settingsRes.results ?? []) as { key: string; value: string }[]);
    const rows = ((rowsRes.results ?? []) as Row[]).map((r) => ({
      id: r.id,
      kind: r.kind,
      mode: r.mode,
      state: r.status === "failed" ? (r.dead ? "failed" : "retrying") : r.status,
      ae: { email: r.ae_email, name: r.ae_name },
      invitee: { email: r.invitee_email, name: r.invitee_name },
      demo_at: r.start_time,
      subject: r.subject,
      gmail_id: r.gmail_id,
      attempts: r.attempts,
      detail: r.skip_reason ? (SKIP_LABELS[r.skip_reason] ?? r.skip_reason) : r.last_error,
      created_at: r.created_at,
      sent_at: r.sent_at,
      next_attempt_at: r.status === "failed" && !r.dead ? r.next_attempt_at : null,
      route: r.route_key,
      booking_event_id: r.booking_event_id,
    }));
    return json({
      ok: true,
      filters: f,
      settings: s,
      configured: { service_account: !!(env.GSA_CLIENT_EMAIL && env.GSA_PRIVATE_KEY) },
      counts,
      aes: aesRes.results ?? [],
      rows,
      truncated: rows.length === LIMIT,
    });
  } catch (err) {
    console.warn("sdr_ae_reminders_admin list_failed", String(err).slice(0, 200));
    return json({ ok: false, error: "reminders_unavailable" }, 503);
  }
}
