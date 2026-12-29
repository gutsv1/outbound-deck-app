// AE demo reminders (aereminders.ts): runAeReminders() against a real D1 with
// every migration applied. Google's token endpoint, Gmail and Slack are
// stubbed on globalThis.fetch -- no network. The service-account key is a
// throwaway RSA key generated per run, so the JWT signature is verified for
// real against its public half.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  GMAIL_SEND_SCOPE, GMAIL_SEND_URL, TOKEN_URL, buildMime, renderReminder, resetGoogleCaches, runAeReminders,
} from "../aereminders";

// Each case builds its own Miniflare with every migration applied: slow.
vi.setConfig({ testTimeout: 60_000 });

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-10T18:00:00.000Z");
const AE = "remi.lambert@westpeak.example";
const SA = "n8n-ae-mailer@example-project.iam.gserviceaccount.com";
const SLACK = "https://hooks.slack.test/ae-reminders";
/** Calendly's own format: six fractional digits. */
const cal = (ms: number): string => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");

type Row = Record<string, unknown>;
interface Call { url: string; body: string; headers: Record<string, string> }

let pem = "";
let publicKey: CryptoKey;
const open: Harness[] = [];
let calls: Call[] = [];
let tokenReply: () => Response;
let gmailReply: () => Response;

const json = (v: unknown, status = 200): Response =>
  new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  )) as CryptoKeyPair;
  publicKey = pair.publicKey;
  const der = Buffer.from((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer).toString("base64");
  // As copied out of a Google JSON key file: literal "\n" sequences.
  pem = `-----BEGIN PRIVATE KEY-----\\n${der.match(/.{1,64}/g)!.join("\\n")}\\n-----END PRIVATE KEY-----\\n`;
});

beforeEach(() => {
  resetGoogleCaches();
  calls = [];
  tokenReply = () => json({ access_token: "ya29.test-token", expires_in: 3599, token_type: "Bearer" });
  gmailReply = () => json({ id: "gmail-msg-1", threadId: "t-1" });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, body: String(init?.body ?? ""), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (url === TOKEN_URL) return tokenReply();
    if (url === GMAIL_SEND_URL) return gmailReply();
    if (url === SLACK) return new Response("ok");
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const h of open.splice(0)) await h.dispose();
});

async function harness(mode: string | null, extra: Record<string, string> = {}): Promise<Harness> {
  const h = await createHarness();
  open.push(h);
  Object.assign(h.env, { GSA_CLIENT_EMAIL: SA, GSA_PRIVATE_KEY: pem, SLACK_WEBHOOK_AE_REMINDERS: SLACK });
  const settings: Record<string, string> = { ...(mode ? { "ae_reminders.mode": mode } : {}), ...extra };
  for (const [k, v] of Object.entries(settings)) {
    await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, 'test', ?)")
      .bind(k, v, new Date(NOW).toISOString()).run();
  }
  await roster(h, AE, "Remi LamBert", 1);
  return h;
}

async function roster(h: Harness, email: string, name: string, active: number): Promise<void> {
  const t = new Date(NOW).toISOString();
  await h.env.DB.prepare("INSERT INTO ae_roster (email, name, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(email, name, active, t, t).run();
}

let seq = 0;
interface Booking { uri?: string; start: number; received?: number; host?: string; route?: string; invitee?: string; joinUrl?: string | null; location?: string | null }

/** A routed invitee.created row, as the booking drain leaves it. */
async function booking(h: Harness, b: Booking): Promise<string> {
  const uri = b.uri ?? `https://api.calendly.com/scheduled_events/ev-${++seq}`;
  const payload = { payload: { scheduled_event: { location: { type: "custom", location: b.location === undefined ? "https://example-co.zoom.us/my/remi" : b.location } } } };
  await h.env.DB.prepare(
    `INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, route_key, team_slug, start_time,
       invitee_name, invitee_email, invitee_timezone, host_email, host_name, join_url, reschedule_url,
       status, next_attempt_at, payload_json)
     VALUES ('created', ?, ?, 'https://api.calendly.com/event_types/et-1', ?, 'demos-example', ?, 'Anastasia Nebudoku', ?,
       'America/New_York', ?, 'Remi LamBert', ?, 'https://calendly.com/reschedulings/abc', 'done', ?, ?)`,
  ).bind(
    uri, new Date(b.received ?? NOW - 3 * 24 * HOUR).toISOString(), b.route ?? "outbound", cal(b.start),
    b.invitee ?? "anastasia@openuse.example", b.host ?? AE, b.joinUrl ?? null, new Date(NOW).toISOString(), JSON.stringify(payload),
  ).run();
  return uri;
}

async function cancel(h: Harness, uri: string): Promise<void> {
  await h.env.DB.prepare(
    `INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email, status, next_attempt_at)
     VALUES ('canceled', ?, ?, 'https://api.calendly.com/event_types/et-1', ?, 'anastasia@openuse.example', 'done', ?)`,
  ).bind(uri, new Date(NOW).toISOString(), cal(NOW + 24 * HOUR), new Date(NOW).toISOString()).run();
}

const reminders = async (h: Harness): Promise<Row[]> =>
  (await h.env.DB.prepare("SELECT * FROM ae_demo_reminders ORDER BY id").all<Row>()).results ?? [];
const at = (ms: number) => new Date(ms);
const google = () => calls.filter((c) => c.url === TOKEN_URL || c.url === GMAIL_SEND_URL);
const slack = () => calls.filter((c) => c.url === SLACK);

function decodeRaw(call: Call): string {
  const raw = JSON.parse(call.body).raw as string;
  return Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}
function header(mime: string, name: string): string {
  const line = mime.split("\r\n").find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}: `)) ?? "";
  const v = line.slice(name.length + 2);
  return v.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b) => Buffer.from(b, "base64").toString("utf8"));
}
function bodyText(mime: string): string {
  const m = mime.split("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1] ?? "";
  return Buffer.from(m.split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString("utf8");
}

describe("switch", () => {
  it("is off by default: no rows, no Google call", async () => {
    const h = await harness(null);
    await booking(h, { start: NOW + 24 * HOUR });
    const s = await runAeReminders(h.env, at(NOW));
    expect(s.mode).toBe("off");
    expect(await reminders(h)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("shadow records what would be sent and calls nothing", async () => {
    const h = await harness("shadow");
    await booking(h, { start: NOW + 24 * HOUR });
    const s = await runAeReminders(h.env, at(NOW));
    expect(s.shadow).toBe(1);
    const [r] = await reminders(h);
    expect(r).toMatchObject({ kind: "24h", mode: "shadow", status: "shadow", ae_email: AE });
    expect(String(r.subject)).toMatch(/^Your Westpeak demo tomorrow at /);
    expect(calls).toHaveLength(0);
  });

  it("live without the service-account secrets sends nothing", async () => {
    const h = await harness("live");
    Object.assign(h.env, { GSA_CLIENT_EMAIL: undefined, GSA_PRIVATE_KEY: undefined });
    await booking(h, { start: NOW + 24 * HOUR });
    await runAeReminders(h.env, at(NOW));
    expect(await reminders(h)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("a shadow row does not block the live send for the same booking", async () => {
    const h = await harness("shadow");
    await booking(h, { start: NOW + 24 * HOUR });
    await runAeReminders(h.env, at(NOW));
    await h.env.DB.prepare("UPDATE sdr_settings SET value = 'live' WHERE key = 'ae_reminders.mode'").run();
    const s = await runAeReminders(h.env, at(NOW + MIN));
    expect(s.sent).toBe(1);
  });
});

describe("live send as the AE", () => {
  it("signs a gmail.send-only token for the AE and sends From the AE", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR });
    const s = await runAeReminders(h.env, at(NOW));
    expect(s.sent).toBe(1);

    const [tok, send] = google();
    const assertion = new URLSearchParams(tok.body).get("assertion")!;
    const [hdr, claims, sig] = assertion.split(".");
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, Buffer.from(sig, "base64url"), new TextEncoder().encode(`${hdr}.${claims}`));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ iss: SA, sub: AE, scope: GMAIL_SEND_SCOPE, aud: TOKEN_URL });

    expect(send.headers.authorization).toBe("Bearer ya29.test-token");
    const mime = decodeRaw(send);
    expect(header(mime, "From")).toBe(`Remi LamBert <${AE}>`);
    expect(header(mime, "To")).toBe("anastasia@openuse.example");
    expect(header(mime, "Reply-To")).toBe("");
    expect(header(mime, "Subject")).toMatch(/^Your Westpeak demo tomorrow at 1:00 PM EST$/);
    const text = bodyText(mime);
    expect(text).toContain("Hi Anastasia,");
    expect(text).toContain("Join here: https://example-co.zoom.us/my/remi");
    expect(text).toContain("https://calendly.com/reschedulings/abc");
    expect(text.trim().endsWith("Remi LamBert")).toBe(true);

    expect((await reminders(h))[0]).toMatchObject({ status: "sent", gmail_id: "gmail-msg-1", attempts: 1 });
  });

  it("never sends the same reminder twice, then sends the 1h one in its window", async () => {
    const h = await harness("live");
    const start = NOW + 24 * HOUR;
    await booking(h, { start });
    await runAeReminders(h.env, at(NOW));
    await runAeReminders(h.env, at(NOW + MIN));
    await runAeReminders(h.env, at(NOW + 2 * MIN));
    expect(calls.filter((c) => c.url === GMAIL_SEND_URL)).toHaveLength(1);

    const s = await runAeReminders(h.env, at(start - 60 * MIN));
    expect(s.sent).toBe(1);
    const sends = calls.filter((c) => c.url === GMAIL_SEND_URL);
    expect(header(decodeRaw(sends[1]), "Subject")).toBe("Starting soon: your Westpeak demo at 1:00 PM EST");
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(2); // the first token expired hours ago
    expect((await reminders(h)).map((r) => r.kind)).toEqual(["24h", "1h"]);
  });

  it("prefers Calendly's join_url and falls back to 'in your calendar invite'", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR, joinUrl: "https://example-co.zoom.us/j/123" });
    await booking(h, { start: NOW + 24 * HOUR, location: "javascript:alert(1)", invitee: "b@example.org" });
    await runAeReminders(h.env, at(NOW));
    const texts = calls.filter((c) => c.url === GMAIL_SEND_URL).map((c) => bodyText(decodeRaw(c)));
    expect(texts[0]).toContain("Join here: https://example-co.zoom.us/j/123");
    expect(texts[1]).toContain("The meeting link is in your calendar invite.");
    expect(texts[1]).not.toContain("javascript");
    expect(calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(1); // one token per AE per hour
  });
});

describe("who gets nothing", () => {
  it("a canceled (or rescheduled-away) booking", async () => {
    const h = await harness("live");
    const uri = await booking(h, { start: NOW + 24 * HOUR });
    await cancel(h, uri);
    await runAeReminders(h.env, at(NOW));
    expect(await reminders(h)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("a host outside westpeak.example is skipped quietly (the grant cannot send as them)", async () => {
    const h = await harness("live");
    await roster(h, "william.collins@pelicaniq.example", "Sefedus Diroger", 1);
    await booking(h, { start: NOW + 24 * HOUR, host: "william.collins@pelicaniq.example" });
    await runAeReminders(h.env, at(NOW));
    expect((await reminders(h))[0]).toMatchObject({ status: "skipped", skip_reason: "other_domain" });
    expect(calls).toHaveLength(0);
  });

  it("a westpeak.example host not active in the roster is refused and alerted ONCE", async () => {
    const h = await harness("live");
    await roster(h, "jarvis@westpeak.example", "Jarvis Samuel", 0);
    await booking(h, { start: NOW + 24 * HOUR, host: "jarvis@westpeak.example" });
    await booking(h, { start: NOW + 24 * HOUR, host: "ceo@westpeak.example", invitee: "x@example.org" });
    await runAeReminders(h.env, at(NOW));
    await runAeReminders(h.env, at(NOW + MIN));
    const rows = await reminders(h);
    expect(rows.map((r) => r.skip_reason)).toEqual(["ae_not_allowed", "ae_not_allowed"]);
    expect(google()).toHaveLength(0);
    expect(slack()).toHaveLength(2);
    expect(JSON.parse(slack()[0].body).text).not.toContain("expocapture");
  });

  it("routes not enabled (PelicanIQ, Inlume by default)", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR, route: "plq" });
    await runAeReminders(h.env, at(NOW));
    expect(await reminders(h)).toHaveLength(0);
  });

  it("an enabled extra route uses its own brand", async () => {
    const h = await harness("live", { "ae_reminders.routes": "outbound,plq" });
    await booking(h, { start: NOW + 24 * HOUR, route: "plq" });
    await runAeReminders(h.env, at(NOW));
    expect(header(decodeRaw(calls.find((c) => c.url === GMAIL_SEND_URL)!), "Subject")).toMatch(/^Your PelicanIQ demo/);
  });

  it("an internal invitee, and a 1h reminder for a demo booked under 2h before it", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR, invitee: "qa@westpeak.example" });
    await booking(h, { start: NOW + 60 * MIN, received: NOW - 30 * MIN, invitee: "late@example.org" });
    await runAeReminders(h.env, at(NOW));
    expect((await reminders(h)).map((r) => r.skip_reason).sort()).toEqual(["booked_late", "internal_invitee"]);
    expect(google()).toHaveLength(0);
  });

  it("a demo between 65 min and 2h out gets no 24h reminder", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 90 * MIN });
    await runAeReminders(h.env, at(NOW));
    expect(await reminders(h)).toHaveLength(0);
  });
});

describe("failures", () => {
  it("a Gmail 5xx is retried after the backoff and the row ends 'sent'", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR });
    gmailReply = () => json({ error: { message: "backend error" } }, 503);
    await runAeReminders(h.env, at(NOW));
    expect((await reminders(h))[0]).toMatchObject({ status: "failed", dead: 0, attempts: 1, last_error: "gmail_503: backend error" });

    await runAeReminders(h.env, at(NOW + 2 * MIN)); // inside the 5-min backoff
    expect(calls.filter((c) => c.url === GMAIL_SEND_URL)).toHaveLength(1);

    gmailReply = () => json({ id: "gmail-msg-2" });
    await runAeReminders(h.env, at(NOW + 5 * MIN));
    expect((await reminders(h))[0]).toMatchObject({ status: "sent", attempts: 2, gmail_id: "gmail-msg-2", last_error: null });
    expect(slack()).toHaveLength(0);
  });

  it("gives up after MAX_ATTEMPTS and alerts once", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR });
    gmailReply = () => json({}, 500);
    for (const t of [0, 5, 15, 30, 60]) await runAeReminders(h.env, at(NOW + t * MIN));
    expect(calls.filter((c) => c.url === GMAIL_SEND_URL)).toHaveLength(3);
    expect((await reminders(h))[0]).toMatchObject({ status: "failed", dead: 1, attempts: 3 });
    expect(slack()).toHaveLength(1);
  });

  it("invalid_grant (suspended AE) is final at once: no Gmail call, one alert", async () => {
    const h = await harness("live");
    await booking(h, { start: NOW + 24 * HOUR });
    tokenReply = () => json({ error: "invalid_grant", error_description: "Invalid email or User ID" }, 400);
    await runAeReminders(h.env, at(NOW));
    await runAeReminders(h.env, at(NOW + 30 * MIN));
    expect(calls.filter((c) => c.url === GMAIL_SEND_URL)).toHaveLength(0);
    expect((await reminders(h))[0]).toMatchObject({ status: "failed", dead: 1, last_error: "token_invalid_grant" });
    expect(slack()).toHaveLength(1);
  });
});

describe("content safety", () => {
  it("escapes the invitee's name in HTML and drops non-https links", () => {
    const r = renderReminder({
      kind: "24h", brand: "Westpeak", aeName: "Remi", inviteeName: "<img src=x onerror=1> Bob",
      startTime: cal(NOW + 24 * HOUR), timezone: "Not/AZone", meetingUrl: "http://evil.test", rescheduleUrl: "https://ok.test/r", now: at(NOW),
    });
    expect(r.html).not.toContain("<img");
    expect(r.text).toContain("Hi there,");
    expect(r.text).toContain("The meeting link is in your calendar invite.");
    expect(r.subject).toMatch(/P[SD]T$/); // invalid zone falls back to Vancouver
  });

  it("refuses an address that could inject a header", () => {
    expect(() => buildMime({ fromName: "A", fromEmail: AE, to: "a@b.com\r\nBcc: x@y.com", bcc: null, subject: "s", text: "t", html: "h" }))
      .toThrow("bad_address");
  });
});
