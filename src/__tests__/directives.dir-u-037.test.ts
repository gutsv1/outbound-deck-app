// DIR-U-037 (QA, TASK-005-179; landed for F64 by TASK-004-024) --
// two running agents whose names map to the same lane resolve to ONE target
// (the first in selectFleet() order), POST sends ONE message for that lane,
// and the duplicate is logged as
// `sdr_directive lane_ambiguous` (spec.md edge-case table, "Two agents share
// a lane name").
//
// Matching rule under test (src/directives.ts resolveTargets): an agent maps to
// a lane when agent.name.toLowerCase() === lane.key.toLowerCase(), iterating
// selectFleet() order (name localeCompare, stable sort => upstream order breaks
// exact-name ties); the first match is kept.
//
// The snapshot is built the way production builds it: admin GET /api/agents
// against an in-suite JetHatch stub (by origin, records EVERY call, answers
// POSTs 201). The stale variant ages that real cache row + samples 30 min and
// runs the real cron sampler, so samples are UUID-keyed as in production.
// F58/F59/F63 are referenced only. Keys are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { runFleetSampling, selectFleet } from "../agents";
import type { JhAgent } from "../jethatch";

const JETHATCH_KEY = "qa-fake-jethatch-key";
const MINUTE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();
const AMBIGUOUS = /sdr_directive[ _]lane_ambiguous/;

interface AgentSpec { id: string; name: string; session: string }

const ID = {
  westiA: "86a54382-d617-4d83-ae0e-4a2f699c9a05",
  westiB: "f8ca0624-b28f-4886-ab5b-505d9b7a0eef",
  saleout: "585b8b01-8928-4e0a-a6c6-a690a7423960",
  salein: "cbd5678a-c31d-4c96-acef-990d55ff8524",
  plqi: "035c07cb-45c9-43ce-a3e9-ded65aad7970",
  inlu: "352571db-fd0d-4748-a18f-b9a931315088",
  bry: "789083de-4629-4b92-a5e5-c711a34947a7",
} as const;

const A: AgentSpec = { id: ID.westiA, name: "Westi", session: "session-westiA-orch" };
const B: AgentSpec = { id: ID.westiB, name: "Westi", session: "session-westiB-orch" };
const others = (): AgentSpec[] => [
  { id: ID.saleout, name: "Saleout", session: "session-saleout-orch" },
  { id: ID.salein, name: "Salein", session: "session-salein-orch" },
  { id: ID.plqi, name: "plqi", session: "session-plqi-orch" },
  { id: ID.inlu, name: "Inlu", session: "session-inlu-orch" },
  { id: ID.bry, name: "Bry", session: "session-bry-orch" },
];
/** Upstream order: Westi A listed first, Westi B last. */
const dupWorld = (): AgentSpec[] => [A, ...others(), B];
const healthyWorld = (): AgentSpec[] => [A, ...others()];

function agentRow(a: AgentSpec) {
  return {
    id: a.id, organization_id: "org-1", name: a.name, status: "running", cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: minutesAgo(117 * 24 * 60),
    created_at: minutesAgo(117 * 24 * 60), updated_at: minutesAgo(1),
  };
}
function orchSession(a: AgentSpec) {
  return {
    id: a.session, agent_id: a.id, user_id: "user-1", title: `${a.name} SDR orchestrator`,
    token_used: 20_000, token_max: 200_000, tool_call_count: 42,
    active_orchestrator_skill_id: "skill-sdr", created_at: minutesAgo(600), updated_at: minutesAgo(2),
  };
}

interface JhCall { method: string; path: string; body?: string }

function stubJethatch(world: AgentSpec[]) {
  const calls: JhCall[] = [];
  const posts: JhCall[] = [];
  const previous = globalThis.fetch;
  const page = (data: unknown[]) => new Response(JSON.stringify({ data, next_cursor: null }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method !== "GET") {
      posts.push(call);
      return new Response(JSON.stringify({ id: "msg-" + posts.length }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname.endsWith("/agents")) return page(world.map(agentRow));
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 12, cpu_cores_used: 0.5, memory_percent: 31 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/chat\/sessions\/[^/]+\/messages$/.test(url.pathname)) return page([]);
    const a = world.find((x) => x.id === url.searchParams.get("agent_id"));
    return page(a ? [orchSession(a)] : []);
  });
  return { calls, posts };
}

const postedSessionIds = (posts: JhCall[]) =>
  posts.map((p) => /\/chat\/sessions\/([^/]+)\/messages$/.exec(p.path)?.[1] ?? "?");

/** Every console line (all levels) emitted while `fn` runs. */
async function captureConsole<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(`[${level}] ` + args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    }));
  try { return { value: await fn(), lines }; } finally { for (const s of spies) s.mockRestore(); }
}

interface Target {
  lane: string; agent: { id: string; name: string; status: string };
  session: { id: string } | null; available: boolean; blocked: string | null;
}
interface ListBody { ok: boolean; snapshot: { stale: boolean }; targets: Target[] }

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function refreshFleet(): Promise<void> {
  const res = await h.api("GET", "/api/agents", { cookie: admin });
  expect(res.status).toBe(200);
}
async function makeStale(world: AgentSpec[]): Promise<void> {
  await refreshFleet();
  const at = minutesAgo(30);
  await h.env.DB.prepare("UPDATE sdr_agent_fleet_cache SET observed_at = ?, checked_at = ?").bind(at, at).run();
  await h.env.DB.prepare("UPDATE sdr_agent_run_samples SET sampled_at = ?").bind(at).run();
  expect(await runFleetSampling(h.env, new Date())).toMatchObject({ sampled: world.length, skipped: null });
}
async function list(): Promise<ListBody> {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  expect(res.status).toBe(200);
  return (await res.json()) as ListBody;
}
const westiTargets = (b: ListBody) => b.targets.filter((t) => t.lane === "westi");
/** The agent the AC says must win: the first lane-matching agent in selectFleet() order. */
const firstInSelectFleet = (world: AgentSpec[]) =>
  selectFleet(world.map(agentRow) as unknown as JhAgent[]).find((a) => a.name.toLowerCase() === "westi")!.id;

const SEND = (targets: unknown) => ({ body: "DIR-U-037 QA directive", targets, confirmed: true });

for (const mode of ["fresh", "stale"] as const) {
  const setup = (world: AgentSpec[]) => (mode === "fresh" ? refreshFleet() : makeStale(world));

  describe(`DIR-U-037 [${mode}] duplicate 'Westi' agents`, () => {
    it(`DIR-U-037 [${mode}] GET: exactly ONE westi target, the first in selectFleet order (Westi A), no upstream call`, async () => {
      const world = dupWorld();
      const jh = stubJethatch(world);
      await setup(world);
      const before = jh.calls.length;
      const body = await list();
      expect(body.snapshot.stale).toBe(mode === "stale");
      expect(body.targets.map((t) => t.lane).sort()).toEqual(["bry", "inlu", "plqi", "salein", "saleout", "westi"]);
      const w = westiTargets(body);
      expect(w).toHaveLength(1);
      expect(firstInSelectFleet(world)).toBe(ID.westiA);
      expect(w[0]).toMatchObject({ agent: { id: ID.westiA, name: "Westi" }, session: { id: A.session }, available: true, blocked: null });
      expect(JSON.stringify(body.targets)).not.toContain(ID.westiB);
      expect(JSON.stringify(body.targets)).not.toContain(B.session);
      expect(jh.calls.length, "GET /api/directives made an upstream call").toBe(before);
    }, 20_000);

    it(`DIR-U-037 [${mode}] GET logs 'sdr_directive lane_ambiguous'`, async () => {
      const world = dupWorld();
      stubJethatch(world);
      await setup(world);
      const { value: body, lines } = await captureConsole(list);
      expect(westiTargets(body)).toHaveLength(1);
      expect(lines.filter((l) => AMBIGUOUS.test(l)), "console lines during GET:\n" + lines.join("\n")).not.toEqual([]);
    }, 20_000);

    it(`DIR-U-037 [${mode}] POST all: ONE message for westi (to Westi A), never to Westi B; one ledger row`, async () => {
      const world = dupWorld();
      const jh = stubJethatch(world);
      await setup(world);
      const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND("all") });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, recorded: true, delivered: 6, failed: 0, skipped: 0 });
      const sent = postedSessionIds(jh.posts);
      expect(sent).toHaveLength(6);
      expect(sent.filter((s) => s === A.session)).toHaveLength(1);
      expect(sent).not.toContain(B.session);
      const rows = (await h.env.DB.prepare(
        "SELECT agent_id, agent_name, lane, session_id, ok FROM sdr_directive_deliveries WHERE lane = 'westi'",
      ).all()).results;
      expect(rows).toEqual([{ agent_id: ID.westiA, agent_name: "Westi", lane: "westi", session_id: A.session, ok: 1 }]);
      const all = await h.env.DB.prepare("SELECT agent_id FROM sdr_directive_deliveries").all<{ agent_id: string }>();
      expect(all.results.map((r) => r.agent_id)).not.toContain(ID.westiB);
    }, 20_000);

    it(`DIR-U-037 [${mode}] POST ['westi']: exactly ONE upstream POST, to Westi A`, async () => {
      const world = dupWorld();
      const jh = stubJethatch(world);
      await setup(world);
      const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["westi"]) });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ delivered: 1, failed: 0, skipped: 0 });
      expect(postedSessionIds(jh.posts)).toEqual([A.session]);
    }, 20_000);

    it(`DIR-U-037 [${mode}] POST logs 'sdr_directive lane_ambiguous' (the send path resolves the same duplicate)`, async () => {
      const world = dupWorld();
      stubJethatch(world);
      await setup(world);
      const { lines } = await captureConsole(() => h.api("POST", "/api/directives", { cookie: admin, body: SEND(["westi"]) }));
      expect(lines.filter((l) => AMBIGUOUS.test(l)), "console lines during POST:\n" + lines.join("\n")).not.toEqual([]);
    }, 20_000);
  });
}

describe("DIR-U-037 pins: which agent wins", () => {
  it("DIR-U-037 [pin] exact same name: the upstream-first agent wins (stable sort); reversing upstream order flips the winner", async () => {
    const world = [B, ...others(), A];
    const jh = stubJethatch(world);
    await refreshFleet();
    const w = westiTargets(await list());
    expect(w).toHaveLength(1);
    expect(firstInSelectFleet(world)).toBe(ID.westiB);
    expect(w[0].agent.id).toBe(ID.westiB);
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["westi"]) });
    expect(postedSessionIds(jh.posts)).toEqual([B.session]);
  }, 20_000);

  it("DIR-U-037 [pin] match is case-insensitive: 'WESTI' and 'Westi' collide; selectFleet localeCompare order decides, not upstream order", async () => {
    const upper: AgentSpec = { id: ID.westiB, name: "WESTI", session: B.session };
    const world = [upper, ...others(), A]; // upstream lists WESTI first
    const jh = stubJethatch(world);
    await refreshFleet();
    const w = westiTargets(await list());
    expect(w).toHaveLength(1);
    const winner = firstInSelectFleet(world);
    expect(winner).toBe(ID.westiA); // localeCompare: "Westi" < "WESTI"
    expect(w[0].agent.id).toBe(winner);
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["westi"]) });
    expect(postedSessionIds(jh.posts)).toEqual([A.session]);
  }, 20_000);

  it("DIR-U-037 [control] no duplicate -> no lane_ambiguous line", async () => {
    stubJethatch(healthyWorld());
    await refreshFleet();
    const { lines } = await captureConsole(list);
    expect(lines.filter((l) => AMBIGUOUS.test(l))).toEqual([]);
  }, 20_000);
});
