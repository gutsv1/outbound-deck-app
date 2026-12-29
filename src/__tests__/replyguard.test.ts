// The duplicate guard and the pre-send reply guard (2026-10-07, Rue's
// samples): rule 6 of the classifier, the either-subject / any-call match,
// and POST /api/ingest/reply-guard. Phone numbers are 555 numbers.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyIntent, REASON_ACCEPT_CHAT, REASON_ACCEPT_PHONE } from "../intent";
import { satisfies } from "../audit";
import { INTENT_GRACE_MINUTES } from "../types";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

describe("rule 6: a short positive acceptance is a call request", () => {
  it("RG-U-001: 'Yes, feel free to chat' with no number", () => {
    expect(classifyIntent("Yes, please feel free to chat. Show Team")).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_ACCEPT_CHAT });
  });
  it("RG-U-002: 'Sure, how it works?' with a mobile in the signature", () => {
    expect(classifyIntent("Sure, how it works ? Kari H. Example Oy Mobile: +358 400 555 046 www.example.com")).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_ACCEPT_PHONE });
  });
  it("RG-U-003: 'Possibly.' with 'Call or Text' in the signature", () => {
    expect(classifyIntent("Possibly.\n\nJim H., Example - Founder\nCall or Text: 607-555-1367")).toMatchObject({ intent: "PHONE_REQUEST" });
  });
  it("RG-U-004: a bare 'Sure', and 'ok' with a signature phone, stay OTHER", () => {
    expect(classifyIntent("Sure").intent).toBe("OTHER");
    expect(classifyIntent("ok K. Managing Director Example Co +1 (555) 555-0101 www.example.com").intent).toBe("OTHER");
  });
  it("RG-U-005: info-by-email and opt-outs stay OTHER even with a signature phone", () => {
    expect(classifyIntent("Sure, send me more info by email. Tel: 604-555-0100").intent).toBe("OTHER");
    expect(classifyIntent("Yes please remove me from your list. Tel: 604-555-0100").intent).toBe("OTHER");
  });
  it("RG-U-006: a time offer still wins over the acceptance rule", () => {
    expect(classifyIntent("Sure, tomorrow at 9am PST works. Thanks, Dana www.example.com").intent).toBe("AVAILABILITY");
  });
});

describe("satisfies: either subject or any call covers the row", () => {
  const since = Date.parse("2026-10-06T00:00:00Z");
  const at = "2026-10-06T01:00:00Z";
  it("RG-U-010: the other intent's subject covers it", () => {
    expect(satisfies("Call to Book", since, { subject: "Lead Gave Availability - Book ASAP", type: "task", add_time: at })).toBe(true);
    expect(satisfies("Lead Gave Availability - Book ASAP", since, { subject: "Call to Book 607-555-1367 EST", type: "email", add_time: at })).toBe(true);
  });
  it("RG-U-011: any call activity after the reply covers it", () => {
    expect(satisfies("Call to Book", since, { subject: "Call CET", type: "call", add_time: at })).toBe(true);
  });
  it("RG-U-012: an older activity or an unrelated one does not", () => {
    expect(satisfies("Call to Book", since, { subject: "Call", type: "call", add_time: "2026-10-01T00:00:00Z" })).toBe(false);
    expect(satisfies("Call to Book", since, { subject: "Follow up #1", type: "task", add_time: at })).toBe(false);
  });
  it("RG-U-013: the grace window is two hours", () => {
    expect(INTENT_GRACE_MINUTES).toBe(120);
  });
});

describe("POST /api/ingest/reply-guard", () => {
  let h: Harness;
  beforeEach(async () => { h = await createHarness(); });
  afterEach(async () => { await h.dispose(); });
  const guard = (body: unknown, auth: string | null = `Bearer ${TOKEN}`) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (auth !== null) headers.Authorization = auth;
    return h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", { method: "POST", headers, body: JSON.stringify(body) }));
  };
  it("RG-U-020: a Calendly draft on a time offer is allowed (2026-11-25); a cal.com draft is still blocked", async () => {
    const res = await guard({ agent: "westi", deal_id: 1, inbound: "Do you have time tomorrow? I am PST so around 11:00 am", outbound: "Grab a slot here: https://calendly.com/x/30min" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, allow: true, intent: "AVAILABILITY", required_task_subject: null });
    const other = await guard({ agent: "westi", deal_id: 1, inbound: "Do you have time tomorrow? I am PST so around 11:00 am", outbound: "Grab a slot here: https://cal.com/x/30min" });
    expect(await other.json()).toMatchObject({ allow: false, action: "scenario_J_availability", required_task_subject: "Lead Gave Availability - Book ASAP" });
  });
  it("RG-U-021: a Calendly draft on a call request is allowed (2026-11-25); a cal.com draft is still blocked", async () => {
    const res = await guard({ inbound: "You can give me a call. 605-555-0312", outbound: "Book here https://calendly.com/x" });
    expect(await res.json()).toMatchObject({ allow: true, intent: "PHONE_REQUEST", required_task_subject: null });
    const other = await guard({ inbound: "You can give me a call. 605-555-0312", outbound: "Book here https://cal.com/x" });
    expect(await other.json()).toMatchObject({ allow: false, intent: "PHONE_REQUEST", required_task_subject: "Call to Book" });
  });
  it("RG-U-022: a no-link reply on a time offer, and a link on an OTHER reply, are allowed", async () => {
    expect(await (await guard({ inbound: "Tomorrow 9am PST works", outbound: "Perfect, our team will call you then." })).json()).toMatchObject({ allow: true });
    expect(await (await guard({ inbound: "What does it cost?", outbound: "Pricing call: https://calendly.com/x" })).json()).toMatchObject({ allow: true, intent: "OTHER" });
  });
  it("RG-U-023: bearer required, fields required, POST only", async () => {
    expect((await guard({ inbound: "a", outbound: "b" }, null)).status).toBe(403);
    expect((await guard({ inbound: "a" })).status).toBe(400);
    expect((await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", { method: "GET", headers: { Authorization: `Bearer ${TOKEN}` } }))).status).toBe(405);
  });
});
