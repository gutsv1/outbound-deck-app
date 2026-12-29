// send-reply hardening, 2026-11-05 (Rue sheet rows 2-6, findings-rows2-6.md):
// self-send block, $200 only for non-demo countries, raw slot lists, the
// log-only language check, and closing Adam's reply-check tasks on send.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

type Row = Record<string, unknown>;
let h: Harness;
let sent: Row[] = [];
let emails: Record<string, Row | number> = {};
let pipeline: number | undefined;
let acts: Row[] = [];
let pdWrites: string[] = [];
let putStatus = 200;

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_WESTPEAK = "inst-key";
  env.CALENDLY_PAT = "pat";
  env.SDR_RECENT_SEND_MS = "0";
  sent = []; emails = { "in-1": { id: "in-1", ue_type: 2, eaccount: "m.sutton@getbrytsolutions.example", from_address_email: "contact@gapudobigupetefokagugu.example" } }; pipeline = undefined; acts = []; pdWrites = []; putStatus = 200;
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    const method = init?.method ?? "GET";
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") {
      sent.push(JSON.parse(String(init?.body)));
      return ok({ id: `em-out-${sent.length}` });
    }
    const em = /^\/api\/v2\/emails\/([^/]+)$/.exec(url.pathname);
    if (url.hostname === "api.instantly.ai" && em && method === "GET") {
      const e = emails[decodeURIComponent(em[1])];
      return typeof e === "number" ? ok({ error: "x" }, e) : e ? ok(e) : ok({ error: "not_found" }, 404);
    }
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [] });
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com")) {
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, status: "open", ...(pipeline ? { pipeline_id: pipeline } : {}) } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname) && method === "GET") return ok({ success: true, data: acts, additional_data: { pagination: { more_items_in_collection: false } } });
      if (method !== "GET") {
        pdWrites.push(`${method} ${url.pathname} ${init?.body ?? ""}`);
        return method === "PUT" && putStatus !== 200 ? ok({ success: false }, putStatus) : ok({ success: true, data: { id: 9000 + pdWrites.length } });
      }
    }
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const post = async (body: Row) => {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, json: (await res.json()) as Row };
};
const LEAD = "contact@gapudobigupetefokagugu.example";
const OURS = "m.sutton@getbrytsolutions.example";
const base: Row = { agent: "phase1", deal_id: 802311, workspace: "westpeak", reply_to_uuid: "in-1", eaccount: OURS, subject: "Re: hi", inbound: "Let's talk next week.", lead_email: LEAD, body_text: "Thanks Kevin, happy to answer any questions here." };
const lastRow = async () => h.env.DB.prepare("SELECT guard_action, sent, warnings FROM sdr_sent_replies ORDER BY id DESC LIMIT 1").first<Row>();
const seedOurs = async () => {
  const t = new Date().toISOString();
  await h.env.DB.prepare("INSERT INTO sdr_mh_domains (domain, workspace, lane, updated_at) VALUES ('brytservices.example', 'westpeak', 'bry', ?1)").bind(t).run();
  await h.env.DB.prepare("INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, first_seen_at, last_seen_at, updated_at) VALUES ('kate@otherdomain.io', 'westpeak', 'otherdomain.io', 'westi', ?1, ?1, ?1)").bind(t).run();
};

describe("send-reply: self-send block (row 2, 802311)", () => {
  it("HR-001: reply_to_uuid = one of our own sent emails -> reply_to_own_email, nothing sent, row recorded", async () => {
    emails["in-1"] = { id: "in-1", ue_type: 2, eaccount: OURS, from_address_email: LEAD };
    expect((await post(base)).json).toMatchObject({ sent: true });
    const r = await post({ ...base, reply_to_uuid: "em-out-1", body_text: "Hi Kevin, as promised, checking in now that next week is here." });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ allow: false, sent: false, action: "reply_to_own_email" });
    expect(String(r.json.instruction)).toContain("ue_type 2");
    expect(sent).toHaveLength(1);
    expect(await lastRow()).toMatchObject({ guard_action: "reply_to_own_email", sent: 0 });
  });
  it("HR-002: Instantly says reply_to_uuid is our outbound (ue_type 3 / 1) -> reply_to_not_received", async () => {
    emails["out-3"] = { id: "out-3", ue_type: 3, eaccount: OURS, from_address_email: OURS };
    emails["camp-1"] = { id: "camp-1", ue_type: 1, eaccount: OURS, from_address_email: OURS };
    for (const id of ["out-3", "camp-1"]) {
      expect((await post({ ...base, reply_to_uuid: id })).json).toMatchObject({ allow: false, sent: false, action: "reply_to_not_received" });
    }
    expect(sent).toHaveLength(0);
  });
  it("HR-003: ue_type 2 from the lead is sent, no recipient warnings", async () => {
    emails["in-1"] = { id: "in-1", ue_type: 2, eaccount: OURS, from_address_email: LEAD };
    const r = await post(base);
    expect(r.json).toMatchObject({ allow: true, sent: true });
    expect(sent[0]).toMatchObject({ reply_to_uuid: "in-1" });
    expect(await lastRow()).toMatchObject({ guard_action: "send", sent: 1, warnings: null });
  });
  it("HR-004: a received email whose sender is one of our mailboxes/domains -> recipient_is_our_mailbox", async () => {
    await seedOurs();
    emails["in-2"] = { id: "in-2", ue_type: 2, eaccount: OURS, from_address_email: "kate@otherdomain.io" };
    emails["in-3"] = { id: "in-3", ue_type: 2, eaccount: OURS, from_address_email: "Someone@BrytServices.example" };
    for (const [id, who] of [["in-2", "kate@otherdomain.io"], ["in-3", "someone@brytservices.example"]]) {
      expect((await post({ ...base, reply_to_uuid: id })).json).toMatchObject({ sent: false, action: "recipient_is_our_mailbox", recipient: who });
    }
    expect(sent).toHaveLength(0);
  });
  it("HR-005: lead_email on our sending domain or equal to the eaccount -> recipient_is_our_mailbox", async () => {
    await seedOurs();
    for (const lead of ["x@brytservices.example", OURS, "kate@otherdomain.io"]) {
      expect((await post({ ...base, lead_email: lead })).json).toMatchObject({ sent: false, action: "recipient_is_our_mailbox" });
    }
    expect(sent).toHaveLength(0);
  });
  it("HR-006: no lead_email -> derived from the thread and flagged (default); refused with SDR_REQUIRE_LEAD_EMAIL=strict", async () => {
    emails["in-1"] = { id: "in-1", ue_type: 2, eaccount: OURS, from_address_email: LEAD };
    const r = await post({ ...base, lead_email: undefined });
    expect(r.json).toMatchObject({ sent: true });
    expect(await lastRow()).toMatchObject({ sent: 1, warnings: "lead_email_missing,lead_email_derived" });
    (h.env as unknown as Record<string, string>).SDR_REQUIRE_LEAD_EMAIL = "strict";
    expect((await post({ ...base, lead_email: undefined, body_text: "Another clean reply for the lead here." })).json).toMatchObject({ sent: false, action: "lead_email_required" });
    expect((await post({ ...base, lead_email: "not-an-email", body_text: "Another clean reply for the lead here." })).json).toMatchObject({ sent: false, action: "lead_email_required" });
    expect(sent).toHaveLength(1);
  });
  it("HR-007: Instantly lookup down fails open (warning), the D1 own-send check still applies", async () => {
    emails["in-1"] = 500;
    const r = await post(base);
    expect(r.json).toMatchObject({ sent: true });
    expect(await lastRow()).toMatchObject({ sent: 1, warnings: "reply_to_lookup_upstream_error" });
    emails["em-out-1"] = 500;
    expect((await post({ ...base, reply_to_uuid: "em-out-1" })).json).toMatchObject({ sent: false, action: "reply_to_own_email" });
  });
});

describe("Westpeak $200 only for a non-demo lead_country (row 5, 802259 AU)", () => {
  it("HR-010: wrongWestpeakPrice / isNonDemoCountry", async () => {
    const { wrongWestpeakPrice, isNonDemoCountry } = await import("../replyguard");
    const q = "Depending on the scope, our rates start at $200 per month, and you can cancel anytime.";
    expect(wrongWestpeakPrice(q)).toBe("$200 per month");
    for (const c of [null, "", "Unknown", "Australia", "United Kingdom", "Lithuania", "Czech Republic", "United States"]) expect(wrongWestpeakPrice(q, c)).toBe("$200 per month");
    for (const c of ["India", "india", " Kenya ", "Sao Tome & Principe", "São Tomé and Príncipe", "Cote d'Ivoire", "Latvia", "Bosnia and Herzegovina"]) expect(wrongWestpeakPrice(q, c)).toBeNull();
    expect(wrongWestpeakPrice("starts at $299 a month", null)).toBeNull();
    expect(wrongWestpeakPrice("starts at $299 a month", "India")).toBeNull();
    expect(wrongWestpeakPrice("then it's $300 a month", "India")).toBe("$300 a month");
    expect(isNonDemoCountry("Nigeria")).toBe(true);
    expect(isNonDemoCountry("Estonia")).toBe(true);
    expect(isNonDemoCountry("Australia")).toBe(false);
    expect(isNonDemoCountry(undefined)).toBe(false);
  });
  it("HR-011: send-reply on pipeline 12: $200 refused without / with a demo lead_country, sent for India; $299 always", async () => {
    pipeline = 12;
    const pb: Row = { ...base, inbound: "What does it cost per month?" };
    const q = "Depending on the scope, our rates start at $200 per month.";
    const r = await post({ ...pb, body_text: q });
    expect(r.json).toMatchObject({ allow: false, sent: false, action: "fix_price" });
    expect(String(r.json.instruction)).toContain("$299/month");
    expect((await post({ ...pb, lead_country: "Australia", body_text: q })).json).toMatchObject({ allow: false, action: "fix_price" });
    expect((await post({ ...pb, lead_country: "India", body_text: q })).json).toMatchObject({ allow: true, sent: true });
    expect((await post({ ...pb, body_text: "Depending on the scope, our rates start at $299 per month." })).json).toMatchObject({ allow: true, sent: true });
  });
});

describe("raw slot list (220 Westi sends)", () => {
  it("HR-020: rawSlotList matches Python/JSON lists of slots, not prose", async () => {
    const { rawSlotList } = await import("../replyguard");
    expect(rawSlotList("Would any of these work? ['Tuesday, Nov 3, 9:00 AM (Australia/Sydney)', 'Wednesday, Nov 4, 2:00 PM (Australia/Sydney)']")).toContain("['Tuesday");
    expect(rawSlotList('Times: ["Wed, Nov 4, 7:00 PM (Europe/Rome)"]')).not.toBeNull();
    expect(rawSlotList("[u'Nov 5 5:00 PM']")).not.toBeNull();
    expect(rawSlotList("['2026-11-04T19:00:00Z']")).not.toBeNull();
    expect(rawSlotList("Would Tuesday, Nov 3 at 9:00 AM or Wednesday at 2:00 PM (Sydney time) work? [reschedule link]")).toBeNull();
  });
  it("HR-021: send-reply refuses it with raw_slot_list", async () => {
    const r = await post({ ...base, body_text: "Hi Kevin, would one of these work: ['Tuesday, Nov 3, 9:00 AM (Australia/Sydney)', 'Wednesday, Nov 4, 9:00 AM (Australia/Sydney)']" });
    expect(r.json).toMatchObject({ allow: false, sent: false, action: "raw_slot_list" });
    expect(sent).toHaveLength(0);
  });
});

const ES_DRAFT = "Hola Ignacio, con gusto, aquí va cómo trabajamos: Westpeak es una empresa de generación de leads que construye tus campañas y páginas de destino. En la demo de 25 minutos el equipo construye activos reales para tu negocio. Un saludo, Kenneth";
const EN_LEAD = "Tell me how you work. Write me an email with the details and what it would cost for a small business like mine, thanks.\n\nEl jue, 29 oct 2026 a la(s) 9:07 a.m., Kenneth <kenneth@baviledamomugetivo.example> escribió:\n> Hola Ignacio, ...";
const ES_LEAD = "Hola, me interesa saber cómo funciona su servicio y cuánto cuesta para una empresa pequeña como la nuestra en Buenos Aires, gracias por la información.";

describe("language check, log-only by default (rows 3 + 4, 802324 / 802337)", () => {
  it("HR-030: isEnglish / stripQuoted / languageWarnings", async () => {
    const { isEnglish, stripQuoted, languageWarnings } = await import("../langcheck");
    expect(stripQuoted(EN_LEAD)).not.toContain("escribió");
    expect(isEnglish(stripQuoted(EN_LEAD))).toBe(true);
    expect(isEnglish(ES_DRAFT)).toBe(false);
    expect(isEnglish("Hola")).toBeNull();
    expect(languageWarnings(ES_DRAFT, EN_LEAD)).toEqual(["reply_in_english"]);
    expect(languageWarnings(ES_DRAFT, ES_LEAD)).toEqual(["set_demo_language"]);
    expect(languageWarnings(`${ES_DRAFT} La demo es en inglés.`, ES_LEAD)).toEqual([]);
    expect(languageWarnings("Thanks for getting back to me. Happy to walk you through how the team builds your campaigns and pages in a short demo.", EN_LEAD)).toEqual([]);
    expect(languageWarnings("Gracias, lo quitamos de la lista de inmediato y no recibirá más correos de nuestra parte nunca más.", ES_LEAD)).toEqual([]);
  });
  it("HR-031: send-reply sends and records lang:reply_in_english on the row (log-only)", async () => {
    const r = await post({ ...base, inbound: EN_LEAD, body_text: ES_DRAFT });
    expect(r.json).toMatchObject({ allow: true, sent: true, language_warnings: ["reply_in_english"] });
    expect((await lastRow())?.warnings).toContain("lang:reply_in_english");
  });
  it("HR-032: SDR_LANG_GUARD_MODE=active refuses it with the warning as the action", async () => {
    (h.env as unknown as Record<string, string>).SDR_LANG_GUARD_MODE = "active";
    expect((await post({ ...base, inbound: EN_LEAD, body_text: ES_DRAFT })).json).toMatchObject({ allow: false, sent: false, action: "reply_in_english" });
    expect((await post({ ...base, inbound: ES_LEAD, body_text: ES_DRAFT })).json).toMatchObject({ allow: false, sent: false, action: "set_demo_language" });
    expect(sent).toHaveLength(0);
  });
});

const ADAM = 1000107;
const day = (d: number) => new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
const act = (id: number, subject: string, user_id: number, done = false, due = day(-1)): Row =>
  ({ id, subject, type: "task", due_date: due, due_time: "10:00", user_id, add_time: "2026-10-21 21:04:00", done });

describe("closing Adam's reply-check tasks after a send (row 6, 802194)", () => {
  it("HR-040: a successful send PUTs done=1 on the open Adam-owned 'Follow up on Instantly reply' tasks only, never deletes", async () => {
    acts = [
      act(3455966, "Follow up on Instantly reply — Westpeak Outbound", ADAM),
      act(3455967, "Follow up on Instantly reply — Westpeak Outbound", 10000198),
      act(3455968, "Follow up on Instantly reply", ADAM, true),
      act(3455969, "Call to Book - AC-SEQ 1/3: link sent, no booking", 10000121),
    ];
    const r = await post(base);
    expect(r.json).toMatchObject({ sent: true, tasks_closed: [3455966] });
    expect(pdWrites).toHaveLength(1);
    expect(pdWrites[0]).toMatch(/^PUT \/[^ ]*activities\/3455966 /);
    expect(JSON.parse(pdWrites[0].split(" ").slice(2).join(" "))).toEqual({ done: 1 });
    expect(pdWrites.some((w) => w.startsWith("DELETE"))).toBe(false);
  });
  it("HR-041: an AC-SEQ send marks its step done (sequence_step n, due now), not future steps", async () => {
    acts = [
      act(501, "Follow up #1 - AC-SEQ: link sent, no booking yet", ADAM, true, day(-4)),
      act(502, "Follow up #2 - AC-SEQ: link sent, no booking yet", ADAM, false, day(-2)),
      act(503, "Follow up #3 - AC-SEQ: link sent, no booking yet", ADAM, false, day(2)),
    ];
    const r = await post({ ...base, sequence_step: 2, body_text: "Just checking in: did you get the link I sent, and were you able to find a time?" });
    expect(r.json).toMatchObject({ sent: true, tasks_closed: [502] });
    expect(pdWrites).toHaveLength(1);
    expect(pdWrites[0]).toMatch(/activities\/502 /);
  });
  it("HR-042: an unknown step number closes the earliest due AC-SEQ email; none due -> warning only", async () => {
    acts = [act(502, "Follow up #2 - AC-SEQ: x", ADAM, false, day(-2)), act(504, "Follow up #4 - AC-SEQ: x", ADAM, false, day(-1))];
    expect((await post({ ...base, sequence_step: "7", body_text: "Just checking in on the link I sent over." })).json).toMatchObject({ sent: true, tasks_closed: [502] });
    acts = [act(503, "Follow up #3 - AC-SEQ: x", ADAM, false, day(3))];
    const r = await post({ ...base, sequence_step: 3, body_text: "One more nudge on the link I sent over." });
    expect(r.json).toMatchObject({ sent: true });
    expect((await lastRow())?.warnings).toBe("seq_step_task_not_found");
  });
  it("HR-043: a Pipedrive failure never fails the send; it is a warning on the row", async () => {
    acts = [act(3455966, "Follow up on Instantly reply", ADAM)];
    putStatus = 500;
    const r = await post(base);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ sent: true });
    expect(await lastRow()).toMatchObject({ sent: 1, warnings: "task_close_failed:3455966" });
  });
});
