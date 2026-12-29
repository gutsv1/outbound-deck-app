// DIR-U-001 (QA) -- a member cannot send: 403 forbidden_page on
// GET and POST /api/directives, nothing fetched upstream, nothing written.
// Anonymous -> 401 at the session gate. Admin control -> 200 on the SAME
// requests, so the refusal is proven to be role-based and not a broken route.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED. Pipedrive is trapped
// by the by-origin stub in helpers/acstub.ts (any write throws, every call is
// recorded); JetHatch by a by-origin stub in the same shape as
// directives.test.ts, which records every call and throws on any POST unless a
// case opts in (only the admin control case does). Keys below are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";
import { SESSION_COOKIE } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key";
const PIPEDRIVE_KEY = "qa-fake-pipedrive-token";

const FLEET = [
  { id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi" },
  { id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout" },
  { id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein" },
  { id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi" },
  { id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu" },
  { id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry" },
];

function healthySnapshot(): FleetSnapshot {
  const now = new Date().toISOString();
  return {
    agents: FLEET.map((f) => ({
      agent: {
        id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: "sess-" + f.id.slice(0, 8), agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null,
      metrics: null,
      message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; path: string; body?: string }

/** By-origin JetHatch stub, chained after the Pipedrive stub. */
function stubJethatch(allowPosts: boolean): { calls: JhCall[]; posts: JhCall[] } {
  const calls: JhCall[] = [];
  const posts: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method !== "GET") {
      posts.push(call);
      if (!allowPosts) throw new Error(`unexpected ${call.method} to JetHatch: ${call.path}`);
      return new Response(JSON.stringify({ id: "msg-" + posts.length }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [], next_cursor: null }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  });
  return { calls, posts };
}

const SEND = { body: "x", targets: "all", confirmed: true };

let h: AuthHarness;
let admin: string;
let member: string;
let pd: AcCall[];

async function directiveRows(): Promise<{ directives: number; deliveries: number }> {
  const a = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
  const b = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first<{ n: number }>();
  return { directives: Number(a?.n ?? -1), deliveries: Number(b?.n ?? -1) };
}

async function expectForbidden(res: Response, need: "view" | "edit"): Promise<void> {
  expect(res.status).toBe(403);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  // A member may view the page by role, so the handler refuses a read and the page gate a write.
  expect(await res.json()).toEqual(need === "view" ? { ok: false, error: "admin_required" } : { ok: false, error: "forbidden_page", page: "directives", need });
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_KEY;
  await h.seedClient(900, "QA Tenant");
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "qa-member@client.test", role: "member", client_id: 900 }));
  await recordFleet(h.env, healthySnapshot(), new Date());
  pd = stubPipedrive();
});

afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DIR-U-001: a member cannot send -- 403, nothing fetched", () => {
  it("DIR-U-001: member GET /api/directives -> 403 admin_required, zero upstream calls", async () => {
    const jh = stubJethatch(false);
    await expectForbidden(await h.api("GET", "/api/directives", { cookie: member }), "view");
    expect(jh.calls).toEqual([]);
    expect(jh.posts).toEqual([]);
    expect(pd).toEqual([]);
  });

  it("DIR-U-001: member POST {body:'x',targets:'all',confirmed:true} -> 403, zero calls, zero D1 rows", async () => {
    const jh = stubJethatch(false);
    const before = await directiveRows();
    await expectForbidden(await h.api("POST", "/api/directives", { cookie: member, body: SEND }), "edit");
    expect(jh.calls).toEqual([]);
    expect(jh.posts).toEqual([]);
    expect(pd).toEqual([]);
    expect(await directiveRows()).toEqual(before);
    expect(before).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-001: the role check runs first -- bad JSON / invalid / unconfirmed member POSTs are still 403", async () => {
    const jh = stubJethatch(false);
    // Bad JSON: would be 400 bad_json for an admin.
    const badJson = await h.fetch(new Request("https://outbound-deck.test/api/directives", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${member}` },
      body: "{not json",
    }));
    await expectForbidden(badJson, "edit");
    for (const body of [{ ...SEND, confirmed: false }, { ...SEND, body: "" }, { ...SEND, body: "a".repeat(5000) }, {}]) {
      await expectForbidden(await h.api("POST", "/api/directives", { cookie: member, body }), "edit");
    }
    // With the key unset an admin would get 503 jethatch_unconfigured; a member is still 403.
    h.env.JETHATCH_API_KEY = undefined;
    await expectForbidden(await h.api("POST", "/api/directives", { cookie: member, body: SEND }), "edit");
    await expectForbidden(await h.api("GET", "/api/directives", { cookie: member }), "view");
    expect(jh.calls).toEqual([]);
    expect(pd).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-001: no other method on /api/directives exists -- PUT/PATCH/DELETE are 403 for a member and 404 for an admin, nothing fetched or written", async () => {
    const jh = stubJethatch(false);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      await expectForbidden(await h.api(method, "/api/directives", { cookie: member, body: SEND }), "edit");
      const res = await h.api(method, "/api/directives", { cookie: admin, body: SEND });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ok: false, error: "not_found" });
    }
    const item = await h.api("GET", "/api/directives/1", { cookie: member });
    expect(item.status).toBe(404);
    expect(jh.calls).toEqual([]);
    expect(pd).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-001 / EC-002: anonymous GET and POST -> 401 unauthenticated, zero calls, zero rows", async () => {
    const jh = stubJethatch(false);
    for (const [method, body] of [["GET", undefined], ["POST", SEND]] as const) {
      const res = await h.api(method, "/api/directives", { cookie: null, body });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: "unauthenticated" });
    }
    // A forged/unknown session cookie is anonymous too.
    const forged = await h.api("POST", "/api/directives", { cookie: "not-a-real-session", body: SEND });
    expect(forged.status).toBe(401);
    expect(jh.calls).toEqual([]);
    expect(pd).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-001 control: the SAME GET and POST as admin -> 200, so the gate is role-based", async () => {
    const jh = stubJethatch(true);
    const get = await h.api("GET", "/api/directives", { cookie: admin });
    expect(get.status).toBe(200);
    const listed = (await get.json()) as { ok: boolean; targets: { available: boolean }[] };
    expect(listed.ok).toBe(true);
    expect(listed.targets).toHaveLength(6);
    expect(listed.targets.every((t) => t.available)).toBe(true);
    expect(jh.calls).toEqual([]); // the read side never calls upstream either

    const post = await h.api("POST", "/api/directives", { cookie: admin, body: SEND });
    expect(post.status).toBe(200);
    const sent = (await post.json()) as { ok: boolean; recorded: boolean; delivered: number };
    expect(sent).toMatchObject({ ok: true, recorded: true, delivered: 6 });
    // Every upstream call went to the FAKE stub: one POST per orchestrator session.
    expect(jh.posts).toHaveLength(6);
    expect(jh.posts.every((p) => /^\/api\/v1\/chat\/sessions\/sess-[0-9a-f]{8}\/messages$/.test(p.path))).toBe(true);
    expect(await directiveRows()).toEqual({ directives: 1, deliveries: 6 });
    expect(pd).toEqual([]);
  }, 20_000);
});
