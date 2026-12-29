// Calendly webhook receiver, ROUTE half: POST
// /api/webhooks/calendly through the real router on Miniflare D1.
//
// Spec 12.1 CALHOOK-U-010..021 and the test plan's HOOK-RT-001..021: route
// placement above the session gate and the CR-7 cross-origin check, the
// response table (spec 4.1), the 64 KB cap (honest, lying and missing
// Content-Length, the exact boundary), the write-once idempotent insert
// (repeat, different-body and concurrent redeliveries), a D1 outage -> 500
// -> retry lands, zero outbound fetches, and nothing secret in the logs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { createAuthHarness } from "./helpers/auth";
import {
  bookingRows,
  calendlyEnvelope,
  calendlyHmac,
  calendlyRequest,
  nowSec,
  signCalendly,
  SIGNING_KEY,
  WEBHOOK_URL,
  withBookingEnv,
} from "./helpers/bookingstub";
import { handleCalendlyWebhook } from "../calendlyhook";

let h: Harness;
let logs: string[];

beforeEach(async () => {
  h = await createHarness(true, true);
  withBookingEnv(h);
  logs = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await h.dispose();
});

const send = (body?: unknown, o?: Parameters<typeof calendlyRequest>[1]) => h.fetch(calendlyRequest(body, o));
const bodyOf = async (res: Response) => (await res.json()) as Record<string, unknown>;
const rejectionCodes = async () =>
  (await h.rejections()).filter((r) => r.route === "calendly-webhook").map((r) => `${r.code}:${r.hits}`).sort();

/** A signed envelope padded with an extra envelope key to exactly `bytes`. */
function paddedBody(bytes: number): string {
  const base = JSON.stringify({ ...calendlyEnvelope(), pad: "" });
  const pad = "x".repeat(bytes - new TextEncoder().encode(base).length);
  const out = JSON.stringify({ ...calendlyEnvelope(), pad });
  expect(new TextEncoder().encode(out).length).toBe(bytes);
  return out;
}

describe("placement and guards", () => {
  it("CALHOOK-U-010 / HOOK-RT-001: no cookie, no bearer is not 401; it records", async () => {
    const res = await send();
    expect(res.status).not.toBe(401);
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true, recorded: true, id: 1 });
  });

  it("CALHOOK-U-011 / HOOK-RT-002: non-POST methods get 405, not 401", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await send(undefined, { method });
      expect(res.status, method).toBe(405);
      expect(await bodyOf(res)).toEqual({ ok: false, error: "method_not_allowed" });
    }
    expect(await bookingRows(h)).toHaveLength(0);
  });

  it("CALHOOK-U-012 / HOOK-RT-003: signing key unset -> 403 for a validly signed delivery, counted", async () => {
    withBookingEnv(h, { signingKey: null });
    const res = await send();
    expect(res.status).toBe(403);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "unauthorized" });
    // Whitespace-only is unset too.
    withBookingEnv(h, { signingKey: "  \n" });
    expect((await send(undefined, { key: "  \n" })).status).toBe(403);
    expect(await rejectionCodes()).toEqual(["signing_key_unset:2"]);
    expect(await bookingRows(h)).toHaveLength(0);
  });

  it("HOOK-RT-003: a key stored with a trailing newline is the same key", async () => {
    withBookingEnv(h, { signingKey: `${SIGNING_KEY}\n` });
    expect((await send()).status).toBe(200);
  });

  it("HOOK-RT-018: Calendly's Origin / Sec-Fetch-Site and a query string do not trip CR-7", async () => {
    const raw = JSON.stringify(calendlyEnvelope());
    const res = await h.fetch(new Request(`${WEBHOOK_URL}?source=calendly`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://calendly.com",
        "Sec-Fetch-Site": "cross-site",
        "Calendly-Webhook-Signature": signCalendly(raw),
      },
      body: raw,
    }));
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toMatchObject({ ok: true, recorded: true });
  });
});

describe("64 KB cap", () => {
  it("CALHOOK-U-013 / HOOK-RT-004: a 65 KB body is 413 and the HMAC is never computed", async () => {
    const verify = vi.spyOn(crypto.subtle, "verify");
    const raw = paddedBody(65 * 1024);
    const res = await send(raw);
    expect(res.status).toBe(413);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "payload_too_large" });
    expect(verify).not.toHaveBeenCalled();
    expect(await rejectionCodes()).toEqual(["payload_too_large:1"]);
    expect(await bookingRows(h)).toHaveLength(0);
  });

  it("HOOK-RT-005: a lying Content-Length does not let an oversize body in", async () => {
    const verify = vi.spyOn(crypto.subtle, "verify");
    const raw = paddedBody(70_000);
    const req = calendlyRequest(raw, { headers: { "Content-Length": "100" } });
    expect(req.headers.get("Content-Length")).toBe("100");
    const res = await h.fetch(req);
    expect(res.status).toBe(413);
    expect(verify).not.toHaveBeenCalled();
    // Refused by the bytes read, not by the (lying) header.
    expect(String((await h.rejections())[0].last_detail)).toContain('"detail":"read"');
  });

  it("HOOK-RT-005: an oversize streamed body with no Content-Length is 413", async () => {
    const verify = vi.spyOn(crypto.subtle, "verify");
    const bytes = new TextEncoder().encode(paddedBody(70_000));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 8192) c.enqueue(bytes.slice(i, i + 8192));
        c.close();
      },
    });
    const req = new Request(WEBHOOK_URL, {
      method: "POST",
      headers: { "Calendly-Webhook-Signature": signCalendly(bytes) },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(req.headers.get("Content-Length")).toBeNull();
    const res = await h.fetch(req);
    expect(res.status).toBe(413);
    expect(verify).not.toHaveBeenCalled();
  });

  it("HOOK-RT-006 / GAP-HOOK-6: exactly 65,536 bytes is accepted; payload truncated + flagged, columns whole", async () => {
    const res = await send(paddedBody(65_536));
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toMatchObject({ ok: true, recorded: true });
    const [row] = await bookingRows(h);
    expect(row.warnings).toBe('["payload_truncated"]');
    const stored = String(row.payload_json);
    expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(16_384);
    expect(JSON.parse(stored)).toMatchObject({ truncated: true, bytes: 65_536 });
    expect(row).toMatchObject({
      invitee_email: "dana@harborbakeryco.example",
      phone: "+1 604-555-0148",
      website: "harborbakeryco.example",
      host_email: "mark.ratner@westpeak.example",
      event_type_uri: "https://api.calendly.com/event_types/ET789",
    });
  });

  it("HOOK-RT-006: 65,537 bytes is refused", async () => {
    expect((await send(paddedBody(65_537))).status).toBe(413);
  });
});

describe("response table", () => {
  it("CALHOOK-U-014 / HOOK-RT-007: bad signature + invalid JSON is 403, not 400", async () => {
    const res = await send("{not json", { signature: `t=${nowSec()},v1=${"0".repeat(64)}` });
    expect(res.status).toBe(403);
    expect(await rejectionCodes()).toEqual(["signature_mismatch:1"]);
  });

  it("CALHOOK-U-015 / HOOK-RT-008: good signature + invalid JSON is 400 invalid_json", async () => {
    const res = await send("{not json");
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "invalid_json" });
    expect(await rejectionCodes()).toEqual(["invalid_json:1"]);
  });

  it("CALHOOK-U-016 / HOOK-RT-009: other event kinds are acknowledged, no row, not counted", async () => {
    for (const event of ["routing_form_submission.created", "invitee_no_show.created", undefined]) {
      const res = await send(calendlyEnvelope("created", { envelope: { event } }));
      expect(res.status).toBe(200);
      expect(await bodyOf(res)).toEqual({ ok: true, ignored: "event_kind" });
    }
    expect(await bookingRows(h)).toHaveLength(0);
    expect(await rejectionCodes()).toEqual([]);
  });

  it("HOOK-RT-010 / GAP-HOOK-1: malformed bookings get 200 ignored:malformed, counted, no row", async () => {
    const bodies = [
      calendlyEnvelope("created", { scheduled_event: { event_type: null } }),
      calendlyEnvelope("canceled", { payload: { email: "" } }),
      [],
      null,
      "\"just a string\"",
    ];
    for (const b of bodies) {
      const res = await send(typeof b === "string" ? b : JSON.stringify(b));
      expect(res.status, JSON.stringify(b)).toBe(200);
      expect(await bodyOf(res)).toEqual({ ok: true, ignored: "malformed" });
    }
    expect(await bookingRows(h)).toHaveLength(0);
    expect(await rejectionCodes()).toEqual(["payload_malformed:5"]);
  });

  it("CALHOOK-U-003 via the route: stale and future timestamps are 403 signature_stale", async () => {
    expect((await send(undefined, { t: nowSec() - 3600 })).status).toBe(403);
    expect((await send(undefined, { t: nowSec() + 600 })).status).toBe(403);
    expect((await send(undefined, { signature: null })).status).toBe(403);
    expect(await rejectionCodes()).toEqual(["signature_missing:1", "signature_stale:2"]);
  });
});

describe("idempotent record", () => {
  it("CALHOOK-U-017 / HOOK-RT-011: a valid invitee.created is one pending row, settle = now + 60 s", async () => {
    const now = new Date();
    const raw = JSON.stringify(calendlyEnvelope());
    const req = calendlyRequest(raw, { t: Math.floor(now.getTime() / 1000) });
    const res = await handleCalendlyWebhook(req, h.env, now);
    expect(await bodyOf(res)).toEqual({ ok: true, recorded: true, id: 1 });
    const rows = await bookingRows(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 1,
      kind: "created",
      status: "pending",
      attempts: 0,
      received_at: now.toISOString(),
      next_attempt_at: new Date(now.getTime() + 60_000).toISOString(),
      invitee_email: "dana@harborbakeryco.example",
      source: null,
      route_key: null,
      team_slug: null,
      warnings: null,
      last_error: null,
    });
    expect(JSON.parse(String(rows[0].payload_json))).toEqual(JSON.parse(raw));
  });

  it("CALHOOK-U-018 / HOOK-RT-012: the same body twice is one row, byte-unchanged", async () => {
    const raw = JSON.stringify(calendlyEnvelope());
    expect(await bodyOf(await send(raw))).toEqual({ ok: true, recorded: true, id: 1 });
    const before = JSON.stringify(await bookingRows(h));
    const again = await send(raw);
    expect(again.status).toBe(200);
    expect(await bodyOf(again)).toEqual({ ok: true, recorded: false, duplicate: true, id: 1 });
    expect(JSON.stringify(await bookingRows(h))).toBe(before);
  });

  it("HOOK-RT-019: a redelivery with a different body never overwrites the stored row", async () => {
    await send(calendlyEnvelope());
    const before = JSON.stringify(await bookingRows(h));
    const variant = calendlyEnvelope("created", {
      inv: "INV777",
      envelope: { created_at: "2026-10-30T17:10:00.000000Z" },
      payload: { email: "someone.else@example.test", name: "Someone Else" },
    });
    expect(await bodyOf(await send(variant))).toEqual({ ok: true, recorded: false, duplicate: true, id: 1 });
    expect(JSON.stringify(await bookingRows(h))).toBe(before);
  });

  it("HOOK-RT-020: two identical deliveries at the same moment store one row", async () => {
    const raw = JSON.stringify(calendlyEnvelope());
    const res = await Promise.all([send(raw), send(raw), send(raw)]);
    const bodies = await Promise.all(res.map(bodyOf));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(bodies.filter((b) => b.recorded === true)).toHaveLength(1);
    expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(2);
    expect(new Set(bodies.map((b) => b.id))).toEqual(new Set([1]));
    expect(await bookingRows(h)).toHaveLength(1);
  });

  it("CALHOOK-U-019 / HOOK-RT-013: invitee.canceled for the same meeting is its own row", async () => {
    await send(calendlyEnvelope("created"));
    const res = await send(calendlyEnvelope("canceled", { payload: { rescheduled: true } }));
    expect(await bodyOf(res)).toEqual({ ok: true, recorded: true, id: 2 });
    const rows = await bookingRows(h);
    expect(rows.map((r) => [r.kind, r.event_uri])).toEqual([
      ["created", "https://api.calendly.com/scheduled_events/EV123"],
      ["canceled", "https://api.calendly.com/scheduled_events/EV123"],
    ]);
    expect(rows[1]).toMatchObject({ rescheduled: 1, cancel_reason: "Need to move it", status: "pending" });
  });
});

describe("isolation, logs and failure", () => {
  it("CALHOOK-U-020 / HOOK-RT-014: the route makes zero outbound fetches", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("the webhook must not call out");
    });
    vi.stubGlobal("fetch", fetchSpy);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send(calendlyEnvelope("canceled"))).status).toBe(200);
    expect((await send("{bad")).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("CALHOOK-U-021 / HOOK-RT-015: no log line or rejection row carries the key, a signature or a Pipedrive URL", async () => {
    const raw = JSON.stringify(calendlyEnvelope());
    const t = nowSec();
    const hex = calendlyHmac(raw, SIGNING_KEY, t);
    const wrong = calendlyHmac(raw, "wrong-key", t);
    await send(raw, { t });
    await send(raw, { t });
    await send(raw, { signature: `t=${t},v1=${wrong}` });
    await send(raw, { signature: `t=${t - 999},v1=${calendlyHmac(raw, SIGNING_KEY, t - 999)}` });
    await send(raw, { signature: `garbage ${hex}` });
    await send(paddedBody(70_000));
    await send(calendlyEnvelope("created", { scheduled_event: { event_type: null } }));
    withBookingEnv(h, { signingKey: null });
    await send(raw, { t });
    const rejectionText = JSON.stringify(await h.rejections());
    const all = [...logs, rejectionText].join("\n");
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(SIGNING_KEY);
    expect(all).not.toContain(hex);
    expect(all).not.toContain(wrong);
    expect(all.toLowerCase()).not.toContain("pipedrive");
    expect(logs.some((l) => l.startsWith("sdr_calendly_hook "))).toBe(true);
  });

  it("HOOK-RT-017: a D1 failure answers 500 so Calendly retries, and the retry lands", async () => {
    const raw = JSON.stringify(calendlyEnvelope());
    const real = h.env.DB;
    const broken = new Proxy(real, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("sdr_booking_events")) throw new Error("D1_ERROR: simulated outage");
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    h.env.DB = broken;
    const res = await send(raw);
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await bodyOf(res)).toMatchObject({ ok: false, error: "server_error" });
    h.env.DB = real;
    expect(await bookingRows(h)).toHaveLength(0);
    expect(await bodyOf(await send(raw))).toEqual({ ok: true, recorded: true, id: 1 });
  });

  it("HOOK-RT-021: every answer is uncached JSON", async () => {
    const responses = [
      await send(undefined, { method: "GET" }),
      await send(undefined, { signature: null }),
      await send(paddedBody(70_000)),
      await send("{bad"),
      await send(calendlyEnvelope("created", { envelope: { event: "other" } })),
      await send(calendlyEnvelope("created", { payload: { email: null } })),
      await send(),
      await send(),
    ];
    for (const r of responses) {
      expect(r.headers.get("Content-Type"), String(r.status)).toBe("application/json");
      expect(r.headers.get("Cache-Control"), String(r.status)).toBe("no-store");
    }
  });
});

describe("rejection counters on /api/status", () => {
  it("HOOK-RT-016 / GAP-HOOK-5: each reason counts under its own code in by_code_24h", async () => {
    const a = await createAuthHarness();
    try {
      withBookingEnv(a);
      const raw = JSON.stringify(calendlyEnvelope());
      const go = (r: Request) => a.fetch(r);
      await go(calendlyRequest(raw, { signature: null }));
      await go(calendlyRequest(raw, { key: "wrong-key" }));
      await go(calendlyRequest(raw, { t: nowSec() - 600 }));
      await go(calendlyRequest(raw, { t: nowSec() - 600 }));
      await go(calendlyRequest(JSON.stringify(calendlyEnvelope("created", { payload: { uri: null } }))));
      withBookingEnv(a, { signingKey: null });
      await go(calendlyRequest(raw));
      const cookie = await a.sessionFor(await a.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }));
      await a.seedQuota(9000, 10000);
      const res = await a.api("GET", "/api/status", { cookie });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ingest: { by_code_24h: Record<string, number> } };
      expect(body.ingest.by_code_24h).toEqual({
        signature_missing: 1,
        signature_mismatch: 1,
        signature_stale: 2,
        payload_malformed: 1,
        signing_key_unset: 1,
      });
    } finally {
      await a.dispose();
    }
  });
});
