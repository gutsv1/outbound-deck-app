// 2026-10-17 (Bry): "test" / "test-ping-ignore" reached prospects, and the old
// lanes sent two emails to one lead minutes apart.
import { describe, expect, it } from "vitest";
import { ptToUtcIso, weekdays, ymd } from "./helpers/ptslots";
import { trivialDraft } from "../replyguard";

describe("trivialDraft", () => {
  it("TR-U-001: placeholders and near-empty drafts are caught", () => {
    for (const t of ["test", "test-ping-ignore", "  TEST message ", "ping", "...", "<p>test</p>", "Hi"]) expect(trivialDraft(t), t).toBe(true);
  });
  it("TR-U-002: real replies pass", () => {
    expect(trivialDraft("Hi Jane, thanks for getting back to me. Would Tuesday at 2 PM ET work?")).toBe(false);
    expect(trivialDraft("Thanks Nicolas, I'm locking that in now.")).toBe(false);
  });
});

import { afterEach, beforeEach, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

describe("reply-guard: second send within 10 minutes", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness(true, true);
    (h.env as unknown as Record<string, string>).SDR_RECENT_SEND_MS = String(10 * 60_000);
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
      const data = /\/deals\/\d+$/.test(url.pathname) ? { id: 1, user_id: { id: 1000107 }, pipeline_id: 45, status: "open" } : [];
      return new Response(JSON.stringify({ success: true, data, additional_data: { pagination: { more_items_in_collection: false } } }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const guard = (outbound: string) => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deal_id: 801700, inbound: "Sounds good", outbound }),
  }));
  it("TR-U-020: a booking confirmation carrying the Calendly reschedule link is allowed", async () => {
    (h.env as unknown as Record<string, string>).SDR_RECENT_SEND_MS = "0";
    const [day] = weekdays();
    const start = ptToUtcIso(ymd(day), 11);
    const when = day.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "America/Los_Angeles" });
    await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, invitee_uri, start_time, host_email, pipedrive_activity_id, created_at) VALUES (801700, 'adam', 'demos-example', 'ET', 'EV', 'I', ?, 'ae@x', 1, ?)")
      .bind(start, new Date().toISOString()).run();
    const r = await (await guard(`You're all set for ${when} at 11:00 AM PT. Need to change it? Reschedule here: https://calendly.com/reschedulings/ABC123`)).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true });
  });
  it("TR-U-010: a placeholder is refused; a send 3 minutes ago blocks a second one", async () => {
    expect(await (await guard("test")).json()).toMatchObject({ allow: false, action: "placeholder_draft" });
    await h.env.DB.prepare("INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, created_at) VALUES (801700, 'phase1', 'westpeak', 'u', 'e@x', 'abc', 'send', 1, ?)")
      .bind(new Date(Date.now() - 3 * 60_000).toISOString()).run();
    expect(await (await guard("Hi there, just following up on my last note about Tuesday.")).json()).toMatchObject({ allow: false, action: "recent_send" });
  });
});


describe("recent_send on the deal-0 pseudo-deal", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness(true, true);
    (h.env as unknown as Record<string, string>).SDR_RECENT_SEND_MS = String(10 * 60_000);
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname.endsWith("pipedrive.com")) return new Response(JSON.stringify({ success: false }), { status: 429 });
      return previous(input as RequestInfo, init);
    });
    await h.env.DB.prepare("INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, created_at) VALUES (0, 'westi', 'westpeak', 'lead-a', 'e@x', 'abc', 'send', 1, ?)")
      .bind(new Date(Date.now() - 3 * 60_000).toISOString()).run();
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const g = (reply_to_uuid: string) => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deal_id: 0, reply_to_uuid, inbound: "Sounds good, tell me more", outbound: "Happy to share more about how Westpeak helps stores like yours grow." }),
  }));
  it("TR-U-030: another deal-less lead is not blocked by a deal-0 send to a different lead", async () => {
    expect((await (await g("lead-b")).json() as Record<string, unknown>).action).not.toBe("recent_send");
  });
  it("TR-U-031: the same deal-less inbound answered twice in 10 min is still blocked", async () => {
    expect(await (await g("lead-a")).json()).toMatchObject({ allow: false, action: "recent_send" });
  });
});
