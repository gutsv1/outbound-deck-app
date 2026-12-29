// 2026-11-24 (Abe via Pedro): SalesCanyon outbound self-signup policy, end to
// end through POST /api/ingest/send-reply (test-plan-sendreply.md SR-001..007,
// plan §5.5 / §6 / §11). Saleout, workspace "salescanyon", Pipedrive deal on
// pipeline 63, no existing demo. Instantly, Pipedrive and Calendly are stubbed
// and RECORDED; any other host throws, so nothing reaches the network.
// SEND_PAUSED_WORKSPACES names two other workspaces, which must not pause
// salescanyon (PR #199), or the pause would answer before the reply guard.
// Model: sendreply.guards.test.ts. Fresh harness per case.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { nonGetCalls, stubInstantly, type IxCall } from "./helpers/instantlystub";
import { SALESCANYON_DEMO_LINK } from "../replyguard";
import { SC_SHOPIFY_LISTING, SC_SIGNUP_URL } from "../scpolicy";
import { isWorkspacePaused } from "../sendpause";

const SLOW = 30_000;
const PAUSED = "westpeak,pelicaniq";
const EMILY = "emily.carter@salescanyonteam.example";
const LEAD = "lead@example.com";
const REPLY_TO = "em-in-63";
const DEAL = 630_001;
type Row = Record<string, unknown>;
type Call = { method: string; host: string; path: string };

const SIG = "\n\nBest,\nEmily";
const PLAIN = `Thanks! The quickest way to see it is to sign up yourself at ${SC_SIGNUP_URL}, it takes two minutes.${SIG}`;
const SHOPIFY = `Thanks! Since you're on Shopify, you can install it from the App Store: ${SC_SHOPIFY_LISTING}${SIG}`;
const BOTH = `Thanks! On Shopify: ${SC_SHOPIFY_LISTING}, otherwise sign up at ${SC_SIGNUP_URL}.${SIG}`;
// 2026-11-25: SalesCanyon's own Calendly is allowed on SC outbound; a foreign
// booking link is what gets refused.
const FOREIGN_CAL = "https://cal.com/someone/30min";
const DEMO = `Great, grab any time that suits you here: ${FOREIGN_CAL}${SIG}`;
const SC_DEMO = `Great, grab any time that suits you here: ${SALESCANYON_DEMO_LINK}${SIG}`;
const SIG_HTML = `<p>Thanks! Sign up at <a href="${SC_SIGNUP_URL}">salescanyon.example</a>.</p>` +
  `<p>Best,<br>Emily<br><a href="${FOREIGN_CAL}">Book a demo</a></p>`;
const SC_SIG_HTML = `<p>Thanks! Sign up at <a href="${SC_SIGNUP_URL}">salescanyon.example</a>.</p>` +
  `<p>Best,<br>Emily<br><a href="${SALESCANYON_DEMO_LINK}">Book a demo</a></p>`;
const PHONE_IN = "Can we just do a quick call instead?\n\nJohn Smith\nCEO, Acme\n+1 555-201-3344";
const AVAIL_IN = "Tomorrow 9am PST works for me";

/** Pipedrive (deal on 63, no activities, no person) + Calendly, recorded. */
function stubUpstreams(up: Call[]): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { "Content-Type": "application/json" } });
    up.push({ method, host: url.hostname, path: url.pathname });
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: SALESCANYON_DEMO_LINK, locations: [] }], pagination: { next_page: null } });
      return ok({ collection: [] });
    }
    if (url.hostname.endsWith("pipedrive.com")) {
      if (url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: DEAL, user_id: { id: 1000107 }, status: "open", pipeline_id: 63 } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } });
      return ok({ success: true, data: method === "GET" ? [] : { id: 9001 } });
    }
    throw new Error(`unexpected network call in test: ${method} ${url.href}`);
  });
}

interface Out { status: number; json: Row }
interface Run { outs: Out[]; guard?: Row; ix: IxCall[]; posts: Row[]; postWs: (string | null)[]; up: Call[]; replies: Row[] }
let allIx: IxCall[][] = [];

async function post(h: Harness, route: string, body: Row): Promise<Out> {
  const res = await h.fetch(new Request(`https://outbound-deck.test/api/ingest/${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, json: (await res.json()) as Row };
}

async function run(bodies: Row[], o: { ws2?: boolean; guardBody?: Row } = {}): Promise<Run> {
  const h = await createHarness(true, true);
  try {
    const env = h.env as unknown as Record<string, unknown>;
    env.INSTANTLY_KEY_SALESCANYON = "k-sc";
    env.CALENDLY_PAT = "pat";
    env.SEND_PAUSED_WORKSPACES = PAUSED;
    if (o.ws2) env.INSTANTLY_KEY_SALESCANYON_WS2 = "k-ws2";
    // PR #199: a paused salescanyon would answer before the reply guard.
    expect(isWorkspacePaused(h.env as unknown as Env, "salescanyon")).toBe(false);
    vi.unstubAllGlobals();
    const up: Call[] = [];
    stubUpstreams(up);
    const posts: Row[] = [];
    const postWs: (string | null)[] = [];
    const ix = stubInstantly({
      workspaces: { "k-sc": "salescanyon", "k-ws2": "salescanyon_ws2" }, emails: { salescanyon: {} },
      allowReply: (_b, c) => {
        postWs.push(c.ws);
        const hdr = { headers: { "Content-Type": "application/json" } };
        if (o.ws2 && c.ws === "salescanyon") return new Response(JSON.stringify({ statusCode: 404, message: "Email account not found" }), { status: 404, ...hdr });
        posts.push(JSON.parse(c.body ?? "{}") as Row);
        return new Response(JSON.stringify({ id: "em-out-1" }), { status: 200, ...hdr });
      },
    });
    allIx.push(ix);
    const outs: Out[] = [];
    for (const b of bodies) outs.push(await post(h, "send-reply", b));
    const guard = o.guardBody ? (await post(h, "reply-guard", o.guardBody)).json : undefined;
    const replies = (await h.env.DB.prepare("SELECT sent, guard_action, error, workspace, reply_to_uuid FROM sdr_sent_replies ORDER BY id").all<Row>()).results ?? [];
    return { outs, guard, ix, posts, postWs, up, replies };
  } finally {
    vi.unstubAllGlobals();
    await h.dispose();
  }
}

const req = (over: Row = {}): Row => ({
  agent: "saleout", deal_id: DEAL, workspace: "salescanyon", reply_to_uuid: REPLY_TO, eaccount: EMILY, subject: "Re: SalesCanyon",
  inbound: "Sounds interesting", lead_email: LEAD, lead_timezone: "America/Los_Angeles", body_text: PLAIN, ...over,
});
const calendly = (r: Run): Call[] => r.up.filter((c) => c.host === "api.calendly.com");
const pdWrites = (r: Run): Call[] => r.up.filter((c) => c.host.endsWith("pipedrive.com") && c.method !== "GET");
const ixPosts = (r: Run): IxCall[] => r.ix.filter((c) => c.method === "POST");
const logged = (r: Run): unknown[][] => r.replies.map((x) => [x.sent, x.guard_action, x.error, x.workspace]);
const postedText = (r: Run, i = 0): string => String((r.posts[i].body as Row).text);

beforeEach(() => {
  allIx = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  // The send path's only Instantly write is POST /api/v2/emails/reply.
  for (const ix of allIx) {
    expect(nonGetCalls(ix).filter((c) => !(c.method === "POST" && c.path === "/api/v2/emails/reply"))).toEqual([]);
  }
  vi.restoreAllMocks();
});

describe("SC outbound send-reply: plain self-signup replies go out", () => {
  it("SR-001: plain salescanyon.example reply to a call request (phone in signature) is sent once, logged send, no Call to Book", async () => {
    const r = await run([req({ inbound: PHONE_IN })]);
    expect(r.outs[0].status).toBe(200);
    expect(r.outs[0].json).toMatchObject({ allow: true, action: "send", sent: true, instantly_email_id: "em-out-1", required_task_subject: null });
    expect(r.posts).toHaveLength(1);
    expect(postedText(r)).toContain(SC_SIGNUP_URL);
    expect(logged(r)).toEqual([[1, "send", null, "salescanyon"]]);
    expect(pdWrites(r)).toEqual([]);
    expect(calendly(r)).toEqual([]);
  }, SLOW);

  it.each([["in body_text", { body_text: SC_DEMO }], ["only in the body_html signature", { body_html: SC_SIG_HTML }]])("SR-008: the SalesCanyon Calendly link %s is sent once (2026-11-25), no task, no Calendly lookup", async (_n, over) => {
    const r = await run([req({ inbound: PHONE_IN, ...over })]);
    expect(r.outs[0].json).toMatchObject({ allow: true, action: "send", sent: true, required_task_subject: null });
    expect(r.posts).toHaveLength(1);
    expect(logged(r)).toEqual([[1, "send", null, "salescanyon"]]);
    expect(pdWrites(r)).toEqual([]);
    expect(calendly(r)).toEqual([]);
  }, SLOW);

  it("SR-002: plain reply to a lead who offered a time is sent once; the salescanyon 404 is retried on salescanyon_ws2", async () => {
    const r = await run([req({ inbound: AVAIL_IN })], { ws2: true });
    expect(r.outs[0].json).toMatchObject({ allow: true, action: "send", sent: true, instantly_email_id: "em-out-1" });
    expect(r.postWs).toEqual(["salescanyon", "salescanyon_ws2"]);
    expect(r.posts).toHaveLength(1);
    expect(postedText(r)).not.toMatch(/9\s?am|tomorrow/i);
    expect(logged(r)).toEqual([[1, "send", null, "salescanyon"]]);
    expect(pdWrites(r)).toEqual([]);
    expect(calendly(r)).toEqual([]);
  }, SLOW);

  it.each([["Shopify App Store link", SHOPIFY], ["both links", BOTH]])("SR-003: %s reply is sent with the link intact, no Calendly request", async (_n, text) => {
    const r = await run([req({ inbound: AVAIL_IN, body_text: text })]);
    expect(r.outs[0].json).toMatchObject({ allow: true, action: "send", sent: true });
    expect(r.posts).toHaveLength(1);
    expect(postedText(r)).toBe(text);
    expect(postedText(r)).toContain(SC_SHOPIFY_LISTING);
    expect(logged(r)).toEqual([[1, "send", null, "salescanyon"]]);
    expect(calendly(r)).toEqual([]);
    expect(pdWrites(r)).toEqual([]);
  }, SLOW);
});

/** A refusal with zero side effects: no Instantly POST, no Pipedrive write, no Calendly. */
function expectRefusedClean(r: Run): void {
  expect(r.outs[0].status).toBe(200);
  expect(r.outs[0].json).toMatchObject({ allow: false, action: "sc_self_signup", sent: false });
  expect(r.outs[0].json).not.toHaveProperty("instantly_email_id");
  expect(ixPosts(r)).toEqual([]);
  expect(r.posts).toEqual([]);
  expect(pdWrites(r)).toEqual([]);
  expect(calendly(r)).toEqual([]);
  expect(logged(r)).toEqual([[0, "sc_self_signup", null, "salescanyon"]]);
}

describe("SC outbound send-reply: booking-shaped drafts are refused (sc_self_signup)", () => {
  it("SR-004: a foreign booking link in body_text is refused with zero side effects", async () => {
    expectRefusedClean(await run([req({ inbound: AVAIL_IN, body_text: DEMO })]));
  }, SLOW);

  it("SR-005: plain body_text with a Calendly link only in the body_html signature is still refused (D6)", async () => {
    const body = req({ inbound: AVAIL_IN, body_html: SIG_HTML });
    expect(String(body.body_text)).not.toContain("calendly");
    expectRefusedClean(await run([body]));
  }, SLOW);
});

const BOOKING_WORDS = /book|calendly|slot|schedul|task|availab|meeting|demo|call/i;
const NEGATED = /\b(no longer|do not|don't|remove|not)\b/i;

describe("SC outbound send-reply: API contract and recovery (plan §6)", () => {
  it("SR-006: refusal carries sc_self_signup, both signup URLs, no task, no slots; an allowed send says send; reply-guard agrees", async () => {
    const guardBody = { agent: "saleout", deal_id: DEAL, workspace: "salescanyon", lead_timezone: "America/Los_Angeles", inbound: AVAIL_IN, outbound: DEMO };
    const r = await run([req({ inbound: AVAIL_IN, body_text: DEMO }), req({ inbound: AVAIL_IN, reply_to_uuid: "em-in-64" })], { guardBody });
    const [refused, allowed] = r.outs.map((o) => o.json);
    expect(refused).toMatchObject({ allow: false, action: "sc_self_signup", sent: false, required_task_subject: null, signup_url: SC_SIGNUP_URL });
    expect(refused).not.toHaveProperty("slots");
    expect(refused).not.toHaveProperty("scheduling_url");
    expect(refused.offered_slots ?? []).toEqual([]);
    const instruction = String(refused.instruction);
    expect(instruction).toContain(SC_SIGNUP_URL);
    expect(instruction).toContain(SC_SHOPIFY_LISTING);
    expect(instruction).toContain(SALESCANYON_DEMO_LINK);
    // Every sentence that mentions booking, tasks or availability forbids it.
    const risky = instruction.split(/(?<=\.)\s+/).filter((s) => BOOKING_WORDS.test(s));
    expect(risky.length).toBeGreaterThan(0);
    expect(risky.filter((s) => !NEGATED.test(s))).toEqual([]);
    expect(allowed).toMatchObject({ allow: true, action: "send", sent: true, required_task_subject: null });
    expect(allowed).not.toHaveProperty("signup_url");
    const keys = ["allow", "action", "instruction", "required_task_subject", "signup_url"];
    const pick = (o: Row): Row => Object.fromEntries(keys.map((k) => [k, o[k]]));
    expect(r.guard).toBeDefined();
    expect(pick(r.guard as Row)).toEqual(pick(refused));
    expect(calendly(r)).toEqual([]);
    expect(pdWrites(r)).toEqual([]);
  }, SLOW);

  it("SR-007: a refused draft rewritten as instructed is resent on the same thread and goes out (not a duplicate)", async () => {
    const r = await run([req({ inbound: AVAIL_IN, body_text: DEMO }), req({ inbound: AVAIL_IN, body_text: PLAIN })]);
    const [refused, resent] = r.outs.map((o) => o.json);
    expect(refused).toMatchObject({ allow: false, action: "sc_self_signup", sent: false });
    expect(resent).toMatchObject({ allow: true, action: "send", sent: true, instantly_email_id: "em-out-1" });
    expect(resent).not.toHaveProperty("duplicate");
    expect(r.posts).toHaveLength(1);
    expect(postedText(r)).toBe(PLAIN);
    expect(r.posts[0]).toMatchObject({ reply_to_uuid: REPLY_TO, eaccount: EMILY });
    expect(logged(r)).toEqual([[0, "sc_self_signup", null, "salescanyon"], [1, "send", null, "salescanyon"]]);
    expect(r.replies.map((x) => x.reply_to_uuid)).toEqual([REPLY_TO, REPLY_TO]);
    expect(pdWrites(r)).toEqual([]);
    expect(calendly(r)).toEqual([]);
  }, SLOW);
});
