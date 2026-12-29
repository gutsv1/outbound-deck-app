// QA DIR-U-005 -- independent suite, written by qa-tester.
// "Without a fleet cache the newest run sample stands in, and is flagged stale."
// AC: no sdr_agent_fleet_cache row + a 3-min-old sdr_agent_run_samples row with
// a session id -> target available, snapshot.stale:true; a 20-min-old sample ->
// blocked agent_not_in_snapshot.
//
// Real Miniflare D1 + real router + real migrations, admin session via the fake
// IdP harness. THE REAL JETHATCH API IS NEVER CALLED: a by-origin stub records
// every call (and serves a fake fleet only for the cron-driven section G).
// Keys are FAKE.
//
// Landed in fix round 4 and adapted on purpose: samples are
// seeded as the writers store them since migration 0016 (agent UUID key,
// agent_name, session_orchestrator), the F59 defect pin (G) and the F58
// plain-chat probes (H) now assert the fix, and the SPA-copy section (E) was
// dropped -- public/** suites belong to the client half of the round.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, runFleetSampling, type FleetSnapshot } from "../agents";
import { SNAPSHOT_STALE_MINUTES } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key";
const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"];
const UUID: Record<string, string> = {
  westi: "86a54382-d617-4d83-ae0e-4a2f699c9a05",
  saleout: "585b8b01-8928-4e0a-a6c6-a690a7423960",
  salein: "cbd5678a-c31d-4c96-acef-990d55ff8524",
  plqi: "035c07cb-45c9-43ce-a3e9-ded65aad7970",
  inlu: "352571db-fd0d-4748-a18f-b9a931315088",
  bry: "789083de-4629-4b92-a5e5-c711a34947a7",
};
const NAME: Record<string, string> = { westi: "Westi", saleout: "Saleout", salein: "Salein", plqi: "plqi", inlu: "Inlu", bry: "Bry" };

interface JhCall { method: string; path: string; search: string; body?: string }
interface Upstream { sessions: Record<string, unknown[]> }

/** By-origin JetHatch stub. Records everything; POSTs answer 201. When `fleet`
 *  is given, GET /agents, /chat/sessions and /metrics serve it (section G). */
function stubJethatch(fleet?: Upstream): { calls: JhCall[]; posts: JhCall[] } {
  const calls: JhCall[] = [];
  const posts: JhCall[] = [];
  const previous = globalThis.fetch;
  const ok = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, search: url.search,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method !== "GET") {
      posts.push(call);
      return ok({ id: "msg-" + posts.length }, 201);
    }
    if (!fleet) return ok({ data: [], next_cursor: null });
    const now = new Date().toISOString();
    if (url.pathname.endsWith("/agents")) {
      return ok({ data: LANES.map((l) => ({
        id: UUID[l], organization_id: "org-1", name: NAME[l], status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      })), next_cursor: null });
    }
    if (url.pathname.endsWith("/metrics")) return ok({ cpu_usage: 12.5 });
    if (url.pathname.endsWith("/chat/sessions")) {
      return ok({ data: fleet.sessions[url.searchParams.get("agent_id") ?? ""] ?? [], next_cursor: null });
    }
    return ok({ data: [], next_cursor: null });
  });
  return { calls, posts };
}

function snapshotFor(lanes: string[], session: (l: string) => { id: string; title: string; skill: string | null } | null): FleetSnapshot {
  const now = new Date().toISOString();
  return {
    agents: lanes.map((l) => {
      const s = session(l);
      return {
        agent: { id: UUID[l], organization_id: "org-1", name: NAME[l], status: "running", cores: 4, memory: 16,
          error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now },
        session: s ? { id: s.id, agent_id: UUID[l], user_id: "u", title: s.title, token_used: 1, token_max: 200_000,
          tool_call_count: 1, active_orchestrator_skill_id: s.skill, created_at: now, updated_at: now } : null,
        session_error: null, metrics: null, message: null,
      };
    }),
  } as unknown as FleetSnapshot;
}

let h: AuthHarness;
let admin: string;

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const MIN = 60_000;

/** A lane key seeds the row the real writers store since 0016/0017 (UUID key,
 *  agent name, session_orchestrator 1 when a session is given, agent_status
 *  "running"); any other key is stored verbatim with no name and no status.
 *  `orch`/`name`/`status` override either default. */
async function seedSample(
  key: string, msAgo: number, sessionId: string | null,
  opts: { updatedMsAgo?: number; orch?: 0 | 1 | null; name?: string | null; status?: string | null } = {},
): Promise<string> {
  const at = iso(msAgo);
  const isLane = key in UUID;
  const orch = opts.orch !== undefined ? opts.orch : sessionId ? 1 : null;
  const name = opts.name !== undefined ? opts.name : isLane ? NAME[key] : null;
  const status = opts.status !== undefined ? opts.status : isLane ? "running" : null;
  await h.env.DB.prepare(
    "INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id, agent_name, session_orchestrator, agent_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(isLane ? UUID[key] : key, at, 5, sessionId ? iso(opts.updatedMsAgo ?? msAgo) : null, sessionId, name, orch, status).run();
  return at;
}
async function clearSamples() { await h.env.DB.prepare("DELETE FROM sdr_agent_run_samples").run(); }
async function cacheRows(): Promise<number> {
  return Number((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_agent_fleet_cache").first<{ n: number }>())?.n ?? -1);
}

type Target = {
  lane: string; label: string; agent: { id: string; name: string; status: string };
  session: { id: string; updated_at: string } | null; available: boolean; blocked: string | null;
  cooldown_minutes: number | null; last: unknown;
};
type ListBody = { ok: true; snapshot: { observed_at: string | null; age_minutes: number | null; stale: boolean; configured: boolean }; targets: Target[] };

async function list(): Promise<ListBody> {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  expect(res.status).toBe(200);
  return (await res.json()) as ListBody;
}
const lane = (b: ListBody, key: string) => {
  const t = b.targets.find((x) => x.lane === key);
  if (!t) throw new Error("no target row for lane " + key + ": " + JSON.stringify(b.targets.map((x) => x.lane)));
  return t;
};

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

describe("DIR-U-005 A: the AC (no cache row; sample keyed by agent UUID and named, as written since 0016 -- F59)", () => {
  it("DIR-U-005: 3-min-old sample -> available, session from the sample, snapshot.stale:true; zero JetHatch calls", async () => {
    const jh = stubJethatch();
    expect(await cacheRows()).toBe(0);
    await seedSample("saleout", 3 * MIN, "sess-orch-saleout", { updatedMsAgo: 4 * MIN });
    const body = await list();
    // Pinned field names and values of the snapshot block.
    expect(body.snapshot).toEqual({ observed_at: null, age_minutes: null, stale: true, configured: true, clock_skew: false, last_error: null });
    const t = lane(body, "saleout");
    expect(t.available).toBe(true);
    expect(t.blocked).toBeNull();
    const saved = await h.env.DB.prepare("SELECT session_updated_at FROM sdr_agent_run_samples WHERE agent_id = ?").bind(UUID.saleout).first<{ session_updated_at: string }>();
    expect(t.session).toEqual({ id: "sess-orch-saleout", updated_at: saved!.session_updated_at });
    expect(Date.parse(t.session!.updated_at)).toBeLessThan(Date.now() - 3.9 * MIN);
    expect(t.agent).toEqual({ id: UUID.saleout, name: "Saleout", status: "running" }); // F59: the sampled agent
    expect(jh.calls).toEqual([]);
  });

  it("DIR-U-005: re-seeded 20 min old -> blocked agent_not_in_snapshot, session null; still stale, still zero calls", async () => {
    const jh = stubJethatch();
    await seedSample("saleout", 3 * MIN, "sess-orch-saleout");
    expect(lane(await list(), "saleout").available).toBe(true);
    await clearSamples();
    await seedSample("saleout", 20 * MIN, "sess-orch-saleout");
    const body = await list();
    expect(body.snapshot.stale).toBe(true);
    const t = lane(body, "saleout");
    expect(t.available).toBe(false);
    expect(t.blocked).toBe("agent_not_in_snapshot");
    expect(t.session).toBeNull();
    expect(jh.calls).toEqual([]);
  });

  it("F59: a lane-keyed, prefixed or unnamed (pre-0016) sample is never matched to a lane without a snapshot", async () => {
    stubJethatch();
    await seedSample("westi", 2 * MIN, "sess-lane-key", { name: null });
    await h.env.DB.prepare("UPDATE sdr_agent_run_samples SET agent_id = 'westi'").run();
    await seedSample("agent-saleout", 2 * MIN, "sess-prefixed");
    await seedSample(UUID.salein, 2 * MIN, "sess-unnamed");
    const body = await list();
    expect(body.targets.every((t) => t.blocked === "agent_not_in_snapshot" && t.session === null)).toBe(true);
  });

  it("F59: an excluded agent id is never mapped to a lane, whatever its name", async () => {
    stubJethatch();
    await seedSample("abf56e77-493b-43e4-ac4e-925b58ffc075", 1 * MIN, "sess-x", { name: "Westi" });
    expect(lane(await list(), "westi").blocked).toBe("agent_not_in_snapshot");
  });
});

describe("DIR-U-005 B: the NEWEST sample per agent stands in", () => {
  it("three samples (inserted oldest-LAST, so rowid order is wrong) -> the newest session id", async () => {
    stubJethatch();
    await seedSample("saleout", 2 * MIN, "sess-newest");
    await seedSample("saleout", 9 * MIN, "sess-mid");
    await seedSample("saleout", 12 * MIN, "sess-oldest");
    const t = lane(await list(), "saleout");
    expect(t.session?.id).toBe("sess-newest");
    expect(t.available).toBe(true);
  });

  it("three samples inserted newest-LAST -> still the newest", async () => {
    stubJethatch();
    await seedSample("salein", 12 * MIN, "sess-oldest");
    await seedSample("salein", 9 * MIN, "sess-mid");
    await seedSample("salein", 2 * MIN, "sess-newest");
    expect(lane(await list(), "salein").session?.id).toBe("sess-newest");
  });

  it("per agent: each lane gets its own newest sample, independently", async () => {
    stubJethatch();
    for (const [i, l] of LANES.entries()) {
      await seedSample(l, (i + 1) * MIN, `new-${l}`);
      await seedSample(l, (i + 5) * MIN, `old-${l}`);
    }
    const body = await list();
    for (const l of LANES) expect(lane(body, l).session?.id).toBe(`new-${l}`);
    expect(body.targets.every((t) => t.available)).toBe(true);
    expect(body.targets.map((t) => t.lane)).toEqual(LANES); // lane sort order
  });

  it("PIN: newest sample fresh but session_id NULL, older fresh sample has one -> no fall-back to the older: no_orchestrator_session", async () => {
    stubJethatch();
    await seedSample("plqi", 1 * MIN, null);
    await seedSample("plqi", 4 * MIN, "sess-older-good");
    const t = lane(await list(), "plqi");
    expect(t.session).toBeNull();
    expect(t.blocked).toBe("no_orchestrator_session");
  });

  it("newest sample 20 min old, nothing fresher -> blocked even though the agent has a long sample history", async () => {
    stubJethatch();
    await seedSample("bry", 20 * MIN, "a");
    await seedSample("bry", 30 * MIN, "b");
    await seedSample("bry", 300 * MIN, "c");
    expect(lane(await list(), "bry").blocked).toBe("agent_not_in_snapshot");
  });
});

describe("DIR-U-005 C: staleness limit for the sample (SNAPSHOT_STALE_MINUTES)", () => {
  it(`PIN: the limit is ${SNAPSHOT_STALE_MINUTES} min, inclusive: age 15 -> available, age 16 -> agent_not_in_snapshot`, async () => {
    expect(SNAPSHOT_STALE_MINUTES).toBe(15);
    stubJethatch();
    await seedSample("inlu", 15 * MIN + 1000, "sess-15");
    await seedSample("bry", 16 * MIN + 1000, "sess-16");
    const body = await list();
    expect(lane(body, "inlu")).toMatchObject({ available: true, blocked: null, session: { id: "sess-15" } });
    expect(lane(body, "bry")).toMatchObject({ available: false, blocked: "agent_not_in_snapshot", session: null });
  });

  it("very old samples (3 h, 3 days) are blocked the same way", async () => {
    stubJethatch();
    await seedSample("westi", 180 * MIN, "x");
    await seedSample("salein", 3 * 1440 * MIN, "y");
    const body = await list();
    expect(lane(body, "westi").blocked).toBe("agent_not_in_snapshot");
    expect(lane(body, "salein").blocked).toBe("agent_not_in_snapshot");
  });

  it("a sample dated in the FUTURE (clock skew) counts as age 0 -> available", async () => {
    stubJethatch();
    await seedSample("westi", -5 * MIN, "sess-future");
    expect(lane(await list(), "westi")).toMatchObject({ available: true, session: { id: "sess-future" } });
  });
});

describe("DIR-U-005 D: agents with no sample at all", () => {
  it("empty cache + empty samples -> six rows, all agent_not_in_snapshot, null agent, stale:true, zero calls", async () => {
    const jh = stubJethatch();
    const body = await list();
    expect(body.snapshot).toEqual({ observed_at: null, age_minutes: null, stale: true, configured: true, clock_skew: false, last_error: null });
    expect(body.targets.map((t) => t.lane)).toEqual(LANES);
    for (const t of body.targets) {
      expect(t).toMatchObject({ available: false, blocked: "agent_not_in_snapshot", session: null, cooldown_minutes: null, last: null });
      // F63: no agent behind the lane -> null, never a "lane:<key>" placeholder marked running.
      expect(t.agent).toEqual({ id: null, name: null, status: null });
    }
    expect(jh.calls).toEqual([]);
  });

  it("one lane sampled, five not -> exactly one available; the five say agent_not_in_snapshot", async () => {
    stubJethatch();
    await seedSample("saleout", 3 * MIN, "s");
    const body = await list();
    expect(body.targets.filter((t) => t.available).map((t) => t.lane)).toEqual(["saleout"]);
    expect(body.targets.filter((t) => !t.available).every((t) => t.blocked === "agent_not_in_snapshot")).toBe(true);
  });

  it("a sample for an agent id that maps to no lane is ignored", async () => {
    stubJethatch();
    await seedSample("warren", 1 * MIN, "s");
    const body = await list();
    expect(body.targets.every((t) => t.blocked === "agent_not_in_snapshot")).toBe(true);
  });

  it("without the key -> configured:false and every row blocked 'unconfigured' (the key gate outranks the fallback)", async () => {
    stubJethatch();
    h.env.JETHATCH_API_KEY = undefined;
    await seedSample("saleout", 3 * MIN, "s");
    const body = await list();
    expect(body.snapshot).toMatchObject({ stale: true, configured: false });
    expect(body.targets.every((t) => t.blocked === "unconfigured")).toBe(true);
  });
});

describe("DIR-U-005 F: a cache that appears mid-test", () => {
  it("fallback -> fresh cache written -> snapshot wins: stale:false, age 0, session from the snapshot not the sample", async () => {
    const jh = stubJethatch();
    await seedSample("saleout", 3 * MIN, "sess-from-sample");
    const before = await list();
    expect(before.snapshot.stale).toBe(true);
    expect(lane(before, "saleout").session?.id).toBe("sess-from-sample");

    await recordFleet(h.env, snapshotFor(LANES, (l) => ({ id: "sess-snap-" + l, title: NAME[l] + " SDR orchestrator", skill: "sk" })), new Date());
    expect(await cacheRows()).toBe(1);
    const after = await list();
    expect(after.snapshot.stale).toBe(false);
    expect(after.snapshot.age_minutes).toBe(0);
    expect(after.snapshot.observed_at).not.toBeNull();
    const t = lane(after, "saleout");
    expect(t.session?.id).toBe("sess-snap-saleout");
    expect(t.agent.id).toBe(UUID.saleout);
    expect(after.targets.every((x) => x.available)).toBe(true);
    expect(jh.calls).toEqual([]);
  });

  it("cache appears but is 20 min old -> stale:true, age_minutes 20; the fresh sample of the same agent (by UUID) still stands in", async () => {
    stubJethatch();
    await seedSample("saleout", 3 * MIN, "sess-sampled");
    expect(lane(await list(), "saleout").available).toBe(true);
    await recordFleet(h.env, snapshotFor(LANES, (l) => ({ id: "sess-snap-" + l, title: "SDR orchestrator", skill: null })), new Date(Date.now() - 20 * MIN));
    const body = await list();
    expect(body.snapshot).toMatchObject({ stale: true, age_minutes: 20, configured: true });
    expect(lane(body, "saleout")).toMatchObject({ available: true, blocked: null, session: { id: "sess-sampled" } });
    expect(lane(body, "westi")).toMatchObject({ available: false, blocked: "agent_not_in_snapshot", session: null });
  });

  it("stale (20 min) cache + 3-min UUID-keyed sample -> the sample's session stands in", async () => {
    stubJethatch();
    await recordFleet(h.env, snapshotFor(LANES, (l) => ({ id: "sess-snap-" + l, title: "SDR orchestrator", skill: null })), new Date(Date.now() - 20 * MIN));
    // Unnamed row (the stale entry supplies the name); status as written since 0017 (F63).
    await seedSample(UUID.saleout, 3 * MIN, "sess-uuid-sample", { status: "running" });
    const t = lane(await list(), "saleout");
    expect(t).toMatchObject({ available: true, session: { id: "sess-uuid-sample" } });
  });
});

describe("DIR-U-005 G: production-shaped samples (written by the real cron, runFleetSampling) with no cache", () => {
  it("F59: cron writes UUID-keyed, named samples with orchestrator sessions and NO cache -> every lane available", async () => {
    const sessions: Record<string, unknown[]> = {};
    for (const l of LANES) {
      sessions[UUID[l]] = [{ id: "sess-orch-" + l, agent_id: UUID[l], title: "Run SDR orchestrator", updated_at: iso(60_000), active_orchestrator_skill_id: "sk-sdr" }];
    }
    const jh = stubJethatch({ sessions });
    const res = await runFleetSampling(h.env, new Date());
    expect(res).toEqual({ sampled: 6, skipped: null });
    expect(await cacheRows()).toBe(0); // the cron never writes the cache, by design
    const rows = await h.env.DB.prepare("SELECT agent_id, agent_name, session_id, session_orchestrator FROM sdr_agent_run_samples ORDER BY agent_id").all<{ agent_id: string; agent_name: string; session_id: string; session_orchestrator: number }>();
    expect(rows.results.map((r) => r.agent_id).sort()).toEqual(Object.values(UUID).sort());
    expect(rows.results.every((r) => r.session_id.startsWith("sess-orch-") && r.session_orchestrator === 1)).toBe(true);
    expect(rows.results.map((r) => r.agent_name).sort()).toEqual(Object.values(NAME).sort());

    const cronCalls = jh.calls.length;
    const body = await list();
    expect(jh.calls.length).toBe(cronCalls); // GET adds no upstream call
    expect(body.snapshot.stale).toBe(true);
    expect(body.targets.map((t) => [t.lane, t.available, t.session?.id])).toEqual(LANES.map((l) => [l, true, "sess-orch-" + l]));
  });
});

describe("DIR-U-005 H: F58 -- a PLAIN CHAT session id saved in the run sample is never posted to", () => {
  const SEND = (targets: unknown) => ({ body: "QA probe: plain-chat targeting", targets, confirmed: true });
  const ledger = () => h.env.DB.prepare("SELECT agent_id, session_id, ok, skipped, error FROM sdr_directive_deliveries").all();

  it("F58: no cache, fresh sample whose session is a plain chat -> blocked, session null; POST 409, zero posts, nothing written", async () => {
    const jh = stubJethatch();
    await seedSample("saleout", 3 * MIN, "plain-chat-hey-there", { orch: 0 });
    const t = lane(await list(), "saleout");
    expect(t).toMatchObject({ available: false, blocked: "no_orchestrator_session", session: null });
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["saleout"]) });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
    expect((await ledger()).results).toEqual([]);
  });

  it("F58: stale cache whose entry session IS an orchestrator, fresh sample with a PLAIN CHAT -> the posted session is the one checked: 409", async () => {
    const jh = stubJethatch();
    await recordFleet(h.env, snapshotFor(["saleout"], () => ({ id: "sess-orch-cached", title: "Run SDR orchestrator", skill: "sk" })), new Date(Date.now() - 30 * MIN));
    await seedSample(UUID.saleout, 2 * MIN, "plain-chat-newer", { orch: 0 });
    expect(lane(await list(), "saleout")).toMatchObject({ blocked: "no_orchestrator_session", session: null });
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["saleout"]) });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
  });

  it("legacy sample (session_orchestrator NULL, pre-0016): trusted only when it is the stale snapshot's own orchestrator session", async () => {
    const jh = stubJethatch();
    await recordFleet(h.env, snapshotFor(["saleout", "westi"], (l) => ({ id: "sess-" + l, title: l === "saleout" ? "Run SDR orchestrator" : "hey there", skill: null })), new Date(Date.now() - 30 * MIN));
    // The orch-NULL rule in isolation: status "running" so F63's status check is not what decides.
    await seedSample(UUID.saleout, 2 * MIN, "sess-saleout", { orch: null, status: "running" });
    await seedSample(UUID.westi, 2 * MIN, "sess-westi", { orch: null, status: "running" });
    await seedSample(UUID.salein, 2 * MIN, "sess-other", { orch: null, status: "running" });
    const body = await list();
    expect(lane(body, "saleout")).toMatchObject({ available: true, session: { id: "sess-saleout" } });
    expect(lane(body, "westi")).toMatchObject({ blocked: "no_orchestrator_session", session: null });
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND("all") });
    expect(res.status).toBe(200);
    expect(jh.posts.map((p) => p.path)).toEqual(["/api/v1/chat/sessions/sess-saleout/messages"]);
    const rows = (await ledger()).results as { agent_id: string; session_id: string | null; ok: number }[];
    expect(rows.filter((r) => r.ok === 0).every((r) => r.session_id === null)).toBe(true);
  });

  it("F63: a truly legacy row (session_orchestrator AND agent_status NULL) fails closed -> agent_not_running, POST 409, zero posts", async () => {
    const jh = stubJethatch();
    await recordFleet(h.env, snapshotFor(["saleout"], () => ({ id: "sess-saleout", title: "Run SDR orchestrator", skill: null })), new Date(Date.now() - 30 * MIN));
    await seedSample(UUID.saleout, 2 * MIN, "sess-saleout", { orch: null, status: null });
    expect(lane(await list(), "saleout")).toMatchObject({ available: false, blocked: "agent_not_running", session: null });
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["saleout"]) });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
  });

  it("control: stale cache whose entry session is a plain chat -> blocked no_orchestrator_session, POST 409, zero posts", async () => {
    const jh = stubJethatch();
    await recordFleet(h.env, snapshotFor(["saleout"], () => ({ id: "plain-cached", title: "hey there", skill: null })), new Date(Date.now() - 30 * MIN));
    await seedSample(UUID.saleout, 2 * MIN, "plain-cached", { orch: null });
    expect(lane(await list(), "saleout").blocked).toBe("no_orchestrator_session");
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["saleout"]) });
    expect(res.status).toBe(409);
    expect(jh.posts).toEqual([]);
  });

  it("F58 realistic chain: cron sees ONLY plain chats -> sample stores session_orchestrator 0; stale cache orchestrator -> 409, zero posts", async () => {
    const sessions = { [UUID.saleout]: [{ id: "plain-only-chat", agent_id: UUID.saleout, title: "quick question", updated_at: iso(MIN), active_orchestrator_skill_id: null }] };
    const jh = stubJethatch({ sessions });
    await recordFleet(h.env, snapshotFor(["saleout"], () => ({ id: "sess-orch-old", title: "Run SDR orchestrator", skill: "sk" })), new Date(Date.now() - 40 * MIN));
    expect((await runFleetSampling(h.env, new Date())).sampled).toBe(6);
    const saved = await h.env.DB.prepare("SELECT session_id, session_orchestrator FROM sdr_agent_run_samples WHERE agent_id = ?").bind(UUID.saleout).first();
    expect(saved).toEqual({ session_id: "plain-only-chat", session_orchestrator: 0 });
    const before = jh.posts.length;
    const res = await h.api("POST", "/api/directives", { cookie: admin, body: SEND(["saleout"]) });
    expect(res.status).toBe(409);
    expect(jh.posts.length).toBe(before);
  });
});
