// Workspace send pause (2026-11-24, Pedro): SEND_PAUSED_WORKSPACES makes
// send-reply refuse every draft for the listed workspaces (sendpause.ts).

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

describe("send-reply: workspace pause (2026-11-24)", () => {
  it("PAUSE-001: paused workspace -> workspace_paused, nothing sent to Instantly, row recorded", async () => {
    (h.env as unknown as Record<string, string>).SEND_PAUSED_WORKSPACES = "westpeak, pelicaniq";
    const r = await post(base);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, allow: false, sent: false, action: "workspace_paused" });
    expect(sent).toHaveLength(0);
    expect(await lastRow()).toMatchObject({ guard_action: "workspace_paused", sent: 0 });
  });

  it("PAUSE-002: unset or another workspace listed -> sends as before", async () => {
    (h.env as unknown as Record<string, string>).SEND_PAUSED_WORKSPACES = "pelicaniq";
    expect((await post(base)).json).toMatchObject({ sent: true });
    expect(sent).toHaveLength(1);
  });

  it("PAUSE-003: empty string pauses nothing", async () => {
    (h.env as unknown as Record<string, string>).SEND_PAUSED_WORKSPACES = "";
    expect((await post(base)).json).toMatchObject({ sent: true });
  });
});
