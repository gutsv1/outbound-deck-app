// Draft checks for the agents' reply guard (2026-10-07, Rue's reports):
// a promise of an invite the agent cannot send, and a meeting time outside
// AE working hours (800205: "10:00 AM Taipei" = 7 PM PT). Pure functions;
// replyguard.ts wires them in. Working hours live in types.ts.

import { AE_HOURS_DAYS, AE_HOURS_END_MINUTES, AE_HOURS_START_MINUTES, AE_HOURS_TZ } from "./types";

/** "I'll send the Zoom invite shortly", "invite to follow", "consider it
 *  confirmed": the agent books nothing, so it may promise nothing. */
const PROMISE_RE = new RegExp(
  [
    String.raw`\b(?:i'?ll|i will|we'?ll|we will|i'?m going to|going to|will)\s+(?:also\s+)?(?:send|share|forward|email|set up|arrange)\b[^.!?\n]{0,40}\b(?:invite|invitation|zoom|meet(?:ing)? link|calendar)`,
    String.raw`\b(?:invite|invitation|zoom link|meeting link)\b[^.!?\n]{0,25}\b(?:to follow|coming|shortly|on (?:its|the) way|today|soon)\b`,
    String.raw`\bconsider it (?:confirmed|booked|locked in)\b`,
    String.raw`\b(?:you'?re|you are|we'?re|we are|it'?s|is)\s+(?:all\s+)?(?:booked|confirmed|locked in)\b`,
  ].join("|"),
  "i",
);

export function promisedInvite(outbound: string): string | null {
  const m = PROMISE_RE.exec(outbound.replace(/[‘’]/g, "'"));
  return m ? m[0] : null;
}

/** Zone words an agent writes after a time, to IANA. Longest first. */
const ZONES: [string, string][] = [
  ["pacific", "America/Los_Angeles"], ["pst", "America/Los_Angeles"], ["pdt", "America/Los_Angeles"], ["pt", "America/Los_Angeles"],
  ["arizona", "America/Phoenix"], ["phoenix", "America/Phoenix"], ["mountain", "America/Denver"], ["mst", "America/Denver"], ["mdt", "America/Denver"], ["mt", "America/Denver"],
  ["central", "America/Chicago"], ["cst", "America/Chicago"], ["cdt", "America/Chicago"], ["ct", "America/Chicago"],
  ["eastern", "America/New_York"], ["est", "America/New_York"], ["edt", "America/New_York"], ["et", "America/New_York"],
  ["utc", "UTC"], ["gmt", "UTC"], ["london", "Europe/London"], ["uk", "Europe/London"], ["bst", "Europe/London"],
  ["cet", "Europe/Paris"], ["cest", "Europe/Paris"], ["eet", "Europe/Athens"], ["dubai", "Asia/Dubai"], ["gst", "Asia/Dubai"],
  ["ist", "Asia/Kolkata"], ["india", "Asia/Kolkata"], ["taipei", "Asia/Taipei"], ["taiwan", "Asia/Taipei"],
  ["singapore", "Asia/Singapore"], ["sgt", "Asia/Singapore"], ["hong kong", "Asia/Hong_Kong"], ["hkt", "Asia/Hong_Kong"], ["hk", "Asia/Hong_Kong"], ["china", "Asia/Shanghai"], ["beijing", "Asia/Shanghai"], ["cst china", "Asia/Shanghai"],
  ["manila", "Asia/Manila"], ["pht", "Asia/Manila"], ["tokyo", "Asia/Tokyo"], ["jst", "Asia/Tokyo"],
  ["sydney", "Australia/Sydney"], ["melbourne", "Australia/Melbourne"], ["aest", "Australia/Brisbane"], ["aedt", "Australia/Sydney"], ["brisbane", "Australia/Brisbane"], ["queensland", "Australia/Brisbane"],
  ["perth", "Australia/Perth"], ["awst", "Australia/Perth"], ["adelaide", "Australia/Adelaide"], ["acst", "Australia/Adelaide"], ["acdt", "Australia/Adelaide"],
  ["auckland", "Pacific/Auckland"], ["nzt", "Pacific/Auckland"],
  // 2026-10-27 (Vubipil Uto, deal 802233): "Thursday 11am NZ time" parsed as no
  // zone at all -- "nz" and "new zealand" were missing, so the availability
  // check never ran and a false "doesn't have an opening" went out unchecked.
  ["nz", "Pacific/Auckland"], ["new zealand", "Pacific/Auckland"],
  ["brasília", "America/Sao_Paulo"], ["brasilia", "America/Sao_Paulo"],
  ["brt", "America/Sao_Paulo"], ["sao paulo", "America/Sao_Paulo"],
  ["mexico city", "America/Mexico_City"], ["cdmx", "America/Mexico_City"],
  // 2026-10-18 (plqi, 801986): "Monday 11 AM HST" had no zone, so the offer was
  // never recorded and the lead's pick could not auto-book.
  ["hst", "Pacific/Honolulu"], ["hawaii", "Pacific/Honolulu"], ["honolulu", "Pacific/Honolulu"],
  ["akst", "America/Anchorage"], ["akdt", "America/Anchorage"], ["alaska", "America/Anchorage"],
  ["atlantic", "America/Halifax"], ["adt", "America/Halifax"], ["halifax", "America/Halifax"],
  ["newfoundland", "America/St_Johns"], ["ndt", "America/St_Johns"],
  ["turkey", "Europe/Istanbul"], ["turkish", "Europe/Istanbul"], ["istanbul", "Europe/Istanbul"], ["trt", "Europe/Istanbul"],
  ["pakistan", "Asia/Karachi"], ["pkt", "Asia/Karachi"], ["karachi", "Asia/Karachi"],
  ["sast", "Africa/Johannesburg"], ["south africa", "Africa/Johannesburg"], ["johannesburg", "Africa/Johannesburg"],
  ["lagos", "Africa/Lagos"], ["nigeria", "Africa/Lagos"], ["nairobi", "Africa/Nairobi"], ["kenya", "Africa/Nairobi"],
  // 2026-10-19 (plqi, 802051): "7:00 AM Malaysia time" was not read, so the
  // offer was never recorded for auto-booking. Country and city words.
  ["malaysia", "Asia/Kuala_Lumpur"], ["kuala lumpur", "Asia/Kuala_Lumpur"], ["myt", "Asia/Kuala_Lumpur"],
  ["indonesia", "Asia/Jakarta"], ["jakarta", "Asia/Jakarta"], ["wib", "Asia/Jakarta"], ["bali", "Asia/Makassar"],
  ["thailand", "Asia/Bangkok"], ["bangkok", "Asia/Bangkok"], ["vietnam", "Asia/Ho_Chi_Minh"], ["ict", "Asia/Bangkok"],
  ["korea", "Asia/Seoul"], ["seoul", "Asia/Seoul"], ["kst", "Asia/Seoul"], ["japan", "Asia/Tokyo"],
  ["philippines", "Asia/Manila"], ["bangladesh", "Asia/Dhaka"], ["dhaka", "Asia/Dhaka"], ["sri lanka", "Asia/Colombo"],
  ["saudi", "Asia/Riyadh"], ["riyadh", "Asia/Riyadh"], ["qatar", "Asia/Qatar"], ["doha", "Asia/Qatar"], ["uae", "Asia/Dubai"], ["abu dhabi", "Asia/Dubai"],
  ["israel", "Asia/Jerusalem"], ["egypt", "Africa/Cairo"], ["cairo", "Africa/Cairo"], ["ghana", "Africa/Accra"], ["morocco", "Africa/Casablanca"],
  ["finland", "Europe/Helsinki"], ["helsinki", "Europe/Helsinki"], ["eest", "Europe/Helsinki"], ["greece", "Europe/Athens"], ["athens", "Europe/Athens"],
  ["germany", "Europe/Berlin"], ["berlin", "Europe/Berlin"], ["france", "Europe/Paris"], ["paris", "Europe/Paris"], ["spain", "Europe/Madrid"], ["madrid", "Europe/Madrid"],
  ["italy", "Europe/Rome"], ["netherlands", "Europe/Amsterdam"], ["amsterdam", "Europe/Amsterdam"], ["belgium", "Europe/Brussels"], ["switzerland", "Europe/Zurich"], ["swiss", "Europe/Zurich"],
  ["sweden", "Europe/Stockholm"], ["norway", "Europe/Oslo"], ["denmark", "Europe/Copenhagen"], ["poland", "Europe/Warsaw"], ["warsaw", "Europe/Warsaw"],
  ["portugal", "Europe/Lisbon"], ["lisbon", "Europe/Lisbon"], ["ireland", "Europe/Dublin"], ["dublin", "Europe/Dublin"], ["irish", "Europe/Dublin"],
  ["colombia", "America/Bogota"], ["bogota", "America/Bogota"], ["peru", "America/Lima"], ["chile", "America/Santiago"], ["argentina", "America/Argentina/Buenos_Aires"], ["buenos aires", "America/Argentina/Buenos_Aires"],
];
/** "(Australia/Brisbane)", "America/Mexico_City": the label book-demo returns. */
const IANA_ZONE = String.raw`(?:africa|america|antarctica|asia|atlantic|australia|europe|indian|pacific)\/[a-z_]+(?:\/[a-z_]+)?`;
/** IANA zone as written, if the runtime knows it. */
function ianaZone(word: string): string | null {
  if (!word.includes("/")) return null;
  const name = word.split("/").map((p) => p.split("_").map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join("_")).join("/");
  try { new Intl.DateTimeFormat("en-US", { timeZone: name }); return name; } catch { return null; }
}
/** "GMT-6", "UTC+5:30", "GMT +3" (2026-10-16, plqi: "GMT-6" was read as GMT). */
const OFFSET_ZONE = String.raw`(?:gmt|utc)\s*[+-]\s*\d{1,2}(?::?\d{2})?`;
/** IANA-style zone for a GMT/UTC offset word, or null when it is not one. */
function offsetZone(word: string): string | null {
  const m = /^(?:gmt|utc)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/.exec(word);
  if (!m) return null;
  const h = Number(m[2]), min = m[3] ? Number(m[3]) : 0;
  if (h > 14 || min > 59) return null;
  // Etc/GMT names invert the sign; half-hour offsets use the "+05:30" form.
  if (min === 0) return h === 0 ? "UTC" : `Etc/GMT${m[1] === "+" ? "-" : "+"}${h}`;
  return `${m[1]}${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}
const ZONE_ALT = ZONES.map(([w]) => w.replace(/ /g, "\\s")).sort((a, b) => b.length - a.length).join("|");
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
// 2026-10-27 (Vubipil Uto, 802233): "doesn't have an opening" and "no
// openings" were not decline markers, so with "nz" added as a zone the time
// would have been read as an OFFER. Decline words cover the down-turn.
const DECLINE_AFTER_RE = /^[^.!?\n]{0,25}\b(?:doesn't|does not|won't|will not|isn't|is not|can't|cannot)\s+(?:work|be open|be available|available|open|fit|have\s+(?:an?\s+)?(?:openings?|slots?|availability|times?))|^[^.!?\n]{0,25}\b(?:is|falls?)\s+(?:outside|after|before)\s+(?:our|the)\b|^[^.!?\n]{0,15}\b(?:is|are)\s+(?:taken|booked|unavailable|not available)\b/;
const DECLINE_BEFORE_RE = /\b(?:unfortunately|sadly|instead of|rather than|can't do|cannot do|can't make|not able to do|unable to do)\b[^.!?\n]{0,30}$|\bno\s+(?:openings?|slots?|availability)\b[^.!?\n]{0,30}$/;
const LIMIT_AFTER_RE = /^\s*(?:is|was|would be|will be)\s+(?:our|the)\s+(?:latest|earliest|last|first)\b|^[^.!?\n]{0,20}\b(?:at the latest|at the earliest|or later|or earlier|onwards?)\b/;
const LIMIT_BEFORE_RE = /\b(?:earliest|latest|as early as|as late as|before|after|until|till|no later than|no earlier than|from)\s*(?:is\s*)?$/;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
/** "10:00 AM Taipei", "7pm (PT)", "14:00 CET". Group 4 is the zone. */
const TIME_RE = new RegExp(
  String.raw`\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*\(?\s*(${IANA_ZONE}|${OFFSET_ZONE}|${ZONE_ALT})\b(?:\s+time)?`,
  "gi",
);

/** The zone's UTC offset in minutes at instant `ts`. */
function offsetMinutes(zone: string, ts: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(new Date(ts));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return (Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - ts) / 60_000;
}

/** Wall-clock parts of `ts` in `zone`. */
function wall(zone: string, ts: number): { y: number; mo: number; d: number; dow: number; min: number } {
  const local = new Date(ts + offsetMinutes(zone, ts) * 60_000);
  return { y: local.getUTCFullYear(), mo: local.getUTCMonth(), d: local.getUTCDate(), dow: local.getUTCDay(), min: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

export interface OffHours { text: string; ae_time: string }
export interface OfferedTime { text: string; ts: number }

/** Every time in the draft that lands outside AE hours once converted to
 *  AE_HOURS_TZ. A time needs a zone word to be judged; a weekday or
 *  "tomorrow" within 60 characters before it picks the day, otherwise the
 *  next occurrence of that wall time is used. */
/** 2026-10-18 (plqi, 801999): "10:00 AM, 11:00 AM, or 12:00 PM (your time)"
 *  went out unchecked -- "(your time)" is not a zone, and the first two times
 *  had none. "your time"/"local time" becomes the lead's zone, and a time in a
 *  ", " / " or " list takes the zone written after the last one. */
export function withLeadZone(text: string, leadTz: string | null): string {
  let out = text;
  if (leadTz && localLabel(Date.now(), leadTz)) {
    out = out.replace(/\(?\s*\b(?:your\s+(?:local\s+)?time(?:\s*zone)?|local\s+time)\b\s*\)?/gi, ` ${leadTz} `);
  }
  const T = String.raw`\d{1,2}(?:[:.]\d{2})?\s*[ap]\.?m\.?`;
  const list = new RegExp(String.raw`\b(${T})(\s*,\s*(?:or\s+)?|\s+or\s+)(?=(?:${T}(?:\s*,\s*(?:or\s+)?|\s+or\s+))*${T}\s*\(?\s*(${IANA_ZONE}|${OFFSET_ZONE}|${ZONE_ALT})\b)`, "gi");
  for (let i = 0; i < 6; i++) {
    const next = out.replace(list, (_m, t: string, sep: string, ...rest: unknown[]) => `${t} ${String(rest[0])}${sep}`);
    if (next === out) break;
    out = next;
  }
  return out;
}

export function offHoursTimes(outbound: string, now: Date, all?: OfferedTime[], declined?: OfferedTime[]): OffHours[] {
  const out: OffHours[] = [];
  TIME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TIME_RE.exec(outbound)) !== null) {
    let hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    const ampm = m[3]?.toLowerCase().replace(/\./g, "");
    if (!ampm && !m[2]) continue; // "5 PT" alone is too ambiguous to judge
    if (hour > 23 || minute > 59 || (ampm && (hour < 1 || hour > 12))) continue;
    if (ampm === "pm" && hour !== 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    const word = m[4].toLowerCase().replace(/\s+/g, " ");
    const zone = ianaZone(word) ?? offsetZone(word.replace(/\s+/g, "")) ?? ZONES.find(([w]) => w === word)?.[1];
    if (!zone) continue;
    // 2026-10-19 (Saleout, 802116): "Tuesday, Oct 20 at 11:00 AM PT (1:00 PM your
    // time) or 12:00 PM PT (2:00 PM your time)" put the day >60 chars before the
    // last time. Look back to the start of the sentence (max 220 chars).
    const back = outbound.slice(Math.max(0, m.index - 220), m.index);
    const cut = Math.max(back.lastIndexOf(". "), back.lastIndexOf("? "), back.lastIndexOf("! "), back.lastIndexOf("\n"));
    const before = (cut >= 0 ? back.slice(cut + 1) : back).toLowerCase();
    const today = wall(zone, now.getTime());
    let addDays = 0;
    const dayWord = WEEKDAYS.map((w, i) => ({ i, at: before.lastIndexOf(w) })).filter((x) => x.at >= 0).sort((a, b) => b.at - a.at)[0];
    // 2026-10-17 (Westi, 801934): an explicit date ("Mon, Oct 26 at 3 PM UK")
    // wins over the weekday, which only means "the next one".
    const dateHit = [...before.matchAll(MONTH_DAY_RE)].pop();
    let guess: number;
    if (dateHit) {
      const mo = MONTHS.indexOf(dateHit[1].slice(0, 3).toLowerCase());
      const d = Number(dateHit[2]);
      let y = today.y;
      if (Date.UTC(y, mo, d) < Date.UTC(today.y, today.mo, today.d)) y += 1;
      guess = Date.UTC(y, mo, d, hour, minute);
    } else {
      if (/\btomorrow\b/.test(before)) addDays = 1;
      else if (dayWord) addDays = (dayWord.i - today.dow + 7) % 7;
      else if (hour * 60 + minute <= today.min) addDays = 1;
      guess = Date.UTC(today.y, today.mo, today.d + addDays, hour, minute);
    }
    let ts = guess - offsetMinutes(zone, guess) * 60_000;
    ts = guess - offsetMinutes(zone, ts) * 60_000;
    // 2026-10-17 (Westi, 801908): a time the draft turns down ("4 PM IST
    // doesn't work for our team", "unfortunately 4 PM isn't open") is not an
    // offer; skip it for both the off-hours and the availability checks.
    // 2026-10-27 (Vubipil Uto, 802233): the turned-down time is still the
    // draft's claim about the calendar, so `declined` collects it for the
    // false-unavailable check: "Thursday 11am NZ doesn't have an opening"
    // went out while Calendly HAD that slot, and nothing looked at it.
    const after = outbound.slice(m.index + m[0].length, m.index + m[0].length + 50).toLowerCase();
    if (DECLINE_AFTER_RE.test(after) || DECLINE_BEFORE_RE.test(before.slice(-40))) {
      declined?.push({ text: m[0].trim(), ts });
      continue;
    }
    // 2026-10-19 (plqi, 802064): "6:00 AM Jakarta time is our latest start"
    // and "after 3 PM" describe a limit, not an offered slot.
    if (LIMIT_AFTER_RE.test(after) || LIMIT_BEFORE_RE.test(before.slice(-25))) continue;
    all?.push({ text: m[0].trim(), ts });
    const ae = wall(AE_HOURS_TZ, ts);
    const inside = AE_HOURS_DAYS.includes(ae.dow) && ae.min >= AE_HOURS_START_MINUTES && ae.min + 30 <= AE_HOURS_END_MINUTES;
    if (!inside) {
      const hh = Math.floor(ae.min / 60), mm = String(ae.min % 60).padStart(2, "0");
      out.push({ text: m[0].trim(), ae_time: `${WEEKDAYS[ae.dow]} ${hh}:${mm} ${AE_HOURS_TZ}` });
    }
  }
  return out;
}

/** True when a meeting starting at `ts` and lasting `minutes` sits inside
 *  AE hours. Shared with the Calendly booking endpoint. */
export function insideAeHours(ts: number, minutes = 30): boolean {
  const ae = wall(AE_HOURS_TZ, ts);
  return AE_HOURS_DAYS.includes(ae.dow) && ae.min >= AE_HOURS_START_MINUTES && ae.min + minutes <= AE_HOURS_END_MINUTES;
}

/** "Thursday, Oct 8, 10:00 AM" in `zone`; null for an unknown zone. */
export function localLabel(ts: number, zone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ts));
  } catch {
    return null;
  }
}

/** Every meeting time named in a draft (zone word required), as instants. */
export function offeredTimes(outbound: string, now: Date): OfferedTime[] {
  const all: OfferedTime[] = [];
  offHoursTimes(outbound, now, all);
  return all;
}

/** 2026-10-18 (Saleout, 802038): "Monday, Oct 20" went out when Oct 20 was a
 *  Tuesday. Returns each "weekday, Month D" pair whose weekday is wrong. */
export function weekdayDateMismatches(text: string, now: Date): string[] {
  const out: string[] = [];
  const re = /\b(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?\.?,?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  for (const m of text.matchAll(re)) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    const d = Number(m[3]);
    if (mo < 0 || d < 1 || d > 31) continue;
    let y = now.getUTCFullYear();
    if (Date.UTC(y, mo, d) < Date.UTC(y, now.getUTCMonth(), now.getUTCDate()) - 86400_000) y += 1;
    const actual = days[new Date(Date.UTC(y, mo, d)).getUTCDay()];
    if (m[1].slice(0, 3).toLowerCase() !== actual) out.push(`${m[0]} (that date is a ${["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][days.indexOf(actual)]})`);
  }
  return out;
}
