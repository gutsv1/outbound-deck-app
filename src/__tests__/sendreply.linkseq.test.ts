import { clearEventTypeCache } from "../calendly";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { ptToUtcIso, ymd } from "./helpers/ptslots";
import { planSequence, weekdayOnly, SEQ_SDRS } from "../linkseq";

// Link flow + 10-day sequence (2026-10-20, Jasper/Pedro): PelicanIQ 59 and
// Westpeak 12 may send the calendar link; an unbooked link send creates the
// AC-SEQ tasks, a later normal send deletes them.

let h: Harness;
let sent: Record<string, unknown>[] = [];
let created: Record<string, unknown>[] = [];
let deleted: string[] = [];
let openActs: { id: number; subject: string; user_id: number; done: boolean }[] = [];
let pipeline = 12;
let pdDown = false;

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_WESTPEAK = "inst-key"; env.INSTANTLY_KEY_PELICANIQ = "inst-key"; env.CALENDLY_PAT = "pat";
  sent = []; created = []; deleted = []; openActs = []; pipeline = 12; pdDown = false; clearEventTypeCache();
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") { sent.push(JSON.parse(String(init?.body))); return ok({ id: "em-1" }); }
    if (url.hostname === "api.instantly.ai" && /^\/api\/v2\/emails\/[^/]+$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ error: "not_found" }, 404); // R4/Q3: the send-reply guard fallback lookup, never the real network
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: LINK, locations: [], custom_questions: [] }, { uri: "ET2", duration: 30, scheduling_url: "https://calendly.com/pelicaniq/demo", locations: [], custom_questions: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [1, 2, 3].map((d) => ({ status: "available", start_time: ptToUtcIso(ymd(new Date(Date.now() + d * 86400_000)), 10) })) });
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com")) {
      if (pdDown) return ok({ success: false, error: "Request over limit" }, 429);
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, pipeline_id: pipeline, status: "open", person_id: { value: 77 } } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: openActs.map((a) => ({ ...a, user_id: { id: a.user_id }, add_time: "2026-10-01 00:00:00" })), additional_data: { pagination: { more_items_in_collection: false } } });
      if (url.pathname.endsWith("/activities") && init?.method === "POST") { created.push(JSON.parse(String(init.body))); return ok({ success: true, data: { id: 9000 + created.length } }); }
      const del = /\/activities\/(\d+)$/.exec(url.pathname);
      if (del && init?.method === "DELETE") { deleted.push(del[1]); return ok({ success: true, data: { id: Number(del[1]) } }); }
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const LINK = "https://calendly.com/demos-example/pick-a-time-for-a-demo";
const post = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const base = { agent: "westi", deal_id: 801674, workspace: "westpeak", reply_to_uuid: "u-1", eaccount: "c@x.pro", subject: "Re: hi", inbound: "Sounds interesting, tell me more" };
const j = async (body: Record<string, unknown>) => (await (await post({ ...base, ...body })).json()) as Record<string, unknown>;

describe("planSequence", () => {
  it("SEQ-U-001: 8 Adam emails, 3 SDR calls, 1 close-if, in Jasper's order", () => {
    const start = new Date("2026-10-20T16:00:00Z"); // Tuesday
    const p = planSequence(851000, start);
    expect(p).toHaveLength(12);
    expect(p.filter((x) => x.subject.startsWith("Follow up #"))).toHaveLength(8);
    expect(p.filter((x) => x.subject.startsWith("Call to Book"))).toHaveLength(3);
    expect(p[11].subject).toMatch(/^Close if no reply - AC-SEQ/);
    expect(p[0].due - start.getTime()).toBe(2 * 3600_000);
    expect(p[1].subject).toMatch(/^Call to Book - AC-SEQ 1\/3/);
    expect(p.every((x) => /AC-SEQ/.test(x.subject))).toBe(true);
    const callers = p.filter((x) => x.type === "call").map((x) => x.user_id);
    expect(new Set(callers).size).toBe(3);
    expect(callers.every((u) => SEQ_SDRS.includes(u))).toBe(true);
  });
  it("SEQ-U-002: calls never land on a Pacific weekend; first call at 3h when asked", () => {
    const sat = Date.parse("2026-10-24T18:00:00Z");
    expect(new Date(weekdayOnly(sat)).toISOString()).toBe("2026-10-26T18:00:00.000Z");
    const p = planSequence(851000, new Date("2026-10-20T16:00:00Z"), 3);
    expect(p[1].due).toBe(Date.parse("2026-10-20T19:00:00Z"));
  });
});

describe("send-reply link flow", () => {
  it("SEQ-U-010: Westpeak link-only reply is allowed and starts the sequence", async () => {
    const r = await j({ body_text: `Great, grab any time that suits you here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true, sequence: { cleared: 0, created: 12 } });
    expect(created.map((c) => c.subject)).toContain("Follow up #1 - AC-SEQ: link sent, no booking yet");
  });
  it("SEQ-U-011: PelicanIQ link reply is allowed too", async () => {
    pipeline = 59;
    const r = await j({ workspace: "pelicaniq", body_text: `Pick a time that works here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true });
    expect(created).toHaveLength(12);
  });
  it("SEQ-U-012: a later normal send deletes only open AC-SEQ tasks; no link => no new sequence", async () => {
    openActs = [
      { id: 1, subject: "Follow up #2 - AC-SEQ: link sent, no booking yet", user_id: 1000107, done: false },
      { id: 2, subject: "Call to Book - AC-SEQ 2/3: link sent, no booking", user_id: 10000121, done: false },
      { id: 3, subject: "Follow up #1 - AC-SEQ: link sent, no booking yet", user_id: 1000107, done: true },
      { id: 4, subject: "Lead Gave Availability - Book ASAP", user_id: 1000107, done: false },
    ];
    const r = await j({ reply_to_uuid: "u-2", body_text: "Thanks Jane, happy to answer that. We handle the whole setup for you." });
    expect(r).toMatchObject({ sent: true, sequence: { cleared: 2, created: 0 } });
    expect(deleted.sort()).toEqual(["1", "2"]);
  });
  it("SEQ-U-013: a sequence follow-up (sequence_step) leaves the tasks alone", async () => {
    openActs = [{ id: 1, subject: "Follow up #2 - AC-SEQ: link sent, no booking yet", user_id: 1000107, done: false }];
    const r = await j({ reply_to_uuid: "u-3", sequence_step: 2, body_text: `Just checking you got the link: ${LINK}` });
    expect(r).toMatchObject({ sent: true });
    expect(r.sequence).toBeUndefined();
    expect(deleted).toHaveLength(0);
    expect(created).toHaveLength(0);
  });
  it("SEQ-U-014: open AC-SEQ SDR calls don't count as a human task blocking Adam", async () => {
    openActs = [{ id: 2, subject: "Call to Book - AC-SEQ 1/3: link sent, no booking", user_id: 10000121, done: false }];
    const r = await j({ reply_to_uuid: "u-4", body_text: "Thanks Jane, happy to answer that. We handle the whole setup for you." });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
  it("SEQ-U-015: a phone request gets a demo link instead of a booking block", async () => {
    const r = await j({ reply_to_uuid: "u-5", inbound: "Can you call me? 555-123-4567", body_text: `Happy to show you on a quick demo, pick any time here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
});

describe("link flow: a pick that's no longer open (2026-10-20, 802129)", () => {
  it("SEQ-U-020: a link-only reply is allowed when the lead's pick is taken", async () => {
    const taken = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 11) + "21:00:00.000Z";
    await h.env.DB.prepare("INSERT INTO sdr_slot_offers (deal_id, pipeline_id, lead_tz, slots_json, link_sent, scheduling_url, sent_at) VALUES (?, 12, 'America/New_York', ?, 0, ?, ?)")
      .bind(801674, JSON.stringify([taken]), LINK, new Date(Date.now() - 3600_000).toISOString()).run();
    const day = new Date(taken).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" });
    const r = await j({ reply_to_uuid: "u-20", lead_timezone: "America/New_York", inbound: `${day} at 5 PM ET works for me`, body_text: `Sorry, that time just got taken. Grab any open time that suits you here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
});

describe("send-reply link flow while Pipedrive is down", () => {
  it("SEQ-U-030: a 429 on the deal lookup keeps link flow via the cached pipeline", async () => {
    await j({ body_text: `Great, grab any time that suits you here: ${LINK}`, reply_to_uuid: "u-warm" });
    pdDown = true;
    const r = await j({ body_text: `Here is the link again: ${LINK}`, reply_to_uuid: "u-2", inbound: "Can you resend the link?" });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
  it("SEQ-U-031: with no cache, the lane's pipeline_id is used", async () => {
    pdDown = true;
    const r = await j({ deal_id: 990001, pipeline_id: 12, body_text: `Great, grab any time that suits you here: ${LINK}` });
    expect(r).toMatchObject({ allow: true, sent: true });
  });
  it("SEQ-U-032: with no cache and no hint, the link is allowed (2026-11-25: Calendly never blocked)", async () => {
    pdDown = true;
    const r = await j({ deal_id: 990002, body_text: `Great, grab any time that suits you here: ${LINK}` });
    expect(r.allow).toBe(true);
  });
});
