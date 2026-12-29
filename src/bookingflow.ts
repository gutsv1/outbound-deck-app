// The booking drain (run af4b2396). POST /api/webhooks/calendly
// only records an event (calendlyhook.ts). This module does everything
// Zapier used to do with it, on the minute cron, in its own waitUntil:
//
//   route -> match deal -> resolve AE -> PUT deal (stage + owner)
//         -> VIP DEMO activity -> Slack card -> done | no_deal
//
// THE INVARIANT: A RETRY NEVER REPEATS A WRITE. Each step's result is saved
// to sdr_booking_events the moment the step succeeds, before the next
// outbound call (plan §1 decision 3). A retry reads those columns and skips
// what is done, so a Slack outage never re-creates an activity and a 429 on
// the activity never re-PUTs the deal. Do not batch the step writes.
//
// Rules:
// - Claim-with-lease, copied from deals.ts, but each row is claimed right
//   before it is worked and its lease is renewed before every outbound step.
//   The lease value doubles as a fencing token: every write is guarded on
//   `next_attempt_at = <our lease>`, so a tick that lost the row writes
//   nothing (FLOW-U-033).
// - Routing: only the team slugs in CALENDLY_BOOKING_ROUTES are worked.
//   Anything else is `ignored` (payload_json dropped, nothing posted). A
//   Calendly ERROR is never "ignored": 404/4xx fail at once (GAP-HOOK-2),
//   network/429/5xx take the ladder.
// - Matching never creates a deal or a person (A5). Open deals in the
//   route's pipeline AND its Cold Calling pipeline (routePipelines). email ->
//   email domain (website host, then invitee domain) -> org Website field ->
//   phone -> invitee full name -> company name from the domain (2026-11-05).
//   Domain/website/phone hitting 2+ deals tie-break (last reply, then last
//   update, then id; warning tiebreak_reply|tiebreak_recent, candidates
//   kept); name/company must be unambiguous. Freemail and our own domains
//   are never searched. The no-deal decision is sticky (GAP-PROC-2):
//   match_method 'none' means a retry only re-posts the card; only an admin
//   re-match (bookingsadmin.ts) clears it.
// - AC-SEQ: once the demo is on the deal, its open AC-SEQ follow-ups are
//   marked done (stepCloseSeq, seq_result). Cancels never touch them.
// - Stages only move forward (Gate A Q2), from route.pre_stage_ids. The deal
//   is re-read every attempt, so a retry cannot drag a moved deal back.
// - VIP DEMO: the agent's meeting is upgraded in place (S11), else an open
//   vip_demo or "Demo booked (Calendly)" meeting due within ±5 min is reused
//   (GAP-PROC-3, GAP-5), else one is created. Due date/time are UTC.
// - Ladder: FETCH_BACKOFF_MINUTES, failed on attempt BOOKING_MAX_ATTEMPTS.
//   A non-retryable error fails at once. No Pipedrive token: the drain claims
//   nothing and burns nothing (R-4). No Calendly token costs an attempt
//   (FLOW-U-004).
// - Slack unconfigured or dead (403/404/410) never blocks done/no_deal.
// - last_error never carries the Pipedrive token or a pipedrive.com URL.
// - Every outbound call has a BOOKING_FETCH_TIMEOUT_MS (Slack: its own 10 s).
// - Never throws. Log tag `sdr_booking`.
// - invitee.canceled: find the created row of the same
//   event_uri. While it is pending the cancel waits (`awaiting_created`, on
//   the ladder): it never guesses a deal the booking has yet to decide. Once
//   terminal, its deal, VIP DEMO and Slack channel are reused; an ignored
//   booking makes the cancel ignored. No created row (booked before deploy)
//   -> match like created, which never creates a deal. Then VIP DEMO done
//   -> note -> Card C. A cancel NEVER writes the stage or the owner, and a
//   missing VIP DEMO is `not_found`, never re-created (GAP-2).
// - Reschedule = cancel + create. The created half first matches the old
//   invitee's created row (`reschedule`), before any person search.
// Imports ./types, ./pipedrive, ./calendly, ./bookingcards, ./linkseq only (no cycle).

import {
  BOOKING_EVENTS_RETENTION_DAYS,
  BOOKING_FETCH_TIMEOUT_MS,
  BOOKING_MAX_ATTEMPTS,
  BOOKING_PRUNE_INTERVAL_MINUTES,
  CALENDLY_BOOKING_ROUTES,
  CLAIM_LEASE_MINUTES,
  CLAIM_LIMIT,
  FETCH_BACKOFF_MINUTES,
  BOOKING_NODEAL_CHANNEL,
  HUMAN_SDR_USER_ID,
  VIP_DEMO_ACTIVITY_TYPE,
  VIP_DEMO_SUBJECT,
  type BookingRoute,
  type Env,
} from "./types";
import {
  createActivity,
  createNote,
  dueNear,
  findOpenDealsForOrg,
  findOpenDealsForPerson,
  findPersonIdsByEmail,
  findPersonsByEmailDomain,
  findPersonsByName,
  findPersonsByPhone,
  phoneDigits,
  searchOrganizations,
  getDealState,
  listDealActivities,
  meetingDuration,
  scrub,
  updateActivity,
  updateDeal,
  websiteFromEmail,
  withPipedriveTimeout,
  type DealState,
  type OpenDeal,
} from "./pipedrive";
import { eventTypeByUri } from "./calendly";
import { SEQ_TAG_RE } from "./linkseq";
import {
  AE_LOOKUP_SQL,
  bookedCard,
  cancelledCard,
  cardTarget,
  cardTargetForChannel,
  noDealCard,
  ptCardTime,
  sendBookingCard,
  websiteHost,
  type CardAe,
  type CardTarget,
} from "./bookingcards";

const TAG = "sdr_booking";
const T = "sdr_booking_events";

/** The sdr_booking_events columns the drain reads. */
export interface BookingEventRow {
  id: number;
  kind: "created" | "canceled";
  event_uri: string;
  invitee_uri: string | null;
  /** The created half of a reschedule: the invitee it replaces. */
  old_invitee_uri: string | null;
  /** The canceled half of a reschedule: 1. */
  rescheduled: number;
  canceled_by: string | null;
  cancel_reason: string | null;
  canceler_type: string | null;
  note_id: number | null;
  slack_channel: string | null;
  event_type_uri: string;
  event_name: string | null;
  route_key: string | null;
  start_time: string;
  end_time: string | null;
  invitee_name: string | null;
  invitee_email: string;
  invitee_timezone: string | null;
  phone: string | null;
  website: string | null;
  host_email: string | null;
  join_url: string | null;
  reschedule_url: string | null;
  source: string | null;
  attempts: number;
  next_attempt_at: string;
  deal_id: number | null;
  match_method: string | null;
  candidate_deal_ids: string | null;
  stage_result: string | null;
  owner_result: string | null;
  activity_id: number | null;
  activity_result: string | null;
  slack_posted_at: string | null;
  slack_result: string | null;
  warnings: string | null;
  /** AC-SEQ close-out (migration 0040): closed:N | none | partial:N/M. */
  seq_result?: string | null;
}

export interface BookingDrainResult {
  claimed: number;
  done: number;
  no_deal: number;
  ignored: number;
  failed: number;
  retried: number;
  /** No Pipedrive token: nothing claimed, no attempt burned. */
  skipped: boolean;
}

/** A step failed. `retryable` decides ladder vs failed-at-once. */
export interface StepError {
  detail: string;
  retryable: boolean;
}

/** Thrown when a guarded write finds the row no longer ours (another tick
 *  re-claimed it after our lease ran out). The row is dropped silently. */
class LeaseLost extends Error {}

// ── Pure helpers ─────────────────────────────────────────────────────────

function isoPlusMinutes(at: Date, minutes: number): string {
  return new Date(at.getTime() + minutes * 60000).toISOString();
}

/** The stored warnings. NULL (the receiver's "none") and junk read as []. */
export function parseWarnings(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((w): w is string => typeof w === "string") : [];
  } catch {
    return [];
  }
}

/** Adds a warning once; returns whether the list changed. */
function warn(list: string[], code: string): boolean {
  if (list.includes(code)) return false;
  list.push(code);
  return true;
}

/** last_error text: scrub() (api_token=, pipedrive.com URLs), then the
 *  token VALUE itself wherever it appears, then capped. */
export function safeError(env: Env, detail: string): string {
  let s = scrub(detail);
  const token = env.PIPEDRIVE_API_TOKEN;
  if (token && token.length >= 4) s = s.split(token).join("[redacted]");
  return s.slice(0, 300);
}

/** The route a stored route_key names, or null. */
export function routeByKey(key: string | null | undefined): BookingRoute | null {
  return Object.values(CALENDLY_BOOKING_ROUTES).find((r) => r.key === key) ?? null;
}

/** v1 activity due_date / due_time, UTC (the performBooking rule). */
export function utcDue(startIso: string): { due_date: string; due_time: string } | null {
  const ms = Date.parse(startIso);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return { due_date: iso.slice(0, 10), due_time: iso.slice(11, 16) };
}

/** The pipelines a route matches open deals in: its own, then its Cold Calling
 *  pipeline (72 / 75), where a phone-booked deal already sits (2026-11-05:
 *  before this, a deal moved to 72 "Demo Booked" matched nothing). */
export function routePipelines(route: BookingRoute): number[] {
  return [route.pipeline_id, ...(route.extra_pipeline_ids ?? [])];
}

/** The open deal a person match lands on: the route's pipelines only, the
 *  latest update_time first (id breaks a tie, newest wins). */
export function pickDeal(deals: OpenDeal[], pipelineIds: number | readonly number[]): { deal: OpenDeal | null; count: number } {
  const ids: readonly number[] = typeof pipelineIds === "number" ? [pipelineIds] : pipelineIds;
  const inPipeline = deals.filter((d) => d.pipeline_id !== null && ids.includes(d.pipeline_id));
  const sorted = [...inPipeline].sort((a, b) => {
    const t = (b.update_time ?? "").localeCompare(a.update_time ?? "");
    return t !== 0 ? t : b.id - a.id;
  });
  return { deal: sorted[0] ?? null, count: inPipeline.length };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A usable IANA zone for the lead-time label, else UTC (a bad zone makes
 *  Intl throw a RangeError, which must not cost the booking). */
function safeZone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/** `Thu Nov 5, 9:00 AM (America/Vancouver)`: the demo in the lead's own
 *  zone, from Intl parts (no U+202F). */
export function leadTimeLabel(startIso: string, tz: string | null | undefined): string {
  const ms = Date.parse(startIso);
  if (!Number.isFinite(ms)) return "";
  const zone = safeZone(tz);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.weekday} ${p.month} ${p.day}, ${p.hour}:${p.minute} ${(p.dayPeriod ?? "").toUpperCase()} (${zone})`;
}

/** The VIP DEMO note (mockup E), HTML-escaped (FLOW-U-017). Parts with no
 *  value are left out rather than printed empty. */
export function activityNote(row: BookingEventRow): string {
  const who = [row.invitee_name?.trim(), row.invitee_email ? `<${row.invitee_email}>` : ""]
    .filter((s) => s).join(" ");
  const via = row.event_name ? `Booked via Calendly ("${row.event_name}")` : "Booked via Calendly";
  const line1 = `${via}${who ? ` by ${who}` : ""}.`;
  const lead = leadTimeLabel(row.start_time, row.invitee_timezone);
  const line2 = [lead ? `Lead time: ${lead}.` : "", row.join_url ? `Join: ${row.join_url}` : ""]
    .filter((s) => s).join(" ");
  const line3 = [
    row.reschedule_url ? `Reschedule: ${row.reschedule_url}` : "",
    row.host_email ? `Calendly host: ${row.host_email}` : "",
  ].filter((s) => s).join(" · ");
  const lines = [line1, line2, line3, `Outbound Deck booking event #${row.id}`].filter((s) => s);
  return `<p>${lines.map(escapeHtml).join("<br>")}</p>`;
}

// ── The drain ────────────────────────────────────────────────────────────

/** When this isolate last pruned (epoch ms). */
let lastPruneMs = 0;

/** Deletes rows received more than BOOKING_EVENTS_RETENTION_DAYS ago.
 *  Returns how many went (FLOW-U-035). */
export async function pruneBookingEvents(env: Env, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - BOOKING_EVENTS_RETENTION_DAYS * 86_400_000).toISOString();
  const res = await env.DB.prepare(`DELETE FROM ${T} WHERE received_at < ?`).bind(cutoff).run();
  return res.meta.changes ?? 0;
}

/** The minute-cron entry point (own waitUntil in index.ts). NEVER THROWS.
 *
 *  Fails closed and burns nothing without a Pipedrive token, the same as
 *  runPipedriveDrain: a deploy that forgot the secret must leave bookings
 *  pending, not ladder them to failed. */
export async function runBookingDrain(env: Env, now: Date = new Date()): Promise<BookingDrainResult> {
  const result: BookingDrainResult = {
    claimed: 0, done: 0, no_deal: 0, ignored: 0, failed: 0, retried: 0, skipped: false,
  };
  try {
    if (now.getTime() - lastPruneMs >= BOOKING_PRUNE_INTERVAL_MINUTES * 60000) {
      lastPruneMs = now.getTime();
      const pruned = await pruneBookingEvents(env, now);
      if (pruned > 0) console.log(`${TAG}_pruned ${pruned}`);
    }
    if (!env.PIPEDRIVE_API_TOKEN?.trim()) {
      result.skipped = true;
      const waiting = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${T} WHERE status = 'pending'`,
      ).first<{ n: number }>();
      if ((waiting?.n ?? 0) > 0) console.warn(`${TAG}_unconfigured -- ${waiting?.n} booking(s) held, no Pipedrive token`);
      return result;
    }
    // Calendly + Pipedrive both abort at BOOKING_FETCH_TIMEOUT_MS here.
    const scoped = withPipedriveTimeout(env, BOOKING_FETCH_TIMEOUT_MS);
    const iso = now.toISOString();
    const due = await env.DB.prepare(
      `SELECT id FROM ${T} WHERE status = 'pending' AND next_attempt_at <= ? ` +
        `ORDER BY next_attempt_at, id LIMIT ${CLAIM_LIMIT}`,
    ).bind(iso).all<{ id: number }>();
    const t0 = Date.now();
    const at = (): Date => new Date(now.getTime() + (Date.now() - t0));

    // Sequential (deals.ts): a burst of concurrent calls is how a tick hits
    // the subrequest cap. Each row is claimed only when its turn comes, so
    // its 1-minute lease starts when its work does.
    for (const { id } of due.results ?? []) {
      const w = await claim(scoped, id, now, at);
      if (w === null) continue;
      result.claimed += 1;
      try {
        const outcome = w.row.kind === "canceled" ? await processCanceled(w) : await processCreated(w);
        result[outcome] += 1;
      } catch (err) {
        if (err instanceof LeaseLost) {
          console.warn(`${TAG}: lease lost on booking ${id}; another tick owns it`);
          continue;
        }
        const outcome = await recordFailure(w, { detail: `error: ${String(err).slice(0, 160)}`, retryable: true });
        result[outcome] += 1;
      }
    }
  } catch (err) {
    console.warn(`${TAG}: drain failed -- ${safeError(env, String(err)).slice(0, 200)}`);
  }
  return result;
}

type Outcome = "done" | "no_deal" | "ignored" | "failed" | "retried";

/** One claimed row and what this attempt has learned so far. */
interface Work {
  /** Pipedrive-timeout-scoped env. */
  env: Env;
  row: BookingEventRow;
  /** The injected tick time: the ladder is computed from it. */
  now: Date;
  /** now + real time elapsed this tick: leases are computed from it. */
  at: () => Date;
  /** The next_attempt_at we wrote; every write is guarded on it. */
  lease: string;
  leasedAt: number;
  warnings: string[];
  /** GET /deals/:id, at most once per attempt. */
  deal?: DealState;
  /** The event type's minutes, if this attempt looked it up. */
  etMinutes?: number | null;
}

/** The guarded claim (deals.ts), then a fresh read of the row: a tick that
 *  won the claim works from the current step columns, not a stale SELECT. */
async function claim(env: Env, id: number, now: Date, at: () => Date): Promise<Work | null> {
  const lease = isoPlusMinutes(at(), CLAIM_LEASE_MINUTES);
  const res = await env.DB.prepare(
    `UPDATE ${T} SET next_attempt_at = ? WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?`,
  ).bind(lease, id, now.toISOString()).run();
  if (res.meta.changes !== 1) return null;
  const row = await env.DB.prepare(`SELECT * FROM ${T} WHERE id = ?`).bind(id).first<BookingEventRow>();
  if (row === null) return null;
  return { env, row, now, at, lease, leasedAt: Date.now(), warnings: parseWarnings(row.warnings) };
}

/** Pushes the lease out again and proves the row is still ours. `force`
 *  before every write; reads renew only once the lease is 20 s old. */
async function renew(w: Work, force = false): Promise<void> {
  if (!force && Date.now() - w.leasedAt < 20_000) return;
  let next = isoPlusMinutes(w.at(), CLAIM_LEASE_MINUTES);
  if (next <= w.lease) next = new Date(Date.parse(w.lease) + 1).toISOString();
  const res = await w.env.DB.prepare(
    `UPDATE ${T} SET next_attempt_at = ? WHERE id = ? AND status = 'pending' AND next_attempt_at = ?`,
  ).bind(next, w.row.id, w.lease).run();
  if (res.meta.changes !== 1) throw new LeaseLost(String(w.row.id));
  w.lease = next;
  w.leasedAt = Date.now();
}

/** Writes step columns (and the warnings) at once, on our lease only. The
 *  in-memory row is updated too, so later steps see what was saved. */
async function save(w: Work, fields: Record<string, string | number | null>): Promise<void> {
  const all: Record<string, string | number | null> = {
    ...fields,
    warnings: w.warnings.length ? JSON.stringify(w.warnings) : null,
  };
  const keys = Object.keys(all);
  const res = await w.env.DB.prepare(
    `UPDATE ${T} SET ${keys.map((k) => `${k} = ?`).join(", ")} ` +
      "WHERE id = ? AND status = 'pending' AND next_attempt_at = ?",
  ).bind(...keys.map((k) => all[k]), w.row.id, w.lease).run();
  if (res.meta.changes !== 1) throw new LeaseLost(String(w.row.id));
  Object.assign(w.row, all);
}

/** A terminal status. processed_at keeps the FIRST time (an admin re-arm
 *  and a second finish do not move it). */
async function settle(
  w: Work,
  status: "done" | "no_deal" | "ignored",
  extra: Record<string, string | number | null> = {},
): Promise<Outcome> {
  const all: Record<string, string | number | null> = {
    ...extra,
    status,
    last_error: null,
    warnings: w.warnings.length ? JSON.stringify(w.warnings) : null,
  };
  const keys = Object.keys(all);
  const res = await w.env.DB.prepare(
    `UPDATE ${T} SET ${keys.map((k) => `${k} = ?`).join(", ")}, processed_at = COALESCE(processed_at, ?) ` +
      "WHERE id = ? AND status = 'pending' AND next_attempt_at = ?",
  ).bind(...keys.map((k) => all[k]), w.now.toISOString(), w.row.id, w.lease).run();
  if (res.meta.changes !== 1) throw new LeaseLost(String(w.row.id));
  console.log(`${TAG} ${JSON.stringify({ id: w.row.id, status, deal: w.row.deal_id ?? null, warnings: w.warnings })}`);
  return status;
}

/** The ladder. A non-retryable error, or the BOOKING_MAX_ATTEMPTS-th
 *  failure, is `failed`; otherwise pending again at now + the rung.
 *  Never throws: a D1 error here is logged and the lease simply lapses, so
 *  the row is retried a minute later at no attempt cost. */
async function recordFailure(w: Work, err: StepError): Promise<Outcome> {
  const attempts = w.row.attempts + 1;
  const dead = !err.retryable || attempts >= BOOKING_MAX_ATTEMPTS;
  const next = dead ? w.lease : isoPlusMinutes(w.now, FETCH_BACKOFF_MINUTES[attempts - 1]);
  const detail = safeError(w.env, err.detail);
  try {
    const res = await w.env.DB.prepare(
      `UPDATE ${T} SET attempts = ?, next_attempt_at = ?, last_error = ?, status = ?, warnings = ?, ` +
        "processed_at = CASE WHEN ? = 'failed' THEN COALESCE(processed_at, ?) ELSE processed_at END " +
        "WHERE id = ? AND status = 'pending' AND next_attempt_at = ?",
    ).bind(
      attempts, next, detail, dead ? "failed" : "pending",
      w.warnings.length ? JSON.stringify(w.warnings) : null,
      dead ? "failed" : "pending", w.now.toISOString(), w.row.id, w.lease,
    ).run();
    if (res.meta.changes !== 1) {
      console.warn(`${TAG}: booking ${w.row.id} failure not recorded (lease lost) -- ${detail}`);
    }
  } catch (e) {
    console.warn(`${TAG}: booking ${w.row.id} failure not recorded -- ${safeError(w.env, String(e)).slice(0, 120)}`);
  }
  console.warn(
    `${TAG}: booking ${w.row.id} attempt ${attempts} failed -- ${detail}` +
      (dead ? " -- giving up" : ` -- retrying at ${next}`),
  );
  return dead ? "failed" : "retried";
}

const isErr = (v: unknown): v is StepError =>
  typeof v === "object" && v !== null && "retryable" in v && "detail" in v;

/** A PipedriveErr / Calendly failure as a StepError. */
const pdErr = (r: { detail: string; retryable: boolean }): StepError => ({ detail: r.detail, retryable: r.retryable });

// ── invitee.created ──────────────────────────────────────────────────────

/** The agent's book-demo row for this meeting (spec §8.2), if any. */
interface AgentBooking { deal_id: number; pipedrive_activity_id: number | null }

/** The AE as resolved this attempt. */
interface Ae { card: CardAe; user_id: number | null }

async function processCreated(w: Work): Promise<Outcome> {
  const route = await stepRoute(w);
  if (route === "ignored") return "ignored";
  if (isErr(route)) return recordFailure(w, route);

  const agent = await w.env.DB.prepare(
    "SELECT deal_id, pipedrive_activity_id FROM sdr_calendly_bookings WHERE event_uri = ?",
  ).bind(w.row.event_uri).first<AgentBooking>();

  const matched = await stepMatch(w, route, agent);
  if (isErr(matched)) return recordFailure(w, matched);
  const dealId = matched;

  const ae = await resolveAe(w);

  if (dealId !== null) {
    const d = await stepDeal(w, route, dealId, ae);
    if (d) return recordFailure(w, d);
    const a = await stepActivity(w, dealId, ae, w.row.match_method === "booking_row" ? agent : null);
    if (a) return recordFailure(w, a);
    const q = await stepCloseSeq(w, dealId);
    if (q) return recordFailure(w, q);
  }
  const c = await stepCard(w, route, dealId, ae);
  if (c) return recordFailure(w, c);
  return settle(w, dealId !== null ? "done" : "no_deal");
}

/** Calendly statuses worth another try; anything else is a real answer. */
const calendlyRetryable = (status: number): boolean => status === 0 || status === 429 || status >= 500;

/** Step 1. A stored route_key is final. Otherwise GET the event type: a
 *  team slug outside CALENDLY_BOOKING_ROUTES settles `ignored` with the
 *  payload dropped and nothing posted (FLOW-U-002, R7). */
async function stepRoute(w: Work): Promise<BookingRoute | "ignored" | StepError> {
  const stored = routeByKey(w.row.route_key);
  if (stored) return stored;
  const token = w.env.CALENDLY_PAT?.trim();
  if (!token) return { detail: "calendly_not_configured", retryable: true };
  await renew(w);
  const et = await eventTypeByUri(w.env, token, w.row.event_type_uri);
  if (!et.ok) return { detail: et.detail, retryable: calendlyRetryable(et.status) };
  w.etMinutes = et.data.duration;
  const slug = et.data.team_slug;
  const route = slug !== null && Object.prototype.hasOwnProperty.call(CALENDLY_BOOKING_ROUTES, slug)
    ? CALENDLY_BOOKING_ROUTES[slug]
    : null;
  if (route === null) {
    await settle(w, "ignored", { team_slug: slug, route_key: null, payload_json: null });
    return "ignored";
  }
  await save(w, { team_slug: slug, route_key: route.key });
  return route;
}

/** Company domains to try, in order: the Website answer's host, then the
 *  invitee email's domain. Junk answers ("n/a", "Not provided (…)") have
 *  no host; freemail domains are never searched (FLOW-U-009). */
export function companyDomains(website: string | null, email: string): string[] {
  const out: string[] = [];
  const host = websiteHost(website);
  if (host && websiteFromEmail(`x@${host}`) !== null) out.push(host);
  const fromEmail = websiteFromEmail(email)?.replace(/^https:\/\//, "") ?? null;
  const emailHost = fromEmail ? websiteHost(fromEmail) : null;
  if (emailHost && !out.includes(emailHost)) out.push(emailHost);
  return out.filter((d) => !INTERNAL_DOMAIN.test(d));
}

/** Step 2. Returns the deal id, null for no deal, or an error. Persisted
 *  before any write; a stored decision (deal or 'none') is never re-made. */
async function stepMatch(w: Work, route: BookingRoute, agent: AgentBooking | null): Promise<number | null | StepError> {
  const row = w.row;
  if (row.match_method === "none") return null;
  if (row.match_method && row.deal_id !== null) return row.deal_id;

  let dealId: number | null = null;
  let method = "none";
  let candidates: number[] = [];

  if (agent) {
    // The agent's deal, but only while it is open (spec §14).
    await renew(w);
    const st = await getDealState(w.env, agent.deal_id);
    if (st.ok && st.data.status === "open") {
      w.deal = st.data;
      dealId = agent.deal_id;
      method = "booking_row";
    } else if (!st.ok && !/^pipedrive_(deal_missing|404|410)\b/.test(st.detail)) {
      return pdErr(st);
    }
  }

  if (dealId === null && row.kind === "created" && row.old_invitee_uri) {
    // The created half of a reschedule (spec §8.4): the old booking's deal,
    // while it is open, with no person search (FLOW-U-032). An old booking
    // with no deal, or one never seen (pre-deploy), falls through to email.
    const old = await w.env.DB.prepare(
      `SELECT deal_id FROM ${T} WHERE kind = 'created' AND invitee_uri = ? AND id <> ? ` +
        "AND deal_id IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).bind(row.old_invitee_uri, row.id).first<{ deal_id: number }>();
    if (old) {
      await renew(w);
      const st = await getDealState(w.env, old.deal_id);
      if (st.ok && st.data.status === "open") {
        w.deal = st.data;
        dealId = old.deal_id;
        method = "reschedule";
      } else if (!st.ok && !/^pipedrive_(deal_missing|404|410)\b/.test(st.detail)) {
        return pdErr(st);
      }
    }
  }

  if (dealId === null) {
    await renew(w);
    // Every person with this email: duplicates are common, and the deal often
    // hangs off the newer one (2026-11-05).
    const persons = await findPersonIdsByEmail(w.env, row.invitee_email);
    if (!persons.ok) return pdErr(persons);
    const all = new Map<number, OpenDeal>();
    for (const pid of persons.data) {
      await renew(w);
      const deals = await findOpenDealsForPerson(w.env, pid);
      if (!deals.ok) return pdErr(deals);
      for (const d of deals.data) all.set(d.id, d);
    }
    const pick = pickDeal([...all.values()], routePipelines(route));
    if (pick.deal) {
      dealId = pick.deal.id;
      method = "email";
      if (pick.count >= 2) warn(w.warnings, "multiple_open_deals");
    }
  }

  if (dealId === null) {
    const found = await fallbackMatch(w, route);
    if (isErr(found)) return found;
    dealId = found.dealId;
    method = found.method;
    candidates = found.candidates;
  }

  await save(w, {
    source: agent ? "agent" : "self",
    deal_id: dealId,
    match_method: method,
    candidate_deal_ids: candidates.length ? JSON.stringify(candidates) : null,
  });
  return dealId;
}

/** A candidate deal: its update_time and the domain emails of its persons
 *  (the reply tie-break reads sdr_reply_deadlines by those). */
export interface Candidate { id: number; update_time: string | null; emails: string[] }

/** Never searched as a company: our own domains (a host booking for a lead,
 *  an internal test) would tie-break onto an arbitrary deal. */
const INTERNAL_DOMAIN = /(^|\.)(westpeak\.example|pelicaniq\.example)$/;

/** The 2+ candidates a domain/website/phone found -> one deal (2026-11-05):
 *  the deal whose person replied most recently, else the most recently
 *  updated, else the highest id. Pure; `replies` is email -> ISO time. */
export function tieBreak(cands: Candidate[], replies: Map<string, string>): { id: number; how: "reply" | "recent" } {
  const last = (c: Candidate): string =>
    c.emails.reduce((m, e) => { const r = replies.get(e.toLowerCase()) ?? ""; return r > m ? r : m; }, "");
  const best = cands.reduce((m, c) => (last(c) > m ? last(c) : m), "");
  const pool = best ? cands.filter((c) => last(c) === best) : cands;
  const sorted = [...pool].sort((a, b) => {
    const t = (b.update_time ?? "").localeCompare(a.update_time ?? "");
    return t !== 0 ? t : b.id - a.id;
  });
  return { id: sorted[0].id, how: best && pool.length === 1 ? "reply" : "recent" };
}

/** Latest reply per email, from the reply-SLA ledger. */
async function lastReplies(w: Work, cands: Candidate[]): Promise<Map<string, string>> {
  const emails = [...new Set(cands.flatMap((c) => c.emails.map((e) => e.toLowerCase())))].slice(0, 50);
  const out = new Map<string, string>();
  if (emails.length === 0) return out;
  const rows = await w.env.DB.prepare(
    `SELECT lower(lead_email) AS e, MAX(received_at) AS r FROM sdr_reply_deadlines ` +
      `WHERE lower(lead_email) IN (${emails.map(() => "?").join(", ")}) GROUP BY lower(lead_email)`,
  ).bind(...emails).all<{ e: string; r: string }>();
  for (const x of rows.results ?? []) out.set(x.e, x.r);
  return out;
}

interface Found { dealId: number | null; method: string; candidates: number[] }

/** Candidates -> a deal. 1 wins; 2+ tie-break when `tiebreak`, else they
 *  do not count (name/company must be unambiguous). */
async function decide(w: Work, cands: Candidate[], method: string, tiebreak: boolean): Promise<Found | null> {
  if (cands.length === 0) return null;
  const ids = cands.map((c) => c.id).sort((a, b) => a - b);
  if (cands.length === 1) return { dealId: cands[0].id, method, candidates: [] };
  if (!tiebreak) {
    warn(w.warnings, `ambiguous_${method}`);
    return { dealId: null, method: "none", candidates: ids };
  }
  const pick = tieBreak(cands, await lastReplies(w, cands));
  warn(w.warnings, `tiebreak_${pick.how}`);
  return { dealId: pick.id, method: method === "domain" ? "domain_tiebreak" : method, candidates: ids };
}

/** After email (2026-11-05, the SDR manager's "use all available info"):
 *  email domain -> website (org Website field) -> phone -> invitee name ->
 *  company name. Freemail and our own domains are never searched. Each
 *  stage must land on OPEN deals in the route's pipelines; the first that
 *  does decides. Only zero candidates everywhere is no_deal. */
async function fallbackMatch(w: Work, route: BookingRoute): Promise<Found | StepError> {
  const row = w.row;
  const pipes = routePipelines(route);
  const domains = companyDomains(row.website, row.invitee_email);
  let ambiguous: number[] = [];
  const settleOn = (f: Found | null): Found | null => {
    if (f && f.dealId === null) { if (!ambiguous.length) ambiguous = f.candidates; return null; }
    return f;
  };

  for (const domain of domains) {
    await renew(w);
    const persons = await findPersonsByEmailDomain(w.env, domain);
    if (!persons.ok) return pdErr(persons);
    const c = await candidatesOfPersons(w, persons.data.map((p) => ({ id: p.id, emails: p.emails ?? [p.email] })), pipes);
    if (isErr(c)) return c;
    const f = settleOn(await decide(w, c, "domain", true));
    if (f) return f;
  }

  for (const domain of domains) {
    await renew(w);
    const orgs = await searchOrganizations(w.env, domain, "custom_fields");
    if (!orgs.ok) return pdErr(orgs);
    const hits = orgs.data.filter((o) => o.custom_fields.some((v) => websiteHost(v) === domain));
    const c = await candidatesOfOrgs(w, hits.map((o) => o.id), pipes);
    if (isErr(c)) return c;
    const f = settleOn(await decide(w, c, "website", true));
    if (f) return f;
  }

  if (phoneDigits(row.phone).length >= 7) {
    await renew(w);
    const ids = await findPersonsByPhone(w.env, row.phone ?? "");
    if (!ids.ok) return pdErr(ids);
    const c = await candidatesOfPersons(w, ids.data.slice(0, 5).map((id) => ({ id, emails: [] })), pipes);
    if (isErr(c)) return c;
    const f = settleOn(await decide(w, c, "phone", true));
    if (f) return f;
  }

  const name = fullName(row.invitee_name);
  if (name) {
    await renew(w);
    const ids = await findPersonsByName(w.env, name);
    if (!ids.ok) return pdErr(ids);
    if (ids.data.length === 1) {
      const c = await candidatesOfPersons(w, [{ id: ids.data[0], emails: [] }], pipes);
      if (isErr(c)) return c;
      const f = settleOn(await decide(w, c, "name", false));
      if (f) return f;
    }
  }

  for (const domain of domains) {
    const label = companyLabel(domain);
    if (!label) continue;
    await renew(w);
    const orgs = await searchOrganizations(w.env, label.replace(/-/g, " "), "name");
    if (!orgs.ok) return pdErr(orgs);
    const hits = orgs.data.filter((o) => sameCompany(o.name, label));
    if (hits.length !== 1) continue;
    const c = await candidatesOfOrgs(w, [hits[0].id], pipes);
    if (isErr(c)) return c;
    const f = settleOn(await decide(w, c, "company", false));
    if (f) return f;
  }

  return { dealId: null, method: "none", candidates: ambiguous };
}

/** "First Last" (2+ words, letters), never a pair ("A and B", "A/B") or a
 *  company-ish label; else null (a lone first name matches too many). */
export function fullName(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!s || /[/&@,()]|\band\b/i.test(s)) return null;
  const words = s.split(" ");
  if (words.length < 2 || words.length > 4) return null;
  return words.every((x) => /^[\p{L}][\p{L}.'-]*$/u.test(x)) ? s : null;
}

/** The domain's company label (`ekifitid.example` -> `skalegen`), 4+ chars. */
export function companyLabel(domain: string): string | null {
  const label = domain.toLowerCase().split(".")[0] ?? "";
  return label.replace(/[^a-z0-9]/g, "").length >= 4 ? label : null;
}

const alnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const LEGAL_SUFFIX = /(inc|llc|ltd|limited|corp|co|gmbh|srl|pty)$/;

/** Org name == the domain label, ignoring case, spaces, punctuation and one
 *  trailing legal suffix ("Harbor Bakery Co." == harborbakery). */
export function sameCompany(orgName: string, label: string): boolean {
  const n = alnum(orgName), l = alnum(label);
  if (!n || !l) return false;
  return n === l || n.replace(LEGAL_SUFFIX, "") === l;
}

/** Open deals in `pipes` across persons, merged per deal. */
async function candidatesOfPersons(
  w: Work, persons: { id: number; emails: string[] }[], pipes: readonly number[],
): Promise<Candidate[] | StepError> {
  const byId = new Map<number, Candidate>();
  for (const p of persons) {
    await renew(w);
    const deals = await findOpenDealsForPerson(w.env, p.id);
    if (!deals.ok) return pdErr(deals);
    addCandidates(byId, deals.data, pipes, p.emails);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Open deals in `pipes` across organizations. */
async function candidatesOfOrgs(w: Work, orgIds: number[], pipes: readonly number[]): Promise<Candidate[] | StepError> {
  const byId = new Map<number, Candidate>();
  for (const id of orgIds.slice(0, 5)) {
    await renew(w);
    const deals = await findOpenDealsForOrg(w.env, id);
    if (!deals.ok) return pdErr(deals);
    addCandidates(byId, deals.data, pipes, []);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function addCandidates(byId: Map<number, Candidate>, deals: OpenDeal[], pipes: readonly number[], emails: string[]): void {
  for (const d of deals) {
    if (d.pipeline_id === null || !pipes.includes(d.pipeline_id)) continue;
    const c = byId.get(d.id) ?? { id: d.id, update_time: d.update_time, emails: [] };
    for (const e of emails) if (!c.emails.includes(e)) c.emails.push(e);
    byId.set(d.id, c);
  }
}

/** Step 3. Calendly host -> alias -> ACTIVE roster row (spec §5.3). D1
 *  only, re-read every attempt so a roster/alias INSERT takes effect on the
 *  next try. Unknown (or inactive, or no host): owner untouched, the VIP
 *  DEMO goes to HUMAN_SDR_USER_ID, warning ae_unknown (A6). */
async function resolveAe(w: Work): Promise<Ae> {
  const host = w.row.host_email?.trim().toLowerCase() || null;
  const hit = host === null ? null : await w.env.DB.prepare(AE_LOOKUP_SQL).bind(host)
    .first<{ email: string; pipedrive_user_id: number; slack_user_id: string | null }>();
  if (hit === null) warn(w.warnings, "ae_unknown");
  else w.warnings = w.warnings.filter((x) => x !== "ae_unknown");
  await save(w, {
    ae_email: hit?.email ?? null,
    ae_pipedrive_user_id: hit?.pipedrive_user_id ?? null,
    ae_slack_user_id: hit?.slack_user_id ?? null,
  });
  return {
    card: { host_email: host, roster: hit ? { email: hit.email, slack_user_id: hit.slack_user_id } : null },
    user_id: hit?.pipedrive_user_id ?? null,
  };
}

/** GET /deals/:id, once per attempt (GAP-6: never trust a stale stage). */
async function dealState(w: Work, dealId: number): Promise<DealState | StepError> {
  if (w.deal && w.deal.id === dealId) return w.deal;
  await renew(w);
  const st = await getDealState(w.env, dealId);
  if (!st.ok) return pdErr(st);
  w.deal = st.data;
  return st.data;
}

/** Step 4. ONE PUT carrying only what changes: stage_id when the deal sits
 *  in the route's pre_stage_ids (forward-only, Gate A Q2), user_id when the
 *  owner is not already the AE. Neither -> no PUT (FLOW-U-012). */
async function stepDeal(w: Work, route: BookingRoute, dealId: number, ae: Ae): Promise<StepError | null> {
  if (w.row.stage_result && w.row.owner_result) return null;
  const d = await dealState(w, dealId);
  if (isErr(d)) return d;
  // Matching only picks open deals; a deal closed since (a retry later)
  // must not be reopened by a stage move or handed to the AE.
  if (d.status !== "open") return { detail: `deal_not_open: ${dealId} is ${d.status}`, retryable: false };

  const patch: { stage_id?: number; user_id?: number } = {};
  let stage: string;
  if (d.pipeline_id === route.pipeline_id && d.stage_id !== null && route.pre_stage_ids.includes(d.stage_id)) {
    patch.stage_id = route.booked_stage_id;
    stage = "moved";
  } else {
    stage = d.stage_id === route.booked_stage_id ? "already" : "skipped_later_stage";
  }
  let owner: string;
  if (ae.user_id === null) owner = "skipped_unknown_ae";
  else if (d.owner_id === ae.user_id) owner = "already";
  else {
    patch.user_id = ae.user_id;
    owner = "set";
  }

  if (Object.keys(patch).length > 0) {
    await renew(w, true);
    const r = await updateDeal(w.env, dealId, patch);
    if (!r.ok) return pdErr(r);
  }
  await save(w, { stage_result: stage, owner_result: owner });
  return null;
}

const isGone = (detail: string): boolean => /^pipedrive_(404|410)\b/.test(detail);
const AGENT_MEETING_PREFIX = "Demo booked (Calendly)";

/** The VIP DEMO length (GAP-PROC-4): end - start, else the event type's
 *  minutes (looked up only when needed, cached), else 30 min. */
async function demoDuration(w: Work): Promise<string> {
  const row = w.row;
  const span = row.end_time ? Date.parse(row.end_time) - Date.parse(row.start_time) : NaN;
  if (!(span > 0) && w.etMinutes === undefined) {
    const token = w.env.CALENDLY_PAT?.trim();
    if (token) {
      await renew(w);
      const et = await eventTypeByUri(w.env, token, row.event_type_uri);
      w.etMinutes = et.ok ? et.data.duration : null;
    }
  }
  return meetingDuration(row.start_time, row.end_time, w.etMinutes ?? null);
}

/** Window for reusing an open VIP DEMO already on the deal (same demo day). */
export const VIP_DEMO_REUSE_MINUTES = 12 * 60;

/** Step 5. Upgrade the agent's meeting in place (FLOW-U-018), else reuse an
 *  open vip_demo (GAP-PROC-3) or the agent's "Demo booked (Calendly)"
 *  meeting (GAP-5) due within ±5 min, else POST one. A 404 on an upgrade
 *  falls through to the next option (FLOW-U-020). */
async function stepActivity(w: Work, dealId: number, ae: Ae, agent: AgentBooking | null): Promise<StepError | null> {
  if (w.row.activity_result) return null;
  const due = utcDue(w.row.start_time);
  if (due === null) return { detail: `start_time_invalid: ${w.row.start_time}`, retryable: false };
  const fields = {
    type: VIP_DEMO_ACTIVITY_TYPE,
    subject: VIP_DEMO_SUBJECT,
    user_id: ae.user_id ?? HUMAN_SDR_USER_ID,
    due_date: due.due_date,
    due_time: due.due_time,
    duration: await demoDuration(w),
  };
  const done = async (id: number, result: string): Promise<null> => {
    await save(w, { activity_id: id, activity_result: result });
    return null;
  };

  let skip: number | null = null;
  if (agent?.pipedrive_activity_id) {
    await renew(w, true);
    const r = await updateActivity(w.env, agent.pipedrive_activity_id, fields);
    if (r.ok) return done(agent.pipedrive_activity_id, "upgraded");
    if (!isGone(r.detail)) return pdErr(r);
    skip = agent.pipedrive_activity_id;
    warn(w.warnings, "agent_activity_missing");
  }

  await renew(w);
  const list = await listDealActivities(w.env, dealId);
  if (!list.ok) return pdErr(list);
  const open = list.data.activities.filter((a) => !a.done && a.id !== skip && dueNear(a, w.row.start_time));
  // 2026-11-12 (802090): an AE/SDR who books by hand often types the VIP
  // DEMO at a slightly different time or with no time at all, so the +-5 min
  // match missed it and a second VIP DEMO was created. A deal never has two
  // demos the same day: any open VIP DEMO within +-12 h (or dated that day
  // with no time) is the same demo.
  const vipSameDay = list.data.activities.filter((a) =>
    !a.done && a.id !== skip && a.type === VIP_DEMO_ACTIVITY_TYPE &&
    (dueNear(a, w.row.start_time, VIP_DEMO_REUSE_MINUTES) || (!a.due_time && a.due_date === due.due_date)));
  const reuse = [
    ...vipSameDay.map((a) => ({ id: a.id, note: true })),
    ...open.filter((a) => a.type === "meeting" && (a.subject ?? "").startsWith(AGENT_MEETING_PREFIX))
      .map((a) => ({ id: a.id, note: false })),
  ];
  for (const c of reuse) {
    await renew(w, true);
    const r = await updateActivity(w.env, c.id, c.note ? { ...fields, note: activityNote(w.row) } : fields);
    if (r.ok) {
      if (c.note) warn(w.warnings, "vip_demo_reused");
      return done(c.id, "upgraded");
    }
    if (!isGone(r.detail)) return pdErr(r);
  }

  const d = await dealState(w, dealId);
  if (isErr(d)) return d;
  await renew(w, true);
  const created = await createActivity(w.env, {
    subject: fields.subject,
    type: fields.type,
    due_date: fields.due_date,
    due_time: fields.due_time,
    duration: fields.duration,
    user_id: fields.user_id,
    deal_id: dealId,
    person_id: d.person_id,
    note: activityNote(w.row),
  });
  if (!created.ok) return pdErr(created);
  return done(created.data, "created");
}

/** Step 5b (2026-11-05). The demo is booked, so the link-flow follow-up
 *  sequence is over: every OPEN activity on the deal whose subject carries
 *  AC-SEQ is marked done (PUT done=1; never deleted). Recorded once in
 *  seq_result: `closed:N`, `none`, or `partial:N/M` (+ warning
 *  ac_seq_partial) when some PUT failed for good. A retryable error re-queues
 *  the booking; the retry closes only what is still open. Cancels never run
 *  this. */
async function stepCloseSeq(w: Work, dealId: number): Promise<StepError | null> {
  if (w.row.seq_result) return null;
  await renew(w);
  const list = await listDealActivities(w.env, dealId);
  if (!list.ok) {
    if (list.retryable) return pdErr(list);
    warn(w.warnings, "ac_seq_partial");
    await save(w, { seq_result: "partial:0/?" });
    return null;
  }
  const open = list.data.activities.filter((a) => !a.done && SEQ_TAG_RE.test(a.subject ?? ""));
  let closed = 0;
  let failed = 0;
  for (const a of open) {
    await renew(w, true);
    const r = await updateActivity(w.env, a.id, { done: true });
    if (r.ok || isGone(r.detail)) closed += 1;
    else if (r.retryable) return pdErr(r);
    else failed += 1;
  }
  if (failed > 0) warn(w.warnings, "ac_seq_partial");
  const result = open.length === 0 ? "none" : failed > 0 ? `partial:${closed}/${open.length}` : `closed:${closed}`;
  await save(w, { seq_result: result });
  return null;
}

/** The card step is finished: posted, unconfigured (never back-posted), or
 *  a dead webhook (403/404/410, GAP-CARD-403). */
export function cardSettled(row: Pick<BookingEventRow, "slack_posted_at" | "slack_result">): boolean {
  return row.slack_posted_at !== null || row.slack_result === "unconfigured" ||
    /^failed_(403|404|410)$/.test(row.slack_result ?? "");
}

function candidateIds(raw: string | null): number[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((n): n is number => Number.isSafeInteger(n)) : [];
  } catch {
    return [];
  }
}

/** Step 6. Card A to the company channel, or Card B to the no-deal channel.
 *  Only a retryable Slack outcome keeps the row pending; Pipedrive steps
 *  are already saved, so the retry posts the card and nothing else. */
async function stepCard(w: Work, route: BookingRoute, dealId: number | null, ae: Ae): Promise<StepError | null> {
  // An admin re-match of a no_deal row (bookingsadmin.ts) that now found the
  // deal: the earlier Card B went to the no-deal channel, so Card A is due.
  const rematched = dealId !== null && w.row.slack_channel === BOOKING_NODEAL_CHANNEL;
  if (cardSettled(w.row) && !rematched) return null;
  const lead = { name: w.row.invitee_name, email: w.row.invitee_email, phone: w.row.phone, website: w.row.website };
  const text = dealId !== null
    ? bookedCard({ route, deal_id: dealId, lead, ae: ae.card })
    : noDealCard({ route, lead, ae: ae.card, candidate_deal_ids: candidateIds(w.row.candidate_deal_ids) });
  return postCard(w, cardTarget(dealId !== null ? route : null), text);
}

/** Posts a card and saves where it went and how. Only a retryable Slack
 *  outcome is an error; unconfigured / dead webhooks finish the card step. */
async function postCard(w: Work, target: CardTarget, text: string): Promise<StepError | null> {
  await renew(w, true);
  const r = await sendBookingCard(w.env, target, text);
  if (r.outcome === "posted") {
    await save(w, { slack_channel: r.channel, slack_result: r.slack_result, slack_posted_at: w.now.toISOString() });
    return null;
  }
  if (r.outcome === "unconfigured") warn(w.warnings, "slack_unconfigured");
  if (r.outcome === "failed_terminal") warn(w.warnings, "slack_dead_webhook");
  await save(w, { slack_channel: r.channel, slack_result: r.slack_result });
  return r.outcome === "retry" ? { detail: r.detail, retryable: true } : null;
}

// ── invitee.canceled ──────────────────────────────────────────────────────

/** The created row of the cancelled meeting (same event_uri), if any. */
interface CreatedRow {
  status: string;
  team_slug: string | null;
  route_key: string | null;
  source: string | null;
  deal_id: number | null;
  match_method: string | null;
  activity_id: number | null;
  slack_channel: string | null;
}

/** The cancel note (spec §6.4, §8.4), HTML-escaped (CANC-U-003). Who/why
 *  as on Card C; a reschedule says who moved it. The time is the ptLabel
 *  form everywhere (test-plan GAP-9). */
export function cancelNote(
  row: Pick<BookingEventRow, "id" | "start_time" | "rescheduled" | "canceled_by" | "canceler_type" | "cancel_reason">,
): string {
  const flat = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
  const was = ptCardTime(row.start_time);
  const when = was ? ` (was ${was})` : "";
  const who = flat(row.canceled_by);
  const type = flat(row.canceler_type);
  let line1: string;
  if (row.rescheduled) {
    const by = type === "invitee" ? "the lead" : type === "host" ? "the host" : who || "Calendly";
    line1 = `Demo rescheduled by ${by}${when}.`;
  } else {
    const reason = flat(row.cancel_reason);
    line1 = `Demo cancelled by ${who || "unknown"}${type ? ` (${type})` : ""}` +
      `${reason ? ` — "${reason}"` : ""}${when}.`;
  }
  return `<p>${[line1, `Outbound Deck booking event #${row.id}`].map(escapeHtml).join("<br>")}</p>`;
}

async function processCanceled(w: Work): Promise<Outcome> {
  const created = await w.env.DB.prepare(
    "SELECT status, team_slug, route_key, source, deal_id, match_method, activity_id, slack_channel " +
      `FROM ${T} WHERE kind = 'created' AND event_uri = ?`,
  ).bind(w.row.event_uri).first<CreatedRow>();
  // The booking is still in flight: its deal, VIP DEMO and channel are not
  // decided yet, so wait rather than guess (FLOW-U-030). Costs an attempt;
  // a booking that never finishes fails the cancel after the ladder.
  if (created?.status === "pending") return recordFailure(w, { detail: "awaiting_created", retryable: true });
  // A personal calendar's cancel: as silent as its booking (test-plan GAP-8).
  if (created?.status === "ignored") {
    await settle(w, "ignored", { team_slug: created.team_slug, route_key: null, payload_json: null });
    return "ignored";
  }
  const known = routeByKey(created?.route_key);
  if (known && !w.row.route_key) await save(w, { team_slug: created?.team_slug ?? null, route_key: known.key });
  const route = await stepRoute(w);
  if (route === "ignored") return "ignored";
  if (isErr(route)) return recordFailure(w, route);

  const matched = await stepCancelMatch(w, route, created);
  if (isErr(matched)) return recordFailure(w, matched);
  const dealId = matched;

  const ae = await resolveAe(w);

  if (dealId !== null) {
    const own = created && created.deal_id === dealId ? created.activity_id : null;
    const a = await stepCloseDemo(w, dealId, own);
    if (a) return recordFailure(w, a);
    const n = await stepCancelNote(w, dealId);
    if (n) return recordFailure(w, n);
  }
  const c = await stepCancelCard(w, route, dealId, ae, created);
  if (c) return recordFailure(w, c);
  return settle(w, dealId !== null ? "done" : "no_deal");
}

/** Cancel step: the deal. A stored decision is final. A created row that
 *  matched decides it (`created_row`, or 'none' for its no-deal). With no
 *  created row (booked before deploy), or one that failed before matching,
 *  match like created; that never creates a deal (FLOW-U-031). */
async function stepCancelMatch(w: Work, route: BookingRoute, created: CreatedRow | null): Promise<number | null | StepError> {
  const row = w.row;
  if (row.match_method === "none") return null;
  if (row.match_method && row.deal_id !== null) return row.deal_id;
  if (created?.match_method) {
    const dealId = created.match_method === "none" ? null : created.deal_id;
    await save(w, {
      source: created.source,
      deal_id: dealId,
      match_method: dealId === null ? "none" : "created_row",
    });
    return dealId;
  }
  const agent = await w.env.DB.prepare(
    "SELECT deal_id, pipedrive_activity_id FROM sdr_calendly_bookings WHERE event_uri = ?",
  ).bind(row.event_uri).first<AgentBooking>();
  return stepMatch(w, route, agent);
}

/** Cancel step: mark the VIP DEMO done. The booking's own activity when it
 *  recorded one, else an open vip_demo on the deal due within ±5 min of the
 *  start (FLOW-U-031, test-plan GAP-3); nothing else is ever closed. Gone
 *  or none -> `not_found`, and nothing is created (GAP-2). */
async function stepCloseDemo(w: Work, dealId: number, own: number | null): Promise<StepError | null> {
  if (w.row.activity_result) return null;
  let id = own;
  if (id === null) {
    await renew(w);
    const list = await listDealActivities(w.env, dealId);
    if (!list.ok) return pdErr(list);
    const open = list.data.activities.filter((a) =>
      !a.done && a.type === VIP_DEMO_ACTIVITY_TYPE && dueNear(a, w.row.start_time));
    id = open[0]?.id ?? null;
  }
  if (id === null) {
    await save(w, { activity_id: null, activity_result: "not_found" });
    return null;
  }
  await renew(w, true);
  const r = await updateActivity(w.env, id, { done: true });
  if (!r.ok && !isGone(r.detail)) return pdErr(r);
  await save(w, { activity_id: id, activity_result: r.ok ? "marked_done" : "not_found" });
  return null;
}

/** Cancel step: one note on the deal; note_id makes it once-only. */
async function stepCancelNote(w: Work, dealId: number): Promise<StepError | null> {
  if (w.row.note_id !== null) return null;
  await renew(w, true);
  const r = await createNote(w.env, { deal_id: dealId, content: cancelNote(w.row) });
  if (!r.ok) return pdErr(r);
  await save(w, { note_id: r.data });
  return null;
}

/** Cancel step: Card C to the channel the booking card went to (CANC-U-004),
 *  else the route's channel with a deal, else the no-deal channel. */
async function stepCancelCard(
  w: Work,
  route: BookingRoute,
  dealId: number | null,
  ae: Ae,
  created: CreatedRow | null,
): Promise<StepError | null> {
  if (cardSettled(w.row)) return null;
  const row = w.row;
  const text = cancelledCard({
    route,
    deal_id: dealId,
    lead: { name: row.invitee_name, email: row.invitee_email },
    ae: ae.card,
    start_time: row.start_time,
    canceled_by: row.canceled_by,
    canceler_type: row.canceler_type,
    cancel_reason: row.cancel_reason,
    rescheduled: row.rescheduled === 1,
  });
  const target = cardTargetForChannel(created?.slack_channel) ?? cardTarget(dealId !== null ? route : null);
  return postCard(w, target, text);
}
