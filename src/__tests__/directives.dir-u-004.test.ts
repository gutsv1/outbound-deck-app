// DIR-U-004 (QA) -- target resolution: active sdr_lanes ->
// fleet agents -> their orchestrator session, independent of directives.test.ts.
//
// AC: six agents named Westi/Saleout/Salein/Bry/Inlu/plqi -> six
// targets each with a session id; "Umotud Bikusa" excluded; null skill id + a
// title without "orchestrator" -> blocked no_orchestrator_session; title
// "Run SDR orchestrator" with null skill id -> available. Plus: lane order,
// inactive lanes excluded, unmapped fleet agents ignored, match rule pinned.
//
// Two seeding paths: (A) a GET-only by-origin JetHatch stub + GET /api/agents,
// so the REAL snapshot() / pickSession() choose the session; (B) recordFleet()
// with a hand-built snapshot. Keys are FAKE; any non-GET to JetHatch throws.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { resolveTargets } from "../directives";
import { recordFleet, pickSession, type FleetSnapshot } from "../agents";

const JETHATCH_KEY = "qa-fake-jethatch-key-174";
const MINUTE = 60_000;
const ago = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();
const LANE_ORDER = ["westi", "saleout", "salein", "plqi", "inlu", "bry"];
const WARREN_ID = "abf56e77-493b-43e4-ac4e-925b58ffc075";

type F = { id: string; name: string };
const A = {
  westi: { id: "11111111-aaaa-4aaa-8aaa-000000000001", name: "Westi" },
  saleout: { id: "22222222-bbbb-4bbb-8bbb-000000000002", name: "Saleout" },
  salein: { id: "33333333-cccc-4ccc-8ccc-000000000003", name: "Salein" },
  plqi: { id: "44444444-dddd-4ddd-8ddd-000000000004", name: "plqi" },
  inlu: { id: "55555555-eeee-4eee-8eee-000000000005", name: "Inlu" },
  bry: { id: "66666666-ffff-4fff-8fff-000000000006", name: "Bry" },
};
const WARREN: F = { id: WARREN_ID, name: "Umotud Bikusa" };
const STRAY: F = { id: "77777777-0000-4000-8000-000000000007", name: "Ops Helper" };

function agent(f: F, over: Record<string, unknown> = {}) {
  return {
    id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: ago(5000), created_at: ago(5000),
    updated_at: ago(1), ...over,
  };
}
function session(f: F, id: string, title: string | null, skill: string | null, updatedMin: number) {
  return {
    id, agent_id: f.id, user_id: "user-1", title, token_used: 10, token_max: 200_000,
    tool_call_count: 3, active_orchestrator_skill_id: skill, created_at: ago(900), updated_at: ago(updatedMin),
  };
}
const page = (data: unknown[]) =>
  new Response(JSON.stringify({ data, next_cursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });

type Upstream = { agent: Record<string, unknown>; sessions: Record<string, unknown>[] }[];

function stubJethatch(fleet: Upstream) {
  const calls: string[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (method !== "GET") throw new Error(`unexpected ${method} to JetHatch: ${url.pathname}`);
    if (url.pathname.endsWith("/agents")) return page(fleet.map((f) => f.agent));
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 1, cpu_cores_used: 0.1, memory_percent: 10 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/chat\/sessions\/[^/]+\/messages$/.test(url.pathname)) return page([]);
    const agentId = url.searchParams.get("agent_id");
    return page(fleet.find((f) => f.agent.id === agentId)?.sessions ?? []);
  });
  return { calls };
}

/** The AC fleet. Upstream order deliberately NOT lane order (and newest-first
 *  sessions, as src/jethatch.ts sorts them). */
function acFleet(): Upstream {
  return [
    { agent: agent(A.bry), sessions: [session(A.bry, "s-bry-orch", "Bry SDR orchestrator", "skill-sdr", 3)] },
    { agent: agent(WARREN, { status: "stopped" }), sessions: [session(WARREN, "s-warren", "Warren orchestrator", "skill-fin", 2)] },
    // Salein: ONLY a plain chat, null skill, title without "orchestrator".
    { agent: agent(A.salein), sessions: [session(A.salein, "s-salein-chat", "hello there", null, 2)] },
    { agent: agent(A.plqi), sessions: [
      // newer title-only orchestrator vs older skill-carrying one: skill wins.
      session(A.plqi, "s-plqi-titled", "plqi orchestrator notes", null, 1),
      session(A.plqi, "s-plqi-skill", "loop", "skill-sdr", 50),
    ] },
    { agent: agent(STRAY), sessions: [session(STRAY, "s-stray", "Run SDR orchestrator", "skill-x", 1)] },
    // Inlu: "Run SDR orchestrator" with NULL skill id -> qualifies by title.
    { agent: agent(A.inlu), sessions: [session(A.inlu, "s-inlu-run", "Run SDR orchestrator", null, 4)] },
    { agent: agent(A.westi), sessions: [session(A.westi, "s-westi-orch", "Westi orchestrator", "skill-sdr", 5)] },
    // Saleout: a NEWER plain chat and an OLDER orchestrator session.
    { agent: agent(A.saleout), sessions: [
      session(A.saleout, "s-saleout-chat", "quick question", null, 1),
      session(A.saleout, "s-saleout-orch", "Saleout SDR orchestrator", "skill-sdr", 30),
    ] },
  ];
}
// salein is offered only a plain chat: blocked, so it carries no session (F58,
// fix round 4; this pinned the plain-chat id before).
const EXPECTED_SESSION: Record<string, string | undefined> = {
  westi: "s-westi-orch", saleout: "s-saleout-orch", salein: undefined,
  plqi: "s-plqi-skill", inlu: "s-inlu-run", bry: "s-bry-orch",
};

function snapOf(entries: { f: F; status?: string; s: ReturnType<typeof session> | null }[]): FleetSnapshot {
  return {
    agents: entries.map((e) => ({
      agent: agent(e.f, e.status ? { status: e.status } : {}), session: e.s, session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}
const sixHealthy = () =>
  (Object.entries(A) as [string, F][]).map(([lane, f]) => ({ f, s: session(f, "s-" + lane, `${f.name} SDR orchestrator`, "skill-sdr", 2) }));

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

type T = {
  lane: string; label: string; agent: { id: string; name: string; status: string };
  session: { id: string; updated_at: string } | null; available: boolean; blocked: string | null;
  cooldown_minutes: number | null; last: unknown;
};
async function getDirectives(): Promise<{ status: number; body: { ok: boolean; snapshot: Record<string, unknown>; targets: T[] } & Record<string, unknown>; text: string }> {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}

describe("DIR-U-004 (QA): AC fleet via upstream stub -> /api/agents refresh -> GET /api/directives", () => {
  it("DIR-U-004: six lane agents -> six targets in sdr_lanes sort order, each with its pickSession() orchestrator session", async () => {
    const stub = stubJethatch(acFleet());
    expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);
    const callsAfterRefresh = stub.calls.length;

    const { status, body, text } = await getDirectives();
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.snapshot).toMatchObject({ stale: false, configured: true });
    expect(body.targets.map((t) => t.lane)).toEqual(LANE_ORDER);
    expect(body.targets.map((t) => t.label)).toEqual(["Westi", "Saleout", "Salein", "plqi", "Inlu", "Bry"]);
    for (const t of body.targets) {
      const f = A[t.lane as keyof typeof A];
      expect(t.agent).toEqual({ id: f.id, name: f.name, status: "running" });
      expect(t.session?.id).toBe(EXPECTED_SESSION[t.lane]);
    }
    // exactly one target per agent; six distinct sessions
    expect(new Set(body.targets.map((t) => t.agent.id)).size).toBe(6);
    expect(new Set(body.targets.map((t) => t.session?.id)).size).toBe(6);
    // Umotud Bikusa (excluded by id) and the unmapped "Ops Helper" are nowhere in the body
    for (const needle of [WARREN_ID, "Warren", "s-warren", STRAY.id, "Ops Helper", "s-stray"]) expect(text).not.toContain(needle);
    // GET /api/directives itself made no upstream call
    expect(stub.calls.length).toBe(callsAfterRefresh);
    expect(stub.calls.filter((c) => !c.startsWith("GET "))).toEqual([]);
  });

  it("DIR-U-004: session rules -- plain chat only -> no_orchestrator_session; 'Run SDR orchestrator' + null skill -> available; skill beats newer chat/title", async () => {
    stubJethatch(acFleet());
    expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);
    const { body } = await getDirectives();
    const by = Object.fromEntries(body.targets.map((t) => [t.lane, t]));
    expect(by.salein).toMatchObject({ available: false, blocked: "no_orchestrator_session", cooldown_minutes: null });
    expect(by.inlu).toMatchObject({ available: true, blocked: null });
    expect(by.inlu.session?.id).toBe("s-inlu-run");
    expect(by.saleout).toMatchObject({ available: true, blocked: null });
    expect(by.saleout.session?.id).toBe("s-saleout-orch");
    expect(by.plqi.session?.id).toBe("s-plqi-skill");
    for (const lane of ["westi", "saleout", "plqi", "inlu", "bry"]) expect(by[lane].available).toBe(true);
    // F58: the blocked lane reports no session, never the plain chat it was offered.
    expect(by.salein.session).toBeNull();
  });

  it("DIR-U-004: pickSession() pinned directly -- skill id > title 'orchestrator' > newest", () => {
    const f = A.westi;
    const chat = session(f, "c", "hi", null, 1);
    const titled = session(f, "t", "Run SDR ORCHESTRATOR", null, 2);
    const skill = session(f, "k", null, "skill", 3);
    expect(pickSession([chat, titled, skill] as never)?.id).toBe("k");
    expect(pickSession([chat, titled] as never)?.id).toBe("t");
    expect(pickSession([chat] as never)?.id).toBe("c");
    expect(pickSession([])).toBeNull();
  });

  it("DIR-U-004: target and response shape -- exact field names", async () => {
    stubJethatch(acFleet());
    expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);
    const { body } = await getDirectives();
    expect(Object.keys(body).sort()).toEqual(["history", "limits", "ok", "snapshot", "targets"]);
    expect(Object.keys(body.snapshot).sort()).toEqual(["age_minutes", "clock_skew", "configured", "last_error", "observed_at", "stale"]); // +clock_skew, last_error: 5b-4 (F128, F127)
    for (const t of body.targets) {
      expect(Object.keys(t).sort()).toEqual(["agent", "available", "blocked", "cooldown_minutes", "label", "lane", "last", "last_delivered", "session"]);
      expect(Object.keys(t.agent).sort()).toEqual(["id", "name", "status"]);
      if (t.session) expect(Object.keys(t.session).sort()).toEqual(["id", "updated_at"]);
      // spec 4.4's flat fields are NOT present (divergence recorded in notes)
      for (const k of ["agent_id", "agent_name", "agent_status", "session_id", "session_title", "session_updated_at"]) {
        expect(t).not.toHaveProperty(k);
      }
    }
  });
});

describe("DIR-U-004 (QA): lane set, order and match rule via recordFleet()", () => {
  it("DIR-U-004: an inactive lane is excluded even when its agent is in the fleet", async () => {
    await recordFleet(h.env, snapOf(sixHealthy()), new Date());
    await h.env.DB.prepare("UPDATE sdr_lanes SET active = 0 WHERE key IN ('salein', 'bry')").run();
    const r = await resolveTargets(h.env);
    expect(r.targets.map((t) => t.lane)).toEqual(["westi", "saleout", "plqi", "inlu"]);
    expect(r.targets.map((t) => t.agent.id)).not.toContain(A.salein.id);
    const { body } = await getDirectives();
    expect(body.targets.map((t) => t.lane)).toEqual(["westi", "saleout", "plqi", "inlu"]);
  });

  it("DIR-U-004: order follows sdr_lanes.sort_order, not fleet order, name order or key order", async () => {
    await recordFleet(h.env, snapOf(sixHealthy().reverse()), new Date());
    // reverse the sort order in D1
    for (const [i, key] of LANE_ORDER.entries()) {
      await h.env.DB.prepare("UPDATE sdr_lanes SET sort_order = ? WHERE key = ?").bind(100 - i, key).run();
    }
    const r = await resolveTargets(h.env);
    expect(r.targets.map((t) => t.lane)).toEqual([...LANE_ORDER].reverse());
  });

  it("DIR-U-004: match is lane KEY == agent NAME, case-insensitive, exact (no trim/prefix, not the label)", async () => {
    // relabel plqi so a label-based match would differ from a key-based one
    await h.env.DB.prepare("UPDATE sdr_lanes SET label = 'PLQ Lane' WHERE key = 'plqi'").run();
    const entries = [
      { f: { id: A.westi.id, name: "WESTI" }, s: session(A.westi, "s-w", "orchestrator", "k", 1) },
      { f: { id: A.saleout.id, name: "saleout" }, s: session(A.saleout, "s-so", "orchestrator", "k", 1) },
      { f: { id: A.salein.id, name: " Salein" }, s: session(A.salein, "s-si", "orchestrator", "k", 1) },
      { f: { id: A.plqi.id, name: "PLQ Lane" }, s: session(A.plqi, "s-p", "orchestrator", "k", 1) },
      { f: { id: A.inlu.id, name: "Inlu v2" }, s: session(A.inlu, "s-i", "orchestrator", "k", 1) },
      { f: { id: A.bry.id, name: "bry" }, s: session(A.bry, "s-b", "orchestrator", "k", 1) },
    ];
    await recordFleet(h.env, snapOf(entries), new Date());
    const r = await resolveTargets(h.env);
    const by = Object.fromEntries(r.targets.map((t) => [t.lane, t]));
    expect(r.targets.map((t) => t.lane)).toEqual(LANE_ORDER);
    expect(by.westi).toMatchObject({ agent: { id: A.westi.id, name: "WESTI" }, session: { id: "s-w" }, available: true });
    expect(by.saleout).toMatchObject({ agent: { id: A.saleout.id }, session: { id: "s-so" }, available: true });
    expect(by.bry).toMatchObject({ agent: { id: A.bry.id }, session: { id: "s-b" }, available: true });
    for (const lane of ["salein", "plqi", "inlu"]) {
      expect(by[lane]).toMatchObject({ available: false, blocked: "agent_not_in_snapshot", session: null });
      // F63 (fixed): spec's agent_id null -- no synthetic "lane:<key>" id marked running.
      expect(by[lane].agent).toEqual({ id: null, name: null, status: null });
    }
  });

  it("DIR-U-004: fleet agents with no lane are ignored; Umotud Bikusa is ignored even if named like a lane", async () => {
    const entries = [
      ...sixHealthy(),
      { f: STRAY, s: session(STRAY, "s-stray", "Run SDR orchestrator", "k", 1) },
      // Warren's excluded id carrying a lane name: selectFleet drops it, so Westi still wins
      { f: { id: WARREN_ID, name: "Westi" }, s: session(WARREN, "s-warren", "orchestrator", "k", 0) },
    ];
    // put the impostor first so a non-excluding resolver would pick it
    entries.unshift(entries.pop()!);
    await recordFleet(h.env, snapOf(entries), new Date());
    const r = await resolveTargets(h.env);
    expect(r.targets).toHaveLength(6);
    expect(r.targets.find((t) => t.lane === "westi")?.agent.id).toBe(A.westi.id);
    expect(r.targets.find((t) => t.lane === "westi")?.session?.id).toBe("s-westi");
    const text = JSON.stringify(r);
    for (const needle of [WARREN_ID, "s-warren", STRAY.id, "Ops Helper", "s-stray"]) expect(text).not.toContain(needle);
  });

  it("DIR-U-004: a newly activated lane with a matching agent joins at its sort_order position", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_lanes (key, label, brand, active, sort_order) VALUES ('ops', 'Ops', 'Ops', 1, 0)").run();
    await h.env.DB.prepare("INSERT INTO sdr_lanes (key, label, brand, active, sort_order) VALUES ('dead', 'Dead', 'Dead', 0, 3)").run();
    const OPS = { id: "88888888-0000-4000-8000-000000000008", name: "Ops" };
    const DEAD = { id: "99999999-0000-4000-8000-000000000009", name: "Dead" };
    await recordFleet(h.env, snapOf([...sixHealthy(),
      { f: OPS, s: session(OPS, "s-ops", "orchestrator", "k", 1) },
      { f: DEAD, s: session(DEAD, "s-dead", "orchestrator", "k", 1) }]), new Date());
    const r = await resolveTargets(h.env);
    expect(r.targets.map((t) => t.lane)).toEqual(["ops", ...LANE_ORDER]);
    expect(r.targets[0]).toMatchObject({ agent: { id: OPS.id }, session: { id: "s-ops" }, available: true });
    expect(JSON.stringify(r)).not.toContain(DEAD.id);
  });
});
