// POST /api/ingest/reply-guard -- the agents' pre-send check (2026-10-07).
//
// Directive v1 told every Adam Stone lane not to answer a time offer or a
// call request with a booking link; the fast reply path kept doing it. This
// moves the rule out of the prompt: each agent's send script posts the
// prospect's latest reply and its draft here before sending, and a draft
// carrying a booking link on a PHONE_REQUEST / AVAILABILITY reply comes back
// allow=false with the scenario to run instead. Same classifier as the audit,
// so the guard and the safety net can never disagree about an intent.
//
// Bearer-gated on OUTBOUND_DECK_INGEST_TOKEN like /api/ingest/sdr-event (the
// agents already hold it). Stateless: no D1, no Pipedrive. One log line per
// call (`sdr_reply_guard`) so blocks can be counted with wrangler tail.
//
// 2026-11-24 (Abe via Pedro): SalesCanyon OUTBOUND (pipeline 63, or an
// unknown pipeline on a salescanyon workspace; see scpolicy.ts) no longer
// books demos or calls. Unless the deal already has a demo, a plain reply
// (Shopify App Store listing or salescanyon.example, no booking link, no meeting
// time, no invite promise) is allowed for every intent with no task, and a
// draft that still books is refused with the single action `sc_self_signup`
// (no Calendly lookup, no Call to Book / availability task). Other pipelines
// and existing-demo deals keep the rules below unchanged (golden master:
// replyguard.scsignup.golden.test.ts).

import { LINK_FLOW_PIPELINES, SEQ_TAG_RE } from "./linkseq";
import { SC_SELF_SIGNUP_ACTION, SC_SHOPIFY_LISTING, SC_SIGNUP_URL, isScOutbound } from "./scpolicy";
import { cachedPipeline, rememberPipeline } from "./dealcache";
import type { Env } from "./types";
import { bearerAuthorized, recordRejection } from "./ingest";
import { classifyIntent, expectedSubject } from "./intent";
import { insideAeHours, offHoursTimes, offeredTimes, promisedInvite, weekdayDateMismatches, withLeadZone } from "./outboundrules";
import { BFY_TASK_RE } from "./reassign";
import { getActivityOwner, getActivitySubject, getDealOwner, listDealActivities } from "./pipedrive";
import { SDR_OWNER_ID } from "./types";
import { AUTOBOOK_PIPELINES, LINK_ASK_RE, tryAutoBook, type AutoBookResult } from "./autobook";
import { openSlots } from "./slots";
import { parseSchedulingUrl } from "./calendly";
import { LANG_INSTRUCTIONS, langGuardActive, languageWarnings } from "./langcheck";

/** The longest text read from either field; replies past this are cut. */
const GUARD_MAX_CHARS = 20_000;

/** Scheduling links the agents have been seen sending, plus the common
 *  alternatives, so a swap of provider does not walk around the guard. */
const BOOKING_LINK_RE =
  /\b(?:calendly\.com|cal\.com\/|meetings\.hubspot\.com|hubspot\.com\/meetings|savvycal\.com|chilipiper\.com|tidycal\.com|zcal\.co|youcanbook\.me|oncehub\.com|acuityscheduling\.com|calendar\.app\.google|calendar\.google\.com\/calendar\/appointments)/i;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

const text = (v: unknown): string | null => (typeof v === "string" ? v.slice(0, GUARD_MAX_CHARS) : null);

export async function handleReplyGuard(request: Request, env: Env): Promise<Response> {
  const route = "reply-guard";
  if (request.method !== "POST") {
    await recordRejection(env, route, "method_not_allowed", { detail: request.method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!bearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const inbound = text(b.inbound);
  const outbound = text(b.outbound);
  if (inbound === null || outbound === null) return json({ ok: false, error: "inbound_and_outbound_required" }, 400);

  const result = await evaluateDraft(env, b, inbound, outbound);
  return json(result);
}

/** POST /api/ingest/activity-guard -- before an agent updates or completes
 *  a Pipedrive activity (Rue 10-07: Adam Stone completed activities assigned
 *  to her and broke her automations). Allowed for activities owned by Adam
 *  Stone, and since 2026-10-21 (Abe via Pedro) for any activity on a deal
 *  owned by Adam Stone -- the takeover of a blocking human task after a
 *  reply. A Pipedrive failure answers allow=false: unlike a reply, not
 *  touching an activity is always safe. */
export async function handleActivityGuard(request: Request, env: Env): Promise<Response> {
  const route = "activity-guard";
  if (request.method !== "POST") {
    await recordRejection(env, route, "method_not_allowed", { detail: request.method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!bearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const raw = (typeof body === "object" && body !== null ? (body as Record<string, unknown>).activity_id : null);
  const id = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
  if (id === null) return json({ ok: false, error: "activity_id_required" }, 400);
  const owner = await getActivityOwner(env, id);
  const agent = typeof (body as Record<string, unknown>).agent === "string" ? String((body as Record<string, unknown>).agent).slice(0, 40) : null;
  if (!owner.ok) {
    console.log(`sdr_activity_guard ${JSON.stringify({ agent, activity_id: id, allow: false, error: owner.detail.slice(0, 80) })}`);
    return json({ ok: true, allow: false, owner_id: null, instruction: "Could not verify the activity owner. Do not update or complete it." });
  }
  // 2026-10-21 (Abe via Pedro, reply-speed escalation): an Adam-owned deal is
  // AI-owned. Besides Adam's own activities, the AI may complete or close an
  // activity assigned to another human when the deal itself is owned by Adam
  // Stone (the reply-guard's takeover: the lane closes the blocking task it
  // took over after sending). An activity on a deal owned by someone else is
  // still refused, and the deal-owner lookup is fail-closed like the rest.
  let dealOwnerId: number | null = null;
  let allow = owner.data.owner_id === SDR_OWNER_ID;
  if (!allow && owner.data.deal_id !== null) {
    const dealOwner = await getDealOwner(env, owner.data.deal_id);
    if (!dealOwner.ok) {
      console.log(`sdr_activity_guard ${JSON.stringify({ agent, activity_id: id, owner_id: owner.data.owner_id, allow: false, error: dealOwner.detail.slice(0, 80) })}`);
      return json({ ok: true, allow: false, owner_id: owner.data.owner_id, instruction: "Could not verify the deal owner. Do not update or complete it." });
    }
    dealOwnerId = dealOwner.data.owner_id;
    allow = dealOwnerId === SDR_OWNER_ID;
  }
  // 2026-10-19 (Abe via Pedro): "BFY YES" tasks (Saleout, "Built for You"
  // test) must never be completed, rescheduled or deleted by the agent
  // flows -- Abe builds the agent by hand from them. Owner-allowed is not
  // enough: these are Adam-owned, so check the subject before the owner
  // verdict. Fail-closed like the rest of the guard.
  if (allow) {
    const bfy = await getActivitySubject(env, id);
    if (!bfy.ok) {
      console.log(`sdr_activity_guard ${JSON.stringify({ agent, activity_id: id, allow: false, error: bfy.detail.slice(0, 80) })}`);
      return json({ ok: true, allow: false, owner_id: owner.data.owner_id, instruction: "Could not verify the activity subject. Do not update or complete it." });
    }
    if (BFY_TASK_RE.test(bfy.data)) {
      console.log(`sdr_activity_guard ${JSON.stringify({ agent, activity_id: id, owner_id: owner.data.owner_id, allow: false, bfy: true })}`);
      return json({ ok: true, allow: false, owner_id: owner.data.owner_id, bfy: true, instruction: `Activity ${id} is a "BFY YES" task managed by Saleout. Do not update, reschedule, complete or delete it.` });
    }
  }
  console.log(`sdr_activity_guard ${JSON.stringify({ agent, activity_id: id, owner_id: owner.data.owner_id, deal_owner_id: dealOwnerId, allow })}`);
  return json({
    ok: true, allow, owner_id: owner.data.owner_id, deal_id: owner.data.deal_id, deal_owner_id: dealOwnerId,
    instruction: allow ? null : `Activity ${id} is assigned to Pipedrive user ${owner.data.owner_id}${dealOwnerId !== null ? ` on a deal owned by Pipedrive user ${dealOwnerId}` : ""}, not Adam Stone. Do not update, reschedule or mark it done.`,
  });
}


/** The guard decision for one draft, shared by POST /api/ingest/reply-guard
 *  and POST /api/ingest/send-reply (which only sends when allow is true). */
/** 2026-10-12 (Jasper via Rue): the standard rate is $750/month. Any draft
 *  still quoting $1,000 a month (alone or as the top of a range) is refused. */
export const OLD_PRICE_RE = /(?:\$|USD\s?)\s?(?:1,?000(?:\.00)?|1k)\s*(?:USD\s*)?(?:\/|per|a)\s*mo(?:nth)?\b/i;

/** 2026-11-12 (#adamstoneissues): plqi told a lead PelicanIQ is "$1,250/mo flat,
 *  month-to-month, 30-day cancel" -- not our terms. Lanes never state contract
 *  length, commitment or cancellation terms; the AE covers them on the demo. */
export const CONTRACT_TERMS_RE = /\bmonth[\s-]*to[\s-]*month\b|\bno\s+(?:long[\s-]*term\s+)?(?:contracts?|commitments?|lock[\s-]*ins?)\b|\bcancel\s+(?:any\s*time|at\s+any\s+time)\b|\b\d+[\s-]*day\s+(?:cancel(?:lation)?|notice|out)\b|\b(?:annual|yearly|12[\s-]*month)\s+(?:contract|commitment|term)\b/i;

/** 2026-10-14 (Jasper + Rue, #adam-stone): Westpeak (pipeline 12) pricing is "depends
 *  on the scope, starts at $299/month" ($200/month for non-demo countries), and the
 *  setup fee is never mentioned. Any
 *  other monthly figure under $2,000 (the coordinator/agency anchors are larger)
 *  or any setup-fee mention is refused. */
export const WESTPEAK_PIPELINE = 12;
/** The one Calendly link a SalesCanyon reply may carry after real open times. */
export const SALESCANYON_DEMO_LINK = "https://calendly.com/salescanyon-ai/sales-canyon-pick-time-for-demo";
const MONTHLY_RE = /\$\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.\d+)?\s*(?:USD\s*)?(?:\/|per|a)\s*mo(?:nth)?\b/gi;
/** 2026-11-05 (Rue sheet row 5, 802259 AU got $200): the Cloud Peak playbook
 *  section 3 "Non Demo Country List", verbatim (alternate spellings kept).
 *  Anything not on it -- including a missing or "Unknown" country -- is a
 *  demo country: $299. */
export const NON_DEMO_COUNTRIES: readonly string[] = [
  "Pakistan", "India", "Bangladesh", "Iran", "China", "Philippines", "Vietnam", "Indonesia", "Turkey", "Myanmar", "Iraq",
  "Afghanistan", "Yemen", "Uzbekistan", "Malaysia", "Nepal", "North Korea", "Syria", "Sri Lanka", "Kazakhstan", "Cambodia",
  "Tajikistan", "Laos", "Turkmenistan", "Kyrgyzstan", "Lebanon", "State of Palestine", "Oman", "Kuwait", "Georgia", "Mongolia",
  "Armenia", "Bahrain", "Timor-Leste", "Bhutan", "Maldives", "Brunei", "Nigeria", "Congo", "Ethiopia", "Egypt", "Tanzania",
  "South Africa", "Kenya", "Sudan", "Uganda", "Algeria", "Morocco", "Angola", "Ghana", "Mozambique", "Madagascar",
  "Ivory Coast", "Cameroon", "Niger", "Mali", "Burkina Faso", "Malawi", "Zambia", "Chad", "Somalia", "Senegal", "Zimbabwe",
  "Guinea", "Benin", "Rwanda", "Burundi", "Tunisia", "South Sudan", "Togo", "Sierra Leone", "Libya", "Liberia",
  "Central African Republic", "Mauritania", "Eritrea", "Namibia", "Gambia", "Gabon", "Botswana", "Lesotho", "Guinea-Bissau",
  "Equatorial Guinea", "Mauritius", "Eswatini", "Djibouti", "Réunion", "Comoros", "Western Sahara", "Cape Verde",
  "São Tomé and Príncipe", "Seychelles", "Cabo Verde", "Sao Tome & Principe", "Côte d'Ivoire", "Central Africans Republic",
  "Nicaragua", "Jamaica", "Venezuela", "Haiti", "Bolivia", "Guyana", "El Salvador", "Colombia", "Panama", "Peru", "Honduras",
  "Trinidad and Tobago", "Suriname", "Tokelau", "Kiribati", "Papua New Guinea", "Albania", "Andorra", "Belarus",
  "Bosnia and Herzegovina", "Bulgaria", "Estonia", "Kosovo", "Latvia", "Liechtenstein", "North Macedonia", "Russia",
  "Slovakia", "Slovenia", "Ukraine",
];
const foldCountry = (s: string): string =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z]+/g, " ").trim();
const NON_DEMO_SET = new Set(NON_DEMO_COUNTRIES.map(foldCountry));
/** True only when the country is literally on the non-demo list. */
export function isNonDemoCountry(country: unknown): boolean {
  return typeof country === "string" && NON_DEMO_SET.has(foldCountry(country));
}
/** $299 always; $200 only for a lead_country on NON_DEMO_COUNTRIES. */
export function wrongWestpeakPrice(text: string, leadCountry: unknown = null): string | null {
  const nonDemo = isNonDemoCountry(leadCountry);
  for (const m of text.matchAll(MONTHLY_RE)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (n === 200 && !nonDemo) return m[0];
    if (n !== 299 && n !== 200 && n < 2000) return m[0];
  }
  const setup = /\b(?:one[- ]time )?set[- ]?up (?:fee|cost|charge)\b|\$\s?\d[\d,]*(?:\.\d+)?\s*(?:one[- ]time\s*)?(?:for\s+)?set[- ]?up\b|\bset[- ]?up\b[^.]{0,20}\$\s?\d/i.exec(text);
  return setup ? setup[0] : null;
}

/** 2026-10-16 (Rue, 801765): the lead sent THEIR OWN calendar/booking link, or
 *  asked us to pick a time on their calendar. We never book on a lead's
 *  calendar (persona mailboxes are unattended, no AE gets the invite): it is a
 *  Cat 1 "Lead gave availability" handoff to the human SDR, nothing is sent.
 *  Our own Calendly orgs (quoted back in the thread) do not count. */
const OUR_CALENDLY_ORGS = /calendly\.com\/(?:demos-example|pelicaniq|inlume|salescanyon-ai|westpeak)\b/i;
const LEAD_CAL_PHRASE_RE =
  /\b(?:(?:book|schedule|pick|select|choose|find|grab|reserve|set up)\b[^.?!\n]{0,40}\b(?:on|in|from|through|via|using)\s+my\s+(?:calendar|calendly|schedule|booking (?:link|page)|scheduling (?:link|page))|(?:here(?:'s| is)|attached is|below is|use|via|through)\s+my\s+(?:calendar|calendly|booking|scheduling|appointment)(?:\s+(?:link|page))?)\b/i;
/** 2026-10-17 (plqi, Antenity): a booking link sitting in the lead's email
 *  signature ("BOOK A MEETING: calendly.com/...") is not the lead asking us to
 *  use it. A foreign link only counts when the lead points us at it. */
const LINK_INTENT_RE = /\b(?:please|kindly|feel free to|you can|go ahead and|just)\s+(?:book|schedule|pick|grab|choose|select|use|find)\b|\b(?:book|schedule|pick|grab|choose|select|find)\s+(?:a\s+)?(?:time|slot|meeting|call)?\s*(?:here|below|via|through|using|with|on|from)\b|\buse\s+(?:this|my|the)\s+(?:link|calendar|calendly)\b|\bhere(?:'s| is)\s+(?:my|the|a)\s+(?:link|calendar|calendly|booking)\b|\bmy\s+(?:openings|availability|calendar|calendly|booking (?:link|page))\b/i;
export function leadOwnCalendar(inbound: string): string | null {
  const re = new RegExp(BOOKING_LINK_RE.source + "[^\\s\"'<>)]*", "gi");
  const intent = LINK_INTENT_RE.test(inbound);
  if (intent) {
    for (const m of inbound.matchAll(re)) {
      if (!OUR_CALENDLY_ORGS.test(m[0])) return m[0];
    }
  }
  return LEAD_CAL_PHRASE_RE.exec(inbound)?.[0] ?? null;
}

/** Follow-up cadence tasks ("Follow Up Email #1", "Follow up #2", "FU#3") are not
 *  a handoff: Westpeak assigns them to Rue while Adam keeps the thread. */
// 2026-10-19 (Bry, 801648): "Close if not heard back" is a cadence timer, not a
// person working the lead; a lead who writes back must not wait on it.
// "Lead replied, check" is the ops reminder raised when a reply sits 2h; once
// Adam answers it is moot, so it must not stop Adam answering (Westi 802077).
export const CADENCE_TASK_RE = /^\s*(?:follow[\s-]?up\b|fu\s?#?\d|close[\s-]?if\b|lead replied\b)/i;

/** How old a human-owned open activity must be before it stops Adam replying. */
export const HUMAN_TASK_GRACE_MS = 15 * 60_000;

/** A draft that tells the lead a time is settled ("4:00 PM ET it is",
 *  "you're booked", "see you Monday"). */
const CONFIRM_RE = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)[^.!?\n]{0,25}?\bit is\b|\b(?:you're|you are|we're|we are)\s+(?:all\s+)?(?:set|booked|confirmed)\b|\b(?:is|are)\s+(?:now\s+)?(?:booked|confirmed|locked in)\b|\bconfirmed for\b|\bsee you (?:on |then|mon|tue|wed|thu|fri)|\b(?:works|work) (?:for|on) (?:us|our (?:end|side))\b|\b(?:let's|lets) (?:lock|go with|do) (?:it|that|in)\b/i;
export function confirmsBooking(outbound: string): string | null {
  return CONFIRM_RE.exec(outbound)?.[0] ?? null;
}

/** 2026-10-17 (Bry, 801700 / 801726): prospects got emails whose whole body
 *  was "test" / "test-ping-ignore". A draft that is a placeholder or almost
 *  empty is never a reply. */
const PLACEHOLDER_RE = /^\s*(?:test(?:[\s-]*(?:ping|message|email|send))?(?:[\s-]*ignore)?|ping|hello world|lorem ipsum.*|\.+|-+|x+)\s*$/i;
export const MIN_REPLY_CHARS = 12;
export function trivialDraft(outbound: string): boolean {
  const t = outbound.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return t.length < MIN_REPLY_CHARS || PLACEHOLDER_RE.test(t);
}
/** A second successful send to the same deal inside this window is refused:
 *  the same 10-16 phase1 double sends (two emails to one lead minutes apart). */
export const RECENT_SEND_MS = 10 * 60_000;

/** 2026-11-05 (220 Westi sends since 10-29): slots pasted as a Python/JSON
 *  list literal, e.g. ['Tuesday, Nov 3, 9:00 AM (Australia/Sydney)', ...]. */
const SLOT_LIST_RE = /\[\s*(?:u?['"])\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d|\d{4}-\d{2}-\d{2}T?|\d{1,2}(?::\d{2})?\s*(?:AM|PM))/i;
export function rawSlotList(outbound: string): string | null {
  const m = SLOT_LIST_RE.exec(outbound);
  return m ? outbound.slice(m.index, m.index + 80) : null;
}

export { SC_SHOPIFY_LISTING };
/** Where an SC outbound reply sends the lead (Addendum A: the lane picks). */
const SC_SIGNUP_DESTINATIONS = `${SC_SHOPIFY_LISTING} for Shopify stores, ${SC_SIGNUP_URL} for everyone else`;
/** 2026-11-24: the one problem an SC outbound draft that still books gets. */
/** 2026-11-25: any Calendly link (any team, incl. Westpeak's) is allowed on
 *  SC outbound (Abe + Jasper: "no calendly link should be blocked"). */
export const SC_CALENDLY_RE = /^(?:https?:\/\/)?(?:www\.)?calendly\.com\//i;
export const SC_SELF_SIGNUP_INSTRUCTION =
  "SalesCanyon outbound does not book demos or calls for the lead. Remove every meeting time " +
  "(do not repeat the time the lead proposed) and any non-Calendly booking link, and reply with " +
  `the self-signup link (${SC_SIGNUP_DESTINATIONS}) or let the lead pick a time themselves at ${SALESCANYON_DEMO_LINK}. ` +
  "Do not create a Call to Book or availability task, and do not book a demo for this lead.";

/** 2026-11-24 (D5). True when the deal has a demo the old confirm/reschedule
 *  rules still serve, beyond the 48h `booking` window: an Outbound Deck booking
 *  that has not started more than 24h ago, or a webhook booking (lead or
 *  human booked) still in the future, neither cancelled. Fails to false.
 *  The deal paths need a real deal (> 0: deal 0 is the shared deal-less
 *  pseudo-deal). Review S-1: the drain settles salescanyon-ai events
 *  `ignored` with deal_id NULL, so a lead-booked SC demo is found only by
 *  invitee_email (no index on it; the lookup is lazy and rare). */
async function hasExistingDemo(env: Env, dealId: number | null, leadEmail: string | null, now: Date): Promise<boolean> {
  const notCancelled = "NOT EXISTS (SELECT 1 FROM sdr_booking_events c WHERE c.kind = 'canceled' AND c.event_uri = e.event_uri)";
  const stmts: D1PreparedStatement[] = [];
  if (dealId !== null && dealId > 0) {
    stmts.push(env.DB.prepare("SELECT 1 AS x FROM sdr_calendly_bookings e WHERE e.deal_id = ?1 AND e.start_time > ?2 AND " + notCancelled + " LIMIT 1")
      .bind(dealId, new Date(now.getTime() - 24 * 3600_000).toISOString()));
    stmts.push(env.DB.prepare("SELECT 1 AS x FROM sdr_booking_events e WHERE e.deal_id = ?1 AND e.kind = 'created' AND e.start_time > ?2 AND " + notCancelled + " LIMIT 1")
      .bind(dealId, now.toISOString()));
  }
  if (leadEmail) {
    stmts.push(env.DB.prepare("SELECT 1 AS x FROM sdr_booking_events e WHERE lower(e.invitee_email) = ?1 AND e.kind = 'created' AND e.start_time > ?2 AND " + notCancelled + " LIMIT 1")
      .bind(leadEmail, now.toISOString()));
  }
  if (stmts.length === 0) return false;
  return env.DB.batch(stmts).then((rs) => rs.some((r) => r.results.length > 0)).catch(() => false);
}

export async function evaluateDraft(env: Env, b: Record<string, unknown>, inbound: string, outbound: string): Promise<GuardResult> {
  // 2026-10-17 (plqi, 801895): the booking confirmation Outbound Deck itself
  // suggests carries the invitee's Calendly reschedule/cancel link; that is not
  // a booking link and must not trip the link rules.
  outbound = outbound.replace(/https?:\/\/(?:www\.)?calendly\.com\/(?:reschedulings|cancellations)\/[^\s"'<>)]*/gi, "[reschedule link]");
  outbound = withLeadZone(outbound, typeof b.lead_timezone === "string" ? b.lead_timezone : null);
  const { intent, reason } = classifyIntent(inbound);
  const link = BOOKING_LINK_RE.exec(outbound);
  // 2026-11-25 (Abe + Jasper, all pipelines): no Calendly link is ever blocked.
  // When every booking link in the draft is calendly.com, the link refusals
  // (scenario I/J, remove_link, offer_slots, add_real_slots,
  // offer_times_not_link) stand down; times, promises and other checks stay.
  const draftBookingLinks = [...outbound.matchAll(new RegExp(BOOKING_LINK_RE.source + "[^\\s\"'<>)]*", "gi"))].map((m) => m[0]);
  const calendlyOnly = draftBookingLinks.length > 0 && draftBookingLinks.every((u) => SC_CALENDLY_RE.test(u));
  let bookingBlock = intent !== "OTHER" && link !== null && !calendlyOnly;
  // A confirmation is true once Outbound Deck booked the slot (book-demo).
  const dealForBooking = typeof b.deal_id === "number" ? b.deal_id : typeof b.deal_id === "string" && /^\d+$/.test(b.deal_id) ? Number(b.deal_id) : null;
  let booking: { event_uri: string } | null = dealForBooking === null ? null : await env.DB.prepare(
    "SELECT event_uri FROM sdr_calendly_bookings WHERE deal_id = ? AND created_at >= ? LIMIT 1",
  ).bind(dealForBooking, new Date(Date.now() - 48 * 3600_000).toISOString()).first<{ event_uri: string }>().catch(() => null);
  let promise = booking ? null : promisedInvite(outbound);
  const offHours = offHoursTimes(outbound, new Date());

  // Ownership (Rue 10-07): Adam Stone writes only to leads on deals it owns.
  // Read live; a Pipedrive failure fails open, like the guard itself.
  const dealNum = typeof b.deal_id === "number" ? b.deal_id : typeof b.deal_id === "string" && /^\d+$/.test(b.deal_id) ? Number(b.deal_id) : null;
  let ownerId: number | null = null;
  let pipelineId: number | null = null;
  let ownerCheck: "ok" | "not_owner" | "unavailable" | "skipped" = "skipped";
  if (dealNum !== null) {
    const owner = await getDealOwner(env, dealNum);
    if (!owner.ok) {
      ownerCheck = "unavailable";
      // 2026-10-22 (Westi, PD 429 at 17:15Z): without the pipeline, link flow,
      // autobook and AC-SEQ all switch off. Use the last pipeline seen for the
      // deal, else the lane's own pipeline_id.
      pipelineId = (await cachedPipeline(env, dealNum)) ?? (typeof b.pipeline_id === "number" ? b.pipeline_id : null);
    } else {
      ownerId = owner.data.owner_id;
      pipelineId = owner.data.pipeline_id;
      ownerCheck = ownerId === SDR_OWNER_ID ? "ok" : "not_owner";
      await rememberPipeline(env, dealNum, pipelineId);
    }
  }
  // 2026-10-18 (Saleout, 802025): the lane books, the deal moves to the AE,
  // and the confirmation email was refused as not_owner. For 2h after
  // Outbound Deck booked this deal, the booking lane may still confirm it.
  // 2026-10-19 (Westi, 802077): the same window also lets the confirmation
  // through when a human task sits on the deal.
  const justBooked = dealNum === null ? null : await env.DB.prepare("SELECT 1 AS x FROM sdr_calendly_bookings WHERE deal_id = ? AND created_at >= ? LIMIT 1")
    .bind(dealNum, new Date(Date.now() - 2 * 3600_000).toISOString()).first<{ x: number }>().catch(() => null);
  if (ownerCheck === "not_owner" && justBooked) ownerCheck = "ok";
  // Spec §4.1: the workspace decides only when the pipeline is unknown -- no
  // deal, or Pipedrive unavailable with no cache. A deal Pipedrive answered
  // for is judged on its pipeline alone.
  const lookupMissed = ownerCheck === "skipped" || ownerCheck === "unavailable";
  const scOutbound = isScOutbound(pipelineId, lookupMissed ? b.workspace : null);

  // Westpeak (Cloud Peak playbook): the calendar link goes in every category
  // except a phone request (Cat 3), as long as real open times come first.
  const westpeak = pipelineId === WESTPEAK_PIPELINE;
  if (westpeak && intent !== "PHONE_REQUEST") bookingBlock = false;
  // 2026-10-20 (Jasper/Pedro): PelicanIQ + Westpeak send the calendar link
  // when the lead's time isn't open or they're just interested, and a phone
  // request gets a demo offer (link) too. The 10-day sequence follows.
  const linkFlow = pipelineId !== null && LINK_FLOW_PIPELINES.has(pipelineId);
  if (linkFlow) bookingBlock = false;

  // 2026-10-15 (Jasper/Toby/Rue) auto-booking, Westpeak + PelicanIQ only:
  // the lead's reply picking an offered slot (or naming an open zoned time)
  // is booked on Calendly right here; the lane then just confirms. No
  // calendar link unless the lead asks for one.
  // 2026-10-16 (Rue, #adam-stone): once a human has an open activity on the
  // deal (Cat 1/3/8 handoff, Call to Book, re-contact task), Adam stopped
  // replying -- mostly leads writing in another language. A task added in the
  // last 15 min is the lane's own handoff for THIS reply (scenario I: create
  // the Call to Book, then say someone will call), so it did not block.
  // Pipedrive unreachable fails open, like the ownership check.
  // 2026-10-21 (Abe via Pedro, reply-speed escalation): an Adam-owned deal is
  // AI-owned. An open human task on it no longer blocks the reply: Adam takes
  // the task over (activity-guard now lets it complete/close activities on its
  // own deals, whoever they are assigned to) and the lane is told which task
  // it took over in `human_task_taken_over` so it can close it after sending.
  // The stale/cadence exclusions below still decide what counts as a task.
  let humanTaskTakenOver: { id: number; subject: string | null; user_id: number } | null = null;
  if (dealNum !== null && ownerCheck === "ok" && !justBooked) {
    const acts = await listDealActivities(env, dealNum).catch(() => null);
    if (acts && acts.ok) {
      const cutoff = Date.now() - HUMAN_TASK_GRACE_MS;
      const a = acts.data.activities.find((x) => !x.done && x.user_id !== null && x.user_id !== SDR_OWNER_ID && x.add_time !== null && Date.parse(x.add_time) < cutoff && !CADENCE_TASK_RE.test(x.subject ?? "") && !SEQ_TAG_RE.test(x.subject ?? ""));
      if (a && a.user_id !== null) humanTaskTakenOver = { id: a.id, subject: a.subject, user_id: a.user_id };
    }
  }
  const trivial = trivialDraft(outbound);
  const recentMs = env.SDR_RECENT_SEND_MS !== undefined ? Number(env.SDR_RECENT_SEND_MS) : RECENT_SEND_MS;
  // deal_id 0 is a shared pseudo-deal for leads with no Pipedrive deal yet:
  // scope its window to the inbound being answered, not to every deal-less
  // lead (2026-10-22, Westi: one deal-less send per 10 min across the fleet).
  const replyTo = typeof b.reply_to_uuid === "string" ? b.reply_to_uuid : "";
  const since = new Date(Date.now() - recentMs).toISOString();
  const recentSend = dealNum === null || !(recentMs > 0) ? null : await (dealNum === 0
    ? env.DB.prepare("SELECT created_at FROM sdr_sent_replies WHERE deal_id = 0 AND reply_to_uuid = ? AND sent = 1 AND created_at >= ? ORDER BY created_at DESC LIMIT 1").bind(replyTo, since)
    : env.DB.prepare("SELECT created_at FROM sdr_sent_replies WHERE deal_id = ? AND sent = 1 AND created_at >= ? ORDER BY created_at DESC LIMIT 1").bind(dealNum, since)
  ).first<{ created_at: string }>().catch(() => null);
  const leadCal = ownerCheck === "not_owner" ? null : leadOwnCalendar(inbound);
  const autobookPipe = pipelineId !== null && AUTOBOOK_PIPELINES.has(pipelineId) && ownerCheck !== "not_owner" && leadCal === null;
  const leadAskedLink = LINK_ASK_RE.test(inbound);
  let autobook: AutoBookResult | null = null;
  // 2026-10-17 (plqi, 801284): "Monday at 6pm works, here's my mobile" was a
  // PHONE_REQUEST, so auto-booking never ran. A phone reply now books too,
  // but only when it picks one of the slots we offered.
  // 2026-10-18 (plqi, 801778): a PLQ no-demo-country lead was auto-booked
  // before confirming the budget. The lane sends price_gate: true until the
  // lead accepts the price; no booking happens on those sends.
  const priceGate = b.price_gate === true;
  if (autobookPipe && dealNum !== null && !priceGate) {
    autobook = await tryAutoBook(env, { dealId: dealNum, pipelineId, inbound, leadTz: typeof b.lead_timezone === "string" ? b.lead_timezone : null, agent: typeof b.agent === "string" ? b.agent : null, offeredOnly: intent === "PHONE_REQUEST" });
    if (intent === "PHONE_REQUEST" && autobook.status !== "booked" && autobook.status !== "already_booked") autobook = null;
    if (autobook?.status === "booked" || autobook?.status === "already_booked") { booking = booking ?? { event_uri: "autobook" }; promise = null; }
  }
  if (autobookPipe && intent !== "PHONE_REQUEST") bookingBlock = false;
  // 2026-10-16 (801713): autobook failed (not_open) but the draft said
  // "Monday, Oct 19 at 4:00 PM ET it is." and went out -- the lead believed she
  // was booked. When a booking was attempted and did not happen, a draft that
  // confirms a time is refused like any other unbacked promise.
  if (autobook !== null && autobook.status !== "booked" && autobook.status !== "already_booked" && promise === null) {
    promise = confirmsBooking(outbound);
  }
  const confirmNeeded = autobook?.status === "booked" && !/\b(?:all set|booked|confirmed|see you|calendar invite)\b/i.test(outbound);

  // 2026-10-27 (Vubipil Uto, 802233): a draft may CLAIM a time is unavailable.
  // If that claimed-unavailable slot is actually open, the draft is a lie to
  // the lead and the slot they asked for is bookable -- refuse and hand back
  // the real slots with the pick flagged.
  const declinedAll: { text: string; ts: number }[] = [];
  offHoursTimes(outbound, new Date(), undefined, declinedAll);
  const declinedInHours = declinedAll.filter((o) => insideAeHours(o.ts));

  // 2026-11-24 (Abe via Pedro): SalesCanyon outbound self-signup policy. Any
  // booking link or zoned meeting time (in or out of AE hours, even echoing
  // the lead; declined times are not offers) is a violation. A deal with an
  // existing demo keeps the legacy rules; the extra lookup only runs when the
  // answer can change the verdict (sdr_booking_events has no deal_id index).
  // Must be known before the first Calendly call below.
  // Review S-2: on SC outbound a deal-0 booking is someone else's (deal 0 is
  // shared by every deal-less lead); it is not this lead's demo. Master keeps
  // its 48h read as is.
  if (scOutbound && dealNum === 0 && booking !== null) { booking = null; promise = promisedInvite(outbound); }
  const leadEmail = typeof b.lead_email === "string" && b.lead_email.includes("@") ? b.lead_email.trim().toLowerCase().slice(0, 200) : null;
  const anyTimes = offeredTimes(outbound, new Date());
  // 2026-11-25 (Abe + Jasper): never block a Calendly link on SC outbound (any
  // team) -- after a signup nudge or two the lane may send one. Only a
  // non-Calendly booking link (cal.com, HubSpot meetings, ...) still counts.
  const scForeignLink = scOutbound && [...outbound.matchAll(new RegExp(BOOKING_LINK_RE.source + "[^\\s\"'<>)]*", "gi"))]
    .some((m) => !SC_CALENDLY_RE.test(m[0]));
  const scTouches = scForeignLink || anyTimes.length > 0 || offHours.length > 0;
  const scNeedsCheck = scTouches || leadCal !== null || declinedInHours.length > 0 || promise !== null;
  const existingDemo = booking !== null
    || (scOutbound && scNeedsCheck && ((dealNum !== null && dealNum > 0) || leadEmail !== null)
      && await hasExistingDemo(env, dealNum, leadEmail, new Date()));
  const scPolicy = scOutbound && !existingDemo;

  // 2026-10-08: no Calendly demo link in ANY reply. Adam made 0 bookings
  // because every "interested" reply still pasted the link (v4 only covered
  // time offers). A calendly.com/<org>/<slug> link names the event type, so
  // answer with that event's real open slots instead. Escape hatch:
  // book_demo_failed=true (book-demo errored) lets the link through; Calendly
  // unreachable also fails open.
  const leadTz = typeof b.lead_timezone === "string" ? b.lead_timezone : null;
  const linkUrl = /https?:\/\/(?:www\.)?calendly\.com\/[a-z0-9-]+\/[a-z0-9-]+/i.exec(outbound)?.[0] ?? null;
  let offer: Awaited<ReturnType<typeof openSlots>> | null = null;
  if (linkUrl && parseSchedulingUrl(linkUrl) && b.book_demo_failed !== true && !scPolicy) {
    offer = await openSlots(env, linkUrl, leadTz, new Date()).catch(() => null);
  }
  const slotOffer = offer && offer.ok && offer.slots.length > 0 ? offer : null;

  // 2026-10-09 (801687): Adam offered "Tue 3 PM EST / Wed 12 PM EST", times
  // that were not open in Calendly. Every in-hours time a draft names must be
  // an open slot of the lane's event type; otherwise refuse and hand back the
  // real slots. Unverifiable (Calendly down) => no specific times.
  const offered = offeredTimes(outbound, new Date()).filter((o) => insideAeHours(o.ts));
  let unavailable: string[] = [];
  let falseUnavailable: string[] = [];
  let availCheck: "ok" | "skipped" | "unverified" = "skipped";
  let realSlots: typeof slotOffer = null;
  // 2026-10-27 (Vubipil Uto, 802233): the declined times need the calendar
  // too, on their own -- that draft offered nothing, it only turned 11am down.
  if ((offered.length > 0 || declinedInHours.length > 0) && !booking && !scPolicy) {
    const explicit = typeof b.scheduling_url === "string" && parseSchedulingUrl(b.scheduling_url) ? b.scheduling_url : null;
    const sched = explicit ?? linkUrl ?? defaultSchedulingUrl(pipelineId, typeof b.workspace === "string" ? b.workspace : null);
    // 2026-10-17 (Westi, 801934): times a week or more out were checked
    // against the default 7-day list and refused as "not open". Check them in
    // a window that covers what the draft actually offers.
    const tsList = [...offered, ...declinedInHours].map((x) => x.ts);
    const far = Math.max(...tsList) > Date.now() + 6 * 86400_000;
    const window = far ? { from: new Date(Math.min(...tsList) - 3600_000), to: new Date(Math.max(...tsList) + 3600_000) } : undefined;
    const o = slotOffer && sched === linkUrl && !far ? slotOffer : await openSlots(env, sched, leadTz, new Date(), window).catch(() => null);
    if (o && o.ok) {
      availCheck = "ok";
      const open = new Set(o.inHours);
      unavailable = offered.filter((x) => !open.has(x.ts)).map((x) => x.text);
      if (unavailable.length > 0) realSlots = o;
      // 2026-10-27 (Vubipil Uto, 802233): a declined slot that IS open is a
      // false "not available" -- the lane must book it, not turn it down.
      falseUnavailable = declinedInHours.filter((x) => open.has(x.ts)).map((x) => x.text);
      if (falseUnavailable.length > 0) realSlots = o;
    } else availCheck = "unverified";
  }

  // 2026-10-17 (Abe, Saleout): SalesCanyon lane replies may end with the demo
  // link as an alternative, but only the exact SalesCanyon demo page, only
  // after real open times (every named time verified open), and never on a
  // phone request. Any other Calendly URL in the draft keeps the old refusal.
  const calendlyLinks = [...outbound.matchAll(/https?:\/\/(?:www\.)?calendly\.com\/[^\s"'<>)\]|]*/gi)]
    .map((m) => m[0].replace(/[.,;:!?]+$/, "").replace(/\/$/, "").replace(/^https?:\/\/(?:www\.)?/i, "https://").toLowerCase());
  const scLinkFallback = !westpeak && !autobookPipe && intent !== "PHONE_REQUEST" && !bookingBlock
    && calendlyLinks.length > 0 && calendlyLinks.every((u) => u === SALESCANYON_DEMO_LINK)
    && offered.length > 0 && availCheck === "ok" && unavailable.length === 0;
  // 2026-11-24: one problem, one action for SC outbound; no Call to Book.
  const scViolation = scPolicy && scTouches;
  if (scPolicy) bookingBlock = false;

  const leadCountry = typeof b.lead_country === "string" ? b.lead_country.slice(0, 80) : null;
  const oldPrice = westpeak ? wrongWestpeakPrice(outbound, leadCountry) : OLD_PRICE_RE.exec(outbound)?.[0] ?? null;
  const contractTerms = CONTRACT_TERMS_RE.exec(outbound)?.[0] ?? null;
  const price200Country = westpeak && oldPrice !== null && /\$\s?200\b/.test(oldPrice) && !isNonDemoCountry(leadCountry);
  const slotList = rawSlotList(outbound);
  // 2026-11-05 (Rue rows 3/4): language check, log-only unless SDR_LANG_GUARD_MODE=active.
  const langWarnings = languageWarnings(outbound, inbound);
  const langBlock = langGuardActive(env) && langWarnings.length > 0;
  const emDash = westpeak && outbound.includes("\u2014");
  const problems: string[] = [];
  if (price200Country) problems.push(`Westpeak pricing: $200 a month is only for a lead whose country is on the Non-Demo list, passed as lead_country (from the Zapier deal-score note). ${leadCountry ? `"${leadCountry}" is not on that list` : "No lead_country was given"}, so this is a demo-country (or unknown-country) lead: the rate is $299/month. Never infer non-demo from the timezone, domain or language.`);
  else if (oldPrice !== null) problems.push(westpeak
    ? `Westpeak pricing: lead with the demo for a tailored quote; only if the lead insists, say "pricing depends on the scope, but starts at $299 a month" ($200 a month only for non-demo countries, with lead_country passed). Never mention a setup fee. Not "${oldPrice}".`
    : `Pricing changed: our standard rate is $750/month, not "${oldPrice}". Replace $1,000 with $750 (e.g. "plans start at $750 per month", "$500-$750 per month") and do not mention the old figure.`);
  if (contractTerms !== null) problems.push(`Do not state contract or cancellation terms ("${contractTerms}"). We never promise month-to-month, no-contract, cancel-anytime or any term length in email; the AE covers terms on the demo. Remove it, and if the lead asks, say the specialist will walk them through plans and terms on the call.`);
  const wrongWeekday = weekdayDateMismatches(outbound, new Date());
  if (wrongWeekday.length > 0) problems.push(`Weekday and date don't match: ${wrongWeekday.join("; ")}. Fix the weekday (or the date) so the lead can't pick an ambiguous time.`);
  if (emDash) problems.push("Remove the em dashes (\u2014): use a comma, period or colon instead.");
  if (unavailable.length > 0) problems.push(`These times are not open in Calendly: ${unavailable.join("; ")}. Offer only real open slots from "slots" (in the lead's timezone), and book the one the lead picks with book-demo.`);
  // 2026-10-27 (Vubipil Uto, 802233): the draft told the lead a time was not
  // available and Calendly HAS it. The lead asked for that time; book it.
  if (falseUnavailable.length > 0) problems.push(`The draft says ${falseUnavailable.join("; ")} is not available, but it IS open in Calendly: do not turn down a time we can book. Book the lead's pick with book-demo and confirm it, or offer 2-3 of the real open times in "slots" if the pick is genuinely gone.`);
  if (availCheck === "unverified") problems.push("Could not verify Calendly availability right now: do not name specific times. Ask which day and time suit the lead, or retry shortly.");
  if (ownerCheck === "not_owner") problems.push(`Deal ${dealNum} is owned by Pipedrive user ${ownerId}, not Adam Stone: do not email this lead and do not touch its activities. Leave it to the owner.`);
  if (trivial) problems.push("This draft is empty or a placeholder (e.g. \"test\"). Never send it to a lead.");
  // Review N-2: on SC outbound the times go entirely (sc_self_signup), so
  // do not ask for them as prose.
  if (slotList !== null && scPolicy) problems.push(`The draft pastes the slots as a raw list ("${slotList}"). Never interpolate a list, and do not rewrite it as prose: SalesCanyon outbound no longer books, so remove every meeting time and offer the self-signup link instead: ${SC_SIGNUP_DESTINATIONS}.`);
  else if (slotList !== null) problems.push(`The draft pastes the slots as a raw list ("${slotList}"). Write the times as normal prose, e.g. "Tuesday, Nov 3 at 9:00 AM or Wednesday, Nov 4 at 2:00 PM (Sydney time)", in the language of the reply. Never interpolate a list.`);
  if (langBlock) problems.push(langWarnings.map((w) => LANG_INSTRUCTIONS[w]).join(" "));
  if (recentSend) problems.push(`We already emailed this lead at ${recentSend.created_at} (under 10 minutes ago). Do not send a second email now; wait for the lead to reply.`);
  if (leadCal !== null && !scPolicy) problems.push(`The lead sent their own calendar or asked us to book on it ("${leadCal}"). Do not book on the lead's calendar and do not send this draft. Create a \"Lead Gave Availability - Book ASAP\" (Cat 1) task for the human SDR quoting the lead's link and message, so a person takes over.`);
  if (bookingBlock) problems.push("No booking link when the lead offered a time or asked for a call. Create the Pipedrive call activity for the human SDR (at the lead's proposed time when given), then reply that someone will call, with no link.");
  if (scViolation) problems.push(SC_SELF_SIGNUP_INSTRUCTION);
  if (promise !== null && scPolicy) problems.push(`Do not promise an invite or a confirmed booking ("${promise}"): SalesCanyon outbound no longer books demos. Remove it and reply with the self-signup link instead: ${SC_SIGNUP_DESTINATIONS}.`);
  else if (promise !== null) problems.push(`Do not promise an invite or a confirmed booking ("${promise}"): you cannot send invites. Book it for real first with POST /api/ingest/book-demo (then the confirmation is allowed), or say our team will confirm and create a task for the human SDR due before the meeting.`);
  // 2026-10-08: three follow-ups at 23:13 went out WITH the link because the
  // slot lookup failed and the guard fell open. The link is now refused
  // whenever it would otherwise be sent; only book_demo_failed=true lets it by.
  // Westpeak: link + real times is the target shape. Link alone gets the real
  // slots back to add; Calendly down lets the link through (playbook default).
  const westpeakLinkOnly = !calendlyOnly && westpeak && !linkFlow && !autobookPipe && linkUrl !== null && !bookingBlock && offered.length === 0 && slotOffer !== null;
  if (westpeakLinkOnly) problems.push(`Keep the calendar link, but first offer 2-3 of the real open times in "slots" (in the lead's timezone), then end with the link as an option ("or grab any time that suits you here: ${linkUrl}"). When the lead picks a time, book it with POST /api/ingest/book-demo.`);
  const autobookLink = !calendlyOnly && !linkFlow && autobookPipe && linkUrl !== null && !bookingBlock && !leadAskedLink && b.book_demo_failed !== true && slotOffer !== null && autobook?.status !== "booked";
  if (autobookLink) problems.push(`Don't send the calendar link (it doesn't convert). Offer 2-3 of the real open times in "slots" (in the lead's timezone, with the zone, e.g. "Tuesday 2:00 PM ET") and ask which one works. When the lead picks one, Outbound Deck books it automatically. Only share the link if the lead asks for it.`);
  // 2026-10-20 (plqi, 802129): in the link flow a pick that is no longer open
  // is answered with the calendar link; real times are optional there.
  const notOpenBlock = autobook?.status === "not_open" && offered.length === 0 && !(linkFlow && linkUrl !== null);
  if (notOpenBlock && autobook?.status === "not_open") problems.push(`The lead asked for ${autobook.wanted}, which is not open. Reply with 2-3 of the real open times in "slots" (with the zone) and ask which works.`);
  // 2026-10-17 (Westi, 801817): the lead picked an open slot but Calendly
  // refused the booking (no phone on file, no contact email). The draft
  // ("locking that in now") must not go out: hand the pick to a human.
  // 2026-10-18 (plqi/Bry/Westi): four picks in one day failed only because
  // Calendly requires a phone number. Silence until a human books it is worse
  // than asking: a draft that asks for the lead's number (no confirmation)
  // may go out, and the lane books the slot with book-demo once it arrives.
  const phoneMissing = autobook !== null && autobook.status === "error" && /calendly_required_answer_missing:[^)]*\b(?:phone|mobile|whatsapp)/i.test(autobook.detail ?? "");
  const asksPhone = /\b(?:phone|mobile|cell|number|whatsapp)\b[^?]{0,120}\?/i.test(outbound) && promise === null
    && !/\b(?:all set|booked|confirmed|locked in|see you|calendar invite)\b/i.test(outbound);
  if (phoneMissing && !asksPhone) problems.push(`The lead picked a time, but Calendly needs a phone number to book it and we don't have one. Reply asking for the best phone number to reach them, with no confirmation or invite promise, e.g. \"Could you share the best phone number to reach you? We need it to finish setting up the meeting.\" When they send it, book the slot they picked with book-demo (invitee.phone) and then confirm.`);
  const bookFailed = !phoneMissing && autobook !== null && (autobook.status === "error" || autobook.status === "no_contact");
  if (bookFailed) problems.push(`The lead picked a time but Outbound Deck could not book it (${autobook?.status === "error" || autobook?.status === "no_contact" ? (autobook.detail ?? autobook.status) : ""}). Do not send this draft. Create a "Lead Gave Availability - Book ASAP" task for the human SDR with the slot the lead chose and their email, so a person books it and confirms.`);
  if (confirmNeeded && autobook?.status === "booked") problems.push(`Booked on Calendly: ${autobook.lead_local}. Reply confirming it, e.g.: "${autobook.reply_text}" Calendly already sent the invite; don't re-offer times or the link.`);
  // 2026-10-18 (Inlu, 801947): the lead asked for a booking link and every
  // version of the reply was refused. "No link unless asked" means a lead who
  // asks for it gets it, on every pipeline.
  const linkWithoutOffer = !calendlyOnly && !scPolicy && !scLinkFallback && !westpeak && !linkFlow && !leadAskedLink && linkUrl !== null && parseSchedulingUrl(linkUrl) !== null && b.book_demo_failed !== true && !slotOffer && !bookingBlock;
  if (linkWithoutOffer) problems.push(`Do not paste the Calendly link. Suggest 2-3 times inside AE hours (Mon-Fri 8 AM-5 PM PT) in the lead's timezone, or ask which time suits them. ${offer && !offer.ok ? `(Live slots unavailable: ${offer.error}.)` : ""}`);
  if (!calendlyOnly && !scPolicy && !scLinkFallback && !westpeak && !autobookPipe && !leadAskedLink && slotOffer && !bookingBlock) problems.push(`Do not paste the Calendly link: offer 2-3 of the real open times in "slots" (in the lead's timezone), then when the lead picks one call POST /api/ingest/book-demo with that start_time and scheduling_url ${linkUrl}. Only if book-demo fails, resend this draft with book_demo_failed=true.`);
  if (offHours.length > 0 && !scPolicy) problems.push(`These times are outside AE hours (Mon-Fri 8:00 AM-5:00 PM PT, meeting ending by 5 PM): ${offHours.map((o) => `${o.text} = ${o.ae_time}`).join("; ")}. Offer times inside AE hours, written in the lead's timezone.`);

  const allow = problems.length === 0;
  const action = allow ? "send"
    : ownerCheck === "not_owner" ? "not_owner"
    : trivial ? "placeholder_draft"
    : recentSend ? "recent_send"
    : slotList !== null ? "raw_slot_list"
    : scViolation ? SC_SELF_SIGNUP_ACTION
    : leadCal !== null && !scPolicy ? "lead_calendar_handoff"
    : phoneMissing && !asksPhone ? "ask_phone"
    : bookFailed ? "booking_failed_handoff"
    : bookingBlock ? (intent === "PHONE_REQUEST" ? "scenario_I_call_to_book" : "scenario_J_availability")
    : promise !== null ? "no_invite_promise"
    : confirmNeeded ? "confirm_booking"
    : contractTerms !== null ? "remove_contract_terms"
    : oldPrice !== null ? "fix_price"
    : westpeakLinkOnly ? "add_real_slots"
    : autobookLink ? "offer_times_not_link"
    : notOpenBlock ? "offer_real_slots"
    : falseUnavailable.length > 0 ? "book_false_unavailable"
    : wrongWeekday.length > 0 ? "fix_weekday"
    : emDash ? "remove_em_dash"
    : unavailable.length > 0 ? "offer_real_slots"
    : availCheck === "unverified" ? "verify_times"
    : slotOffer && !westpeak && !scLinkFallback && !calendlyOnly ? "offer_slots"
    : linkWithoutOffer ? "remove_link"
    : langBlock ? langWarnings[0] : "offer_working_hours";
  const result = {
    ok: true,
    allow,
    intent,
    reason,
    booking_link: link ? link[0] : null,
    promised_invite: promise,
    old_price: oldPrice,
    contract_terms: contractTerms ?? undefined,
    off_hours: offHours,
    owner_check: ownerCheck,
    slots: realSlots ? realSlots.slots : autobook?.status === "not_open" ? autobook.slots : slotOffer ? slotOffer.slots : undefined,
    autobook: autobook ?? undefined,
    pipeline_id: pipelineId,
    offered_slots: availCheck === "ok" && unavailable.length === 0 ? [...new Set(offered.map((o) => new Date(o.ts).toISOString()))] : [],
    link_sent: linkUrl !== null,
    brand_rules: westpeak ? "westpeak_cloud_peak" : undefined,
    unavailable_times: unavailable.length > 0 ? unavailable : undefined,
    false_unavailable: falseUnavailable.length > 0 ? falseUnavailable : undefined,
    scheduling_url: slotOffer ? linkUrl : undefined,
    action,
    human_task: humanTaskTakenOver ?? undefined,
    human_task_taken_over: humanTaskTakenOver ?? undefined,
    lead_calendar: leadCal ?? undefined,
    raw_slot_list: slotList ?? undefined,
    language_warnings: langWarnings.length > 0 ? langWarnings : undefined,
    required_task_subject: (leadCal !== null && !scPolicy) || bookFailed ? expectedSubject("AVAILABILITY") : bookingBlock ? expectedSubject(intent) : null,
    signup_url: scViolation || (scPolicy && promise !== null) ? SC_SIGNUP_URL : undefined,
    instruction: allow ? null : "Do NOT send this draft. " + problems.join(" "),
  };
  const dealId = typeof b.deal_id === "number" || typeof b.deal_id === "string" ? String(b.deal_id).slice(0, 20) : null;
  const agent = typeof b.agent === "string" ? b.agent.slice(0, 40) : null;
  console.log(`sdr_reply_guard ${JSON.stringify({ agent, deal_id: dealId, intent, allow, action, lead_calendar: leadCal !== null, human_task_taken_over: humanTaskTakenOver?.id ?? null, booking_link: result.booking_link, promise: promise !== null, off_hours: offHours.length, false_unavailable: falseUnavailable.length, owner_check: ownerCheck, sc_policy: scPolicy || undefined, ...(langWarnings.length > 0 ? { language_warnings: langWarnings, lang_mode: langBlock ? "active" : "log" } : {}) })}`);
  return result;
}

export type GuardResult = { ok: boolean; allow: boolean; intent: string; action: string; instruction: string | null; [k: string]: unknown };
/** The Calendly page a lane books into when the draft names times but no
 *  link: Inlume (pipeline 37), PelicanIQ (59), SalesCanyon (63, 66), else
 *  by workspace, defaulting to Westpeak's outbound demo page. */
export function defaultSchedulingUrl(pipelineId: number | null, workspace: string | null): string {
  if (pipelineId === 37) return "https://calendly.com/inlume/inlumemedia-pick-time-for-demo";
  if (pipelineId === 59 || workspace === "pelicaniq") return "https://calendly.com/pelicaniq/pelicaniq-outbound-pick-a-time-for-a-demo";
  if (pipelineId === 63 || pipelineId === 66 || workspace === "salescanyon") return "https://calendly.com/salescanyon-ai/sales-canyon-pick-time-for-demo";
  return "https://calendly.com/demos-example/pick-a-time-for-a-demo";
}
