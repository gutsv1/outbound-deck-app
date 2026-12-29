// POST /api/ingest/send-reply (2026-10-08): Outbound Deck is the only sender.
// Instantly, Calendly and Pipedrive are stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ptToUtcIso, ymd } from "./helpers/ptslots";

// Weekday two days out (the stubs open 17:00Z = 10:00 AM PT daily), so the
// tests do not depend on which day they run.
const DAY2 = [1, 2, 3, 4, 5, 6].map((d) => new Date(Date.now() + d * 86400_000).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/Los_Angeles" })).find((w) => w !== "Saturday" && w !== "Sunday")!;
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

let h: Harness;
let sent: Record<string, unknown>[] = [];
let instantlyStatus = 200;
let ws2Mode = false;
let keysUsed: string[] = [];

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_WESTPEAK = "inst-key";
  env.CALENDLY_PAT = "pat";
  sent = []; instantlyStatus = 200; ws2Mode = false; keysUsed = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      keysUsed.push(auth);
      if (ws2Mode && auth !== "Bearer ws2-key") return ok({ statusCode: 404, message: "Email account not found" }, 404);
      sent.push(JSON.parse(String(init?.body)));
      return instantlyStatus === 200 ? ok({ id: "em-1" }) : ok({ error: "bad" }, instantlyStatus);
    }
    if (url.hostname === "api.instantly.ai" && /^\/api\/v2\/emails\/[^/]+$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ error: "not_found" }, 404); // R4/Q3: the send-reply guard fallback lookup, never the real network
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ status: "available", start_time: ptToUtcIso(ymd(new Date(Date.now() + d * 86400_000)), 10) })) });
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, status: "open" } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+\/activities$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } }); // QA GUARD-INT-013: listDealActivities (bookingflow), never the real network
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const post = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const base = { agent: "westi", deal_id: 801674, workspace: "westpeak", reply_to_uuid: "u-1", eaccount: "c@x.pro", subject: "Re: hi", inbound: "Sounds interesting" };

describe("send-reply", () => {
  it("SR-U-005: a time that is not open in Calendly is refused with the real slots (801687)", async () => {
    const r = await (await post({ ...base, body_text: "Would Thursday 2:00 PM PT or Friday 11:00 AM PT work for a quick demo?" })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: false, sent: false, action: "offer_real_slots" });
    expect((r.unavailable_times as string[]).length).toBe(2);
    expect((r.slots as unknown[]).length).toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
  });
  it("SR-U-001: a clean draft is sent through Instantly and recorded", async () => {
    const r = await (await post({ ...base, body_text: `Thanks! Would ${DAY2} 10:00 AM PT work for a quick demo?` })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, sent: true, instantly_email_id: "em-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ reply_to_uuid: "u-1", eaccount: "c@x.pro", subject: "Re: hi", body: { text: expect.stringContaining(DAY2) } });
    expect(await h.env.DB.prepare("SELECT sent, guard_action FROM sdr_sent_replies").first()).toMatchObject({ sent: 1, guard_action: "send" });
  });
  it("SR-U-002: a Calendly link is sent (2026-11-25: Calendly never blocked)", async () => {
    const r = await (await post({ ...base, body_html: "<p>Pick a time <a href=\"https://calendly.com/demos-example/pick-a-time-for-a-demo\">here</a></p>" })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, action: "send" });
  });
  it("SR-U-003: an identical resend to the same thread is a duplicate, not a second email", async () => {
    await post({ ...base, body_text: `Would ${DAY2} 10:00 AM PT work?` });
    const r = await (await post({ ...base, body_text: `Would ${DAY2} 10:00 AM PT work?` })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ sent: false, duplicate: true });
    expect(sent).toHaveLength(1);
  });
  it("SR-U-004: bad workspace, missing fields, unconfigured key, Instantly error", async () => {
    expect((await post({ ...base, workspace: "nope", body_text: "x" })).status).toBe(400);
    expect((await post({ ...base, body_text: undefined })).status).toBe(400);
    expect((await post({ ...base, workspace: "inlume", body_text: "x" })).status).toBe(503);
    instantlyStatus = 500;
    const r = await post({ ...base, body_text: `Would ${DAY2} 10:00 AM PT work?` });
    expect(r.status).toBe(502);
    expect(await h.env.DB.prepare("SELECT sent, error FROM sdr_sent_replies ORDER BY id DESC").first()).toMatchObject({ sent: 0 });
  });
  it("SR-U-006: a mailbox removed from Instantly (404) is permanent, not an outage", async () => {
    instantlyStatus = 404;
    const res = await post({ ...base, body_text: `Thanks! Would ${DAY2} 10:00 AM PT work for a quick demo?` });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ sent: false, retryable: false, error: "instantly_thread_gone" });
  });
  it("SR-U-007: a SalesCanyon WS 2 thread (404 in the main workspace) is retried with the WS 2 key", async () => {
    (h.env as unknown as Record<string, string>).INSTANTLY_KEY_SALESCANYON = "inst-key";
    (h.env as unknown as Record<string, string>).INSTANTLY_KEY_SALESCANYON_WS2 = "ws2-key";
    ws2Mode = true;
    const r = await (await post({ ...base, workspace: "salescanyon", body_text: "Thanks for the reply! Happy to answer any questions here." })).json() as Record<string, unknown>;
    expect(r).toMatchObject({ sent: true, instantly_email_id: "em-1" });
    expect(keysUsed).toEqual(["Bearer inst-key", "Bearer ws2-key"]);
  });
});
