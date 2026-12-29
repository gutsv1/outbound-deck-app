// POST /api/ingest/book-demo -- the agents book a real demo (2026-10-07).
//
// Without start_time: answers the next open Calendly slots inside AE hours
// (Mon-Fri 08:00-15:00 PT, >= 2 h out), each labelled in the lead's zone, so
// the agent offers times that actually exist. With start_time: books it via
// Calendly POST /invitees (Calendly emails the lead the invite + meeting
// link), logs a Pipedrive meeting for the host AE, and records the booking
// so the reply guard lets the confirmation through.
//
// Bearer OUTBOUND_DECK_INGEST_TOKEN. Only on deals Adam Stone owns.

import { checkBookBrand } from "./brandguard";
import type { Env } from "./types";
import { HUMAN_SDR_USER_ID, SDR_OWNER_ID } from "./types";
import { bearerAuthorized, recordRejection } from "./ingest";
import { createActivity, getDealContact, getDealOwner, websiteFromEmail } from "./pipedrive";
import { createInvitee, parseSchedulingUrl, scheduledEvent } from "./calendly";
import { openSlots, ptLabel } from "./slots";
import { existingCustomerRefusal, findWonDealElsewhere, lookupWarning } from "./customerguard";
import { insideAeHours, localLabel } from "./outboundrules";


function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}


export async function handleBookDemo(request: Request, env: Env, now = new Date()): Promise<Response> {
  const route = "book-demo";
  if (request.method !== "POST") {
    await recordRejection(env, route, "method_not_allowed", { detail: request.method }, false);
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!bearerAuthorized(request, env)) {
    await recordRejection(env, route, "unauthorized", {}, false);
    return json({ ok: false, error: "unauthorized" }, 403);
  }
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const dealId = typeof b.deal_id === "number" ? b.deal_id : typeof b.deal_id === "string" && /^\d+$/.test(b.deal_id) ? Number(b.deal_id) : null;
  const link = typeof b.scheduling_url === "string" ? parseSchedulingUrl(b.scheduling_url) : null;
  const inv = (typeof b.invitee === "object" && b.invitee !== null ? b.invitee : {}) as Record<string, unknown>;
  const invitee = {
    name: typeof inv.name === "string" ? inv.name.slice(0, 120) : "",
    email: typeof inv.email === "string" ? inv.email.trim().slice(0, 200) : "",
    phone: typeof inv.phone === "string" && inv.phone.trim() ? inv.phone.trim().slice(0, 40) : null,
    website: typeof inv.website === "string" && inv.website.trim() ? inv.website.trim().slice(0, 200) : null,
    timezone: typeof inv.timezone === "string" ? inv.timezone : "",
  };
  const agent = typeof b.agent === "string" ? b.agent.slice(0, 40) : null;
  if (dealId === null || link === null) return json({ ok: false, error: "deal_id_and_scheduling_url_required" }, 400);
  if (localLabel(now.getTime(), invitee.timezone) === null) return json({ ok: false, error: "invitee_timezone_invalid" }, 400);

  // Ownership fails OPEN like the reply guard: Pipedrive's daily budget
  // runs out most nights, and a lead who asked for a demo should not wait
  // on it. A known other owner still refuses.
  const owner = await getDealOwner(env, dealId);
  if (owner.ok && owner.data.owner_id !== SDR_OWNER_ID) return json({ ok: false, error: "not_owner", owner_id: owner.data.owner_id }, 409);
  const ownerCheck = owner.ok ? "ok" : "unavailable";

  // 2026-11-12 existing-customer guard (IKU Unorifur: Calendly booking 250 on
  // dup deal 802350 while 802285 was won). Lead = invitee.email, else the
  // deal's person. Fails open like the ownership check (customerguard.ts).
  let customerCheck = "ok";
  let leadEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(invitee.email) ? invitee.email.toLowerCase() : null;
  if (!leadEmail) {
    const c = await getDealContact(env, dealId).catch(() => null);
    leadEmail = c && c.ok && c.data?.email ? c.data.email.toLowerCase() : null;
  }
  if (!leadEmail) customerCheck = "no_lead_email";
  else {
    const cust = await findWonDealElsewhere(env, leadEmail, dealId, now);
    if (!cust.ok) customerCheck = lookupWarning(cust.error);
    else if (cust.won) {
      const refuse = existingCustomerRefusal(cust.won, dealId);
      console.log(`sdr_book_demo ${JSON.stringify({ agent, deal_id: dealId, booked: false, action: refuse.action, won_deal_id: refuse.won_deal_id })}`);
      return json({ ok: true, booked: false, reason: refuse.action, ...refuse }, 200);
    }
  }
  // 2026-11-16 brand guard: the SalesCanyon calendar only for SalesCanyon threads/deals.
  const brand = await checkBookBrand(env, { org: link.org, dealId });
  if (brand.warning) console.warn(`sdr_book_demo ${JSON.stringify({ deal_id: dealId, brand_check: brand.warning })}`);
  if (brand.refuse) {
    console.log(`sdr_book_demo ${JSON.stringify({ agent, deal_id: dealId, org: link.org, booked: false, action: brand.refuse.action, reason: brand.refuse.reason })}`);
    return json({ ok: true, booked: false, ...brand.refuse, instruction: `Do NOT book. ${brand.refuse.instruction}` }, 200);
  }
  if (customerCheck !== "ok") console.warn(`sdr_book_demo ${JSON.stringify({ deal_id: dealId, customer_check: customerCheck })}`);

  // Optional window for the listing: {"from": ISO, "to": ISO} (e.g. "next
  // Friday AM"). Booking a start_time inside it is checked against the same window.
  const wf = typeof b.from === "string" ? Date.parse(b.from) : NaN;
  const wt = typeof b.to === "string" ? Date.parse(b.to) : NaN;
  const window = !Number.isNaN(wf) && !Number.isNaN(wt) && wt > wf ? { from: new Date(wf), to: new Date(wt) }
    // A start_time past the default 7-day search gets a window around that day.
    : typeof b.start_time === "string" && Date.parse(b.start_time) > now.getTime() + 6 * 86400_000
      ? { from: new Date(Date.parse(b.start_time) - 12 * 3600_000), to: new Date(Date.parse(b.start_time) + 36 * 3600_000) } : undefined;
  const open = await openSlots(env, link.url, invitee.timezone, now, window);
  if (!open.ok) return json({ ok: false, error: open.error, ...(open.error === "calendly_not_configured" ? { org: link.org } : {}), ...(open.detail ? { detail: open.detail } : {}) }, open.status);
  const { token, eventType, inHours } = open;
  const et = { ok: true as const, data: eventType };
  const slots = open.slots.map((x) => ({ ...x, lead_local: x.lead_local ?? `${localLabel(Date.parse(x.start_time), invitee.timezone)} (${invitee.timezone})` }));

  if (typeof b.start_time !== "string" || b.start_time === "") {
    console.log(`sdr_book_demo ${JSON.stringify({ agent, deal_id: dealId, org: link.org, booked: false, slots: slots.length })}`);
    return json({ ok: true, booked: false, owner_check: ownerCheck, slots });
  }
  const want = Date.parse(b.start_time);
  if (Number.isNaN(want)) return json({ ok: false, error: "start_time_invalid" }, 400);
  if (!insideAeHours(want, et.data.duration)) return json({ ok: true, booked: false, reason: "outside_ae_hours", slots });
  if (!inHours.includes(want)) return json({ ok: true, booked: false, reason: "slot_not_available", slots });
  if (!invitee.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(invitee.email)) return json({ ok: false, error: "invitee_name_and_email_required" }, 400);

  const done = await performBooking(env, { link, token, eventType: et.data, want, invitee, dealId, agent, now });
  if (!done.ok) {
    console.log(`sdr_book_demo ${JSON.stringify({ agent, deal_id: dealId, org: link.org, booked: false, error: done.detail.slice(0, 160) })}`);
    return json({ ok: true, booked: false, reason: "calendly_rejected", detail: done.detail, slots });
  }
  const { startUtc, booked, joinUrl, hostEmail, act, leadLocal } = done;
  console.log(`sdr_book_demo ${JSON.stringify({ agent, deal_id: dealId, org: link.org, booked: true, start_time: startUtc, activity: act.ok })}`);
  return json({
    ok: true,
    booked: true,
    start_time: startUtc,
    lead_local: leadLocal,
    pt: ptLabel(want),
    join_url: joinUrl,
    reschedule_url: booked.data.reschedule_url,
    cancel_url: booked.data.cancel_url,
    host_email: hostEmail,
    pipedrive_activity_id: act.ok ? act.data : null,
    owner_check: ownerCheck,
    reply_text: `You're booked for ${leadLocal}. Calendly has emailed you the calendar invite with the meeting link${booked.data.reschedule_url ? `, and you can reschedule here if needed: ${booked.data.reschedule_url}` : ""}.`,
  });
}

export interface BookingArgs {
  link: { org: string; slug: string; url: string };
  token: string;
  eventType: import("./calendly").EventTypeInfo;
  want: number;
  invitee: { name: string; email: string; timezone: string; phone?: string | null; website?: string | null };
  dealId: number;
  agent: string | null;
  now: Date;
}

/** A booking claim older than this is treated as dead (crashed request). */
export const BOOKING_LOCK_MS = 15 * 60_000;

/** Book `want` on Calendly, log the Pipedrive meeting for the host AE and
 *  record it in sdr_calendly_bookings. Shared by book-demo and auto-booking. */
export async function performBooking(env: Env, a: BookingArgs) {
  const { link, token, want, invitee, dealId, agent, now } = a;
  const et = { ok: true as const, data: a.eventType };
  const startUtc = new Date(want).toISOString();
  // Calendly's required questions (phone, website) come from the deal's person.
  const needsFacts = (et.data.questions ?? []).some((q) => q.required) && (!invitee.phone || !invitee.website);
  const facts = needsFacts ? await getDealContact(env, dealId).catch(() => null) : null;
  const full = {
    ...invitee,
    phone: invitee.phone ?? (facts && facts.ok && facts.data ? facts.data.phone : null),
    website: invitee.website ?? (facts && facts.ok && facts.data ? facts.data.website : null) ?? websiteFromEmail(invitee.email),
  };
  // 2026-10-20 (Westi, 802155): a client retry after a timeout booked the
  // same lead three times. Claim the deal before calling Calendly; the lock
  // outlives a crashed request for BOOKING_LOCK_MS, and a booking that went
  // through is then caught by the sdr_calendly_bookings check upstream.
  await env.DB.prepare("DELETE FROM sdr_booking_locks WHERE deal_id = ? AND created_at < ?")
    .bind(dealId, new Date(now.getTime() - BOOKING_LOCK_MS).toISOString()).run();
  const lock = await env.DB.prepare("INSERT OR IGNORE INTO sdr_booking_locks (deal_id, start_time, agent, created_at) VALUES (?, ?, ?, ?)")
    .bind(dealId, startUtc, agent, now.toISOString()).run();
  if (!lock.meta.changes) return { ok: false as const, detail: "booking_in_progress" };
  const booked = await createInvitee(env, token, et.data, startUtc, full, dealId);
  if (!booked.ok) {
    await env.DB.prepare("DELETE FROM sdr_booking_locks WHERE deal_id = ?").bind(dealId).run();
    return { ok: false as const, detail: booked.detail };
  }
  const ev = await scheduledEvent(env, token, booked.data.event_uri);
  const joinUrl = ev.ok ? ev.data.join_url : null;
  const hostEmail = ev.ok ? ev.data.host_email : et.data.owner_email;
  const host = hostEmail
    ? await env.DB.prepare("SELECT pipedrive_user_id FROM sdr_pipedrive_users WHERE email = ? AND active = 1").bind(hostEmail).first<{ pipedrive_user_id: number }>()
    : null;
  const leadLocal = `${localLabel(want, invitee.timezone)} (${invitee.timezone})`;

  // Pipedrive: the meeting on the host AE (or the human SDR when the host
  // is not on the roster). v1 activity due_date/due_time are UTC.
  const note = [
    `Booked by Outbound Deck via Calendly for ${invitee.name} &lt;${invitee.email}&gt;.`,
    `Lead time: ${leadLocal}. AE time: ${ptLabel(want)}.`,
    joinUrl ? `Join: <a href="${joinUrl}">${joinUrl}</a>` : "Join link: in the Calendly invite.",
    booked.data.reschedule_url ? `Reschedule: ${booked.data.reschedule_url}` : "",
    hostEmail ? `Calendly host: ${hostEmail}` : "",
  ].filter(Boolean).join("<br>");
  const act = await createActivity(env, {
    subject: `Demo booked (Calendly): ${invitee.name}`.slice(0, 200),
    type: "meeting",
    due_date: startUtc.slice(0, 10),
    due_time: startUtc.slice(11, 16),
    user_id: host?.pipedrive_user_id ?? HUMAN_SDR_USER_ID,
    deal_id: dealId,
    note,
  });
  await env.DB.prepare(
    "INSERT OR IGNORE INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, invitee_uri, start_time, host_email, pipedrive_activity_id, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(dealId, agent, link.org, et.data.uri, booked.data.event_uri, booked.data.invitee_uri, startUtc, hostEmail, act.ok ? act.data : null, now.toISOString()).run();

  return { ok: true as const, startUtc, booked, joinUrl, hostEmail, act, leadLocal };
}
