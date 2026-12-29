// Auto-booking (2026-10-15, Jasper/Toby/Rue; Westpeak 12 + PelicanIQ 59 only).
// "Offering a Calendly link is not a good way": Adam offers 2-3 real open
// times; when the lead's reply picks one (or names an open zoned time),
// Outbound Deck books it on Calendly right away. Calendly sends the invite, the
// Pipedrive meeting goes to the AE, and the lane only confirms.

import { checkBookBrand } from "./brandguard";
import type { Env } from "./types";
import { getDealContact } from "./pipedrive";
import { openSlots } from "./slots";
import { localLabel, offeredTimes } from "./outboundrules";
import { performBooking } from "./bookdemo";
import { parseSchedulingUrl } from "./calendly";

export const AUTOBOOK_PIPELINES = new Set([12, 59]);
export function autobookSchedulingUrl(pipelineId: number | null): string {
  return pipelineId === 59
    ? "https://calendly.com/pelicaniq/pelicaniq-outbound-pick-a-time-for-a-demo"
    : "https://calendly.com/demos-example/pick-a-time-for-a-demo";
}

// 2026-10-18 (Westi, 802012): "I don't think a demo would be useful unless you
// can first provide a price" defers the demo; it is not a pick.
const NEGATIVE_RE = /\b(?:none of (?:these|those|them)|can'?t|cannot|not available|unavailable|doesn'?t work|won'?t work|busy|no good|don'?t think|not (?:useful|interested|necessary|needed)|no need|unless|rather not|no thanks?|(?:don'?t|do not|doesn'?t|does not) need|not for us|not (?:right )?now|pass on (?:this|it)|decline|unsubscribe|remove (?:me|us))\b/i;
export const LINK_ASK_RE = /\b(?:link|calendly|calendar|booking page|book (?:it )?myself|schedule (?:it )?myself)\b/i;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_RE: Record<string, RegExp> = {
  sun: /\bsun(?:day)?\b/i, mon: /\bmon(?:day)?\b/i, tue: /\btue(?:s|sday)?\b/i, wed: /\bwed(?:nesday)?\b/i,
  thu: /\bthu(?:r|rs|rsday)?\b/i, fri: /\bfri(?:day)?\b/i, sat: /\bsat(?:urday)?\b/i,
};
/** "the first one", "option 2", "#3", or a bare "second" -- not any use of
 *  the word ("if you can first provide a price", 2026-10-18 802012). */
function ordinalRe(words: string, digit: string): RegExp {
  return new RegExp(String.raw`\b(?:the\s+)?(?:${words})\s+(?:one|option|time|slot|choice)\b|\boption\s+(?:${digit})\b|#${digit}\b|^\s*(?:the\s+)?(?:${words})(?:\s+one)?\s*[.!]?\s*$`, "im");
}
const ORDINALS: [RegExp, number][] = [
  [ordinalRe("first|1st", "1|one"), 0], [ordinalRe("second|2nd", "2|two"), 1], [ordinalRe("third|3rd", "3|three"), 2],
];

function parts(ts: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ts));
  const g = (t: string) => f.find((p) => p.type === t)?.value ?? "";
  return { dow: g("weekday").slice(0, 3).toLowerCase(), day: Number(g("day")), h: Number(g("hour")) % 24, m: Number(g("minute")) };
}

function hourHit(text: string, h: number, m: number): boolean {
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const ap = h < 12 ? "a" : "p";
  // "7:00 pm" and "7.00 pm" (2026-10-17, plqi 801921) both count.
  const mm = m ? `[:.]${String(m).padStart(2, "0")}` : "(?:[:.]00)?";
  if (new RegExp(`\\b${h12}${mm}\\s*${ap}\\.?m\\b`, "i").test(text)) return true;
  if (new RegExp(`\\b${String(h).padStart(2, "0")}[:.]${String(m).padStart(2, "0")}\\b|\\b${h}[:.]${String(m).padStart(2, "0")}\\b`).test(text)) return true;
  return false;
}

/** A weekday, "today"/"tomorrow", or a month-day date: the lead pinned a day. */
export const EXPLICIT_DAY_RE = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b|\b(?:today|tom+or+ow|tonight)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(?:st|nd|rd|th)\b|\b\d{1,2}\/\d{1,2}\b/i;

/** A plain yes to a proposed time. */
const AFFIRM_START_RE = /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|perfect|great|confirmed?|sounds (?:good|great|perfect)|that works|works for (?:me|us))\b/i;
const AFFIRM_ANY_RE = /\b(?:(?:that|it|this|the time|the slot)\s+works(?: for (?:me|us))?|works for (?:me|us)|see you then|fine by me|i'?ll be there)\b/i;
/** 2026-10-17 (Westi, 801973): only a short, plain acceptance counts -- not a
 *  longer message that happens to contain "ok"/"great" while asking for info. */
export function isPlainYes(text: string): boolean {
  const first = text.split(/\n\s*\n|\r?\n(?:on .* wrote:|from:)/i)[0].trim();
  if (first.length > 160 || /\?/.test(first)) return false;
  if (/\b(?:send|share|pdf|video|deck|presentation|brochure|info(?:rmation)?|details|cost|costs|price|pricing|quote|more about|explain|if interested)\b/i.test(first)) return false;
  return AFFIRM_START_RE.test(first) || AFFIRM_ANY_RE.test(first);
}

/** The offered slot the lead's reply picks, or null when it is ambiguous. */
export function matchOfferedSlot(inbound: string, offered: number[], tz: string): number | null {
  const text = inbound.slice(0, 1500);
  // 2026-10-17 (801869): the offer row listed each slot twice, so a day-only
  // pick ("Tuesday would be better") looked ambiguous. Unique, in order.
  const slots = [...new Set(offered)];
  if (!slots.length || NEGATIVE_RE.test(text)) return null;
  // 2026-10-17 (Westi, 801908): one time offered, lead says "Yes, it works
  // for me" -- that is a pick of the only slot.
  if (slots.length === 1 && isPlainYes(text)) return slots[0];
  for (const [re, i] of ORDINALS) if (re.test(text) && slots[i] !== undefined) return slots[i];
  const scored = slots.map((ts) => {
    const p = parts(ts, tz);
    const day = DAY_RE[p.dow]?.test(text) ?? false;
    const hour = hourHit(text, p.h, p.m);
    const date = new RegExp(`\\b${p.day}(?:st|nd|rd|th)?\\b`).test(text) && /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(text);
    return { ts, p, day, hour, score: (day ? 2 : 0) + (hour ? 2 : 0) + (date ? 1 : 0) };
  });
  const sameDay = (d: string) => scored.filter((x) => x.p.dow === d).length;
  const ok = scored.filter((x) => x.hour || (x.day && sameDay(x.p.dow) === 1));
  if (!ok.length) return null;
  const best = Math.max(...ok.map((x) => x.score));
  const top = ok.filter((x) => x.score === best);
  return top.length === 1 ? top[0].ts : null;
}

/** The instant the lead's reply asks for: the offered slot it picks, unless
 *  the lead pinned a day/date that resolves to a different zoned time. */
export function chooseWant(inbound: string, now: Date, slots: number[], tz: string | null): number | null {
  // 2026-10-20 (802168): a decline never books, even when it names a time.
  if (NEGATIVE_RE.test(inbound)) return null;
  const zoned: number | null = offeredTimes(inbound, now)[0]?.ts ?? null;
  const matched = tz && slots.length ? matchOfferedSlot(inbound, slots, tz) : null;
  const explicitDay = EXPLICIT_DAY_RE.test(inbound.slice(0, 1500));
  return matched !== null && (zoned === null || zoned === matched || !explicitDay) ? matched : zoned ?? matched;
}

/** The first phone-looking number in the lead's own reply (7+ digits, not a date). */
export function phoneFromText(text: string): string | null {
  const body = text.slice(0, 3000);
  for (const m of body.matchAll(/(?:\+|00)?\d[\d\s().-]{6,18}\d/g)) {
    const raw = m[0].trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) continue;
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(raw) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(raw)) continue;
    if (/^\d{1,2}:\d{2}/.test(raw)) continue;
    return raw;
  }
  return null;
}

/** The lead's own text: everything before the first quoted-reply marker.
 *  2026-10-19 (Westi, 802103): a bare "------" divider line counts too. */
/** 2026-10-20 (plqi, 802168 Ragano): "Sorry, we don't need it." above a QQ-mail
 *  quote ("------ Original ------" / 发件人:) booked the slot we had offered:
 *  the quote wasn't cut and "don't need" wasn't a decline. */
export function ownWords(text: string): string {
  const m = /(?:^|\s)(?:On\s.{3,120}?\swrote:|Le\s.{3,120}?\sa\s[ée]crit\s?:|El\s.{3,120}?\sescribi[óo]:|Am\s.{3,120}?\sschrieb\s.{0,60}?:|-{2,}\s*Original(?: Message)?\b|-{2,}\s*原始邮件|发件人\s*[:：]|寄件者\s*[:：]|-{2,}\s*Forwarded message|Sent from my \w+|From:\s.{1,120}?(?:Sent|Date):|(?:^|\n)\s*[-_]{5,}\s*(?:\n|$))/i.exec(text);
  return (m ? text.slice(0, m.index) : text).trim();
}

export type AutoBookResult =
  | { status: "booked"; start_time: string; lead_local: string; reply_text: string }
  | { status: "already_booked" | "no_pick" | "no_tz" | "no_contact" | "calendly_unavailable" | "error"; detail?: string }
  | { status: "not_open"; wanted: string; slots: unknown[] };

/** Book the slot the lead picked. Idempotent per deal (72h). Never throws. */
export async function tryAutoBook(
  env: Env, a: { dealId: number; pipelineId: number | null; inbound: string; leadTz: string | null; agent: string | null; offeredOnly?: boolean }, now = new Date(),
): Promise<AutoBookResult> {
  try {
    const prior = await env.DB.prepare("SELECT start_time FROM sdr_calendly_bookings WHERE deal_id = ? AND created_at >= ? LIMIT 1")
      .bind(a.dealId, new Date(now.getTime() - 72 * 3600_000).toISOString()).first<{ start_time: string }>();
    if (prior) return { status: "already_booked", detail: prior.start_time };
    const offer = await env.DB.prepare("SELECT lead_tz, slots_json, scheduling_url FROM sdr_slot_offers WHERE deal_id = ? ORDER BY sent_at DESC LIMIT 1")
      .bind(a.dealId).first<{ lead_tz: string | null; slots_json: string; scheduling_url: string | null }>();
    const tz = (a.leadTz && localLabel(now.getTime(), a.leadTz) ? a.leadTz : null) ?? offer?.lead_tz ?? null;
    // 2026-10-16 (801713): "4 PM ET works for me" was turned into the next
    // 4 PM (Saturday) before the offered slots were consulted, so the pick of
    // "Monday 4 PM ET" failed as not_open. The offered slot wins unless the
    // lead named a specific day or date that points elsewhere.
    // 2026-10-17 (Westi, 801973): the lead's message arrived with our own
    // earlier email (and its offered slots) quoted under it; only the lead's
    // own words may pick a time.
    a = { ...a, inbound: ownWords(a.inbound) };
    const slots = offer ? (JSON.parse(offer.slots_json) as string[]).map((s) => Date.parse(s)).filter((n) => !Number.isNaN(n) && n > now.getTime()) : [];
    // A phone-request reply only books when it picks one of OUR offered slots
    // ("Monday 6pm works, my cell is ..."), never a free-form time.
    const want = a.offeredOnly ? (tz && slots.length ? matchOfferedSlot(a.inbound, slots, tz) : null) : chooseWant(a.inbound, now, slots, tz);
    if (want === null) return { status: tz ? "no_pick" : "no_tz" };
    const url = offer?.scheduling_url ?? autobookSchedulingUrl(a.pipelineId);
    const link = parseSchedulingUrl(url);
    const open = await openSlots(env, url, tz, now);
    if (!link || !open.ok) return { status: "calendly_unavailable", detail: open.ok ? "bad_url" : open.error };
    if (!open.inHours.includes(want)) return { status: "not_open", wanted: localLabel(want, tz ?? "America/Los_Angeles") ?? new Date(want).toISOString(), slots: open.slots };
    // 2026-11-16 brand guard: never auto-book the SalesCanyon calendar for a non-SalesCanyon thread/deal.
    const brand = await checkBookBrand(env, { org: link.org, dealId: a.dealId });
    if (brand.refuse) return { status: "error", detail: `wrong_brand:${brand.refuse.reason}` };
    const contact = await getDealContact(env, a.dealId);
    if (!contact.ok || !contact.data) return { status: "no_contact", detail: contact.ok ? "no_email" : contact.detail.slice(0, 120) };
    // 2026-10-17 (plqi, 801895): the lead often writes a number in the reply
    // (or signature) that Pipedrive doesn't have; Calendly requires one.
    const phone = contact.data.phone ?? phoneFromText(a.inbound);
    const invitee = { name: contact.data.name, email: contact.data.email, timezone: tz ?? "America/Los_Angeles", phone, website: contact.data.website };
    const done = await performBooking(env, { link, token: open.token, eventType: open.eventType, want, invitee, dealId: a.dealId, agent: a.agent ?? "autobook", now });
    if (!done.ok) return { status: "error", detail: done.detail.slice(0, 160) };
    console.log(`sdr_autobook ${JSON.stringify({ deal_id: a.dealId, pipeline: a.pipelineId, start_time: done.startUtc })}`);
    const res = done.booked.data.reschedule_url;
    return {
      status: "booked", start_time: done.startUtc, lead_local: done.leadLocal,
      reply_text: `You're all set for ${done.leadLocal}. The calendar invite with the meeting link is on its way to your inbox${res ? ` (reschedule here if needed: ${res})` : ""}.`,
    };
  } catch (e) {
    return { status: "error", detail: String(e).slice(0, 160) };
  }
}
