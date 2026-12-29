// POST /api/webhooks/calendly -- the Calendly booking receiver (spec 4.1).
//
// RECORD, THEN PROCESS. This route verifies the signature, normalises the
// envelope and runs ONE `INSERT ... ON CONFLICT(kind, event_uri) DO NOTHING`,
// then answers. It never calls Calendly, Pipedrive or Slack: the minute-cron
// drain (bookingflow.ts) does all of that, including routing by team slug.
// A request-path upstream call would make Calendly's delivery hostage to a
// third party and retry-storm us during an outage.
//
// The rules the file exists to hold:
//   - Fail closed (R-4): no signing key -> 403 for every request.
//   - Size before HMAC: the 64 KB cap is checked on Content-Length AND on
//     the bytes actually read, so a lying header buys nothing.
//   - Auth before body: a bad signature on bad JSON is 403, not 400.
//   - The signature covers "<t>.<raw body bytes>"; crypto.subtle.verify is
//     the constant-time compare. Tolerance is inclusive: 180 s back
//     (GAP-HOOK-3), 60 s forward.
//   - Anything Calendly cannot fix by retrying answers 200 (other event
//     kinds, malformed payloads incl. a missing event_type, GAP-HOOK-1).
//     Only a D1 failure answers 500 (index.ts), so Calendly retries THAT.
//   - The row is write-once: a redelivery, even with a different body,
//     never touches the stored row.
//   - payload_json is capped at 16 KB and always valid JSON; an oversize
//     envelope is stored as a truncated wrapper plus the
//     `payload_truncated` warning, and the normalised columns are always
//     stored in full (GAP-HOOK-6).
//   - Logs (tag sdr_calendly_hook) never carry the key or the signature.
//
// Imports ./types and ./ingest only (never ./deals or ./media: cycle rule).

import type { Env } from "./types";
import {
  BOOKING_EVENT_SETTLE_SECONDS,
  BOOKING_PAYLOAD_MAX_BYTES,
  CALENDLY_SIGNATURE_FUTURE_SECONDS,
  CALENDLY_SIGNATURE_TOLERANCE_SECONDS,
  CALENDLY_WEBHOOK_MAX_BYTES,
} from "./types";
import { recordRejection } from "./ingest";

const ROUTE = "calendly-webhook" as const;
const LOG_TAG = "sdr_calendly_hook";
const SIGNATURE_HEADER = "Calendly-Webhook-Signature";

/** Calendly event -> ledger kind. Everything else is acknowledged and dropped. */
const KINDS: Readonly<Record<string, BookingKind>> = {
  "invitee.created": "created",
  "invitee.canceled": "canceled",
};

export type BookingKind = "created" | "canceled";

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: "signature_missing" | "signature_mismatch" | "signature_stale" };

function json(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// -- Signature ----------------------------------------------------------------

interface ParsedSignature {
  /** The timestamp exactly as sent: it is what was signed. */
  t: string;
  v1: Uint8Array[];
}

/** `t=<unix s>,v1=<hex>`, tolerant of whitespace, pair order and unknown
 *  pairs (CALHOOK-U-005). Several v1 pairs are allowed (key rotation); any
 *  one may match. No usable t or v1 -> null, reported as signature_missing
 *  (CALHOOK-U-004). Never throws on garbage (HOOK-SIG-009). */
export function parseCalendlySignature(header: string | null): ParsedSignature | null {
  if (!header) return null;
  let t: string | null = null;
  const v1: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && /^\d{1,12}$/.test(v)) t = v;
    if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) v1.push(hexBytes(v));
  }
  return t !== null && v1.length > 0 ? { t, v1 } : null;
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Pure apart from WebCrypto. The HMAC is checked FIRST, so `stale` only
 *  ever describes a genuine-but-old delivery (a replay); a swapped
 *  timestamp on a captured signature is a mismatch (HOOK-SIG-008). */
export async function verifyCalendlySignature(
  header: string | null,
  rawBody: string | Uint8Array,
  key: string,
  nowSec: number,
): Promise<SignatureCheck> {
  const sig = parseCalendlySignature(header);
  if (!sig) return { ok: false, reason: "signature_missing" };
  const enc = new TextEncoder();
  const body = typeof rawBody === "string" ? enc.encode(rawBody) : rawBody;
  const prefix = enc.encode(`${sig.t}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  let match = false;
  for (const v of sig.v1) {
    if (await crypto.subtle.verify("HMAC", cryptoKey, v, signed)) match = true;
  }
  if (!match) return { ok: false, reason: "signature_mismatch" };
  const age = Math.floor(nowSec) - Number(sig.t);
  if (age > CALENDLY_SIGNATURE_TOLERANCE_SECONDS || age < -CALENDLY_SIGNATURE_FUTURE_SECONDS) {
    return { ok: false, reason: "signature_stale" };
  }
  return { ok: true };
}

// -- Normalisation (spec 6.3) -------------------------------------------------

/** One sdr_booking_events row, as the receiver writes it. Column names. */
export interface NormalisedBooking {
  kind: BookingKind;
  event_uri: string;
  invitee_uri: string;
  old_invitee_uri: string | null;
  rescheduled: 0 | 1;
  calendly_created_at: string | null;
  event_type_uri: string;
  event_name: string | null;
  start_time: string;
  end_time: string | null;
  invitee_name: string | null;
  invitee_email: string;
  invitee_timezone: string | null;
  phone: string | null;
  website: string | null;
  host_email: string | null;
  host_name: string | null;
  join_url: string | null;
  reschedule_url: string | null;
  cancel_url: string | null;
  canceled_by: string | null;
  cancel_reason: string | null;
  canceler_type: string | null;
}

const PHONE_MAX = 40;
const WEBSITE_MAX = 200;
/** Free text (names, cancel reasons) is capped so one row stays small. */
const TEXT_MAX = 500;
const PHONE_Q = /phone|mobile|whatsapp/i;
const WEBSITE_Q = /web\s?site|url|domain/i;

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
}

/** Trimmed non-empty string, else null. */
function str(v: unknown, max?: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s === "") return null;
  return max === undefined ? s : s.slice(0, max);
}

/** First Q&A whose question matches and whose answer is non-empty
 *  (CALHOOK-U-007). */
function answer(qa: unknown, re: RegExp): string | null {
  if (!Array.isArray(qa)) return null;
  for (const item of qa) {
    const o = obj(item);
    if (!o || typeof o.question !== "string" || !re.test(o.question)) continue;
    const a = str(o.answer);
    if (a !== null) return a;
  }
  return null;
}

/** The envelope's ledger kind, or null for any other Calendly event. */
export function calendlyEventKind(envelope: unknown): BookingKind | null {
  const ev = obj(envelope)?.event;
  return typeof ev === "string" && Object.hasOwn(KINDS, ev) ? KINDS[ev] : null;
}

/** Pure. null = malformed: not an object, not a booking event, or missing
 *  any of scheduled_event.uri, payload.uri, payload.email, a parseable
 *  start_time, or scheduled_event.event_type (GAP-HOOK-1: the column is
 *  NOT NULL, and an INSERT that throws would 500 the same body forever). */
export function normaliseCalendlyEvent(envelope: unknown): NormalisedBooking | null {
  const kind = calendlyEventKind(envelope);
  const env = obj(envelope);
  const p = obj(env?.payload);
  const se = obj(p?.scheduled_event);
  if (!kind || !env || !p || !se) return null;

  const eventUri = str(se.uri);
  const inviteeUri = str(p.uri);
  const email = str(p.email)?.toLowerCase() ?? null;
  const start = str(se.start_time);
  const eventType = str(se.event_type);
  if (!eventUri || !inviteeUri || !email || !start || !eventType) return null;
  if (Number.isNaN(Date.parse(start))) return null;

  const host = Array.isArray(se.event_memberships) ? obj(se.event_memberships[0]) : null;
  const cancel = obj(p.cancellation);
  const phone = answer(p.questions_and_answers, PHONE_Q) ?? str(p.text_reminder_number);
  const website = answer(p.questions_and_answers, WEBSITE_Q);

  return {
    kind,
    event_uri: eventUri,
    invitee_uri: inviteeUri,
    old_invitee_uri: str(p.old_invitee),
    rescheduled: p.rescheduled === true ? 1 : 0,
    calendly_created_at: str(env.created_at),
    event_type_uri: eventType,
    event_name: str(se.name, TEXT_MAX),
    start_time: start,
    end_time: str(se.end_time),
    invitee_name: str(p.name, TEXT_MAX),
    invitee_email: email,
    invitee_timezone: str(p.timezone),
    phone: phone === null ? null : phone.slice(0, PHONE_MAX),
    website: website === null ? null : website.slice(0, WEBSITE_MAX),
    host_email: str(host?.user_email)?.toLowerCase() ?? null,
    host_name: str(host?.user_name, TEXT_MAX),
    join_url: str(obj(se.location)?.join_url),
    reschedule_url: str(p.reschedule_url),
    cancel_url: str(p.cancel_url),
    canceled_by: str(cancel?.canceled_by, TEXT_MAX),
    cancel_reason: str(cancel?.reason, TEXT_MAX),
    canceler_type: str(cancel?.canceler_type),
  };
}

// -- Storage bounds -----------------------------------------------------------

function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** The stored payload_json: the envelope re-serialised (so always valid
 *  JSON) when it fits in BOOKING_PAYLOAD_MAX_BYTES; otherwise a wrapper
 *  `{"truncated":true,"bytes":N,"raw":"<longest prefix that fits>"}`, still
 *  valid JSON and still <= the cap (GAP-HOOK-6, HOOK-NORM-007). */
export function boundPayload(
  envelope: unknown,
  max: number = BOOKING_PAYLOAD_MAX_BYTES,
): { payload_json: string; truncated: boolean } {
  const full = JSON.stringify(envelope);
  const bytes = utf8Bytes(full);
  if (bytes <= max) return { payload_json: full, truncated: false };
  const wrap = (n: number): string => {
    let cut = full.slice(0, n);
    // Never end on half a surrogate pair.
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return JSON.stringify({ truncated: true, bytes, raw: cut });
  };
  let lo = 0;
  let hi = full.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(wrap(mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  return { payload_json: wrap(lo), truncated: true };
}

/** Reads at most `max` bytes. null = the body is larger, whatever
 *  Content-Length claimed (HOOK-RT-005); reading stops there. */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

// -- Route --------------------------------------------------------------------

export async function handleCalendlyWebhook(
  request: Request,
  env: Env,
  now: Date = new Date(),
): Promise<Response> {
  const reject = async (code: string, status: number, error: string, detail?: string, loud = false) => {
    await recordRejection(env, ROUTE, code, detail === undefined ? {} : { detail }, loud);
    return json({ ok: false, error }, status);
  };

  if (request.method !== "POST") {
    return reject("method_not_allowed", 405, "method_not_allowed", request.method);
  }
  // Fail closed. Trimmed: a secret pasted with a trailing newline is the
  // same secret, and whitespace-only is unset.
  const key = env.CALENDLY_WEBHOOK_SIGNING_KEY?.trim();
  if (!key) return reject("signing_key_unset", 403, "unauthorized", undefined, true);

  const declared = request.headers.get("Content-Length")?.trim() ?? "";
  if (/^\d+$/.test(declared) && Number(declared) > CALENDLY_WEBHOOK_MAX_BYTES) {
    return reject("payload_too_large", 413, "payload_too_large", `declared ${declared}`);
  }
  const body = await readCapped(request, CALENDLY_WEBHOOK_MAX_BYTES);
  if (body === null) return reject("payload_too_large", 413, "payload_too_large", "read");

  const header = request.headers.get(SIGNATURE_HEADER);
  const sig = await verifyCalendlySignature(header, body, key, now.getTime() / 1000);
  if (!sig.ok) {
    // HOW it failed, never the header itself.
    const detail = sig.reason === "signature_missing" ? (header ? "unparsable" : "absent") : undefined;
    return reject(sig.reason, 403, "unauthorized", detail);
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return reject("invalid_json", 400, "invalid_json");
  }
  if (obj(envelope) && calendlyEventKind(envelope) === null) {
    return json({ ok: true, ignored: "event_kind" }, 200);
  }
  const row = normaliseCalendlyEvent(envelope);
  if (!row) {
    await recordRejection(env, ROUTE, "payload_malformed", {}, false);
    return json({ ok: true, ignored: "malformed" }, 200);
  }

  const { payload_json, truncated } = boundPayload(envelope);
  const values: Record<string, string | number | null> = {
    ...row,
    received_at: now.toISOString(),
    next_attempt_at: new Date(now.getTime() + BOOKING_EVENT_SETTLE_SECONDS * 1000).toISOString(),
    // NULL when there is nothing to warn about; the drain appends.
    warnings: truncated ? JSON.stringify(["payload_truncated"]) : null,
    payload_json,
  };
  const cols = Object.keys(values);
  // A throw here (D1 down) propagates: index.ts answers 500 and Calendly
  // retries the delivery, which is what we want (HOOK-RT-017).
  const res = await env.DB.prepare(
    `INSERT INTO sdr_booking_events (${cols.join(", ")})
     VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT(kind, event_uri) DO NOTHING`,
  )
    .bind(...cols.map((c) => values[c]))
    .run();

  if (res.meta.changes === 1) {
    const id = Number(res.meta.last_row_id);
    console.log(`${LOG_TAG} ${JSON.stringify({ recorded: id, kind: row.kind, truncated })}`);
    return json({ ok: true, recorded: true, id }, 200);
  }
  // Same (kind, event_uri) already stored: write-once, whatever this body says.
  const existing = await env.DB.prepare(
    "SELECT id FROM sdr_booking_events WHERE kind = ? AND event_uri = ?",
  )
    .bind(row.kind, row.event_uri)
    .first<{ id: number }>();
  if (!existing) throw new Error("calendly_hook_duplicate_without_row");
  console.log(`${LOG_TAG} ${JSON.stringify({ duplicate: existing.id, kind: row.kind })}`);
  return json({ ok: true, recorded: false, duplicate: true, id: existing.id }, 200);
}
