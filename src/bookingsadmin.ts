// SDR Ops -> Bookings admin API (run af4b2396). The audit
// screen for the Calendly booking ledger has to keep working while Calendly,
// Pipedrive or Slack are down, because that is exactly when Rue opens it.
// So both routes read and write D1 ONLY: no outbound call, ever.
//
// Rules:
// - Admin gating lives in the handler (first line), the router only asks for
//   a session. A D1 failure is 503 bookings_unavailable, never a 500.
// - Every label, state and time string is made here (plan decision 13): the
//   SPA computes no thresholds, time zones or stage names. `state` is the
//   stored status, except pending with attempts > 0, which is `retrying`.
// - Bad filter values fall back to the defaults (a stale URL still loads).
// - Tiles (GAP-ADM-4, overrides spec counts_24h): pending and failed count
//   EVERY open row, whatever its age. done, no_deal and ignored count rows
//   that reached that status in the last 24 h.
// - `config` says which secrets are set. It never echoes a value.
// - Retry re-arms a failed row with ONE guarded UPDATE (the recipe pinned by
//   PROC-RETRY-009): status pending, attempts 0, next_attempt_at now,
//   last_error NULL, every step column kept, so the drain redoes only the
//   unfinished steps. `meta.changes === 1` is the claim, so two clicks at
//   once re-arm once. The guard also refuses a `created` row whose
//   `canceled` half already completed (GAP-RETRY-CANCEL): retrying it would
//   create a VIP DEMO that the cancel never closed.
// Imports ./types and ./bookingcards (pure helpers) only. Log tag
// `sdr_booking_admin`.

import {
  BOOKING_MAX_ATTEMPTS,
  BOOKING_NODEAL_SLACK_SECRET,
  BOOKING_SLACK_CHANNEL_LABELS,
  BOOKING_STAGE_LABELS,
  BOOKINGS_DEFAULT_DAYS,
  BOOKINGS_DEFAULT_LIMIT,
  BOOKINGS_MAX_LIMIT,
  BOOKINGS_WINDOW_DAYS,
  CALENDLY_BOOKING_ROUTES,
  type BookingRoute,
  type Env,
  type SdrUser,
} from "./types";
import { dealUrl, ptCardTime } from "./bookingcards";

const DAY_MS = 86_400_000;
const STATUSES = ["all", "done", "no_deal", "pending", "failed", "ignored"] as const;
type StatusFilter = (typeof STATUSES)[number];
type RouteKey = BookingRoute["key"];
const ROUTE_KEYS: readonly RouteKey[] = Object.values(CALENDLY_BOOKING_ROUTES).map((r) => r.key);
const routeByKey = (key: string | null): BookingRoute | null =>
  Object.values(CALENDLY_BOOKING_ROUTES).find((r) => r.key === key) ?? null;

/** match_method -> the deal column's match text (mockup D). */
const MATCH_LABELS: Readonly<Record<string, string>> = {
  email: "email match",
  domain: "domain match",
  booking_row: "booking row",
  reschedule: "rescheduled booking",
  created_row: "from booking",
  domain_tiebreak: "domain match (tie-break)",
  website: "website match",
  phone: "phone match",
  name: "name match",
  company: "company match",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function forbidden(): Response { return json({ ok: false, error: "admin_required" }, 403); }
function unavailable(): Response { return json({ ok: false, error: "bookings_unavailable" }, 503); }

export interface BookingsFilters {
  status: StatusFilter;
  days: number;
  route: "all" | RouteKey;
  /** The event's half: a booking or its cancellation (2026-12-02, for audit
   *  drill-down; the screen's URL never carries it). */
  kind: "all" | "created" | "canceled";
  /** One deal's booking history, for proving a demo landed. */
  deal_id: number | null;
  limit: number;
}

/** Query -> filters. Anything unknown falls back to its default, never a
 *  400. `company` and `window` are accepted as aliases of `route` and
 *  `days` (the screen's labels). `kind` and `deal_id` are additive and
 *  optional: absent means "all", which is the old behaviour exactly. */
export function parseBookingsFilters(url: URL): BookingsFilters {
  const q = url.searchParams;
  const rawStatus = q.get("status") ?? "";
  const status = (STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as StatusFilter) : "all";
  const rawDays = q.get("days") ?? q.get("window") ?? "";
  const days = /^\d{1,3}$/.test(rawDays) && BOOKINGS_WINDOW_DAYS.includes(Number(rawDays))
    ? Number(rawDays) : BOOKINGS_DEFAULT_DAYS;
  const rawRoute = q.get("route") ?? q.get("company") ?? "";
  const route = (ROUTE_KEYS as readonly string[]).includes(rawRoute) ? (rawRoute as RouteKey) : "all";
  const rawKind = q.get("kind") ?? "";
  const kind = rawKind === "created" || rawKind === "canceled" ? rawKind : "all";
  const rawDeal = q.get("deal_id") ?? "";
  const deal_id = /^\d{1,12}$/.test(rawDeal) ? Number(rawDeal) : null;
  const rawLimit = q.get("limit") ?? "";
  const n = /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
  const limit = n >= 1 && n <= BOOKINGS_MAX_LIMIT ? n : BOOKINGS_DEFAULT_LIMIT;
  return { status, days, route, kind, deal_id, limit };
}

// America/Los_Angeles from Intl parts (never the ICU string: it puts U+202F
// before AM/PM), so the Nov 1 PDT -> PST switch is the platform's tz data.
const PT_SHORT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

function ptParts(iso: string | null | undefined): Record<string, string> | null {
  const ms = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return null;
  const p: Record<string, string> = {};
  for (const part of PT_SHORT.formatToParts(new Date(ms))) p[part.type] = part.value;
  return p;
}

const clock = (p: Record<string, string>) => `${p.hour}:${p.minute} ${(p.dayPeriod ?? "").toUpperCase()}`;

/** `Oct 30, 9:58 AM` (PT). Unparsable -> null. */
export function ptShortLabel(iso: string | null | undefined): string | null {
  const p = ptParts(iso);
  return p ? `${p.month} ${p.day}, ${clock(p)}` : null;
}

/** The next-try time: `2:33 PM` on the same PT day as `now`, else
 *  `Oct 31, 2:33 PM`. */
export function ptNextTryLabel(iso: string | null | undefined, now: Date): string | null {
  const p = ptParts(iso);
  const today = ptParts(now.toISOString());
  if (!p || !today) return null;
  const sameDay = p.year === today.year && p.month === today.month && p.day === today.day;
  return sameDay ? clock(p) : `${p.month} ${p.day}, ${clock(p)}`;
}

function jsonArray(raw: unknown): unknown[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** The columns the list reads. payload_json is never selected. Exported for
 *  the booking audit (bookingsaudit.ts), which reads the same ledger. */
export const BOOKING_ROW_COLUMNS = [
  "id", "kind", "status", "attempts", "received_at", "processed_at", "next_attempt_at",
  "route_key", "team_slug", "source", "event_name", "start_time", "invitee_name", "invitee_email",
  "host_email", "host_name", "canceled_by", "cancel_reason", "canceler_type", "rescheduled",
  "deal_id", "match_method", "candidate_deal_ids", "ae_email", "ae_pipedrive_user_id",
  "stage_result", "owner_result", "activity_id", "activity_result", "note_id",
  "slack_channel", "slack_posted_at", "slack_result", "last_error", "warnings",
].join(", ");

export interface BookingListRow {
  id: number; kind: "created" | "canceled"; status: string; attempts: number;
  received_at: string; processed_at: string | null; next_attempt_at: string;
  route_key: string | null; team_slug: string | null; source: string | null;
  event_name: string | null; start_time: string; invitee_name: string | null;
  invitee_email: string; host_email: string | null; host_name: string | null;
  canceled_by: string | null; cancel_reason: string | null; canceler_type: string | null;
  rescheduled: number; deal_id: number | null; match_method: string | null;
  candidate_deal_ids: string | null; ae_email: string | null; ae_pipedrive_user_id: number | null;
  stage_result: string | null; owner_result: string | null; activity_id: number | null;
  activity_result: string | null; note_id: number | null; slack_channel: string | null;
  slack_posted_at: string | null; slack_result: string | null; last_error: string | null;
  warnings: string | null;
}

/** Stored status -> what the screen shows (spec §4.2). */
export function bookingState(status: string, attempts: number): string {
  return status === "pending" && attempts > 0 ? "retrying" : status;
}

/** True when a `canceled` row for the same invitee and meeting has completed
 *  (GAP-RETRY-CANCEL). `outer` names the created row's table (an alias in a
 *  SELECT, the bare table name in the UPDATE). A missing invitee_uri on
 *  either side matches on the meeting alone. */
export function cancelDoneSql(outer: string): string {
  return `EXISTS (SELECT 1 FROM sdr_booking_events c WHERE c.kind = 'canceled'
    AND c.status IN ('done', 'no_deal') AND c.event_uri = ${outer}.event_uri
    AND (${outer}.invitee_uri IS NULL OR c.invitee_uri IS NULL OR c.invitee_uri = ${outer}.invitee_uri))`;
}

/** The card step is over: posted, or skipped for good (bookingflow's
 *  cardSettled: unconfigured, or Slack 403/404/410). */
export function cardDone(r: BookingListRow): boolean {
  return r.slack_posted_at !== null ||
    r.slack_result === "unconfigured" || /^failed_(403|404|410)$/.test(r.slack_result ?? "");
}

/** Steps a retry would still run, in drain order (the Retry dialog lists
 *  them, UX-G-004). An unmatched row lists `match` and every deal step; a
 *  sticky no-deal row only has the card left. Terminal rows other than
 *  failed list nothing. */
export function unfinishedSteps(r: BookingListRow): string[] {
  if (r.status !== "pending" && r.status !== "failed") return [];
  const out: string[] = [];
  const matched = r.match_method !== null;
  if (!matched) out.push("match");
  const hasDeal = !matched || r.deal_id !== null;
  if (hasDeal && r.kind === "created") {
    if (r.stage_result === null) out.push("stage");
    if (r.owner_result === null) out.push("owner");
    if (r.activity_result === null) out.push("activity");
  }
  if (hasDeal && r.kind === "canceled") {
    if (r.activity_result === null) out.push("activity");
    if (r.note_id === null) out.push("note");
  }
  if (!cardDone(r)) out.push("slack");
  return out;
}

function aeOf(r: BookingListRow, warnings: unknown[]) {
  const resolved = r.ae_email !== null || r.ae_pipedrive_user_id !== null || warnings.includes("ae_unknown");
  if (!resolved) return null;
  return {
    email: r.ae_email ?? r.host_email,
    known: r.ae_pipedrive_user_id !== null,
    name: r.host_name,
  };
}

function noDealLabel(r: BookingListRow, route: BookingRoute | null, candidates: unknown[]): string | null {
  if (r.deal_id !== null || (r.match_method !== "none" && r.status !== "no_deal")) return null;
  const where = route ? ` in ${route.label}` : "";
  return candidates.length >= 2 ? `${candidates.length} candidate deals${where}` : `no open deal${where}`;
}

/** One ledger row -> the JSON the screen renders. Spec §4.2 fields plus the
 *  plan's additive ones (received_pt, next_attempt_*, slack_label,
 *  kind_detail, ae.name) and steps.stage_label (GAP-ADM-3). */
export function serializeBookingRow(r: BookingListRow & { cancel_completed?: number }, now: Date) {
  const route = routeByKey(r.route_key);
  const state = bookingState(r.status, r.attempts);
  const warnings = jsonArray(r.warnings);
  const candidates = jsonArray(r.candidate_deal_ids);
  const settling = r.status === "pending" && r.attempts === 0 && Date.parse(r.next_attempt_at) > now.getTime();
  return {
    id: r.id,
    kind: r.kind,
    kind_detail: r.kind === "canceled" ? r.canceler_type : r.source,
    state,
    settling,
    received_at: r.received_at,
    received_pt: ptShortLabel(r.received_at),
    processed_at: r.processed_at,
    next_attempt_at: r.next_attempt_at,
    next_attempt_pt: state === "retrying" ? ptNextTryLabel(r.next_attempt_at, now) : null,
    route: route?.key ?? null,
    route_label: route?.label ?? null,
    source: r.source,
    event_name: r.event_name,
    start_time: r.start_time,
    start_pt: ptCardTime(r.start_time) || null,
    lead: { name: r.invitee_name, email: r.invitee_email },
    deal: r.deal_id === null ? null : {
      id: r.deal_id,
      url: dealUrl(r.deal_id),
      match: r.match_method,
      match_label: MATCH_LABELS[r.match_method ?? ""] ?? null,
    },
    no_deal_label: noDealLabel(r, route, candidates),
    candidate_deal_ids: candidates,
    ae: aeOf(r, warnings),
    steps: {
      stage: r.stage_result,
      stage_label: route ? BOOKING_STAGE_LABELS[route.booked_stage_id] ?? null : null,
      owner: r.owner_result,
      activity: r.activity_result,
      note: r.note_id === null ? null : "added",
      slack: r.slack_result,
      unfinished: unfinishedSteps(r),
    },
    slack_channel: r.slack_channel,
    slack_label: r.slack_channel ? BOOKING_SLACK_CHANNEL_LABELS[r.slack_channel] ?? r.slack_channel : null,
    cancel: r.kind !== "canceled" ? null : {
      by: r.canceled_by, reason: r.cancel_reason, type: r.canceler_type, rescheduled: r.rescheduled === 1,
    },
    attempts: r.attempts,
    last_error: r.last_error,
    warnings,
    retry_blocked: r.status === "failed" && r.kind === "created" && r.cancel_completed === 1
      ? "cancelled_after" : null,
  };
}

/** Config chip names (mockups A and G: "Slack · Inlume"). */
const CHIP_LABELS: Readonly<Record<string, string>> = { outbound: "Outbound", plq: "PLQ", inlume: "Inlume" };

const isSet = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

/** Which secrets are set: booleans and secret NAMES only, never a value. A
 *  whitespace-only secret counts as unset, as it does in the drain. */
export function bookingsConfig(env: Env) {
  const channels = [
    ...Object.values(CALENDLY_BOOKING_ROUTES).map((r) => ({ key: r.key as string, label: CHIP_LABELS[r.key] ?? r.label, secret: r.slack_secret })),
    { key: "no_deal", label: "No-deal", secret: BOOKING_NODEAL_SLACK_SECRET },
  ];
  const slack: Record<string, boolean> = {};
  for (const c of channels) slack[c.key] = isSet(env[c.secret]);
  return {
    signing_key: isSet(env.CALENDLY_WEBHOOK_SIGNING_KEY),
    calendly_token: isSet(env.CALENDLY_PAT),
    pipedrive_token: isSet(env.PIPEDRIVE_API_TOKEN),
    slack,
    slack_missing: channels.filter((c) => !slack[c.key]),
  };
}

const COUNTS_SQL = `SELECT
    COALESCE(SUM(status = 'pending'), 0) AS pending,
    COALESCE(SUM(status = 'failed'), 0) AS failed,
    COALESCE(SUM(status = 'done' AND COALESCE(processed_at, received_at) >= ?1), 0) AS done,
    COALESCE(SUM(status = 'no_deal' AND COALESCE(processed_at, received_at) >= ?1), 0) AS no_deal,
    COALESCE(SUM(status = 'ignored' AND COALESCE(processed_at, received_at) >= ?1), 0) AS ignored,
    MAX(received_at) AS last_received_at
  FROM sdr_booking_events`;

interface CountsRow {
  pending: number; failed: number; done: number; no_deal: number; ignored: number;
  last_received_at: string | null;
}

/** GET /api/bookings (spec §4.2, plan §3.2). */
export async function handleBookingsList(
  env: Env, user: SdrUser, url: URL, now: Date = new Date(),
): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  const filters = parseBookingsFilters(url);
  const from = new Date(now.getTime() - filters.days * DAY_MS).toISOString();
  const since24h = new Date(now.getTime() - DAY_MS).toISOString();
  const where = ["r.received_at >= ?"];
  const binds: unknown[] = [from];
  if (filters.status === "all") where.push("r.status != 'ignored'");
  else { where.push("r.status = ?"); binds.push(filters.status); }
  if (filters.route !== "all") { where.push("r.route_key = ?"); binds.push(filters.route); }
  if (filters.kind !== "all") { where.push("r.kind = ?"); binds.push(filters.kind); }
  if (filters.deal_id !== null) { where.push("r.deal_id = ?"); binds.push(filters.deal_id); }
  binds.push(filters.limit + 1);
  const listSql = `SELECT ${BOOKING_ROW_COLUMNS},
      CASE WHEN r.kind = 'created' AND r.status = 'failed' THEN ${cancelDoneSql("r")} ELSE 0 END AS cancel_completed
    FROM sdr_booking_events r WHERE ${where.join(" AND ")}
    ORDER BY r.received_at DESC, r.id DESC LIMIT ?`;
  try {
    const [counts, list] = await env.DB.batch([
      env.DB.prepare(COUNTS_SQL).bind(since24h),
      env.DB.prepare(listSql).bind(...binds),
    ]);
    const c = ((counts.results ?? [])[0] ?? {}) as Partial<CountsRow>;
    const rows = (list.results ?? []) as (BookingListRow & { cancel_completed: number })[];
    const lastReceived = c.last_received_at ?? null;
    return json({
      ok: true,
      generated_at: now.toISOString(),
      last_received_at: lastReceived,
      last_received_pt: ptShortLabel(lastReceived),
      // GAP-ADM-2: the "Calendly has never delivered" guidance is for this
      // only. A filter that hides every row is a plain empty list.
      ever_received: lastReceived !== null,
      filters,
      max_attempts: BOOKING_MAX_ATTEMPTS,
      config: bookingsConfig(env),
      counts: {
        done: Number(c.done ?? 0), no_deal: Number(c.no_deal ?? 0), ignored: Number(c.ignored ?? 0),
        pending: Number(c.pending ?? 0), failed: Number(c.failed ?? 0),
      },
      counts_window: { done: "24h", no_deal: "24h", ignored: "24h", pending: "open", failed: "open" },
      more: rows.length > filters.limit,
      rows: rows.slice(0, filters.limit).map((r) => serializeBookingRow(r, now)),
    });
  } catch (err) {
    console.warn("sdr_booking_admin list_failed", String(err).slice(0, 200));
    return unavailable();
  }
}

/** The re-arm recipe (handoff TASK-004-005, PROC-RETRY-009) plus the
 *  GAP-RETRY-CANCEL guard, all in the one WHERE: D1 has no transactions, so
 *  a guard decided from an earlier read could race the drain. */
const RETRY_SQL = `UPDATE sdr_booking_events
    SET status = 'pending', attempts = 0, next_attempt_at = ?1, last_error = NULL
  WHERE id = ?2 AND status = 'failed'
    AND NOT (kind = 'created' AND ${cancelDoneSql("sdr_booking_events")})`;

/** Re-match (2026-11-05): a `created` no_deal row whose demo is still
 *  ahead goes back to pending with its match decision cleared, so the drain
 *  runs the (newer) matcher again. Step columns stay; nothing past the match
 *  was ever written for a no_deal row. Same cancel guard. If it still finds
 *  nothing, Card B is not re-posted (the card step is already settled). */
const REMATCH_SQL = `UPDATE sdr_booking_events
    SET status = 'pending', attempts = 0, next_attempt_at = ?1, last_error = NULL,
        deal_id = NULL, match_method = NULL, candidate_deal_ids = NULL, warnings = NULL
  WHERE id = ?2 AND status = 'no_deal' AND kind = 'created' AND start_time > ?1
    AND NOT (${cancelDoneSql("sdr_booking_events")})`;

const RETRY_READ_SQL = `SELECT r.id, r.kind, r.status, r.attempts,
    (SELECT c.id FROM sdr_booking_events c WHERE c.kind = 'canceled'
      AND c.status IN ('done', 'no_deal') AND c.event_uri = r.event_uri
      AND (r.invitee_uri IS NULL OR c.invitee_uri IS NULL OR c.invitee_uri = r.invitee_uri)
      ORDER BY c.id LIMIT 1) AS canceled_id
  FROM sdr_booking_events r WHERE r.id = ?`;

/** POST /api/admin/bookings/:id/retry (spec §4.3). D1 only: the next minute
 *  tick does the Pipedrive and Slack work under its claim lease. */
export async function handleBookingRetry(
  env: Env, user: SdrUser, id: number, now: Date = new Date(),
): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    const res = await env.DB.prepare(RETRY_SQL).bind(now.toISOString(), id).run();
    if (res.meta.changes === 1) {
      console.log("sdr_booking_admin", JSON.stringify({ retry: id, by: user.email }));
      return json({ ok: true, id, state: "pending" });
    }
    const re = await env.DB.prepare(REMATCH_SQL).bind(now.toISOString(), id).run();
    if (re.meta.changes === 1) {
      console.log("sdr_booking_admin", JSON.stringify({ rematch: id, by: user.email }));
      return json({ ok: true, id, state: "pending", rematch: true });
    }
    const row = await env.DB.prepare(RETRY_READ_SQL).bind(id).first<{
      id: number; kind: string; status: string; attempts: number; canceled_id: number | null;
    }>();
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    // Still failed after the guarded UPDATE: the cancel guard refused it.
    // (Without a completed cancel it was re-armed and failed again between
    // the two statements: a lost race, answered like one.)
    if (row.status === "failed" && row.kind === "created" && row.canceled_id !== null) {
      return json({ ok: false, error: "cancelled_after", canceled_id: row.canceled_id }, 409);
    }
    return json({ ok: false, error: "not_failed", state: bookingState(row.status, row.attempts) }, 409);
  } catch (err) {
    console.warn("sdr_booking_admin retry_failed", String(err).slice(0, 200));
    return unavailable();
  }
}
