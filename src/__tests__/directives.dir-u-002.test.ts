// DIR-U-002 -- With no JetHatch key the route fails closed and the page says
// so.  QA suite for TASK-005-165 (independent of the shipped directives.test.ts
// and sdrops.ui.test.ts).
// Landed in fix round 4: the OBSERVED whitespace-key pin is
// now the F47 regression case, and the SPA half (public/directives.js) was
// dropped -- public/** suites belong to the client half of the round.
// Matrix: EC-003 (JETHATCH_API_KEY unset -> 503 / blocked unconfigured; set key)
//         ST-009 (unconfigured -> blocked).
//
// -- WHAT IS PINNED ------------------------------------------------------
// Server (src/directives.ts as shipped)
//   POST /api/directives, admin, key unset/""  -> 503 {ok:false,error:"jethatch_unconfigured"}
//     before the body is even parsed: zero requests to the JetHatch origin,
//     every D1 table byte-identical.
//   GET  /api/directives, admin, key unset/""  -> 200, snapshot.configured:false,
//     six targets (lane order), each blocked:"unconfigured", available:false,
//     cooldown_minutes:null; zero JetHatch requests; D1 byte-identical.
//   Control: the same harness with a FAKE key -> GET configured:true, every
//     target available; POST 200 delivered 6, six POSTs reach the stub, one
//     sdr_directives row.  This is what proves the stub and the fingerprint
//     WOULD have seen a leak.
// Client (public/directives.js + app.js, run in node:vm, fed the Worker's
// REAL responses -- /api/directives is routed into the Miniflare harness)
//   the notice "JetHatch key not configured. Every target is blocked; nothing
//   can be sent until the Worker has its key." verbatim; every target row says
//   "JetHatch key not configured" and its checkbox is disabled; the All box is
//   disabled; "Review and send..." stays disabled with a draft typed; a forced
//   click opens no dialog and posts nothing; a POST that races the key
//   removal renders "JetHatch key not configured on the Worker. Nothing was
//   sent."; recovery = set the key, press Refresh, send.
//
// THE REAL JETHATCH API IS NEVER CALLED.  globalThis.fetch is replaced for
// *.jethatch.example only; every call is recorded; the only write it answers is
// POST /chat/sessions/:id/messages (the control case).  Keys are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { runFleetSampling } from "../agents";
import { isConfigured } from "../jethatch";

const FAKE_KEY = "qa-fake-jethatch-key-005-165";
const MINUTE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();

const FLEET = [
  { id: "a1b2c3d4-0000-4000-8000-000000000001", name: "Westi", lane: "westi" },
  { id: "a1b2c3d4-0000-4000-8000-000000000002", name: "Saleout", lane: "saleout" },
  { id: "a1b2c3d4-0000-4000-8000-000000000003", name: "Salein", lane: "salein" },
  { id: "a1b2c3d4-0000-4000-8000-000000000004", name: "plqi", lane: "plqi" },
  { id: "a1b2c3d4-0000-4000-8000-000000000005", name: "Inlu", lane: "inlu" },
  { id: "a1b2c3d4-0000-4000-8000-000000000006", name: "Bry", lane: "bry" },
];
const LANES = FLEET.map((f) => f.lane);
const sessionIdOf = (id: string) => "sess-" + id.slice(-4);

const page = (data: unknown[]) =>
  new Response(JSON.stringify({ data, next_cursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });

interface JhCall { method: string; path: string; auth: string | null }

/** By-origin JetHatch stub. Records EVERY call to *.jethatch.example. */
function stubJethatch() {
  const calls: JhCall[] = [];
  const posts: { session: string; body: unknown }[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ method, path: url.pathname, auth: headers.get("Authorization") });
    const msg = url.pathname.match(/\/chat\/sessions\/([^/]+)\/messages$/);
    if (method === "POST" && msg) {
      posts.push({ session: decodeURIComponent(msg[1]), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "msg-" + posts.length }), { status: 201, headers: { "Content-Type": "application/json" } });
    }
    if (method !== "GET") throw new Error(`unexpected ${method} to JetHatch: ${url.pathname}`);
    if (url.pathname.endsWith("/agents")) {
      return page(FLEET.map((f) => ({
        id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: minutesAgo(9000), created_at: minutesAgo(9000), updated_at: minutesAgo(2),
      })));
    }
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 10, cpu_cores_used: 0.4, memory_percent: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (msg) return page([]);
    const f = FLEET.find((x) => x.id === url.searchParams.get("agent_id"));
    return page(f ? [{
      id: sessionIdOf(f.id), agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
      token_used: 1000, token_max: 200000, tool_call_count: 3, active_orchestrator_skill_id: "skill-sdr",
      created_at: minutesAgo(600), updated_at: minutesAgo(2),
    }] : []);
  });
  return { calls, posts };
}

/** Every user table, every row, in a stable order. Byte-equal = nothing written. */
async function d1Fingerprint(h: AuthHarness): Promise<string> {
  const tables = await h.env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  const out: Record<string, unknown> = {};
  for (const { name } of tables.results ?? []) {
    out[name] = (await h.env.DB.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()).results;
  }
  return JSON.stringify(out);
}
const count = async (h: AuthHarness, table: string) =>
  (await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

const VALID = { body: "Lead with the calendar link in every reply.", targets: "all", confirmed: true };

/** The four ways a key can be "not there". undefined = the property is absent. */
const UNSET_KEYS: [string, string | undefined][] = [
  ["unset (property absent)", undefined],
  ["empty string", ""],
  ["whitespace only", "   "],
  ["whitespace + newline (a pasted secret)", " \n\t"],
].filter(([, k]) => !(process.env.QA_SKIP_WS && typeof k === "string" && k.length > 0)) as [string, string | undefined][];
function setKey(h: AuthHarness, key: string | undefined) {
  if (key === undefined) delete (h.env as { JETHATCH_API_KEY?: string }).JETHATCH_API_KEY;
  else h.env.JETHATCH_API_KEY = key;
}

let h: AuthHarness;
let admin: string;
let member: string;
let stub: ReturnType<typeof stubJethatch>;

/** Admin + member sessions, and a FRESH fleet snapshot taken with the fake key
 *  (so "blocked" can only come from the key, not from a missing snapshot). */
async function setup() {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "qa-member@acme.test", role: "member", client_id: 583 }));
  stub = stubJethatch();
  h.env.JETHATCH_API_KEY = FAKE_KEY;
  expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);
  stub.calls.length = 0;
}

interface Target { lane: string; available: boolean; blocked: string | null; cooldown_minutes: number | null; session: { id: string } | null }
interface ListBody { ok: boolean; snapshot: { configured: boolean; stale: boolean }; targets: Target[]; limits: Record<string, number>; history: unknown[] }

// ── SERVER HALF ──────────────────────────────────────────────────────────

describe("DIR-U-002 server: the route fails closed without a key", () => {
  beforeEach(setup);
  afterEach(async () => { await h.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  for (const [label, key] of UNSET_KEYS) {
    it(`DIR-U-002: key ${label} -> POST 503 jethatch_unconfigured, zero JetHatch requests, D1 untouched`, async () => {
      setKey(h, key);
      const before = await d1Fingerprint(h);
      const bodies: unknown[] = [VALID, { ...VALID, targets: ["westi"] }];
      for (const body of bodies) {
        const res = await h.api("POST", "/api/directives", { cookie: admin, body });
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ ok: false, error: "jethatch_unconfigured" });
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
      expect(stub.calls).toEqual([]);
      expect(stub.posts).toEqual([]);
      expect(await count(h, "sdr_directives")).toBe(0);
      expect(await count(h, "sdr_directive_deliveries")).toBe(0);
      expect(await d1Fingerprint(h)).toBe(before);
    });

    it(`DIR-U-002: key ${label} -> GET 200 configured:false, all six targets blocked 'unconfigured', nothing fetched or written`, async () => {
      setKey(h, key);
      const before = await d1Fingerprint(h);
      const res = await h.api("GET", "/api/directives", { cookie: admin });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ListBody;
      expect(body.ok).toBe(true);
      expect(body.snapshot.configured).toBe(false);
      expect(body.snapshot.stale).toBe(false); // the snapshot is fresh: the block is the key's alone
      expect(body.targets.map((t) => t.lane)).toEqual(LANES);
      for (const t of body.targets) {
        expect(t.blocked, t.lane).toBe("unconfigured");
        expect(t.available, t.lane).toBe(false);
        expect(t.cooldown_minutes, t.lane).toBeNull();
      }
      expect(JSON.stringify(body)).not.toContain(FAKE_KEY);
      expect(stub.calls).toEqual([]);
      expect(await d1Fingerprint(h)).toBe(before);
    });
  }

  it("DIR-U-002: the key gate precedes body parsing -- non-JSON and unconfirmed bodies also get 503, nothing written", async () => {
    setKey(h, undefined);
    const before = await d1Fingerprint(h);
    for (const body of ["not json", { body: "x", targets: "all" }, { body: "", targets: "all", confirmed: true }]) {
      const res = await h.api("POST", "/api/directives", { cookie: admin, body });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: "jethatch_unconfigured" });
    }
    expect(stub.calls).toEqual([]);
    expect(await d1Fingerprint(h)).toBe(before);
  });

  it("DIR-U-002: the admin gate still comes first -- member 403, anonymous 401, with the key unset", async () => {
    setKey(h, undefined);
    for (const method of ["GET", "POST"]) {
      const res = await h.api(method, "/api/directives", { cookie: member, body: method === "POST" ? VALID : undefined });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(method === "GET" ? { ok: false, error: "admin_required" } : { ok: false, error: "forbidden_page", page: "directives", need: "edit" });
      expect((await h.api(method, "/api/directives", { body: method === "POST" ? VALID : undefined })).status).toBe(401);
    }
    expect(stub.calls).toEqual([]);
  });

  it("F47: a whitespace-only key is unset for every caller -- directives 503 + configured:false, /api/agents configured:false, cron sampler skipped; zero JetHatch calls", async () => {
    expect([isConfigured(undefined), isConfigured(""), isConfigured("   "), isConfigured(" \n\t"), isConfigured(FAKE_KEY)]).toEqual([false, false, false, false, true]);
    setKey(h, "   ");
    const before = stub.calls.length;
    const list = (await (await h.api("GET", "/api/directives", { cookie: admin })).json()) as ListBody;
    expect(list.snapshot.configured).toBe(false);
    expect(list.targets.every((t) => t.blocked === "unconfigured")).toBe(true);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: VALID });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "jethatch_unconfigured" });
    const agents = (await (await h.api("GET", "/api/agents?refresh=1", { cookie: admin })).json()) as { configured?: boolean };
    expect(agents.configured).toBe(false);
    expect(await runFleetSampling(h.env, new Date())).toEqual({ sampled: 0, skipped: "unconfigured" });
    expect(stub.calls.length).toBe(before);
    expect(await count(h, "sdr_directives")).toBe(0);
  }, 30_000);

  it("DIR-U-002 control + recovery: unset -> 503; set a FAKE key -> GET configured, POST delivers to all six", async () => {
    setKey(h, undefined);
    expect((await h.api("POST", "/api/directives", { cookie: admin, body: VALID })).status).toBe(503);
    expect(stub.posts).toEqual([]);

    setKey(h, FAKE_KEY);
    const list = (await (await h.api("GET", "/api/directives", { cookie: admin })).json()) as ListBody;
    expect(list.snapshot.configured).toBe(true);
    expect(list.targets.every((t) => t.available && t.blocked === null)).toBe(true);

    const res = await h.api("POST", "/api/directives", { cookie: admin, body: VALID });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true, delivered: 6, failed: 0, skipped: 0 });
    expect(stub.posts.map((p) => p.session)).toEqual(FLEET.map((f) => sessionIdOf(f.id)));
    expect(stub.calls.every((c) => c.auth === `Bearer ${FAKE_KEY}`)).toBe(true);
    expect(await count(h, "sdr_directives")).toBe(1);
    expect(await count(h, "sdr_directive_deliveries")).toBe(6);
  }, 30_000);
});

// ── CLIENT HALF ──────────────────────────────────────────────────────────
// All nine index.html scripts in one node:vm context (TASK-005-146 harness
// pattern).  fetch is URL-keyed: /api/me is a fixture; /api/directives and
// /api/agents are forwarded into the Miniflare Worker with the admin cookie,
// so the page renders the server's real bytes.  Everything else is a canned
// reply.  #dir-root / #dir-dialog record innerHTML and their listeners, so
// typing, Refresh, Review and Send go through dirBind()'s shipped handlers.
