// AE demo reminders (2026-12-10). For each booked demo on an enabled route, a
// 24h and a 1h reminder go out FROM the assigned AE's own Gmail: it lands in
// their Sent folder and replies reach them. One Google service account with
// westpeak.example domain-wide delegation (scope gmail.send ONLY) mints a
// short-lived token per AE (JWT sub = the AE's email).
//
// The rules this file exists to hold:
//   - sdr_settings `ae_reminders.mode`: off (default) | shadow | live.
//     shadow records what WOULD be sent and calls nothing outside D1.
//   - Only routes in `ae_reminders.routes` (default "outbound" = Westpeak).
//   - The sender must be an ACTIVE ae_roster AE on a SENDER_DOMAINS domain.
//     DWD lets the key send as ANYONE in the domain; this is the allowlist.
//   - Claim the row before Gmail, mark 'sent' only after Gmail's 200: a
//     repeated or overlapping tick never sends twice.
//   - A canceled booking (incl. the old half of a reschedule) gets nothing.
//   - Never throws out of the tick. Keys and tokens are never logged.

import type { Env } from "./types";
import { postSlackCard } from "./bookingcards";

/** Mailbox domains the delegation covers. A host elsewhere (pelicaniq.example,
 *  bryt.example) is skipped: the westpeak.example grant cannot send as them. */
export const SENDER_DOMAINS: readonly string[] = ["westpeak.example"];

/** route_key -> the brand named in the email. */
export const ROUTE_BRAND: Readonly<Record<string, string>> = {
  outbound: "Westpeak",
  plq: "PelicanIQ",
  inlume: "InlumeMedia",
};

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 24h reminder: due from 24h05m before the demo until 2h before it (a demo
 *  booked less than 24h out gets it right away, as in the design doc). */
export const WINDOW_24H_MAX_MS = 24 * HOUR + 5 * MIN;
export const WINDOW_24H_MIN_MS = 2 * HOUR;
/** 1h reminder: due from 65 min before the demo until 10 min before it. */
export const WINDOW_1H_MAX_MS = 65 * MIN;
export const WINDOW_1H_MIN_MS = 10 * MIN;
/** A demo booked less than this before it starts gets no 1h reminder: the
 *  Calendly confirmation is still fresh in the inbox. */
export const LATE_BOOKING_MS = 2 * HOUR;
export const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [5 * MIN, 10 * MIN];
export const SENDS_PER_TICK = 20;
const CANDIDATE_LIMIT = 100;
const FETCH_TIMEOUT_MS = 10_000;
const FALLBACK_TZ = "America/Vancouver";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

export type ReminderKind = "24h" | "1h";
export type ReminderMode = "off" | "shadow" | "live";
export interface ReminderSettings {
  mode: ReminderMode;
  routes: string[];
  /** Optional audit copy for the first week (`ae_reminders.bcc`). */
  bcc: string | null;
}

const EMAIL_RE = /^[^\s@<>()",;:\\]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
export const isEmail = (s: string | null | undefined): s is string =>
  !!s && s.length <= 254 && EMAIL_RE.test(s);
const domainOf = (email: string): string => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

// ── Settings ───────────────────────────────────────────────────────────────

/** Anything unreadable or unknown reads as OFF / no routes. */
export function parseSettings(rows: readonly { key: string; value: string | null }[]): ReminderSettings {
  const m = new Map(rows.map((r) => [r.key, (r.value ?? "").trim()]));
  const raw = (m.get("ae_reminders.mode") ?? "off").toLowerCase();
  const mode: ReminderMode = raw === "live" || raw === "shadow" ? raw : "off";
  const routes = (m.get("ae_reminders.routes") ?? "outbound")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((r) => Object.prototype.hasOwnProperty.call(ROUTE_BRAND, r));
  const bcc = (m.get("ae_reminders.bcc") ?? "").toLowerCase();
  return { mode, routes, bcc: isEmail(bcc) ? bcc : null };
}

async function readSettings(env: Env): Promise<ReminderSettings> {
  const res = await env.DB.prepare(
    "SELECT key, value FROM sdr_settings WHERE key IN ('ae_reminders.mode', 'ae_reminders.routes', 'ae_reminders.bcc')",
  ).all<{ key: string; value: string }>();
  return parseSettings(res.results ?? []);
}

// ── Timing ─────────────────────────────────────────────────────────────────

/** Which reminder is due for a demo starting at startMs, if any. */
export function dueKind(startMs: number, nowMs: number): ReminderKind | null {
  const d = startMs - nowMs;
  if (d > WINDOW_1H_MIN_MS && d <= WINDOW_1H_MAX_MS) return "1h";
  if (d > WINDOW_24H_MIN_MS && d <= WINDOW_24H_MAX_MS) return "24h";
  return null;
}

function zone(tz: string | null): string {
  if (!tz) return FALLBACK_TZ;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return FALLBACK_TZ;
  }
}

const dayKey = (d: Date, tz: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/** "today" / "tomorrow" / "on Monday, December 15", and "7:30 AM PST", both
 *  in the INVITEE's time zone. */
export function whenPhrase(start: Date, now: Date, tz: string): { day: string; time: string } {
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(start);
  const sd = dayKey(start, tz);
  const day = sd === dayKey(now, tz)
    ? "today"
    : sd === dayKey(new Date(now.getTime() + 24 * HOUR), tz)
      ? "tomorrow"
      : `on ${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric" }).format(start)}`;
  return { day, time };
}

// ── Content ────────────────────────────────────────────────────────────────

export interface ReminderInput {
  kind: ReminderKind;
  brand: string;
  aeName: string;
  inviteeName: string | null;
  startTime: string;
  timezone: string | null;
  meetingUrl: string | null;
  rescheduleUrl: string | null;
  now: Date;
}

/** https only, no whitespace or markup characters. Anything else is dropped
 *  rather than escaped: it goes into an href. */
export function safeUrl(u: string | null | undefined): string | null {
  const s = (u ?? "").trim();
  return s.length > 0 && s.length <= 500 && /^https:\/\/[^\s<>"'`]+$/i.test(s) ? s : null;
}

function firstName(name: string | null): string {
  const first = (name ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().split(/\s+/)[0] ?? "";
  // Letters (any script) with inner ' . - only. Anything else ("<img",
  // an email address, "123") reads as a stranger: "Hi there".
  return first.length <= 40 && /^\p{L}[\p{L}\p{M}'’.-]*$/u.test(first) ? first : "there";
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Seg = string | { href: string };

export function renderReminder(i: ReminderInput): { subject: string; text: string; html: string } {
  const tz = zone(i.timezone);
  const start = new Date(i.startTime);
  const { day, time } = whenPhrase(start, i.now, tz);
  const link = safeUrl(i.meetingUrl);
  const resched = safeUrl(i.rescheduleUrl);
  const mins = Math.round((start.getTime() - i.now.getTime()) / MIN);

  const subject = i.kind === "24h"
    ? `Your ${i.brand} demo ${day} at ${time}`
    : `Starting soon: your ${i.brand} demo at ${time}`;

  const paras: Seg[][] = [[`Hi ${firstName(i.inviteeName)},`]];
  if (i.kind === "24h") {
    paras.push([`Just confirming our ${i.brand} demo ${day} at ${time}. I'll walk you through the platform and we'll look at what fits your goals, so bring any questions you have.`]);
  } else {
    const when = mins >= 50 ? "about an hour from now" : `in about ${mins} minutes`;
    paras.push([`Quick reminder that our ${i.brand} demo starts at ${time}, ${when}.`]);
  }
  paras.push(link ? ["Join here: ", { href: link }] : ["The meeting link is in your calendar invite."]);
  if (i.kind === "24h" && resched) {
    paras.push(["If that time no longer works, you can pick a new one here: ", { href: resched }]);
  }
  paras.push([i.kind === "24h" ? "Talk soon," : "See you shortly,", "\n", i.aeName]);

  const text = paras.map((p) => p.map((s) => (typeof s === "string" ? s : s.href)).join("")).join("\n\n");
  const html = paras
    .map((p) => `<p>${p.map((s) => (typeof s === "string" ? esc(s).replace(/\n/g, "<br>") : `<a href="${esc(s.href)}">${esc(s.href)}</a>`)).join("")}</p>`)
    .join("\n");
  return { subject, text, html };
}

// ── MIME ───────────────────────────────────────────────────────────────────

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

const b64url = (bytes: Uint8Array): string => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encWord = (s: string): string => `=?UTF-8?B?${b64(utf8(s))}?=`;
const wrap76 = (s: string): string => (s.match(/.{1,76}/g) ?? []).join("\r\n");

export interface MimeInput {
  fromName: string;
  fromEmail: string;
  to: string;
  bcc: string | null;
  subject: string;
  text: string;
  html: string;
}

/** RFC 5322 multipart/alternative. Every address is validated by the caller
 *  (isEmail: no whitespace, so no CR/LF header injection); every free-text
 *  header is an encoded-word; bodies are base64. No Reply-To: replies go to
 *  From, which is the AE. From MUST equal the token's sub. */
export function buildMime(m: MimeInput): string {
  for (const a of [m.fromEmail, m.to, ...(m.bcc ? [m.bcc] : [])]) {
    if (!isEmail(a)) throw new Error("bad_address");
  }
  const boundary = `obd-${crypto.randomUUID()}`;
  const part = (type: string, body: string): string =>
    [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap76(b64(utf8(body)))].join("\r\n");
  return [
    `From: ${encWord(m.fromName)} <${m.fromEmail}>`,
    `To: ${m.to}`,
    ...(m.bcc ? [`Bcc: ${m.bcc}`] : []),
    `Subject: ${encWord(m.subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    part("text/plain", m.text),
    part("text/html", m.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** Gmail's `raw`: the whole message, base64url. */
export const rawMessage = (mime: string): string => b64url(utf8(mime));

// ── Google: delegated token per AE ─────────────────────────────────────────

type Outcome = { ok: true; value: string } | { ok: false; retry: boolean; detail: string };

/** Short, printable, URL-free. Never carries a token (callers only pass
 *  Google's error code or message). */
const scrub = (s: string): string =>
  s.replace(/https?:\/\/\S*/gi, "[url]").replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 120);
const errName = (err: unknown): string => (err instanceof Error ? err.name : "Error");

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

let keyCache: { pem: string; key: CryptoKey } | null = null;
const tokenCache = new Map<string, { token: string; exp: number }>();

/** Tests only: forget the imported key and every cached token. */
export function resetGoogleCaches(): void {
  keyCache = null;
  tokenCache.clear();
}

async function signingKey(pem: string): Promise<CryptoKey> {
  if (keyCache?.pem === pem) return keyCache.key;
  const key = await crypto.subtle.importKey(
    "pkcs8", pemToDer(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  keyCache = { pem, key };
  return key;
}

/** The RS256 JWT-bearer assertion: "send as `sub`, gmail.send only". */
export async function signAssertion(clientEmail: string, pem: string, sub: string, nowSec: number): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = { iss: clientEmail, sub, scope: GMAIL_SEND_SCOPE, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 };
  const input = `${b64url(utf8(JSON.stringify(header)))}.${b64url(utf8(JSON.stringify(claims)))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await signingKey(pem), utf8(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const v = await res.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function accessToken(env: Env, sub: string, nowMs: number): Promise<Outcome> {
  const hit = tokenCache.get(sub);
  if (hit && hit.exp - MIN > nowMs) return { ok: true, value: hit.token };
  let assertion: string;
  try {
    assertion = await signAssertion(env.GSA_CLIENT_EMAIL ?? "", env.GSA_PRIVATE_KEY ?? "", sub, Math.floor(nowMs / 1000));
  } catch (err) {
    return { ok: false, retry: false, detail: `key_invalid: ${errName(err)}` };
  }
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, retry: true, detail: `token_network: ${errName(err)}` };
  }
  const body = await readJson(res);
  if (res.ok && typeof body.access_token === "string") {
    const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
    tokenCache.set(sub, { token: body.access_token, exp: nowMs + ttl * 1000 });
    return { ok: true, value: body.access_token };
  }
  const code = typeof body.error === "string" ? body.error : `http_${res.status}`;
  // unauthorized_client: delegation not granted yet (it can take hours after
  // setup) -- worth a retry. invalid_grant: the AE is suspended or deleted --
  // final, and alerted rather than silently skipped.
  const retry = res.status >= 500 || res.status === 429 || code === "unauthorized_client";
  return { ok: false, retry, detail: `token_${scrub(code)}` };
}

async function gmailSend(sub: string, token: string, raw: string): Promise<Outcome> {
  let res: Response;
  try {
    res = await fetch(GMAIL_SEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, retry: true, detail: `gmail_network: ${errName(err)}` };
  }
  const body = await readJson(res);
  if (res.ok) return { ok: true, value: typeof body.id === "string" ? body.id : "" };
  if (res.status === 401) tokenCache.delete(sub);
  const e = body.error as { message?: unknown } | undefined;
  const msg = typeof e?.message === "string" ? `: ${scrub(e.message)}` : "";
  return { ok: false, retry: res.status >= 500 || res.status === 429 || res.status === 401, detail: `gmail_${res.status}${msg}` };
}

// ── Selection ──────────────────────────────────────────────────────────────

interface Candidate {
  id: number;
  event_uri: string;
  route_key: string;
  start_time: string;
  received_at: string;
  invitee_name: string | null;
  invitee_email: string;
  invitee_timezone: string | null;
  join_url: string | null;
  reschedule_url: string | null;
  custom_location: string | null;
  ae_email: string | null;
  ae_name: string | null;
  ae_active: number | null;
  r24_id: number | null; r24_status: string | null; r24_attempts: number | null; r24_next: string | null; r24_dead: number | null;
  r1_id: number | null; r1_status: string | null; r1_attempts: number | null; r1_next: string | null; r1_dead: number | null;
}

/** The sender is the AE the booking drain resolved (ae_email), else the
 *  Calendly host. A canceled row for the same event_uri ends the booking. */
const CANDIDATES_SQL = `
SELECT e.id, e.event_uri, e.route_key, e.start_time, e.received_at, e.invitee_name, e.invitee_email,
       e.invitee_timezone, e.join_url, e.reschedule_url,
       CASE WHEN json_valid(e.payload_json)
            THEN json_extract(e.payload_json, '$.payload.scheduled_event.location.location') END AS custom_location,
       lower(trim(coalesce(e.ae_email, e.host_email))) AS ae_email,
       r.name AS ae_name, r.active AS ae_active,
       a.id AS r24_id, a.status AS r24_status, a.attempts AS r24_attempts, a.next_attempt_at AS r24_next, a.dead AS r24_dead,
       b.id AS r1_id, b.status AS r1_status, b.attempts AS r1_attempts, b.next_attempt_at AS r1_next, b.dead AS r1_dead
  FROM sdr_booking_events e
  LEFT JOIN ae_roster r ON r.email = lower(trim(coalesce(e.ae_email, e.host_email)))
  LEFT JOIN ae_demo_reminders a ON a.event_uri = e.event_uri AND a.kind = '24h' AND a.mode = ?1
  LEFT JOIN ae_demo_reminders b ON b.event_uri = e.event_uri AND b.kind = '1h' AND b.mode = ?1
 WHERE e.kind = 'created' AND e.status <> 'ignored'
   AND e.route_key IN (SELECT value FROM json_each(?2))
   AND e.start_time > ?3 AND e.start_time <= ?4
   AND NOT EXISTS (SELECT 1 FROM sdr_booking_events c WHERE c.kind = 'canceled' AND c.event_uri = e.event_uri)
 ORDER BY e.start_time
 LIMIT ?5`;

export type SkipReason = "other_domain" | "ae_not_allowed" | "internal_invitee" | "bad_invitee_email" | "booked_late";

/** Why this booking must NOT get this reminder, or null if it may. */
export function gate(c: Pick<Candidate, "ae_email" | "ae_active" | "invitee_email" | "start_time" | "received_at">, kind: ReminderKind): SkipReason | null {
  if (!isEmail(c.ae_email)) return "ae_not_allowed";
  if (!SENDER_DOMAINS.includes(domainOf(c.ae_email))) return "other_domain";
  if (c.ae_active !== 1) return "ae_not_allowed";
  const invitee = (c.invitee_email ?? "").trim().toLowerCase();
  if (!isEmail(invitee)) return "bad_invitee_email";
  if (SENDER_DOMAINS.includes(domainOf(invitee))) return "internal_invitee";
  if (kind === "1h" && Date.parse(c.start_time) - Date.parse(c.received_at) < LATE_BOOKING_MS) return "booked_late";
  return null;
}

// ── Writes ─────────────────────────────────────────────────────────────────

interface RowExtra { subject?: string; skip_reason?: SkipReason; attempts?: number }

/** INSERT the (booking, kind, mode) row. True only if THIS call created it:
 *  that is the claim. */
async function insertRow(env: Env, c: Candidate, kind: ReminderKind, mode: "shadow" | "live", status: string, stamp: string, x: RowExtra): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO ae_demo_reminders (event_uri, kind, mode, booking_event_id, route_key, ae_email, invitee_email,
       start_time, subject, status, skip_reason, attempts, dead, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (event_uri, kind, mode) DO NOTHING`,
  ).bind(
    c.event_uri, kind, mode, c.id, c.route_key, c.ae_email ?? "", (c.invitee_email ?? "").trim().toLowerCase(),
    c.start_time, x.subject ?? null, status, x.skip_reason ?? null, x.attempts ?? 0, status === "skipped" ? 1 : 0, stamp, stamp,
  ).run();
  return (res.meta?.changes ?? 0) === 1;
}

/** Re-claim a failed row for its next attempt. Guarded on the attempt count
 *  read, so two overlapping ticks cannot both win. */
async function reclaim(env: Env, id: number, attempts: number, stamp: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE ae_demo_reminders SET status = 'sending', attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND status = 'failed' AND dead = 0 AND attempts = ?`,
  ).bind(stamp, id, attempts).run();
  return (res.meta?.changes ?? 0) === 1;
}

async function alert(env: Env, text: string): Promise<void> {
  const url = (env.SLACK_WEBHOOK_AE_REMINDERS || env.SLACK_WEBHOOK_URL || "").trim();
  if (!url) {
    console.warn(JSON.stringify({ tag: "sdr_ae_reminders", alert: text }));
    return;
  }
  const r = await postSlackCard(url, text);
  if (!r.ok) console.warn(JSON.stringify({ tag: "sdr_ae_reminders", alert_failed: r.detail }));
}

async function deliver(env: Env, c: Candidate, content: { subject: string; text: string; html: string }, bcc: string | null, nowMs: number): Promise<Outcome> {
  const sub = c.ae_email ?? "";
  let raw: string;
  try {
    raw = rawMessage(buildMime({
      fromName: c.ae_name ?? sub, fromEmail: sub, to: c.invitee_email.trim().toLowerCase(), bcc,
      subject: content.subject, text: content.text, html: content.html,
    }));
  } catch {
    return { ok: false, retry: false, detail: "mime_bad_address" };
  }
  const tok = await accessToken(env, sub, nowMs);
  if (!tok.ok) return tok;
  return gmailSend(sub, tok.value, raw);
}

// ── The tick ───────────────────────────────────────────────────────────────

export interface TickSummary {
  mode: ReminderMode;
  considered: number;
  sent: number;
  shadow: number;
  skipped: number;
  failed: number;
}

/** One minute-cron pass. A D1 failure throws (the caller logs it); nothing
 *  else does. */
export async function runAeReminders(env: Env, now: Date = new Date()): Promise<TickSummary> {
  const sum: TickSummary = { mode: "off", considered: 0, sent: 0, shadow: 0, skipped: 0, failed: 0 };
  const s = await readSettings(env);
  sum.mode = s.mode;
  if (s.mode === "off" || s.routes.length === 0) return sum;
  if (s.mode === "live" && (!env.GSA_CLIENT_EMAIL || !env.GSA_PRIVATE_KEY)) {
    console.warn(JSON.stringify({ tag: "sdr_ae_reminders", error: "live_without_service_account" }));
    return sum;
  }

  const nowMs = now.getTime();
  const stamp = now.toISOString();
  const lo = new Date(nowMs + WINDOW_1H_MIN_MS - MIN).toISOString();
  const hi = new Date(nowMs + WINDOW_24H_MAX_MS + MIN).toISOString();
  const rows = (await env.DB.prepare(CANDIDATES_SQL)
    .bind(s.mode, JSON.stringify(s.routes), lo, hi, CANDIDATE_LIMIT)
    .all<Candidate>()).results ?? [];

  let sends = 0;
  for (const c of rows) {
    const kind = dueKind(Date.parse(c.start_time), nowMs);
    if (!kind) continue;
    const ex = kind === "24h"
      ? { id: c.r24_id, status: c.r24_status, attempts: c.r24_attempts ?? 0, next: c.r24_next, dead: c.r24_dead }
      : { id: c.r1_id, status: c.r1_status, attempts: c.r1_attempts ?? 0, next: c.r1_next, dead: c.r1_dead };
    const retrying = ex.id !== null && ex.status === "failed" && ex.dead === 0 && ex.next !== null && Date.parse(ex.next) <= nowMs;
    if (ex.id !== null && !retrying) continue;
    sum.considered++;

    const skip = gate(c, kind);
    if (skip) {
      const fresh = retrying
        ? ((await env.DB.prepare("UPDATE ae_demo_reminders SET status = 'skipped', skip_reason = ?, dead = 1, updated_at = ? WHERE id = ?")
            .bind(skip, stamp, ex.id).run()).meta?.changes ?? 0) === 1
        : await insertRow(env, c, kind, s.mode, "skipped", stamp, { skip_reason: skip });
      if (fresh) {
        sum.skipped++;
        if (skip === "ae_not_allowed") {
          await alert(env, `:warning: ${s.mode === "shadow" ? "[shadow] " : ""}AE demo reminder (${kind}) NOT sent: ${c.ae_email ?? "no AE"} is not an active AE in the Outbound Deck roster. Booking #${c.id}, demo at ${c.start_time}. Add or reactivate them on /ae-load if they should send reminders.`);
        }
      }
      continue;
    }

    const content = renderReminder({
      kind, brand: ROUTE_BRAND[c.route_key] ?? "Westpeak", aeName: c.ae_name ?? c.ae_email ?? "",
      inviteeName: c.invitee_name, startTime: c.start_time, timezone: c.invitee_timezone,
      meetingUrl: safeUrl(c.join_url) ?? safeUrl(c.custom_location), rescheduleUrl: c.reschedule_url, now,
    });

    if (s.mode === "shadow") {
      if (await insertRow(env, c, kind, "shadow", "shadow", stamp, { subject: content.subject })) sum.shadow++;
      continue;
    }

    if (sends >= SENDS_PER_TICK) break;
    const claimed = retrying
      ? await reclaim(env, ex.id as number, ex.attempts, stamp)
      : await insertRow(env, c, kind, "live", "sending", stamp, { subject: content.subject, attempts: 1 });
    if (!claimed) continue;
    sends++;
    const attempts = retrying ? ex.attempts + 1 : 1;
    const r = await deliver(env, c, content, s.bcc, nowMs);
    await settleLive(env, c, kind, r, attempts, nowMs, sum);
  }

  if (sum.considered > 0) console.log(JSON.stringify({ tag: "sdr_ae_reminders", ...sum }));
  return sum;
}

/** 'sent' after Gmail's 200; otherwise 'failed' with a retry slot, or dead
 *  (final, alerted once) when the error cannot heal or attempts ran out. */
async function settleLive(env: Env, c: Candidate, kind: ReminderKind, r: Outcome, attempts: number, nowMs: number, sum: TickSummary): Promise<void> {
  const stamp = new Date(nowMs).toISOString();
  const where = "WHERE event_uri = ? AND kind = ? AND mode = 'live' AND status = 'sending'";
  if (r.ok) {
    await env.DB.prepare(`UPDATE ae_demo_reminders SET status = 'sent', gmail_id = ?, sent_at = ?, last_error = NULL, updated_at = ? ${where}`)
      .bind(r.value || null, stamp, stamp, c.event_uri, kind).run();
    sum.sent++;
    return;
  }
  const dead = !r.retry || attempts >= MAX_ATTEMPTS;
  const next = dead ? null : new Date(nowMs + (RETRY_BACKOFF_MS[attempts - 1] ?? 10 * MIN)).toISOString();
  await env.DB.prepare(`UPDATE ae_demo_reminders SET status = 'failed', dead = ?, next_attempt_at = ?, last_error = ?, updated_at = ? ${where}`)
    .bind(dead ? 1 : 0, next, r.detail, stamp, c.event_uri, kind).run();
  sum.failed++;
  if (dead) {
    await alert(env, `:x: AE demo reminder (${kind}) failed for good after ${attempts} attempt(s): ${r.detail}. Sender ${c.ae_email}, booking #${c.id}, demo at ${c.start_time}.`);
  }
}
