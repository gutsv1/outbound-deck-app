// AB-DR-* (sc-00001, 2026-11-06): A/B arm drill-down -- replies + bounces.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { mxReason, replyKind } from "../abtests";

const SLOW = 30_000;
const A = "5a8d4c6a-ad88-4007-a5c9-c71d06147431";
let h: AuthHarness; let admin: string; let member: string;
let calls: { method: string; host: string; path: string; q: URLSearchParams }[];
type Body = Record<string, any>;
const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const DNS: Record<string, Body> = {
  "good.co|MX": { Status: 0, Answer: [{ type: 15, data: "10 mx.good.co." }] },
  "nomx.co|MX": { Status: 0 }, "nomx.co|A": { Status: 0 },
  "gone.co|MX": { Status: 3 },
};

describe("AB-DR-U pure", () => {
  it("replyKind: helpdesk tickets and auto-acks are auto; a person is human", () => {
    expect(replyKind({ from: "support@x.zendesk.com", subject: "[Request received]", text: "" })).toBe("auto");
    expect(replyKind({ from: "sales@x.com", subject: "We got your message (Ticket #01160)", text: "" })).toBe("auto");
    expect(replyKind({ from: "a@x.com", subject: "Re: X sales", text: "Thank you for contacting us, we will get back to you within 24 hours." })).toBe("auto");
    expect(replyKind({ from: "a@x.com", subject: "Out of Office: Re: X sales", text: "" })).toBe("auto");
    for (const text of ["##- Please type your reply above this line -## Your request (2241) has been received", "RATE YOUR EXPERIENCE WITH OUR CUSTOMER SERVICE AGENT",
      "Thanks for sending this over. We have handed your email to our partnerships team.", "Hi, I've handed you off to our team!", "I can help with Rachio product questions and support issues."]) {
      expect(replyKind({ from: "support@x.com", subject: "Re: X sales", text })).toBe("auto");
    }
    expect(replyKind({ from: "jane@x.com", subject: "Re: X sales", text: "Sure, send me a time next week." })).toBe("human");
    expect(replyKind({ from: "sales@begugi7.example", subject: "Re: Vulcan7 sales", text: "Please remove us from your list." })).toBe("human");
  });
  it("mxReason: MX present -> mailbox_rejected; none -> no_mail_server; NXDOMAIN -> no_domain; DNS error -> unknown", async () => {
    const f = (async (u: string) => {
      const url = new URL(u); const k = `${url.searchParams.get("name")}|${url.searchParams.get("type")}`;
      return DNS[k] ? res(DNS[k]) : res({}, 500);
    }) as unknown as typeof fetch;
    expect(await mxReason("good.co", f)).toBe("mailbox_rejected");
    expect(await mxReason("nomx.co", f)).toBe("no_mail_server");
    expect(await mxReason("gone.co", f)).toBe("no_domain");
    expect(await mxReason("broken.co", f)).toBe("unknown");
  });
});

describe("AB-DR-RT route", () => {
  beforeEach(async () => {
    h = await createAuthHarness();
    admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
    member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
    (h.env as unknown as Record<string, string>).INSTANTLY_READ_KEY_PELICANIQ = "k-pq";
    calls = [];
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? "GET";
      if (url.hostname === "cloudflare-dns.com") {
        calls.push({ method, host: url.hostname, path: url.pathname, q: url.searchParams });
        const k = `${url.searchParams.get("name")}|${url.searchParams.get("type")}`;
        return DNS[k] ? res(DNS[k]) : res({}, 500);
      }
      if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
      calls.push({ method, host: url.hostname, path: url.pathname, q: url.searchParams });
      if (method === "GET" && url.pathname === "/api/v2/emails") {
        return res({ items: [
          { id: "e1", campaign_id: A, lead: "jane@good.co", from_address_email: "jane@good.co", subject: "Re: Good sales", body: { text: "Sure, call me Tuesday." }, timestamp_email: "2026-11-06T14:00:00Z" },
          { id: "e2", campaign_id: A, lead: "help@desk.co", from_address_email: "support@desk.zendesk.com", subject: "[Request received]", body: { html: "<p>Thanks</p>" }, timestamp_email: "2026-11-06T14:05:00Z" },
          { id: "e3", campaign_id: "other", lead: "x@y.co", subject: "not this campaign" },
        ], next_starting_after: null });
      }
      if (method === "POST" && url.pathname === "/api/v2/leads/list") {
        return res({ items: [
          { email: "info@good.co", status: -1, esp_code: 1, company_name: "Good", status_summary: { lastStep: { stepID: "0_0_0", from: "s@pelicaniq1.example" } } },
          { email: "a@nomx.co", status: -1, esp_code: 999 },
          { email: "b@gone.co", status: -1, esp_code: 1000 },
          { email: "fine@good.co", status: 1 },
        ], next_starting_after: null });
      }
      throw new Error(`unexpected Instantly call ${method} ${url.pathname}`);
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const get = (path: string, cookie: string | null = admin) => h.api("GET", path, { cookie });

  it("replies: this campaign only, human vs auto, html stripped; bounces: status -1 with reasons + provider; read-only", async () => {
    const r = await get("/api/ab-tests/1/arms/0/messages?kind=replies");
    expect(r.status).toBe(200);
    const b = (await r.json()) as Body;
    expect(b.arm).toMatchObject({ label: "BuiltWith", campaign_id: A });
    expect(b.items.map((x: Body) => [x.id, x.kind])).toEqual([["e1", "human"], ["e2", "auto"]]);
    expect(b.items[1].text).toBe("Thanks");
    expect(b.summary).toEqual({ messages: 2, leads: 2, human_leads: 1, auto_leads: 1 });
    const q = calls.find((c) => c.path === "/api/v2/emails")!.q;
    expect(q.get("campaign_id")).toBe(A); expect(q.get("email_type")).toBe("received");

    const r2 = await get("/api/ab-tests/1/arms/0/messages?kind=bounces");
    const d = (await r2.json()) as Body;
    expect(d.items.map((x: Body) => [x.email, x.reason, x.provider])).toEqual([
      ["info@good.co", "mailbox_rejected", "Google"], ["a@nomx.co", "no_mail_server", "Other provider"], ["b@gone.co", "no_domain", "No provider found"]]);
    expect(d.items[0]).toMatchObject({ step: "0_0_0", sender: "s@pelicaniq1.example", company: "Good" });
    expect(d.summary).toEqual({ bounced: 3, by_reason: { mailbox_rejected: 1, no_mail_server: 1, no_domain: 1 } });
    expect(calls.filter((c) => c.host === "api.instantly.ai").every((c) => c.method === "GET" || c.path === "/api/v2/leads/list")).toBe(true);
  }, SLOW);

  it("guards: 401 anonymous, 403 member, 400 bad kind, 404 unknown test or arm", async () => {
    expect((await get("/api/ab-tests/1/arms/0/messages?kind=replies", null)).status).toBe(401);
    expect((await get("/api/ab-tests/1/arms/0/messages?kind=replies", member)).status).toBe(403);
    expect((await get("/api/ab-tests/1/arms/0/messages?kind=opens")).status).toBe(400);
    expect((await get("/api/ab-tests/999/arms/0/messages?kind=replies")).status).toBe(404);
    expect((await get("/api/ab-tests/1/arms/7/messages?kind=replies")).status).toBe(404);
  }, SLOW);
});
