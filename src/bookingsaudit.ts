// Booking-event audit (2026-12-02) -- GET /api/bookings/audit, and the MCP
// tool `audit_booking_events` that wraps it.
//
// WHY THIS EXISTS. /api/bookings lists the Calendly ledger row by row, and an
// MCP client could already read it -- but listing is not auditing. Answering
// "is the booking pipeline healthy, and which events need a human" meant
// paging through up to 200 rows and re-deriving the drain's step logic on the
// client side, every time, from a screen built for a human's eyes. This route
// does that derivation ONCE, on the server, from the very columns the drain
// writes (bookingflow.ts save()), and returns a verdict plus the offending
// events.
//
// RULES, the same shape as bookingsadmin.ts:
// - Admin-gated inside the handler; D1 only, NO outbound call, ever. It has to
//   keep answering while Calendly, Pipedrive and Slack are down, because that
//   is exactly when it gets read.
// - Read-only. Nothing here writes a row or arms a retry; re-arming stays on
//   POST /api/admin/bookings/:id/retry, a human decision.
// - Every finding is a column predicate, never an inference: a row is flagged
//   only when the drain's own state says a step did not finish. A finding with
//   count 0 is omitted, so `findings: []` means every check passed.
// - Bounded on purpose: at most AUDIT_ROW_CAP window rows are read and
//   AUDIT_EVENTS_PER_FINDING events are echoed per finding. The counts are
//   always the true ones; `events_truncated` says when the list is not.
// - Bad query values fall back to the defaults, never a 400 (a stale URL or a
//   hurried MCP call still gets an answer).
// - Never throws out of the handler: a D1 failure is 503 bookings_unavailable,
//   the same contract the list route keeps.
// Log tag `sdr_booking_audit`. Never a payload, never a token.
//
// The thresholds below are the audit's own, deliberately NOT imported from the
// drain: the drain's constants say how fast it retries, these say how late is
// too late. Keeping them apart means a change to a backoff cannot silently
// move the line at which a row is called stuck.

import {
  BOOKING_MAX_ATTEMPTS,
  CALENDLY_BOOKING_ROUTES,
  type Env,
  type SdrUser,
} from "./types";
import {
  BOOKING_ROW_COLUMNS,
  cancelDoneSql,
  cardDone,
  ptShortLabel,
  serializeBookingRow,
  type BookingListRow,
} from "./bookingsadmin";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Window choices for the audit. Same shape as the screen's, wider at the
 *  top: an audit usually looks further back than a shift handover. */
export const BOOKING_AUDIT_WINDOW_DAYS: readonly number[] = [1, 3, 7, 14, 30];
export const BOOKING_AUDIT_DEFAULT_DAYS = 7;
/** Hard cap on window rows read. Bookings are tens per day, so this is a
 *  runaway guard, not a limit anyone should reach; when it is hit the answer
 *  says so (`rows_truncated`) and the counts under-report rather than lie. */
export const AUDIT_ROW_CAP = 2000;
/** A pending row whose next attempt is this far past due was not reached by
 *  the minute drain. The longest backoff the drain uses is 360 min and it is
 *  always in the FUTURE when written, so a past-due one means the tick is not
 *  running (or the row lost its lease). */
export const AUDIT_RETRY_OVERDUE_MINUTES = 15;
/** A pending row still on attempt 0 this long after receipt was never claimed.
 *  Settling is BOOKING_EVENT_SETTLE_SECONDS (60 s), so 30 min is generous. */
export const AUDIT_NEVER_PICKED_UP_MINUTES = 30;
/** A cancel queued behind a booking older than this is not "waiting", it is
 *  stuck: the created half should settle in minutes. */
export const AUDIT_CANCEL_WAIT_MINUTES = 120;
/** No event from Calendly at all for this long means the webhook subscription
 *  or its signature secret is broken -- the loudest silent failure here. */
export const AUDIT_WEBHOOK_SILENT_HOURS = 24;
/** An orphan-alert row still `posting`/`retry` this long after its last check
 *  is stuck; the 30-min tick should have moved it. */
export const AUDIT_ORPHAN_STUCK_MINUTES = 60;
/** Events echoed per finding. The count stays true past this. */
export const AUDIT_EVENTS_PER_FINDING = 25;

export type AuditSeverity = "high" | "medium" | "low";
export type AuditVerdict = "ok" | "attention" | "degraded";

export interface AuditOrphanAlert {
  key: string;
  status: string;
  ref: string | null;
  checked_at: string;
  posted_at: string | null;
  slack_result: string | null;
}

/** A stuck or dead no-deal alert, echoed as itself (it is not a ledger row). */
export interface AlertEventView {
  alert_key: string;
  status: string;
  ref: string | null;
  checked_pt: string | null;
  slack_result: string | null;
}

export type FindingEvent = ReturnType<typeof serializeBookingRow> | AlertEventView;

export interface AuditFinding {
  code: string;
  title: string;
  severity: AuditSeverity;
  /** Every row in the window that matched, whatever the echo cap. */
  count: number;
  /** What it means and what a human does about it. */
  detail: string;
  events_truncated: boolean;
  events: FindingEvent[];
}

export interface AuditInput {
  rows: (BookingListRow & { cancel_completed?: number })[];
  alerts: AuditOrphanAlert[];
  /** MAX(received_at) over the whole table, not the window. */
  last_received_at: string | null;
  now: Date;
  windowDays: number;
  route: "all" | string;
  /** True when the row query hit AUDIT_ROW_CAP. */
  rows_truncated: boolean;
}

export interface AuditResult {
  verdict: AuditVerdict;
  headline: string;
  needs_human: number;
  counts: {
    total: number; created: number; canceled: number; done: number; no_deal: number;
    pending: number; retrying: number; failed: number; ignored: number;
  };
  findings: AuditFinding[];
}

const ms = (iso: string | null | undefined): number => {
  const v = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(v) ? v : NaN;
};
/** Past due by `minutes`; an unparsable timestamp never flags (silence over
 *  a false accusation). */
const olderThan = (iso: string | null | undefined, at: Date, minutes: number): boolean => {
  const v = ms(iso);
  return Number.isFinite(v) && v < at.getTime() - minutes * MINUTE_MS;
};

interface Check {
  code: string;
  title: string;
  severity: AuditSeverity;
  detail: string;
  test: (r: BookingListRow, at: Date) => boolean;
}

/** Row-level checks, in the order a human triages them. Each one is the
 *  drain's own state, read back; see the header for why none of them guesses. */
const CHECKS: readonly Check[] = [
  {
    code: "failed_terminal",
    title: "Failed for good",
    severity: "high",
    detail:
      "The drain used every attempt and gave up. The unfinished steps on each event are the ones that never " +
      "completed, so the deal stage, the owner, the VIP DEMO, the note or the Slack card is missing. Fix the " +
      "upstream cause, then Retry that event on Outbound Deck > Bookings.",
    test: (r) => r.status === "failed",
  },
  {
    code: "retry_overdue",
    title: "Retry overdue",
    severity: "high",
    detail:
      `Pending with attempts burned and a next attempt more than ${AUDIT_RETRY_OVERDUE_MINUTES} minutes past due. ` +
      "The minute drain is not reaching these rows: check the worker, then the cron.",
    test: (r, at) => r.status === "pending" && r.attempts > 0 && olderThan(r.next_attempt_at, at, AUDIT_RETRY_OVERDUE_MINUTES),
  },
  {
    code: "never_picked_up",
    title: "Never picked up",
    severity: "high",
    detail:
      `Received more than ${AUDIT_NEVER_PICKED_UP_MINUTES} minutes ago, still on attempt 0. Settling takes ` +
      "60 s, so the drain never claimed these at all.",
    test: (r, at) => r.status === "pending" && r.attempts === 0 && olderThan(r.received_at, at, AUDIT_NEVER_PICKED_UP_MINUTES),
  },
  {
    code: "done_without_activity",
    title: "Settled done, no activity step",
    severity: "high",
    detail:
      "The row says done while its Pipedrive activity step recorded nothing. The demo is in nobody's calendar " +
      "as a VIP DEMO, which is the one thing the ledger exists to guarantee.",
    test: (r) => r.status === "done" && r.deal_id !== null && r.activity_result === null,
  },
  {
    code: "cancel_waiting",
    title: "Cancel queued behind its booking",
    severity: "medium",
    detail:
      `A cancel is waiting on the booking it belongs to for more than ${AUDIT_CANCEL_WAIT_MINUTES} minutes. ` +
      "If that booking is failed or overdue above, the cancel is stuck too and Pipedrive still shows the demo.",
    test: (r, at) =>
      r.kind === "canceled" && r.status === "pending" && r.last_error === "awaiting_created" &&
      olderThan(r.received_at, at, AUDIT_CANCEL_WAIT_MINUTES),
  },
  {
    code: "note_missing",
    title: "Cancel settled without its note",
    severity: "medium",
    detail: "A cancel settled done with no note on the deal, so the timeline does not say who cancelled or why.",
    test: (r) => r.kind === "canceled" && r.status === "done" && r.note_id === null,
  },
  {
    code: "slack_unsettled",
    title: "Slack card never settled",
    severity: "medium",
    detail:
      "The event settled without the card being posted or explicitly skipped (unconfigured or a dead webhook). " +
      "The SDRs were never told about this booking or cancellation.",
    test: (r) => (r.status === "done" || r.status === "no_deal") && !cardDone(r),
  },
  {
    code: "booked_with_no_deal",
    title: "Booked with no open deal",
    severity: "medium",
    detail:
      "The demo is on a calendar but no open deal matched, so nobody owns the meeting. The orphan check tries " +
      "to open one; anything left here still needs a human (or a better routed calendar).",
    test: (r) => r.kind === "created" && r.status === "no_deal",
  },
  {
    code: "unrouted_calendar",
    title: "Unrouted Calendly team",
    severity: "low",
    detail:
      "The Calendly team slug is not one of the routed companies, so the event was recorded and ignored. Add the " +
      "slug to CALENDLY_BOOKING_ROUTES if it should be worked.",
    test: (r) => r.status === "ignored" && r.route_key === null,
  },
];

const SEVERITY_ORDER: Readonly<Record<AuditSeverity, number>> = { high: 0, medium: 1, low: 2 };

function finding(
  code: string,
  title: string,
  severity: AuditSeverity,
  detail: string,
  hits: (BookingListRow & { cancel_completed?: number })[],
  now: Date,
): AuditFinding {
  return {
    code, title, severity, detail,
    count: hits.length,
    events_truncated: hits.length > AUDIT_EVENTS_PER_FINDING,
    events: hits.slice(0, AUDIT_EVENTS_PER_FINDING).map((r) => serializeBookingRow(r, now)),
  };
}

/** The window rows + the alert rows -> a verdict and the findings behind it.
 *  Pure: no D1, no clock beyond `now`, so the thresholds are testable as
 *  themselves rather than through a fixture that has to agree with them. */
export function auditBookingEvents(input: AuditInput): AuditResult {
  const { rows, alerts, now } = input;
  const findings: AuditFinding[] = [];
  for (const c of CHECKS) {
    const hits = rows.filter((r) => {
      try {
        return c.test(r, now);
      } catch {
        return false;
      }
    });
    if (hits.length) findings.push(finding(c.code, c.title, c.severity, c.detail, hits, now));
  }

  // A duplicated event is NOT a check here: UNIQUE (kind, event_uri) makes it
  // impossible (migration 0028), so a "duplicate" finding could only ever be
  // noise. An audit that reports things that cannot happen teaches people to
  // ignore it.

  // The audit's own honesty: when the window did not fit, say so.
  if (input.rows_truncated) {
    findings.push({
      code: "rows_truncated", title: "Window too large to read whole", severity: "low",
      count: 1,
      detail:
        `More than ${AUDIT_ROW_CAP} events fall in this window, so only the newest ${AUDIT_ROW_CAP} were audited. ` +
        "Every count below is over those rows only: narrow the window or the route.",
      events_truncated: false, events: [],
    });
  }

  // Silence: the alert is about the feed, not about a row.
  const silentMinutes = AUDIT_WEBHOOK_SILENT_HOURS * 60;
  if (!Number.isFinite(ms(input.last_received_at)) || olderThan(input.last_received_at, now, silentMinutes)) {
    findings.push({
      code: "webhook_silent", title: "No booking received", severity: "high",
      count: 1, detail:
        `Calendly has delivered nothing for ${AUDIT_WEBHOOK_SILENT_HOURS} h. Either nobody booked (rare) or the ` +
        "webhook subscription or its signature secret is broken: check /api/ingest/calendly-subscription and " +
        "the last webhook rejection, because events may be arriving and being refused before they are stored.",
      events_truncated: false, events: [],
    });
  }

  // The SQL already narrows to booking keys; the filter is repeated here so a
  // future edit to that query cannot leak a reply orphan into a booking report.
  const bookingAlerts = alerts.filter((a) => typeof a.key === "string" && a.key.startsWith("booking:"));
  const alertEvents = (list: AuditOrphanAlert[]): FindingEvent[] => list.slice(0, AUDIT_EVENTS_PER_FINDING).map((a) => ({
    alert_key: a.key, status: a.status, ref: a.ref,
    checked_pt: ptShortLabel(a.checked_at), slack_result: a.slack_result,
  }));
  const stuckAlerts = bookingAlerts.filter((a) =>
    (a.status === "posting" || a.status === "retry") && olderThan(a.checked_at, now, AUDIT_ORPHAN_STUCK_MINUTES));
  if (stuckAlerts.length) {
    findings.push({
      code: "orphan_alert_stuck", title: "No-deal card stuck", severity: "medium",
      count: stuckAlerts.length,
      detail:
        `The orphan check has been trying to post the no-deal card for more than ${AUDIT_ORPHAN_STUCK_MINUTES} ` +
        "minutes. These are leads who said yes and have no open deal: nobody has been told.",
      events_truncated: stuckAlerts.length > AUDIT_EVENTS_PER_FINDING,
      events: alertEvents(stuckAlerts),
    });
  }
  const deadAlerts = bookingAlerts.filter((a) => a.status === "dead");
  if (deadAlerts.length) {
    findings.push({
      code: "orphan_alert_dead", title: "No-deal card refused for good", severity: "medium",
      count: deadAlerts.length,
      detail:
        "Slack refused the no-deal card (403/404/410) or the webhook is unconfigured. These orphans were never " +
        "announced and never will be: set SLACK_WEBHOOK_BOOKINGS_NODEAL, then re-arm the rows by hand.",
      events_truncated: deadAlerts.length > AUDIT_EVENTS_PER_FINDING,
      events: alertEvents(deadAlerts),
    });
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count);
  const high = findings.filter((f) => f.severity === "high");
  const medium = findings.filter((f) => f.severity === "medium");
  // `needs_human` counts EVENTS. A silent feed is one condition about the
  // feed, not a row, so it is excluded from the count and shows in the verdict.
  const needs_human = [...high, ...medium].reduce((n, f) => n + (f.code === "webhook_silent" ? 0 : f.count), 0);
  const verdict: AuditVerdict = high.length ? "degraded" : medium.length ? "attention" : "ok";

  const counts = {
    total: rows.length,
    created: rows.filter((r) => r.kind === "created").length,
    canceled: rows.filter((r) => r.kind === "canceled").length,
    done: rows.filter((r) => r.status === "done").length,
    no_deal: rows.filter((r) => r.status === "no_deal").length,
    pending: rows.filter((r) => r.status === "pending").length,
    retrying: rows.filter((r) => r.status === "pending" && r.attempts > 0).length,
    failed: rows.filter((r) => r.status === "failed").length,
    ignored: rows.filter((r) => r.status === "ignored").length,
  };

  const parts = [...high, ...medium].filter((f) => f.count > 0).slice(0, 3).map((f) => `${f.count} ${f.code}`);
  const headline = verdict === "ok"
    ? `No booking event in the last ${input.windowDays} d needs a human (${counts.total} read).`
    : `Booking audit ${verdict}: ${parts.join(", ")}.`;

  return { verdict, headline, needs_human, counts, findings };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const ROUTE_KEYS: readonly string[] = Object.values(CALENDLY_BOOKING_ROUTES).map((r) => r.key);

export interface AuditFilters { days: number; route: "all" | string }

/** Query -> filters, defaults on anything unknown. `window` is accepted as an
 *  alias of `days`, and `company` of `route`, exactly as the list route does. */
export function parseAuditFilters(url: URL): AuditFilters {
  const q = url.searchParams;
  const rawDays = q.get("days") ?? q.get("window") ?? "";
  const days = /^\d{1,3}$/.test(rawDays) && BOOKING_AUDIT_WINDOW_DAYS.includes(Number(rawDays))
    ? Number(rawDays) : BOOKING_AUDIT_DEFAULT_DAYS;
  const rawRoute = q.get("route") ?? q.get("company") ?? "";
  const route = ROUTE_KEYS.includes(rawRoute) ? rawRoute : "all";
  return { days, route };
}

const AUDIT_ROWS_SQL = (where: string): string => `SELECT ${BOOKING_ROW_COLUMNS},
    CASE WHEN r.kind = 'created' AND r.status = 'failed' THEN ${cancelDoneSql("r")} ELSE 0 END AS cancel_completed
  FROM sdr_booking_events r WHERE ${where}
  ORDER BY r.received_at DESC, r.id DESC LIMIT ?`;

const AUDIT_ALERTS_SQL = `SELECT key, status, ref, checked_at, posted_at, slack_result
  FROM sdr_orphan_alerts
  WHERE key LIKE 'booking:%' AND status IN ('posting', 'retry', 'dead') AND checked_at >= ?
  ORDER BY checked_at DESC LIMIT 200`;

/** Over the WHOLE table, never the window or the route: "nothing from Calendly
 *  at all" is the condition worth shouting about, and a route filter must not
 *  be able to hide it. */
const AUDIT_LAST_RECEIVED_SQL = "SELECT MAX(received_at) AS last_received_at FROM sdr_booking_events";

/** GET /api/bookings/audit. Admin-gated here (the router only asks for a
 *  session, as it does for the list), D1-only, never throws. */
export async function handleBookingsAudit(
  env: Env, user: SdrUser, url: URL, now: Date = new Date(),
): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const filters = parseAuditFilters(url);
  const from = new Date(now.getTime() - filters.days * DAY_MS).toISOString();
  const where = ["r.received_at >= ?"];
  const binds: unknown[] = [from];
  if (filters.route !== "all") {
    where.push("r.route_key = ?");
    binds.push(filters.route);
  }
  binds.push(AUDIT_ROW_CAP + 1);
  try {
    const [list, alerts, last] = await env.DB.batch([
      env.DB.prepare(AUDIT_ROWS_SQL(where.join(" AND "))).bind(...binds),
      env.DB.prepare(AUDIT_ALERTS_SQL).bind(from),
      env.DB.prepare(AUDIT_LAST_RECEIVED_SQL),
    ]);
    const all = (list.results ?? []) as (BookingListRow & { cancel_completed: number })[];
    const rows_truncated = all.length > AUDIT_ROW_CAP;
    const rows = all.slice(0, AUDIT_ROW_CAP);
    const lastReceived = ((last.results ?? [])[0] as { last_received_at?: string | null } | undefined)
      ?.last_received_at ?? null;
    const result = auditBookingEvents({
      rows,
      alerts: (alerts.results ?? []) as AuditOrphanAlert[],
      last_received_at: lastReceived,
      now,
      windowDays: filters.days,
      route: filters.route,
      rows_truncated,
    });
    return json({
      ok: true,
      generated_at: now.toISOString(),
      window_days: filters.days,
      route: filters.route,
      max_attempts: BOOKING_MAX_ATTEMPTS,
      rows_scanned: rows.length,
      rows_truncated,
      last_received_at: lastReceived,
      last_received_pt: ptShortLabel(lastReceived),
      ever_received: lastReceived !== null,
      verdict: result.verdict,
      headline: result.headline,
      needs_human: result.needs_human,
      counts: result.counts,
      findings: result.findings,
      checks: CHECKS.map((c) => c.code),
    });
  } catch (err) {
    console.warn("sdr_booking_audit failed", String(err).slice(0, 200));
    return json({ ok: false, error: "bookings_unavailable" }, 503);
  }
}
