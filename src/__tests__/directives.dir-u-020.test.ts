// DIR-U-020 (QA) -- the picker never targets a non-orchestrator
// session. The server-side guarantee behind E2E-DIR-011.
//
// The snapshot is built the way production builds it: admin GET /api/agents
// against a JetHatch stub that serves each agent's session LIST, so the real
// pickSession() chooses what lands in sdr_agent_fleet_cache, and the real
// isOrchestratorSession() re-check in resolveTargets() decides availability.
// The stale-snapshot cases drive the real cron sampler (runFleetSampling) so the
// run-sample fallback carries whatever pickSession() picked at sampling time.
//
// The JetHatch stub is by-origin and records EVERY call; POSTs are answered 201
// and recorded, so a POST to a plain-chat id is observable rather than a throw
// swallowed by the never-throws client. Keys are FAKE. Pinned elsewhere, not
// re-filed: F56 (skill-only rules in agents.ts) and TASK-005-172's title regex
// (/orchestrator/i, substring, no word boundary -- 'myorchestratorX' counts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, runFleetSampling, type FleetSnapshot } from "../agents";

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
} as const;
const NAME: Record<keyof typeof ID, string> = {
  westi: "Westi", saleout: "Saleout", salein: "Salein", plqi: "plqi", inlu: "Inlu", bry: "Bry",
};
type Lane = keyof typeof ID;

function agentRow(lane: Lane) {
  return {
    id: ID[lane], organization_id: "org-1", name: NAME[lane], status: "running", cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: minutesAgo(117 * 24 * 60),
    created_at: minutesAgo(117 * 24 * 60), updated_at: minutesAgo(1),
  };
}

function sess(lane: Lane, id: string, title: string | null, ageMin: number, skill: string | null = null) {
  return {
    id, agent_id: ID[lane], user_id: "user-1", title,
    token_used: 20_000, token_max: 200_000, tool_call_count: 42,
    active_orchestrator_skill_id: skill, created_at: minutesAgo(ageMin + 600), updated_at: minutesAgo(ageMin),
  };
}

/** Every plain-chat / look-alike session id the fleets below contain. None may
 *  ever be POSTed to, and none may be listed as a target's session. */
const PLAIN = [
  "session-saleout-chat",
  "session-inlu-chat", "session-inlu-chat-2",
  "session-plqi-orchestration", "session-plqi-orch", "session-plqi-split-space",
  "session-plqi-split-hyphen", "session-plqi-orchestra", "session-plqi-null",
];

type Fleet = Record<Lane, unknown[]>;

/** Main fixture: Saleout = NEWER plain chat + OLDER title-only orchestrator;
 *  Inlu = plain chats only (null and "" skill ids); plqi = look-alikes only. */
function mixedFleet(): Fleet {
  return {
    westi: [sess("westi", "session-westi-orch", "Westi SDR orchestrator", 2, "skill-sdr")],
    saleout: [
      sess("saleout", "session-saleout-chat", "Quick question about the Acme deal", 1, null),
      sess("saleout", "session-saleout-orch", "Saleout SDR orchestrator", 90, null),
    ],
    salein: [sess("salein", "session-salein-orch", "Salein SDR orchestrator", 3, "skill-sdr")],
    bry: [sess("bry", "session-bry-orch", "Bry SDR orchestrator", 4, "skill-sdr")],
    inlu: [
      sess("inlu", "session-inlu-chat", "Can you check the invoice list?", 2, null),
      sess("inlu", "session-inlu-chat-2", "hello", 40, ""),
    ],
    plqi: [
      sess("plqi", "session-plqi-orchestration", "Orchestration review", 1),
      sess("plqi", "session-plqi-orch", "orch", 3),
      sess("plqi", "session-plqi-split-space", "orchestr ator sync", 5),
      sess("plqi", "session-plqi-split-hyphen", "Orche-strator notes", 7),
      sess("plqi", "session-plqi-orchestra", "orchestra rehearsal", 9),
      sess("plqi", "session-plqi-null", null, 11),
    ],
  };
}

interface JhCall { method: string; path: string; body?: string }

/** By-origin JetHatch stub. Serves agents, per-agent session lists, metrics and
 *  messages; answers POST /chat/sessions/{id}/messages with 201 and records it. */
function stubJethatch(fleet: () => Fleet) {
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
    const f = fleet();
    if (url.pathname.endsWith("/agents")) return page((Object.keys(ID) as Lane[]).map(agentRow));
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 12, cpu_cores_used: 0.5, memory_percent: 31 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/chat\/sessions\/[^/]+\/messages$/.test(url.pathname)) return page([]);
    const agentId = url.searchParams.get("agent_id");
    const lane = (Object.keys(ID) as Lane[]).find((l) => ID[l] === agentId);
    return page(lane ? f[lane] : []);
  });
  return { calls, posts };
}

const postedSessionIds = (posts: JhCall[]) =>
  posts.map((p) => /\/chat\/sessions\/([^/]+)\/messages$/.exec(p.path)?.[1] ?? "?");

interface Target {
  lane: string; agent: { id: string }; session: { id: string } | null; available: boolean; blocked: string | null;
}
interface ListBody { ok: boolean; snapshot: { stale: boolean }; targets: Target[] }
interface Delivery {
  agent_id: string; lane: string; session_id: string | null; ok: number; skipped: number; error: string | null;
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
    "SELECT agent_id, lane, session_id, ok, skipped, error FROM sdr_directive_deliveries ORDER BY lane",
  ).all<Delivery>();
  return r.results ?? [];
}

const SEND_ALL = { body: "DIR-U-020 QA directive", targets: "all", confirmed: true };

describe("DIR-U-020: fresh snapshot built by the real pickSession() via GET /api/agents", () => {
  it("DIR-U-020: the snapshot itself holds Saleout's OLDER orchestrator, not its newer plain chat", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    const body = await list();
    expect(body.snapshot.stale).toBe(false);
    const saleout = byLane(body, "saleout");
    expect(saleout.session?.id).toBe("session-saleout-orch");
    expect(saleout.available).toBe(true);
    expect(saleout.blocked).toBeNull();
  });

  it("DIR-U-020: plain-chat-only Inlu and look-alike-only plqi are blocked no_orchestrator_session", async () => {
    const jh = stubJethatch(mixedFleet);
    await refreshFleet();
    const before = jh.calls.length;
    const body = await list();
    for (const lane of ["inlu", "plqi"]) {
      const t = byLane(body, lane);
      expect(t.blocked, lane).toBe("no_orchestrator_session");
      expect(t.available, lane).toBe(false);
    }
    // The four real orchestrators are available; the read made no upstream call.
    for (const lane of ["westi", "saleout", "salein", "bry"]) expect(byLane(body, lane).available, lane).toBe(true);
    expect(jh.calls.length).toBe(before);
  });

  it("DIR-U-020: no AVAILABLE target ever carries a plain-chat session id", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    const body = await list();
    for (const t of body.targets.filter((x) => x.available)) {
      expect(PLAIN).not.toContain(t.session?.id);
    }
  });

  it("DIR-U-020 (spec §8.5 / AC 'session_id null'): a blocked plain-chat agent lists session null, never the plain-chat id", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    const body = await list();
    expect({ inlu: byLane(body, "inlu").session, plqi: byLane(body, "plqi").session })
      .toEqual({ inlu: null, plqi: null });
  });

  it("DIR-U-020: POST targets:'all' confirmed -> posts only to the four orchestrator ids; zero to any plain chat", async () => {
    const jh = stubJethatch(mixedFleet);
    await refreshFleet();
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true, delivered: 4, failed: 0, skipped: 2 });
    const ids = postedSessionIds(jh.posts);
    expect(ids.sort()).toEqual(["session-bry-orch", "session-salein-orch", "session-saleout-orch", "session-westi-orch"]);
    for (const p of PLAIN) expect(ids).not.toContain(p);
    expect(jh.posts.every((p) => p.method === "POST")).toBe(true);
  }, 20_000);

  it("DIR-U-020: the ledger records the skip -- Inlu/plqi ok=0 skipped=1 error no_orchestrator_session", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    const rows = await deliveries();
    expect(rows).toHaveLength(6);
    for (const lane of ["inlu", "plqi"]) {
      expect(rows.find((r) => r.lane === lane), lane).toMatchObject({ ok: 0, skipped: 1, error: "no_orchestrator_session" });
    }
    expect(rows.find((r) => r.lane === "saleout")).toMatchObject({ session_id: "session-saleout-orch", ok: 1, skipped: 0 });
  }, 20_000);

  it("DIR-U-020 (AC 'Inlu delivery row ... session_id NULL', schema 'NULL when skipped for no session')", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    const rows = await deliveries();
    expect({
      inlu: rows.find((r) => r.lane === "inlu")?.session_id,
      plqi: rows.find((r) => r.lane === "plqi")?.session_id,
    }).toEqual({ inlu: null, plqi: null });
  }, 20_000);

  it("DIR-U-020: targeting ONLY the plain-chat agent -> 409 no_targets_available, zero POSTs, nothing written", async () => {
    const jh = stubJethatch(mixedFleet);
    await refreshFleet();
    const res = await h.api("POST", "/api/directives", {
      cookie: admin, body: { ...SEND_ALL, targets: ["inlu", "plqi"] },
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: "no_targets_available" });
    expect(jh.posts).toEqual([]);
    expect(await deliveries()).toEqual([]);
  });

  it("DIR-U-020: targeting only Saleout -> exactly one POST, to the older orchestrator", async () => {
    const jh = stubJethatch(mixedFleet);
    await refreshFleet();
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["saleout"] } });
    expect(res.status).toBe(200);
    expect(postedSessionIds(jh.posts)).toEqual(["session-saleout-orch"]);
  });

  it("DIR-U-020: look-alike newest + pinned-substring older ('myorchestratorX') -> the older one is targeted", async () => {
    const fleet = (): Fleet => ({
      ...mixedFleet(),
      saleout: [
        sess("saleout", "session-saleout-chat", "Orchestration review", 1),
        sess("saleout", "session-saleout-orch", "myorchestratorX", 60),
      ],
    });
    const jh = stubJethatch(fleet);
    await refreshFleet();
    expect(byLane(await list(), "saleout").session?.id).toBe("session-saleout-orch");
    await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["saleout"] } });
    expect(postedSessionIds(jh.posts)).toEqual(["session-saleout-orch"]);
  });
});

describe("DIR-U-020: stale snapshot -> run-sample fallback written by the real cron sampler", () => {
  /** A 30-minute-old cache row (stale > SNAPSHOT_STALE_MINUTES) holding `sessionFor`
   *  per agent, then a fresh cron sample against the live stub. */
  async function staleThenSample(staleSession: (lane: Lane) => unknown): Promise<void> {
    const at = new Date(Date.now() - 30 * MINUTE);
    const snap = {
      agents: (Object.keys(ID) as Lane[]).map((lane) => ({
        agent: agentRow(lane), session: staleSession(lane),
        session_error: staleSession(lane) === null ? "http_500" : null, metrics: null, message: null,
      })),
    } as unknown as FleetSnapshot;
    await recordFleet(h.env, snap, at);
    const r = await runFleetSampling(h.env, new Date());
    expect(r).toMatchObject({ sampled: 6, skipped: null });
  }

  it("DIR-U-020 control: stale snapshot + cron sample of the mixed fleet still targets Saleout's orchestrator", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleThenSample((lane) => (mixedFleet()[lane] as { title: string | null }[])
      .find((s) => /orchestrator/i.test(s.title ?? "")) ?? mixedFleet()[lane][0]);
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    expect(byLane(body, "saleout").session?.id).toBe("session-saleout-orch");
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    for (const p of PLAIN) expect(postedSessionIds(jh.posts)).not.toContain(p);
  }, 20_000);

  const inluFailedRead = (lane: Lane) => (lane === "inlu" ? null : mixedFleet()[lane][lane === "saleout" ? 1 : 0]);
  const inluOrchGone = (lane: Lane) => (lane === "inlu"
    ? sess("inlu", "session-inlu-orch-gone", "Inlu SDR orchestrator", 35)
    : mixedFleet()[lane][lane === "saleout" ? 1 : 0]);

  it("DIR-U-020: stale snapshot (Inlu sessions read FAILED) + cron sample of Inlu's plain chat -> GET lists Inlu blocked, session null", async () => {
    stubJethatch(mixedFleet);
    await staleThenSample(inluFailedRead);
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    const inlu = byLane(body, "inlu");
    expect({ available: inlu.available, blocked: inlu.blocked, session: inlu.session })
      .toEqual({ available: false, blocked: "no_orchestrator_session", session: null });
  }, 20_000);

  it("DIR-U-020: stale snapshot (Inlu sessions read FAILED) + cron sample of Inlu's plain chat -> POST never reaches the plain chat; ledger skip", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleThenSample(inluFailedRead);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    const ids = postedSessionIds(jh.posts);
    for (const p of PLAIN) expect(ids, "posted session ids").not.toContain(p);
    expect((await deliveries()).find((r) => r.lane === "inlu"))
      .toMatchObject({ ok: 0, skipped: 1, error: "no_orchestrator_session" });
  }, 20_000);

  it("DIR-U-020: stale snapshot had Inlu's orchestrator, now gone; cron sampled a plain chat -> GET never lists the plain chat", async () => {
    stubJethatch(mixedFleet);
    await staleThenSample(inluOrchGone);
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    const inlu = byLane(body, "inlu");
    expect({ available: inlu.available, blocked: inlu.blocked, session: inlu.session })
      .toEqual({ available: false, blocked: "no_orchestrator_session", session: null });
  }, 20_000);

  it("DIR-U-020: stale snapshot had Inlu's orchestrator, now gone; cron sampled a plain chat -> POST never reaches the plain chat; ledger skip", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleThenSample(inluOrchGone);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    const ids = postedSessionIds(jh.posts);
    for (const p of PLAIN) expect(ids, "posted session ids").not.toContain(p);
    expect((await deliveries()).find((r) => r.lane === "inlu"))
      .toMatchObject({ ok: 0, skipped: 1, error: "no_orchestrator_session" });
  }, 20_000);
});

// ---------------------------------------------------------------------------
// RE-RUN at 83915df (fix round 4, F58/F59, migration 0016). Added by QA.
// ---------------------------------------------------------------------------

interface SampleRow { agent_id: string; session_id: string | null; agent_name: string | null; session_orchestrator: number | null }

async function sampleRowsInDb(): Promise<SampleRow[]> {
  const r = await h.env.DB.prepare(
    "SELECT agent_id, session_id, agent_name, session_orchestrator FROM sdr_agent_run_samples ORDER BY agent_id",
  ).all<SampleRow>();
  return r.results ?? [];
}

// agent_status (0017, round 4b) is written 'running' like the real writers, so
// these cases still exercise the orchestrator check and not the F63 status gate.
async function insertSample(lane: Lane, sessionId: string | null, ageMin: number,
  name: string | null, orch: number | null, status: string | null = "running"): Promise<void> {
  await h.env.DB.prepare(
    `INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id, agent_name, session_orchestrator, agent_status)
     VALUES (?, ?, 12, ?, ?, ?, ?, ?)`,
  ).bind(ID[lane], minutesAgo(ageMin), minutesAgo(ageMin + 1), sessionId, name, orch, status).run();
}

async function staleSnapshotOf(session: (lane: Lane) => unknown, ageMin = 30): Promise<void> {
  const snap = {
    agents: (Object.keys(ID) as Lane[]).map((lane) => ({
      agent: agentRow(lane), session: session(lane), session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
  await recordFleet(h.env, snap, new Date(Date.now() - ageMin * MINUTE));
}

const orchOf = (lane: Lane) => mixedFleet()[lane][lane === "saleout" ? 1 : 0];

describe("DIR-U-020 re-run @83915df: NO-CACHE path (cron samples only, F59 name mapping)", () => {
  it("no fleet cache row + real cron sample of the mixed fleet -> 4 orchestrators available, Inlu/plqi blocked with session null", async () => {
    const jh = stubJethatch(mixedFleet);
    expect(await runFleetSampling(h.env, new Date())).toMatchObject({ sampled: 6, skipped: null });
    const cacheRows = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_agent_fleet_cache").first<{ n: number }>();
    expect(cacheRows?.n).toBe(0);
    const before = jh.calls.length;
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    expect(jh.calls.length).toBe(before);
    const got = Object.fromEntries(body.targets.map((t) => [t.lane, [t.available, t.blocked, t.session?.id ?? null]]));
    expect(got).toEqual({
      westi: [true, null, "session-westi-orch"],
      saleout: [true, null, "session-saleout-orch"],
      salein: [true, null, "session-salein-orch"],
      bry: [true, null, "session-bry-orch"],
      inlu: [false, "no_orchestrator_session", null],
      plqi: [false, "no_orchestrator_session", null],
    });
    // Agent identity on the no-cache path comes from the sample (UUID + name), not a 'lane:' placeholder.
    expect(byLane(body, "westi").agent.id).toBe(ID.westi);
  }, 20_000);

  it("no cache: POST all -> exactly the 4 orchestrator ids; zero POSTs to any plain chat; ledger Inlu/plqi session_id NULL", async () => {
    const jh = stubJethatch(mixedFleet);
    await runFleetSampling(h.env, new Date());
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, delivered: 4, failed: 0, skipped: 2 });
    const ids = postedSessionIds(jh.posts);
    expect(ids.sort()).toEqual(["session-bry-orch", "session-salein-orch", "session-saleout-orch", "session-westi-orch"]);
    for (const p of PLAIN) expect(ids).not.toContain(p);
    const rows = await deliveries();
    for (const lane of ["inlu", "plqi"]) {
      expect(rows.find((r) => r.lane === lane), lane)
        .toMatchObject({ ok: 0, skipped: 1, error: "no_orchestrator_session", session_id: null });
    }
  }, 20_000);

  it("no cache, EVERY agent has only plain chats -> every lane blocked session null; POST 409, zero POSTs, nothing written", async () => {
    const allPlain = (): Fleet => ({
      westi: [sess("westi", "session-westi-chat", "lunch?", 1)],
      saleout: [sess("saleout", "session-saleout-chat", "Quick question about the Acme deal", 1)],
      salein: [sess("salein", "session-salein-chat", "Orchestration review", 1)],
      bry: [sess("bry", "session-bry-chat", null, 1, "")],
      inlu: mixedFleet().inlu, plqi: mixedFleet().plqi,
    });
    const jh = stubJethatch(allPlain);
    await runFleetSampling(h.env, new Date());
    const body = await list();
    for (const t of body.targets) {
      expect([t.lane, t.available, t.blocked, t.session]).toEqual([t.lane, false, "no_orchestrator_session", null]);
    }
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
    expect(await deliveries()).toEqual([]);
  }, 20_000);
});

describe("DIR-U-020 re-run @83915df: stale path -- blocked targets carry session null in GET AND the ledger", () => {
  it("stale snapshot (orchestrators) + cron sample of mixed fleet: Inlu/plqi blocked session null; ledger rows session_id NULL; every available session is a sample flagged orchestrator", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleSnapshotOf((lane) => (lane === "inlu" || lane === "plqi" ? null : orchOf(lane)));
    await runFleetSampling(h.env, new Date());
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    for (const lane of ["inlu", "plqi"]) expect(byLane(body, lane).session, lane).toBeNull();
    const samples = await sampleRowsInDb();
    for (const t of body.targets.filter((x) => x.available)) {
      const s = samples.find((r) => r.session_id === t.session?.id);
      expect(s?.session_orchestrator, t.lane).toBe(1);
    }
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    for (const p of PLAIN) expect(postedSessionIds(jh.posts)).not.toContain(p);
    const rows = await deliveries();
    for (const lane of ["inlu", "plqi"]) {
      expect(rows.find((r) => r.lane === lane), lane).toMatchObject({ ok: 0, skipped: 1, error: "no_orchestrator_session", session_id: null });
    }
  }, 20_000);

  it("stale snapshot holds plqi's look-alike as its session; cron samples the same look-alike -> blocked, session null, zero POSTs to plqi", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleSnapshotOf((lane) => (lane === "plqi" ? mixedFleet().plqi[0] : orchOf(lane)));
    await runFleetSampling(h.env, new Date());
    const plqi = byLane(await list(), "plqi");
    expect([plqi.available, plqi.blocked, plqi.session]).toEqual([false, "no_orchestrator_session", null]);
    await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(postedSessionIds(jh.posts).filter((id) => id.startsWith("session-plqi"))).toEqual([]);
  }, 20_000);
});

describe("DIR-U-020 re-run @83915df: migration 0016 (agent_name, session_orchestrator)", () => {
  it("the real cron writes agent_name and session_orchestrator 1 for orchestrators, 0 for plain chats / look-alikes", async () => {
    stubJethatch(mixedFleet);
    await runFleetSampling(h.env, new Date());
    const rows = await sampleRowsInDb();
    const got = Object.fromEntries((Object.keys(ID) as Lane[]).map((lane) => {
      const r = rows.find((x) => x.agent_id === ID[lane])!;
      return [lane, [r.agent_name, r.session_orchestrator]];
    }));
    expect(got).toEqual({
      westi: ["Westi", 1], saleout: ["Saleout", 1], salein: ["Salein", 1], bry: ["Bry", 1],
      inlu: ["Inlu", 0], plqi: ["plqi", 0],
    });
  }, 20_000);

  it("the GET /api/agents snapshot path (sampleRows) writes the same two columns", async () => {
    stubJethatch(mixedFleet);
    await refreshFleet();
    const rows = await sampleRowsInDb();
    expect(rows.length).toBe(6);
    const inlu = rows.find((x) => x.agent_id === ID.inlu);
    const saleout = rows.find((x) => x.agent_id === ID.saleout);
    expect([inlu?.agent_name, inlu?.session_orchestrator]).toEqual(["Inlu", 0]);
    expect([saleout?.agent_name, saleout?.session_orchestrator, saleout?.session_id]).toEqual(["Saleout", 1, "session-saleout-orch"]);
  }, 20_000);

  it("UNKNOWN fails closed, no cache: a fresh sample with session_orchestrator NULL (orchestrator id even) -> blocked, session null, zero POSTs", async () => {
    const jh = stubJethatch(mixedFleet);
    for (const lane of Object.keys(ID) as Lane[]) {
      await insertSample(lane, (orchOf(lane) as { id: string }).id, 2, NAME[lane], null);
    }
    const body = await list();
    for (const t of body.targets) expect([t.lane, t.available, t.blocked, t.session]).toEqual([t.lane, false, "no_orchestrator_session", null]);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
  });

  it("pre-0016 rows (agent_name NULL, session_orchestrator NULL), no cache -> agents cannot be mapped: agent_not_in_snapshot, zero POSTs", async () => {
    const jh = stubJethatch(mixedFleet);
    for (const lane of Object.keys(ID) as Lane[]) await insertSample(lane, `session-${lane}-chat`, 2, null, null);
    const body = await list();
    for (const t of body.targets) expect([t.lane, t.available, t.blocked, t.session]).toEqual([t.lane, false, "agent_not_in_snapshot", null]);
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND_ALL });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
  });

  it("UNKNOWN fails closed, stale snapshot: NULL-flag sample naming a plain chat (different id from the snapshot's orchestrator) -> blocked", async () => {
    const jh = stubJethatch(mixedFleet);
    await staleSnapshotOf(orchOf);
    await insertSample("westi", "session-westi-chat", 2, "Westi", null);
    const westi = byLane(await list(), "westi");
    expect([westi.available, westi.blocked, westi.session]).toEqual([false, "no_orchestrator_session", null]);
    await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["westi"] } });
    expect(jh.posts).toEqual([]);
  });

  it("DESIGNED (pinned): NULL-flag sample whose id EQUALS the stale snapshot's orchestrator session -> trusted, available", async () => {
    stubJethatch(mixedFleet);
    await staleSnapshotOf(orchOf);
    await insertSample("westi", "session-westi-orch", 2, "Westi", null);
    const westi = byLane(await list(), "westi");
    expect([westi.available, westi.session?.id]).toEqual([true, "session-westi-orch"]);
  });

  it("F58b: sample EXPLICITLY says 0 (the session is no longer an orchestrator), stale snapshot still says it was -> must NOT be posted", async () => {
    // Real chain: 30 min ago Westi's session 'Westi daily run' carried the SDR skill; the skill has since
    // been detached, so by THE ONE RULE it is now a plain chat. The cron sees that and records 0.
    const now = (): Fleet => ({ ...mixedFleet(), westi: [sess("westi", "session-westi-loop", "Westi daily run", 1, null)] });
    const jh = stubJethatch(now);
    await staleSnapshotOf((lane) => (lane === "westi" ? sess("westi", "session-westi-loop", "Westi daily run", 35, "skill-sdr") : orchOf(lane)));
    await runFleetSampling(h.env, new Date());
    const row = (await sampleRowsInDb()).find((r) => r.agent_id === ID.westi);
    expect([row?.session_id, row?.session_orchestrator]).toEqual(["session-westi-loop", 0]);
    const westi = byLane(await list(), "westi");
    await h.api("POST", "/api/directives", { cookie: admin, body: { ...SEND_ALL, targets: ["westi"] } });
    expect({ available: westi.available, blocked: westi.blocked, session: westi.session, posts: postedSessionIds(jh.posts) })
      .toEqual({ available: false, blocked: "no_orchestrator_session", session: null, posts: [] });
  }, 20_000);
});
