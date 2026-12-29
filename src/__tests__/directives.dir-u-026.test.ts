// DIR-U-026 (QA, TASK-005-177; landed for F63 by TASK-004-024) -- agents that
// are not running, renamed upstream, missing from the fleet, or have no active
// lane are SURFACED with a specific blocked reason and are never silently
// targeted by POST /api/directives.
//
// The snapshot is built the way production builds it: admin GET /api/agents
// against an in-suite JetHatch stub (by origin, records EVERY call, answers
// POSTs 201 so a send to the wrong session is observable). The stale variants
// age that real cache row (and the samples GET /api/agents wrote) by 30 min
// and then run the real cron sampler, so run samples are keyed by agent UUID
// exactly as in production. Keys are FAKE.
//
// Pinned elsewhere, not re-filed: F58 (stale path re-checks only the cached
// session, never the sampled one) and F59 (no-cache fallback looks samples up
// by lane name while every writer keys them by UUID).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { runFleetSampling } from "../agents";

const JETHATCH_KEY = "qa-fake-jethatch-key";
const MINUTE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();

const ID = {
  westi: "86a54382-d617-4d83-ae0e-4a2f699c9a05",
  saleout: "585b8b01-8928-4e0a-a6c6-a690a7423960",
  salein: "cbd5678a-c31d-4c96-acef-990d55ff8524",
  plqi: "035c07cb-45c9-43ce-a3e9-ded65aad7970",
  inlu: "352571db-fd0d-4748-a18f-b9a931315088",
  bry: "789083de-4629-4b92-a5e5-c711a34947a7",
  zed: "e0c63fa2-5a9b-416f-a1ae-cdd346972b91", // an SDR-looking agent with no lane
} as const;
type Key = keyof typeof ID;

interface AgentSpec { key: Key; name: string; status: string }
type World = AgentSpec[];

const SESSION = (k: Key) => `session-${k}-orch`;

/** All six lanes, all running, original names. */
const healthy = (): World => [
  { key: "westi", name: "Westi", status: "running" },
  { key: "saleout", name: "Saleout", status: "running" },
  { key: "salein", name: "Salein", status: "running" },
  { key: "plqi", name: "plqi", status: "running" },
  { key: "inlu", name: "Inlu", status: "running" },
  { key: "bry", name: "Bry", status: "running" },
];

/** Bry stopped, Westi renamed "Westi v2", Inlu gone from the fleet, and a
 *  stray running agent "Zed" whose name is no active lane. */
const adverse = (): World => [
  { key: "westi", name: "Westi v2", status: "running" },
  { key: "saleout", name: "Saleout", status: "running" },
  { key: "salein", name: "Salein", status: "running" },
  { key: "plqi", name: "plqi", status: "running" },
  { key: "bry", name: "Bry", status: "stopped" },
  { key: "zed", name: "Zed", status: "running" },
];

function agentRow(a: AgentSpec) {
  return {
    id: ID[a.key], organization_id: "org-1", name: a.name, status: a.status, cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: minutesAgo(117 * 24 * 60),
    created_at: minutesAgo(117 * 24 * 60), updated_at: minutesAgo(1),
  };
}

/** Every agent has exactly one real orchestrator session (skill id set), so the
 *  ONLY thing that can block it is the check under test. */
function orchSession(k: Key) {
  return {
    id: SESSION(k), agent_id: ID[k], user_id: "user-1", title: `${k} SDR orchestrator`,
    token_used: 20_000, token_max: 200_000, tool_call_count: 42,
    active_orchestrator_skill_id: "skill-sdr", created_at: minutesAgo(600), updated_at: minutesAgo(2),
  };
}

interface JhCall { method: string; path: string; body?: string }

function stubJethatch(world: { current: World }) {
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
    const w = world.current;
    if (url.pathname.endsWith("/agents")) return page(w.map(agentRow));
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 12, cpu_cores_used: 0.5, memory_percent: 31 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/chat\/sessions\/[^/]+\/messages$/.test(url.pathname)) return page([]);
    const agentId = url.searchParams.get("agent_id");
    const a = w.find((x) => ID[x.key] === agentId);
    return page(a ? [orchSession(a.key)] : []);
  });
  return { calls, posts };
}

const postedSessionIds = (posts: JhCall[]) =>
  posts.map((p) => /\/chat\/sessions\/([^/]+)\/messages$/.exec(p.path)?.[1] ?? "?");

interface Target {
  lane: string; agent: { id: string | null; name: string | null; status: string | null };
  session: { id: string } | null; available: boolean; blocked: string | null;
}
interface ListBody { ok: boolean; snapshot: { stale: boolean; age_minutes: number | null }; targets: Target[] }
interface Delivery {
  agent_id: string; agent_name: string; lane: string; session_id: string | null;
  ok: number; skipped: number; error: string | null;
}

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

/** Push the real cache row AND the samples GET /api/agents wrote 30 min into
 *  the past, so the snapshot is stale (> SNAPSHOT_STALE_MINUTES) and the cron
 *  sampler is not "too_soon". */
async function ageEverything(minutes = 30): Promise<void> {
  const at = minutesAgo(minutes);
  await h.env.DB.prepare("UPDATE sdr_agent_fleet_cache SET observed_at = ?, checked_at = ?").bind(at, at).run();
  await h.env.DB.prepare("UPDATE sdr_agent_run_samples SET sampled_at = ?").bind(at).run();
}

async function cronSample(expected: number): Promise<void> {
  const r = await runFleetSampling(h.env, new Date());
  expect(r).toMatchObject({ sampled: expected, skipped: null });
}

async function list(): Promise<ListBody> {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  expect(res.status).toBe(200);
  return (await res.json()) as ListBody;
}

const byLane = (b: ListBody, lane: string) => {
  const t = b.targets.find((x) => x.lane === lane);
  expect(t, `target for lane ${lane}`).toBeDefined();
  return t!;
};

async function deliveries(): Promise<Delivery[]> {
  const r = await h.env.DB.prepare(
    "SELECT agent_id, agent_name, lane, session_id, ok, skipped, error FROM sdr_directive_deliveries ORDER BY lane",
  ).all<Delivery>();
  return r.results ?? [];
}

const SEND_ALL = { body: "DIR-U-026 QA directive", targets: "all", confirmed: true };
const NEVER = [SESSION("bry"), SESSION("westi"), SESSION("inlu"), SESSION("zed")];
const BLOCKED = { bry: "agent_not_running", westi: "agent_not_in_snapshot", inlu: "agent_not_in_snapshot" } as const;

/** The four contract checks, shared by the FRESH and STALE (same-world) runs. */
function contract(setup: (world: { current: World }) => Promise<{ stale: boolean }>, tag: string) {
  it(`DIR-U-026 [${tag}] GET: Bry agent_not_running, renamed Westi and missing Inlu agent_not_in_snapshot, Zed never listed`, async () => {
    const world = { current: adverse() };
    const jh = stubJethatch(world);
    const { stale } = await setup(world);
    const before = jh.calls.length;
    const body = await list();
    expect(body.snapshot.stale).toBe(stale);
    expect(body.targets.map((t) => t.lane).sort()).toEqual(["bry", "inlu", "plqi", "salein", "saleout", "westi"]);
    for (const [lane, reason] of Object.entries(BLOCKED)) {
      expect({ available: byLane(body, lane).available, blocked: byLane(body, lane).blocked }, lane)
        .toEqual({ available: false, blocked: reason });
    }
    expect(byLane(body, "bry").agent).toMatchObject({ id: ID.bry, name: "Bry", status: "stopped" });
    for (const lane of ["saleout", "salein", "plqi"]) expect(byLane(body, lane).available, lane).toBe(true);
    // The stray agent and the renamed agent's real id are not any lane's target.
    const ids = body.targets.map((t) => t.agent.id);
    expect(ids).not.toContain(ID.zed);
    expect(ids).not.toContain(ID.westi);
    expect(JSON.stringify(body.targets)).not.toContain("Zed");
    expect(JSON.stringify(body.targets)).not.toContain("Westi v2");
    expect(jh.calls.length, "GET /api/directives made an upstream call").toBe(before);
  }, 20_000);

  it(`DIR-U-026 [${tag}] POST all: posts only to saleout/salein/plqi; never to Bry, Westi v2, Inlu or Zed`, async () => {
    const world = { current: adverse() };
    const jh = stubJethatch(world);
    await setup(world);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true, delivered: 3, failed: 0, skipped: 3 });
    const sent = postedSessionIds(jh.posts);
    expect([...sent].sort()).toEqual([SESSION("plqi"), SESSION("salein"), SESSION("saleout")]);
    for (const s of NEVER) expect(sent, "posted session ids").not.toContain(s);
  }, 20_000);

  it(`DIR-U-026 [${tag}] ledger: one skip row per blocked lane with its reason; no row for Zed`, async () => {
    const world = { current: adverse() };
    stubJethatch(world);
    await setup(world);
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    const rows = await deliveries();
    expect(rows).toHaveLength(6);
    for (const [lane, reason] of Object.entries(BLOCKED)) {
      expect(rows.find((r) => r.lane === lane), lane).toMatchObject({ ok: 0, skipped: 1, error: reason });
    }
    expect(rows.find((r) => r.lane === "bry")).toMatchObject({ agent_id: ID.bry });
    for (const lane of ["saleout", "salein", "plqi"]) {
      expect(rows.find((r) => r.lane === lane), lane).toMatchObject({ ok: 1, skipped: 0, error: null, session_id: SESSION(lane as Key) });
    }
    expect(rows.map((r) => r.agent_id)).not.toContain(ID.zed);
    const d = await h.env.DB.prepare("SELECT delivered, failed, skipped FROM sdr_directives").first();
    expect(d).toEqual({ delivered: 3, failed: 0, skipped: 3 });
  }, 20_000);

  it(`DIR-U-026 [${tag}] POST targeting only the blocked lanes (+ the stray name) -> 409 with reasons, zero posts, nothing written`, async () => {
    const world = { current: adverse() };
    const jh = stubJethatch(world);
    await setup(world);
    // Fix round 4 (F48, spec 4.5): a name that is no active lane ("zed") is a
    // bad request -- 400 targets_invalid before any write -- not a 409.
    const stray = await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["zed"] } });
    expect(stray.status).toBe(400);
    expect(await stray.json()).toMatchObject({ ok: false, error: "targets_invalid" });
    for (const targets of [["bry", "westi", "inlu"], ["bry"]]) {
      const res = await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets } });
      expect(res.status, JSON.stringify(targets)).toBe(409);
      const body = (await res.json()) as { error: string; targets: Target[] };
      expect(body.error).toBe("no_targets_available");
      for (const [lane, reason] of Object.entries(BLOCKED)) {
        expect(body.targets.find((t) => t.lane === lane)?.blocked, lane).toBe(reason);
      }
    }
    expect(jh.posts).toEqual([]);
    expect(await deliveries()).toEqual([]);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
    expect(n?.n).toBe(0);
  }, 20_000);
}

describe("DIR-U-026 FRESH snapshot (admin GET /api/agents just ran)", () => {
  contract(async () => { await refreshFleet(); return { stale: false }; }, "fresh");

  it("DIR-U-026 [fresh] AC + spec §4.4: renamed Westi / missing Inlu carry agent_id null (and no invented status)", async () => {
    stubJethatch({ current: adverse() });
    await refreshFleet();
    const body = await list();
    expect({
      westi: { id: byLane(body, "westi").agent.id, status: byLane(body, "westi").agent.status, session: byLane(body, "westi").session },
      inlu: { id: byLane(body, "inlu").agent.id, status: byLane(body, "inlu").agent.status, session: byLane(body, "inlu").session },
    }).toEqual({
      westi: { id: null, status: null, session: null },
      inlu: { id: null, status: null, session: null },
    });
  });

  it("DIR-U-026 [fresh] an agent whose lane is inactive is not a target and is never posted to", async () => {
    const jh = stubJethatch({ current: healthy() });
    await h.env.DB.prepare("UPDATE sdr_lanes SET active = 0 WHERE key = 'plqi'").run();
    await refreshFleet();
    const body = await list();
    expect(body.targets.map((t) => t.lane)).not.toContain("plqi");
    expect(body.targets.map((t) => t.agent.id)).not.toContain(ID.plqi);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    expect(postedSessionIds(jh.posts)).not.toContain(SESSION("plqi"));
    expect(jh.posts).toHaveLength(5);
    expect((await deliveries()).map((r) => r.agent_id)).not.toContain(ID.plqi);
    // Fix round 4 (F48): an inactive lane named explicitly is 400 targets_invalid.
    const only = await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["plqi"] } });
    expect(only.status).toBe(400);
    expect(jh.posts).toHaveLength(5);
  }, 20_000);

  it("DIR-U-026 [F63] both sample writers persist the agent's upstream status (0017)", async () => {
    const world = { current: adverse() };
    stubJethatch(world);
    const statusOf = async () => Object.fromEntries(((await h.env.DB.prepare(
      "SELECT agent_id, agent_status FROM sdr_agent_run_samples ORDER BY sampled_at DESC",
    ).all<{ agent_id: string; agent_status: string | null }>()).results ?? []).reverse().map((r) => [r.agent_id, r.agent_status]));
    await refreshFleet(); // GET /api/agents writer
    expect(await statusOf()).toMatchObject({ [ID.bry]: "stopped", [ID.saleout]: "running" });
    await ageEverything();
    world.current = healthy();
    await cronSample(6); // cron writer: the newest row per agent now says running
    expect(await statusOf()).toMatchObject({ [ID.bry]: "running", [ID.inlu]: "running" });
  }, 20_000);

  it("DIR-U-026 [fresh] control: the same fleet healthy -> all six available, six posts", async () => {
    const jh = stubJethatch({ current: healthy() });
    await refreshFleet();
    const body = await list();
    expect(body.targets.filter((t) => t.available)).toHaveLength(6);
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(jh.posts).toHaveLength(6);
  }, 20_000);
});

describe("DIR-U-026 STALE snapshot of the SAME world (real cache aged 30 min + real cron samples keyed by UUID)", () => {
  contract(async () => {
    await refreshFleet();
    await ageEverything();
    await cronSample(6); // Westi v2, Saleout, Salein, plqi, Bry, Zed
    return { stale: true };
  }, "stale");
});

describe("DIR-U-026 STALE snapshot taken BEFORE the change (healthy at T-30; Bry stopped, Westi renamed, Inlu removed since; cron sampled the new world)", () => {
  async function staleBeforeChange(world: { current: World }) {
    world.current = healthy();
    await refreshFleet();
    await ageEverything();
    world.current = adverse();
    await cronSample(6);
  }

  it("DIR-U-026 [stale-before-change] GET: Bry is NOT offered as available (cron saw it stopped)", async () => {
    const world = { current: healthy() };
    stubJethatch(world);
    await staleBeforeChange(world);
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    expect({ available: byLane(body, "bry").available, blocked: byLane(body, "bry").blocked })
      .toEqual({ available: false, blocked: "agent_not_running" });
  }, 20_000);

  it("DIR-U-026 [stale-before-change] GET: lane westi is NOT offered as available (agent renamed 'Westi v2')", async () => {
    const world = { current: healthy() };
    stubJethatch(world);
    await staleBeforeChange(world);
    const body = await list();
    expect({ available: byLane(body, "westi").available, blocked: byLane(body, "westi").blocked })
      .toEqual({ available: false, blocked: "agent_not_in_snapshot" });
  }, 20_000);

  it("DIR-U-026 [stale-before-change] GET: removed Inlu is blocked agent_not_in_snapshot (its only sample is 30 min old)", async () => {
    const world = { current: healthy() };
    stubJethatch(world);
    await staleBeforeChange(world);
    const body = await list();
    expect({ available: byLane(body, "inlu").available, blocked: byLane(body, "inlu").blocked })
      .toEqual({ available: false, blocked: "agent_not_in_snapshot" });
    expect(body.targets.map((t) => t.agent.id)).not.toContain(ID.zed);
  }, 20_000);

  it("DIR-U-026 [stale-before-change] POST all never reaches the stopped Bry or the renamed Westi v2", async () => {
    const world = { current: healthy() };
    const jh = stubJethatch(world);
    await staleBeforeChange(world);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    const sent = postedSessionIds(jh.posts);
    expect({ bry: sent.includes(SESSION("bry")), westi: sent.includes(SESSION("westi")) })
      .toEqual({ bry: false, westi: false });
    expect(sent).not.toContain(SESSION("inlu"));
    expect(sent).not.toContain(SESSION("zed"));
  }, 20_000);
});

// Fix round 4 (F59) made named, UUID-keyed cron samples usable with no cache,
// so "nothing is targeted" no longer holds. What still must hold with no cache
// (F63): the sampled STATUS blocks the stopped Bry, the renamed Westi and the
// removed Inlu are agent_not_in_snapshot with a null agent, Zed is never listed.
describe("DIR-U-026 NO cache at all, only real UUID-keyed cron samples (F59 reference)", () => {
  it("DIR-U-026 [no-cache] only running, still-named lane agents are targeted; zero posts to the rest", async () => {
    const jh = stubJethatch({ current: adverse() });
    await cronSample(6);
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    for (const [lane, reason] of Object.entries(BLOCKED)) {
      expect({ lane, blocked: byLane(body, lane).blocked }).toEqual({ lane, blocked: reason });
    }
    expect(byLane(body, "bry").agent).toEqual({ id: ID.bry, name: "Bry", status: "stopped" });
    for (const lane of ["westi", "inlu"]) {
      expect(byLane(body, lane).agent, lane).toEqual({ id: null, name: null, status: null });
    }
    for (const lane of ["saleout", "salein", "plqi"]) expect(byLane(body, lane).available, lane).toBe(true);
    expect(JSON.stringify(body.targets)).not.toContain("Zed");
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    expect([...postedSessionIds(jh.posts)].sort()).toEqual([SESSION("plqi"), SESSION("salein"), SESSION("saleout")]);
  }, 20_000);
});
