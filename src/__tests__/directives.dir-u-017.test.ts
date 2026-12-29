// DIR-U-017 (QA) -- a send never reaches the JetHatch origin
// unless the body carries the JSON boolean `confirmed: true`.
//
// Spec §(POST /api/directives) error table: `confirmed !== true` -> 400
// `confirmation_required`; "nothing written". Every non-true variant below
// (missing, false, "true", 1, null, "yes", {}, plus [true], "1", 0) is posted
// by an ADMIN with a key configured, a valid body and valid targets, so the
// confirmation gate is the ONLY thing that can refuse it.
//
// Each refusal must show:
//   - 400 {ok:false, error:"confirmation_required"} exactly, Cache-Control no-store
//   - zero requests of ANY method to the JetHatch origin
//   - zero sdr_directives / sdr_directive_deliveries rows
//   - no target/session resolution ran first: the D1 SQL log shows no read of
//     sdr_agent_fleet_cache, sdr_lanes, sdr_agent_run_samples or the directive
//     tables (the send path resolves sessions from those, not from JetHatch).
// The control (boolean true, same body) must post and write, which proves the
// stub, the SQL log and the fleet fixture would have seen a send.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED: both origins are
// stubbed by hostname; JetHatch throws on any non-GET unless a case opts in.
// Keys are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";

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

/** By-origin JetHatch stub, chained after the Pipedrive stub. Records every call. */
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

/** Wraps env.DB so every prepared SQL string is logged. The harness hands the
 *  same `env` object to worker.fetch, so the Worker sees the wrapper. */
function recordSql(h: AuthHarness): string[] {
  const log: string[] = [];
  const db = h.env.DB;
  h.env.DB = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => { log.push(sql); return target.prepare(sql); };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return log;
}

/** Tables only touched once the send path has got past validation. */
const RESOLUTION_OR_WRITE = /sdr_agent_fleet_cache|sdr_lanes|sdr_agent_run_samples|sdr_directive/i;

const BODY = "## Inbound-reply handling\nAlways answer a reply within the cycle.";

/** Raw JSON on the wire, so "missing" really is missing. */
const VARIANTS: { name: string; raw: string }[] = [
  { name: "confirmed missing", raw: JSON.stringify({ body: BODY, targets: "all" }) },
  { name: "confirmed: false", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: false }) },
  { name: "confirmed: 'true' (string)", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: "true" }) },
  { name: "confirmed: 1", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: 1 }) },
  { name: "confirmed: null", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: null }) },
  { name: "confirmed: 'yes'", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: "yes" }) },
  { name: "confirmed: {}", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: {} }) },
  { name: "confirmed: [true]", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: [true] }) },
  { name: "confirmed: '1'", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: "1" }) },
  { name: "confirmed: 0", raw: JSON.stringify({ body: BODY, targets: "all", confirmed: 0 }) },
];

let h: AuthHarness;
let admin: string;
let pd: AcCall[];

async function directiveRows(): Promise<{ directives: number; deliveries: number }> {
  const a = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
  const b = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first<{ n: number }>();
  return { directives: Number(a?.n ?? -1), deliveries: Number(b?.n ?? -1) };
}

async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(await res.json()).toEqual({ ok: false, error: "confirmation_required" });
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  await recordFleet(h.env, healthySnapshot(), new Date());
  pd = stubPipedrive();
});

afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DIR-U-017: a send never reaches the JetHatch origin unless confirmed:true", () => {
  for (const v of VARIANTS) {
    it(`DIR-U-017: admin POST with ${v.name} -> 400 confirmation_required, zero JetHatch calls, zero rows, no resolution`, async () => {
      const jh = stubJethatch(false);
      const sql = recordSql(h);
      await expectRefused(await h.api("POST", "/api/directives", { cookie: admin, body: v.raw }));
      expect(jh.calls).toEqual([]); // no POST and no GET (no session lookup) either
      expect(pd).toEqual([]);
      expect(sql.filter((s) => RESOLUTION_OR_WRITE.test(s))).toEqual([]);
      expect(sql.some((s) => /^\s*(INSERT|UPDATE|DELETE)/i.test(s) && !/sdr_sessions/i.test(s))).toBe(false);
      expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
    });
  }

  it("DIR-U-017: all variants back to back -> stub.posts === [] and both directive tables still empty", async () => {
    const jh = stubJethatch(false);
    for (const v of VARIANTS) {
      await expectRefused(await h.api("POST", "/api/directives", { cookie: admin, body: v.raw }));
    }
    expect(jh.posts).toEqual([]);
    expect(jh.calls).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-017: a fully valid body with selected targets but confirmed absent still sends nothing", async () => {
    const jh = stubJethatch(false);
    const sql = recordSql(h);
    for (const targets of [["westi", "plqi"], ["bry"], "all"]) {
      await expectRefused(await h.api("POST", "/api/directives", {
        cookie: admin, body: JSON.stringify({ body: BODY, targets }),
      }));
    }
    expect(jh.calls).toEqual([]);
    expect(sql.filter((s) => RESOLUTION_OR_WRITE.test(s))).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-017: the confirmation gate runs before body checks (spec table order) -- unconfirmed bad bodies are confirmation_required too", async () => {
    const jh = stubJethatch(false);
    for (const body of [
      { body: "", targets: "all", confirmed: false },
      { body: "a".repeat(5000), targets: "all" },
      { body: "bell\u0007", targets: "all", confirmed: "true" },
      { body: BODY, targets: ["nope!"], confirmed: 1 },
    ]) {
      await expectRefused(await h.api("POST", "/api/directives", { cookie: admin, body: JSON.stringify(body) }));
    }
    expect(jh.calls).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-017 control: the SAME body with confirmed:true (boolean) sends -- 6 posts, rows written, resolution ran", async () => {
    const jh = stubJethatch(true);
    const sql = recordSql(h);
    const res = await h.api("POST", "/api/directives", {
      cookie: admin, body: JSON.stringify({ body: BODY, targets: "all", confirmed: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true, delivered: 6, failed: 0, skipped: 0 });
    expect(jh.posts).toHaveLength(6);
    expect(jh.posts.every((p) => /^\/api\/v1\/chat\/sessions\/sess-[0-9a-f]{8}\/messages$/.test(p.path))).toBe(true);
    expect(jh.posts.every((p) => (p.body ?? "").includes("Always answer a reply within the cycle."))).toBe(true);
    // The SQL log is live: the confirmed send DID resolve targets and write.
    expect(sql.some((s) => /sdr_agent_fleet_cache/.test(s))).toBe(true);
    expect(sql.some((s) => /sdr_lanes/.test(s))).toBe(true);
    expect(sql.some((s) => /INSERT INTO sdr_directives/.test(s))).toBe(true);
    expect(await directiveRows()).toEqual({ directives: 1, deliveries: 6 });
    expect(pd).toEqual([]);
  }, 20_000);

  it("DIR-U-017 control: confirmed:true with selected targets posts to exactly those two sessions", async () => {
    const jh = stubJethatch(true);
    const res = await h.api("POST", "/api/directives", {
      cookie: admin, body: JSON.stringify({ body: BODY, targets: ["westi", "plqi"], confirmed: true }),
    });
    expect(res.status).toBe(200);
    expect(jh.posts.map((p) => p.path).sort()).toEqual([
      `/api/v1/chat/sessions/sess-${FLEET[3].id.slice(0, 8)}/messages`,
      `/api/v1/chat/sessions/sess-${FLEET[0].id.slice(0, 8)}/messages`,
    ].sort());
    expect(await directiveRows()).toEqual({ directives: 1, deliveries: 2 });
  }, 20_000);
});
