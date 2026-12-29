// Existing-customer guard (2026-11-12, IKU Unorifur: won 802285 owner Marc
// James Bellamy 22608619; Saleout sent 3 replies + a Calendly booking on
// the duplicate Adam deal 802350). send-reply and book-demo refuse with
// `existing_customer` when any person with the lead's email has a WON deal
// other than the one acted on; the orphan check never opens a deal for such
// a contact. Lookup failure fails OPEN with a warning (documented choice,
// same as checkRecipient's reply_to lookup). Synthetic data only. IDs: CUST-*.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { clearCustomerCache, findWonDealElsewhere } from "../customerguard";
import { runOrphanCheck } from "../orphancheck";

type Row = Record<string, unknown>;
const SLOW = 30_000;
const LEAD = "owner@iku-unorifur.example";
const OURS = "marc.b@salescanyon.example";
const MARC = 22608619;
const DUP = 802350;
const WON = 802285;

let h: Harness;
let sent: Row[];
let pd: { method: string; path: string; query: Record<string, string> }[];
/** email -> person ids; person id -> deals. */
let persons: Record<string, number[]>;
let deals: Record<number, Row[]>;
let pdStatus: number;
let calendly: string[];

function stub(): void {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    const method = init?.method ?? "GET";
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") {
      sent.push(JSON.parse(String(init?.body)));
      return ok({ id: `em-out-${sent.length}` });
    }
    if (url.hostname === "api.instantly.ai" && /^\/api\/v2\/emails\/[^/]+$/.test(url.pathname) && method === "GET") {
      return ok({ id: "in-1", ue_type: 2, eaccount: OURS, from_address_email: LEAD });
    }
    if (url.hostname === "api.calendly.com") {
      calendly.push(`${method} ${url.pathname}`);
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [] });
    }
    if (url.hostname.endsWith("pipedrive.com") || url.hostname === "pipedrive.stub") {
      pd.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
      if (pdStatus !== 200) return ok({ success: false, error: "Request over limit" }, pdStatus);
      if (url.pathname.endsWith("/persons/search")) {
        if (url.searchParams.get("exact_match") === "false") return ok({ success: true, data: { items: [] } });
        const ids = persons[(url.searchParams.get("term") ?? "").toLowerCase()] ?? [];
        return ok({ success: true, data: { items: ids.map((id) => ({ item: { id } })) } });
      }
      const m = /\/persons\/(\d+)\/deals$/.exec(url.pathname);
      if (m) {
        const status = url.searchParams.get("status");
        const all = deals[Number(m[1])] ?? [];
        const list = status === "open" ? all.filter((d) => d.status === "open") : all;
        return ok({ success: true, data: list.length ? list : null });
      }
      if (/\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: DUP, user_id: { id: 1000107 }, status: "open" } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } });
      if (method !== "GET") throw new Error(`unexpected Pipedrive write ${method} ${url.pathname}`);
    }
    return previous(input as RequestInfo, init);
  });
}

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_SALESCANYON = "inst-key";
  env.INSTANTLY_KEY_WESTPEAK = "inst-key";
  env.CALENDLY_PAT = "pat";
  env.SDR_RECENT_SEND_MS = "0";
  sent = []; pd = []; calendly = []; pdStatus = 200;
  persons = { [LEAD]: [501] };
  deals = { 501: [{ id: DUP, status: "open", user_id: { id: 1000107, name: "Adam Stone" } }] };
  clearCustomerCache();
  stub();
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const sendReply = async (body: Row) => {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { status: res.status, json: (await res.json()) as Row };
};
const base: Row = { agent: "saleout", deal_id: DUP, workspace: "westpeak", reply_to_uuid: "in-1", eaccount: OURS, subject: "Re: onboarding", inbound: "Thanks Marc, see you Thursday.", lead_email: LEAD, body_text: "Thanks, happy to answer any questions here." };
const lastRow = async () => h.env.DB.prepare("SELECT deal_id, guard_action, sent, warnings FROM sdr_sent_replies ORDER BY id DESC LIMIT 1").first<Row>();
const wonFor = (pid: number, id = WON) => { deals[pid] = [...(deals[pid] ?? []), { id, status: "won", won_time: "2026-11-04 18:00:00", user_id: { id: MARC, name: "Marc James Bellamy" } }]; };

describe("existing-customer guard: send-reply", () => {
  it("CUST-U-001: a WON deal on another deal -> existing_customer, nothing sent, row recorded sent=0", async () => {
    wonFor(501);
    const r = await sendReply(base);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ allow: false, sent: false, action: "existing_customer", won_deal_id: WON, won_deal_owner_id: MARC, won_deal_owner_name: "Marc James Bellamy" });
    expect(String(r.json.instruction)).toContain(`deal ${WON} is WON`);
    expect(String(r.json.instruction)).toContain("Marc James Bellamy");
    expect(String(r.json.instruction)).toContain("belongs to the AE");
    expect(String(r.json.instruction)).toMatch(/Do NOT send|Do not reply/);
    expect(sent).toHaveLength(0);
    expect(await lastRow()).toMatchObject({ deal_id: DUP, guard_action: "existing_customer", sent: 0 });
    const search = pd.find((c) => c.path.endsWith("/persons/search"))!;
    expect(search.query).toMatchObject({ term: LEAD, fields: "email", exact_match: "true" });
    expect(pd.find((c) => /\/persons\/501\/deals$/.test(c.path))!.query.status).toBe("all_not_deleted");
    expect(calendly).toHaveLength(0); // refused before evaluateDraft: no autobook
  }, SLOW);

  it("CUST-U-002: the won deal on a SECOND person with the same email still refuses (all persons checked)", async () => {
    persons[LEAD] = [501, 502];
    deals[502] = [];
    wonFor(502);
    const r = await sendReply(base);
    expect(r.json).toMatchObject({ action: "existing_customer", won_deal_id: WON, sent: false });
    expect(sent).toHaveLength(0);
  }, SLOW);

  it("CUST-U-003: the won deal IS the deal_id acted on -> allowed and sent", async () => {
    wonFor(501, DUP);
    const r = await sendReply(base);
    expect(r.json).toMatchObject({ allow: true, sent: true });
    expect(sent).toHaveLength(1);
    expect(await lastRow()).toMatchObject({ guard_action: "send", sent: 1, warnings: null });
  }, SLOW);

  it("CUST-U-004: no won deal (open + lost only) -> allowed and sent", async () => {
    deals[501]!.push({ id: 840001, status: "lost", user_id: { id: MARC } });
    const r = await sendReply(base);
    expect(r.json).toMatchObject({ allow: true, sent: true });
    expect(sent).toHaveLength(1);
  }, SLOW);

  it("CUST-U-005: Pipedrive lookup error fails OPEN: sent, warning on the row", async () => {
    wonFor(501);
    pdStatus = 429;
    const r = await sendReply(base);
    expect(r.json).toMatchObject({ sent: true });
    expect(sent).toHaveLength(1);
    expect(String((await lastRow())!.warnings)).toContain("existing_customer_lookup_pipedrive_429");
  }, SLOW);
});

describe("existing-customer guard: book-demo", () => {
  const bookDemo = async (body: Row) => {
    const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/book-demo", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, json: (await res.json()) as Row };
  };
  const demo: Row = { agent: "saleout", deal_id: DUP, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", start_time: "2026-11-17T17:00:00Z", invitee: { name: "Owner", email: LEAD, timezone: "America/New_York" } };

  it("CUST-U-006: a contact with a WON deal elsewhere is not booked (existing_customer, no Calendly call)", async () => {
    wonFor(501);
    const r = await bookDemo(demo);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, booked: false, action: "existing_customer", won_deal_id: WON, won_deal_owner_id: MARC });
    expect(String(r.json.instruction)).toContain("belongs to the AE");
    expect(calendly).toHaveLength(0);
    expect((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_calendly_bookings").first<{ n: number }>())!.n).toBe(0);
  }, SLOW);

  it("CUST-U-007: without a won deal book-demo goes on to Calendly", async () => {
    const r = await bookDemo({ ...demo, start_time: undefined });
    expect(r.json).not.toMatchObject({ action: "existing_customer" });
    expect(calendly.length).toBeGreaterThan(0);
  }, SLOW);
});

describe("existing-customer guard: orphan check (PR #159 deal creation)", () => {
  const booking = (id: number) => h.env.DB.prepare(
    "INSERT INTO sdr_booking_events (id, kind, event_uri, received_at, event_type_uri, event_name, route_key, start_time, invitee_email, status, next_attempt_at) " +
      "VALUES (?, 'created', ?, ?, 'https://api.calendly.com/event_types/ET', 'Pick a time for a demo', 'outbound', '2026-11-20T17:00:00.000000Z', ?, 'no_deal', ?)",
  ).bind(id, `https://api.calendly.com/scheduled_events/EV${id}`, "2026-11-12T15:00:00.000Z", LEAD, "2026-11-12T15:00:00.000Z").run();
  const NOW = new Date("2026-11-12T16:00:30.000Z");

  beforeEach(() => {
    const env = h.env as unknown as Record<string, unknown>;
    env.INSTANTLY_KEY_SALESCANYON = undefined;
    env.INSTANTLY_KEY_WESTPEAK = undefined;
    env.ORPHAN_CREATE_DEALS = undefined; // creation ON
    deals[501] = []; // no OPEN deal: an orphan by the PR #159 rule
  });

  it("CUST-U-008: no open deal but a WON deal -> status customer, no person/deal/activity created, never rechecked", async () => {
    wonFor(501);
    await booking(250);
    const r = await runOrphanCheck(h.env, NOW, true);
    expect(r).toMatchObject({ ran: true, checked: 1, created: 0, customer: 1, posted: 0 });
    expect(pd.filter((c) => c.method !== "GET")).toHaveLength(0);
    expect(await h.env.DB.prepare("SELECT status, slack_result FROM sdr_orphan_alerts WHERE key = 'booking:250'").first()).toMatchObject({ status: "customer", slack_result: `won:${WON}` });
    const before = pd.length;
    clearCustomerCache();
    expect(await runOrphanCheck(h.env, new Date(NOW.getTime() + 3 * 3600_000), true)).toMatchObject({ checked: 0, created: 0 });
    expect(pd).toHaveLength(before);
  }, SLOW);

  it("CUST-U-009: the won lookup failing creates nothing (retried next tick)", async () => {
    await booking(251);
    let n = 0;
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      // hasOpenDeal's search + deal read pass; the guard's search fails.
      if (u.includes("/persons/search") && u.includes("exact_match=true") && ++n >= 2) return new Response("{}", { status: 503 });
      return inner(input as RequestInfo, init);
    });
    const r = await runOrphanCheck(h.env, NOW, true);
    expect(r).toMatchObject({ created: 0, customer: 0, errors: 1 });
    expect(pd.filter((c) => c.method !== "GET")).toHaveLength(0);
  }, SLOW);
});

describe("existing-customer guard: lookup unit", () => {
  it("CUST-U-010: cached per email (one Pipedrive round per TTL); the cache still excludes the acted-on deal", async () => {
    wonFor(501);
    const a = await findWonDealElsewhere(h.env, LEAD, DUP);
    const calls = pd.length;
    const b = await findWonDealElsewhere(h.env, LEAD.toUpperCase(), WON);
    expect(a).toMatchObject({ ok: true, cached: false, won: { id: WON } });
    expect(b).toMatchObject({ ok: true, cached: true, won: null });
    expect(pd).toHaveLength(calls);
  }, SLOW);

  it("CUST-U-011: a hung Pipedrive is cut off and reported as an error (caller fails open)", async () => {
    vi.stubGlobal("fetch", (_i: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    }));
    const t0 = Date.now();
    const r = await findWonDealElsewhere(h.env, LEAD, DUP);
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, SLOW);
});
