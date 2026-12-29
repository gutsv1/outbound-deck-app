// Orphan check (2026-11-05, branch pedro/sdr-orphan-check). Every 30 min,
// on the */10 AUDIT_CRON tick (the :00 and :30 slots): a lead who said yes
// and has no OPEN Pipedrive deal is an orphan, and the SDRs hear about it
// ONCE in the no-deal Slack channel (SLACK_WEBHOOK_BOOKINGS_NODEAL).
//
// Sources (last ORPHAN_WINDOW_HOURS, older than ORPHAN_MIN_AGE_MINUTES so
// Adam has had time to make the deal):
//  - Instantly: received emails marked Interested (i_status 1), per
//    workspace whose key the Worker holds (instantlyReadKey). A workspace
//    without a key is skipped and reported in the result, never guessed.
//  - sdr_booking_events: created bookings that settled no_deal.
// Check: every exact-email person + company-domain persons -> open deals
// (any pipeline). A deal ->
// not an orphan (rechecked after ORPHAN_RECHECK_HOURS). No deal -> post.
//
// 2026-11-09: an orphan now GETS a deal (createOrphanDeal: company pipeline,
// Positive Contact Made, owner Adam Stone, Deal Source 833) and the card says
// so; ORPHAN_CREATE_DEALS=off falls back to alert-only. A created row is
// terminal (status `created`), so a lead never gets a second deal from here.
// Dedupe in sdr_orphan_alerts (migration 0041): one row per
// orphan key; `posted` and `dead` rows are never posted again. Never throws.
// Log tag `sdr_orphan`.
// 2026-11-12: a lead with no open deal but a WON deal is an existing
// customer (status `customer`, terminal): no deal, no card (customerguard.ts).

import type { Env } from "./types";
import { createActivity, createDeal, createPerson, findOpenDealsForPerson, findPersonIdsByEmail, findPersonsByEmailDomain, pipedriveDealUrl, websiteFromEmail } from "./pipedrive";
import { SDR_OWNER_ID } from "./types";
import { businessDate } from "./audit";
import { getCampaignName, instantlyReadKey, INSTANTLY_WORKSPACES, listInterestedReplies } from "./instantly";
import { cardTarget, ptCardTime, sendBookingCard, slackEscape } from "./bookingcards";
import { routeByKey } from "./bookingflow";
import { findWonDealElsewhere } from "./customerguard";

const TAG = "sdr_orphan";
export const ORPHAN_WINDOW_HOURS = 48;
export const ORPHAN_MIN_AGE_MINUTES = 30;
/** Instantly pages (100 each) per workspace per tick. */
export const ORPHAN_PAGES_MAX = 3;
/** Leads looked up per tick (2 searches + up to ORPHAN_PERSONS_MAX deal reads each). */
export const ORPHAN_CHECKS_MAX = 30;
/** A lead found WITH a deal is not looked up again sooner than this. */
export const ORPHAN_RECHECK_HOURS = 2;
export const ORPHAN_PREVIEW_MAX = 200;
/** Persons whose deals one lead check reads (email dupes + domain colleagues). */
export const ORPHAN_PERSONS_MAX = 8;

export interface Orphan {
  key: string;
  kind: "reply" | "booking";
  workspace: string;
  lead_email: string;
  ref: string;
  campaign: string | null;
  received_at: string;
  preview: string;
  /** Bookings: invitee name, route and demo start. */
  name?: string | null;
  route_key?: string | null;
  start_time?: string | null;
}

export interface OrphanResult {
  ran: boolean;
  candidates: number;
  checked: number;
  posted: number;
  /** Deals created for orphans this tick. */
  created: number;
  has_deal: number;
  /** No open deal, but a WON deal: an existing customer, left to the AE. */
  customer: number;
  errors: number;
  /** Workspaces with no Instantly key on the Worker. */
  missing_keys: string[];
}

/** The :00 and :30 slots of the every-10-minutes AUDIT_CRON. */
export function orphanSlot(now: Date): boolean {
  return now.getUTCMinutes() % 30 < 10;
}

/** First line, whitespace-collapsed, at most ORPHAN_PREVIEW_MAX chars. */
export function previewOf(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > ORPHAN_PREVIEW_MAX ? `${s.slice(0, ORPHAN_PREVIEW_MAX - 1)}…` : s;
}

export function pipedriveSearchUrl(email: string): string {
  return `https://example-co.pipedrive.com/search?term=${encodeURIComponent(email)}`;
}

/** The Slack text (mrkdwn, every value escaped). */
export function orphanCard(o: Orphan, made: Created | string | null = null): string {
  const ok = made !== null && typeof made !== "string";
  const head = ok
    ? (o.kind === "reply"
      ? ":white_check_mark: *Interested reply had no deal: deal created*"
      : ":white_check_mark: *Calendly booking had no deal: deal created*")
    : o.kind === "reply"
      ? ":warning: *Interested reply, no open Pipedrive deal*"
      : ":warning: *Calendly booking still has no open Pipedrive deal*";
  const lines = [
    head,
    `Lead: ${slackEscape(o.lead_email)}`,
    `Campaign: ${slackEscape(o.campaign ?? "unknown")}`,
    `Workspace: ${slackEscape(o.workspace)}`,
    `${o.kind === "reply" ? "Received" : "Booked"}: ${ptCardTime(o.received_at) || o.received_at}`,
  ];
  if (o.preview) lines.push(`${o.kind === "reply" ? "Reply" : "Demo"}: ${slackEscape(previewOf(o.preview))}`);
  if (ok) {
    lines.push(`Deal: <${pipedriveDealUrl(made.deal_id)}|${made.deal_id}> (owner Adam Stone, Deal Source: Cold Emailing Campaign)`);
    if (made.rematch) lines.push("The booking flow will move it to Demo Booked and assign the AE.");
  } else {
    lines.push(`Pipedrive: <${pipedriveSearchUrl(o.lead_email)}|search ${slackEscape(o.lead_email)}>`);
    lines.push(typeof made === "string"
      ? `Automatic deal creation failed (${slackEscape(made)}). Please create it manually.`
      : "No deal was created automatically.");
  }
  return lines.join("\n");
}

/** Interested replies per workspace + no_deal bookings, newest per key. */
async function gather(env: Env, now: Date, res: OrphanResult): Promise<Orphan[]> {
  const since = new Date(now.getTime() - ORPHAN_WINDOW_HOURS * 3600_000).toISOString();
  const ripe = new Date(now.getTime() - ORPHAN_MIN_AGE_MINUTES * 60_000).toISOString();
  const byKey = new Map<string, Orphan>();
  const names = new Map<string, string | null>();
  for (const ws of INSTANTLY_WORKSPACES) {
    const key = instantlyReadKey(env, ws);
    if (!key) { res.missing_keys.push(ws); continue; }
    let after: string | null = null;
    for (let page = 0; page < ORPHAN_PAGES_MAX; page++) {
      const r = await listInterestedReplies(env, key, since, after);
      if (!r.ok) { res.errors += 1; console.warn(`${TAG} instantly ${JSON.stringify({ ws, error: r.error })}`); break; }
      for (const e of r.data.items) {
        if (e.received_at < since || e.received_at > ripe) continue;
        const k = `reply:${ws}:${e.lead}`;
        if (byKey.has(k)) continue; // newest first: keep the latest reply
        let campaign: string | null = e.campaign_id;
        if (e.campaign_id) {
          const ck = `${ws}:${e.campaign_id}`;
          if (!names.has(ck)) {
            const n = await getCampaignName(env, key, e.campaign_id);
            names.set(ck, n.ok ? n.data : null);
          }
          campaign = names.get(ck) ?? e.campaign_id;
        }
        byKey.set(k, { key: k, kind: "reply", workspace: ws, lead_email: e.lead, ref: e.id, campaign, received_at: e.received_at, preview: e.preview });
      }
      after = r.data.next_starting_after;
      if (!after) break;
    }
  }
  const rows = await env.DB.prepare(
    "SELECT id, invitee_email, invitee_name, event_name, route_key, start_time, received_at FROM sdr_booking_events " +
      "WHERE status = 'no_deal' AND kind = 'created' AND (received_at >= ? OR start_time > ?) AND received_at <= ? " +
      "AND NOT EXISTS (SELECT 1 FROM sdr_booking_events c WHERE c.kind = 'canceled' AND c.event_uri = sdr_booking_events.event_uri) ORDER BY id DESC LIMIT 100",
  ).bind(since, now.toISOString(), ripe).all<{ id: number; invitee_email: string; invitee_name: string | null; event_name: string | null; route_key: string | null; start_time: string; received_at: string }>();
  for (const b of rows.results ?? []) {
    const k = `booking:${b.id}`;
    const demo = ptCardTime(b.start_time);
    byKey.set(k, {
      key: k, kind: "booking", workspace: routeByKey(b.route_key)?.label ?? b.route_key ?? "unknown",
      lead_email: b.invitee_email.trim().toLowerCase(), ref: String(b.id), campaign: b.event_name,
      received_at: b.received_at, preview: demo ? `${demo} (booking #${b.id})` : `booking #${b.id}`,
      name: b.invitee_name, route_key: b.route_key, start_time: b.start_time,
    });
  }
  // Bookings first: a demo is on the calendar, and the ORPHAN_CHECKS_MAX cap
  // was being spent on replies that already had deals (2026-11-09 17:00 tick:
  // 30/30 replies, every no-deal booking starved).
  return [...byKey.values()].sort((a, b) => (a.kind === "booking" ? 0 : 1) - (b.kind === "booking" ? 0 : 1));
}

/** Does the lead have an open deal anywhere? Every person with the exact
 *  email (Pipedrive keeps duplicates -- 2026-11-05: limit=1 landed on the old
 *  record and flagged Habitat Kits, El Fayrouz and Yan Huang hours after their
 *  deals existed), then, for a company (non-freemail) domain, every person at
 *  that domain (a colleague's address carries the deal). null = lookup error. */
export async function hasOpenDeal(env: Env, email: string): Promise<boolean | null> {
  const persons = await findPersonIdsByEmail(env, email);
  if (!persons.ok) return null;
  const ids = [...persons.data];
  if (websiteFromEmail(email) !== null) {
    const dom = await findPersonsByEmailDomain(env, email.split("@")[1] ?? "");
    if (!dom.ok) return null;
    for (const p of dom.data) if (!ids.includes(p.id)) ids.push(p.id);
  }
  for (const id of ids.slice(0, ORPHAN_PERSONS_MAX)) {
    const deals = await findOpenDealsForPerson(env, id);
    if (!deals.ok) return null;
    if (deals.data.length > 0) return true;
  }
  return false;
}

// ── Deal creation (2026-11-09, Pedro: "positive replies need a deal") ──
// An orphan gets a deal instead of only a Slack alert: the company pipeline
// per Instantly workspace / booking route, Positive Contact Made, owner Adam
// Stone, Deal Source = Cold Emailing Campaign (Rue's 10-28 spec, op 1).
// A booking whose demo is still ahead is then re-armed for the drain, which
// matches the new deal and does the rest (Demo Booked, AE, VIP DEMO).

export const DEAL_SOURCE_FIELD = "0616e11dc049b092423791b9925ed2f05d3ae80d";
export const DEAL_SOURCE_COLD_EMAIL = 833;

/** Instantly workspace -> pipeline + Positive Contact Made stage. */
export const REPLY_TARGETS: Readonly<Record<string, { pipeline_id: number; stage_id: number; prefix: string }>> = {
  westpeak: { pipeline_id: 12, stage_id: 55, prefix: "" },
  pelicaniq: { pipeline_id: 59, stage_id: 371, prefix: "" },
  inlume: { pipeline_id: 37, stage_id: 183, prefix: "" },
  salescanyon: { pipeline_id: 63, stage_id: 431, prefix: "" },
  salescanyon_ws2: { pipeline_id: 63, stage_id: 431, prefix: "[WS-2] " },
};

/** "kim@example-farm.co.za" -> "Enter Root"; freemail -> the local part. */
export function companyLabel(email: string): string {
  const [local = "", domain = ""] = email.toLowerCase().split("@");
  const base = websiteFromEmail(email) !== null ? (domain.split(".")[0] ?? local) : local;
  const words = base.replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const out = words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
  return out || email;
}

export interface Created { deal_id: number; pipeline_id: number; stage_id: number; rematch: boolean }

const REARM_SQL = `UPDATE sdr_booking_events
    SET status = 'pending', attempts = 0, next_attempt_at = ?3, last_error = NULL,
        deal_id = NULL, match_method = NULL, candidate_deal_ids = NULL, warnings = NULL
  WHERE id = ?2 AND status = 'no_deal' AND kind = 'created' AND start_time > ?1`;
/** Pipedrive's person search lags a fresh person; the drain matches by it. */
export const REARM_DELAY_MINUTES = 5;

/** Person (reuse by exact email, else create) -> deal -> follow-up task
 *  (replies) or drain re-arm (future bookings). Error string on failure. */
export async function createOrphanDeal(env: Env, o: Orphan, now: Date): Promise<Created | string> {
  let target: { pipeline_id: number; stage_id: number; prefix: string } | null = null;
  let rematch = false;
  if (o.kind === "reply") {
    target = REPLY_TARGETS[o.workspace] ?? null;
  } else {
    const route = routeByKey(o.route_key);
    if (route) {
      rematch = !!o.start_time && o.start_time > now.toISOString();
      // Future demo: land before Demo Booked so the drain moves it forward
      // and assigns the AE. Past demo: straight to Demo Booked.
      const pre = route.pre_stage_ids[route.pre_stage_ids.length - 1] ?? route.booked_stage_id;
      target = { pipeline_id: route.pipeline_id, stage_id: rematch ? pre : route.booked_stage_id, prefix: "" };
    }
  }
  if (!target) return `no_pipeline_for_${o.kind}_${o.kind === "reply" ? o.workspace : o.route_key ?? "unknown"}`;
  const persons = await findPersonIdsByEmail(env, o.lead_email);
  if (!persons.ok) return `${persons.retryable ? "retry:" : ""}person_lookup: ${persons.detail}`;
  let personId = persons.data[0] ?? null;
  if (personId === null) {
    const name = o.name?.trim() || companyLabel(o.lead_email);
    const p = await createPerson(env, { name, email: o.lead_email, phone: null });
    if (!p.ok) return `${p.retryable ? "retry:" : ""}person_create: ${p.detail}`;
    personId = p.data;
  }
  const d = await createDeal(env, {
    title: `${target.prefix}${companyLabel(o.lead_email)} Deal`, user_id: SDR_OWNER_ID, person_id: personId,
    pipeline_id: target.pipeline_id, stage_id: target.stage_id,
    fields: { [DEAL_SOURCE_FIELD]: DEAL_SOURCE_COLD_EMAIL },
  });
  if (!d.ok) return `${d.retryable ? "retry:" : ""}deal_create: ${d.detail}`;
  if (o.kind === "reply") {
    const a = await createActivity(env, {
      subject: "Follow up on Instantly reply", type: "task", due_date: businessDate(now),
      user_id: SDR_OWNER_ID, deal_id: d.data, person_id: personId,
      note: slackEscape(previewOf(o.preview)),
    });
    if (!a.ok) console.warn(`${TAG} activity ${JSON.stringify({ key: o.key, deal: d.data, error: a.detail })}`);
  } else if (rematch) {
    const r = await env.DB.prepare(REARM_SQL).bind(now.toISOString(), Number(o.ref), new Date(now.getTime() + REARM_DELAY_MINUTES * 60_000).toISOString()).run();
    rematch = (r.meta.changes ?? 0) === 1;
  }
  return { deal_id: d.data, pipeline_id: target.pipeline_id, stage_id: target.stage_id, rematch };
}

interface AlertRow { key: string; status: string; checked_at: string }

async function known(env: Env, keys: string[]): Promise<Map<string, AlertRow>> {
  const out = new Map<string, AlertRow>();
  for (let i = 0; i < keys.length; i += 50) {
    const part = keys.slice(i, i + 50);
    const r = await env.DB.prepare(
      `SELECT key, status, checked_at FROM sdr_orphan_alerts WHERE key IN (${part.map(() => "?").join(", ")})`,
    ).bind(...part).all<AlertRow>();
    for (const x of r.results ?? []) out.set(x.key, x);
  }
  return out;
}

const UPSERT = `INSERT INTO sdr_orphan_alerts (key, kind, workspace, lead_email, ref, status, slack_result, first_seen_at, checked_at, posted_at)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)
  ON CONFLICT(key) DO UPDATE SET status = ?6, slack_result = ?7, checked_at = ?8, ref = ?5,
    posted_at = COALESCE(sdr_orphan_alerts.posted_at, ?9)
  WHERE sdr_orphan_alerts.status NOT IN ('posted', 'dead', 'created', 'customer')`;

async function mark(env: Env, o: Orphan, status: string, slack: string | null, now: Date): Promise<number> {
  const iso = now.toISOString();
  const r = await env.DB.prepare(UPSERT)
    .bind(o.key, o.kind, o.workspace, o.lead_email, o.ref, status, slack, iso, status === "posted" ? iso : null).run();
  return r.meta.changes ?? 0;
}

/** The tick. `force` skips the :00/:30 slot gate (tests, manual runs). */
export async function runOrphanCheck(env: Env, now: Date = new Date(), force = false): Promise<OrphanResult> {
  const res: OrphanResult = { ran: false, candidates: 0, checked: 0, posted: 0, created: 0, has_deal: 0, customer: 0, errors: 0, missing_keys: [] };
  try {
    if (!force && !orphanSlot(now)) return res;
    if (!env.PIPEDRIVE_API_TOKEN?.trim()) return res;
    res.ran = true;
    const all = await gather(env, now, res);
    res.candidates = all.length;
    const seen = await known(env, all.map((o) => o.key));
    const recheck = new Date(now.getTime() - ORPHAN_RECHECK_HOURS * 3600_000).toISOString();
    const lease = new Date(now.getTime() - 10 * 60_000).toISOString();
    for (const o of all) {
      const k = seen.get(o.key);
      if (k && (k.status === "posted" || k.status === "dead" || k.status === "created" || k.status === "customer")) continue;
      if (k && k.status === "has_deal" && k.checked_at > recheck) continue;
      if (k && k.status === "posting" && k.checked_at > lease) continue;
      if (res.checked >= ORPHAN_CHECKS_MAX) break;
      res.checked += 1;
      const found = await hasOpenDeal(env, o.lead_email);
      if (found === null) { res.errors += 1; continue; }
      if (found) {
        await mark(env, o, "has_deal", null, now);
        res.has_deal += 1;
        continue;
      }
      // 2026-11-12 (IKU Unorifur 802285, Feveg & Ovef 802272): no open deal
      // but a WON one = an existing customer replying to the AE. Never open
      // an Adam deal or post a no-deal card for them; terminal status
      // `customer`. A lookup error is retried next tick (nothing created).
      const cust = await findWonDealElsewhere(env, o.lead_email, null, now);
      if (!cust.ok) { res.errors += 1; continue; }
      if (cust.won) {
        await mark(env, o, "customer", `won:${cust.won.id}`, now);
        res.customer += 1;
        console.log(`${TAG} ${JSON.stringify({ key: o.key, status: "customer", won_deal_id: cust.won.id })}`);
        continue;
      }
      // Claim before posting: a second tick sees `posting` and leaves it.
      if ((await mark(env, o, "posting", null, now)) !== 1) continue;
      const made = env.ORPHAN_CREATE_DEALS === "off" ? null : await createOrphanDeal(env, o, now);
      if (made !== null && typeof made !== "string") {
        // Terminal from here on: a deal exists, so never create a second one,
        // whatever Slack says.
        await mark(env, o, "created", `deal:${made.deal_id}`, now);
        res.created += 1;
        console.log(`${TAG} ${JSON.stringify({ key: o.key, created: made })}`);
      } else if (typeof made === "string") {
        res.errors += 1;
        console.warn(`${TAG} create_failed ${JSON.stringify({ key: o.key, error: made })}`);
        // 429 / 5xx / timeout: no card, the next tick tries again.
        if (made.startsWith("retry:")) { await mark(env, o, "retry", made.slice(0, 200), now); continue; }
      }
      const sent = await sendBookingCard(env, cardTarget(null), orphanCard(o, made));
      if (made !== null && typeof made !== "string") continue;
      const status = sent.outcome === "posted" ? "posted" : sent.outcome === "retry" ? "retry" : "dead";
      await mark(env, o, status, sent.slack_result, now);
      if (status === "posted") res.posted += 1;
      console.log(`${TAG} ${JSON.stringify({ key: o.key, status, slack: sent.slack_result })}`);
    }
  } catch (err) {
    res.errors += 1;
    console.warn(`${TAG}: tick failed -- ${String(err).slice(0, 200)}`);
  }
  if (res.ran) console.log(`${TAG}_tick ${JSON.stringify(res)}`);
  return res;
}
