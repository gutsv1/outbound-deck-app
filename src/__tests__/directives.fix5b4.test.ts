// Fix round 5b-4 -- Directives ops visibility, server side.
// F128: a fleet snapshot stamped in the FUTURE is stale, never "0 min old".
// F127: the fleet cache's last_error reaches GET /api/directives; a rejected
//       key blocks every target before a send, and a send that meets one
//       records it on the fleet row.
// F116: GET /api/agents?fresh=1 (the Directives Refresh) skips the 60 s TTL
//       for an admin, no more than once per FLEET_FORCE_MIN_SECONDS.
//
// THE REAL JETHATCH API IS NEVER CALLED: stubbed by hostname, fake key.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { FLEET_FORCE_MIN_SECONDS, recordFleet, recordFleetError, type FleetSnapshot } from "../agents";

const KEY = "qa-fake-jethatch-key-5b4";
const T0 = Date.parse("2026-10-07T15:10:00.000Z");
const MIN = 60_000;
const SLOW = 60_000;
const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
const agentId = (l: string) => `00000000-0000-4000-8000-${l.padStart(12, "0")}`;

function agent(lane: string, now: string) {
  return {
    id: agentId(lane), organization_id: "org-1", name: lane, status: "running", cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
  };
}
function snapshot(at: Date): FleetSnapshot {
  const now = at.toISOString();
  return {
    agents: LANES.map((lane) => ({
      agent: agent(lane, now),
      session: {
        id: `sess-orch-${lane}`, agent_id: agentId(lane), user_id: "user-1", title: `${lane} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

let h: AuthHarness;
let admin: string;
let member: string;
/** Every JetHatch call, as "METHOD /path". */
let calls: string[];
/** What a POST .../messages answers, and what GET /agents answers. */
let postStatus: number;
let listStatus: number;

function stubJethatch(): void {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${url.pathname}`);
    const reply = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method === "POST") return postStatus === 201 ? reply({ id: "msg-" + calls.length }, 201) : reply({ detail: "Invalid API key" }, postStatus);
    if (url.pathname.endsWith("/agents")) {
      if (listStatus !== 200) return reply({ detail: "nope" }, listStatus);
      return reply({ data: [agent("westi", new Date(Date.now() - 60 * MIN).toISOString())], next_cursor: null }, 200);
    }
    return reply({ detail: "not found" }, 404);
  });
}

beforeEach(async () => {
  calls = [];
  postStatus = 201;
  listStatus = 200;
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = KEY;
  admin = await h.sessionFor(await h.seedUser({ email: "anna.5b4@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae.5b4@acme.com", role: "member", client_id: CLIENT_ID }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  stubJethatch();
});

afterEach(async () => {
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Dir = {
  snapshot: { stale: boolean; age_minutes: number | null; clock_skew?: boolean; last_error?: string | null };
  targets: Array<{ lane: string; available: boolean; blocked: string | null }>;
};
const directives = async () => (await (await h.api("GET", "/api/directives", { cookie: admin })).json()) as Dir;
const send = async () => {
  const res = await h.api("POST", "/api/directives", {
    cookie: admin, body: JSON.stringify({ body: "5b-4 body", targets: "all", confirmed: true }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const posts = () => calls.filter((c) => c.startsWith("POST ")).length;
const listCalls = () => calls.filter((c) => c === "GET /api/v1/agents" || c.endsWith(" /agents")).length;

describe("F128: a future observed_at is stale", () => {
  it("F128: snapshot stamped 5 min ahead of the clock -> stale:true, clock_skew:true, no target sendable", async () => {
    await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0 + 5 * MIN));
    const body = await directives();
    expect(body.snapshot).toMatchObject({ stale: true, clock_skew: true });
    expect(body.targets).toHaveLength(6);
    expect(body.targets.every((t) => !t.available)).toBe(true);
    // ...and a send is refused before any post.
    const res = await send();
    expect(res.status).toBe(409);
    expect(posts()).toBe(0);
  }, SLOW);

  it("F128 control: a snapshot 3 min old is fresh, clock_skew:false, six targets available", async () => {
    await recordFleet(h.env, snapshot(new Date(T0 - 3 * MIN)), new Date(T0 - 3 * MIN));
    const body = await directives();
    expect(body.snapshot).toMatchObject({ stale: false, clock_skew: false, age_minutes: 3, last_error: null });
    expect(body.targets.filter((t) => t.available)).toHaveLength(6);
  }, SLOW);
});

describe("F127: a rejected JetHatch key is visible and blocks before a send", () => {
  it("F127: fleet last_error jethatch_key_rejected -> surfaced, every target blocked key_rejected, POST 409 with zero posts", async () => {
    await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
    await recordFleetError(h.env, "jethatch_key_rejected", new Date(T0));
    const body = await directives();
    expect(body.snapshot.last_error).toBe("jethatch_key_rejected");
    expect(body.targets.map((t) => t.blocked)).toEqual(Array(6).fill("key_rejected"));
    expect(body.targets.some((t) => t.available)).toBe(false);
    const res = await send();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("no_targets_available");
    expect(posts()).toBe(0);
  }, SLOW);

  it("F127: a send whose posts are all refused (401) records the key on the fleet row -> the next GET blocks and says so; a good read clears it", async () => {
    await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
    postStatus = 401;
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ delivered: 0, failed: 6, skipped: 0 });
    expect(posts()).toBe(6);
    const after = await directives();
    expect(after.snapshot.last_error).toBe("jethatch_key_rejected");
    expect(after.targets.every((t) => t.blocked === "key_rejected")).toBe(true);
    // Recovery: a successful fleet read is the only thing that clears it.
    await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
    const healed = await directives();
    expect(healed.snapshot.last_error).toBeNull();
    expect(healed.targets.filter((t) => t.available)).toHaveLength(6);
  }, SLOW);

  it("F129 (server half): a non-key refresh failure is surfaced but blocks nothing", async () => {
    await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
    await recordFleetError(h.env, "jethatch_503: upstream unavailable", new Date(T0));
    const body = await directives();
    expect(body.snapshot.last_error).toBe("jethatch_503: upstream unavailable");
    expect(body.targets.filter((t) => t.available)).toHaveLength(6);
  }, SLOW);
});

describe("F116: the Directives Refresh bypasses the 60 s fleet cache, throttled", () => {
  const fleet = async (q = "", cookie = admin) => {
    const res = await h.api("GET", "/api/agents" + q, { cookie });
    return { status: res.status, body: (await res.json()) as { cached?: boolean } };
  };
  const at = (s: number) => vi.setSystemTime(new Date(T0 + s * 1000));
  const samples = async () => Number((await h.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM sdr_agent_run_samples",
  ).first<{ n: number }>())?.n ?? 0);

  it(`F116: ?fresh=1 re-reads JetHatch inside the TTL, but not twice within ${FLEET_FORCE_MIN_SECONDS} s; a plain read still waits 60 s`, async () => {
    expect((await fleet()).body.cached).toBe(false);
    expect(listCalls()).toBe(1);
    at(3);
    expect((await fleet()).body.cached).toBe(true);
    expect((await fleet("?fresh=1")).body.cached).toBe(true); // 3 s < the floor
    expect(listCalls()).toBe(1);
    at(FLEET_FORCE_MIN_SECONDS + 1);
    expect((await fleet("?fresh=1")).body.cached).toBe(false);
    expect(listCalls()).toBe(2);
    at(FLEET_FORCE_MIN_SECONDS + 2);
    expect((await fleet("?fresh=1")).body.cached).toBe(true); // rate-limited
    at(30);
    expect((await fleet()).body.cached).toBe(true);
    expect(listCalls()).toBe(2);
  }, SLOW);

  it("F116: a forced read inside the TTL writes NO run sample (samples stay >= one TTL apart)", async () => {
    await fleet();
    const first = await samples();
    expect(first).toBeGreaterThan(0);
    at(FLEET_FORCE_MIN_SECONDS + 1);
    await fleet("?fresh=1");
    expect(listCalls()).toBe(2);
    expect(await samples()).toBe(first);
    // A full TTL after that forced read, a read samples again.
    at(FLEET_FORCE_MIN_SECONDS + 1 + 61);
    await fleet("?fresh=1");
    expect(await samples()).toBeGreaterThan(first);
  }, SLOW);

  it("F116: the forced read clears a stale last_error the moment JetHatch answers again (Refresh after a key fix)", async () => {
    listStatus = 401;
    await fleet();
    expect((await directives()).snapshot.last_error).toBe("jethatch_key_rejected");
    listStatus = 200;
    at(FLEET_FORCE_MIN_SECONDS + 1);
    await fleet("?fresh=1");
    expect((await directives()).snapshot.last_error).toBeNull();
  }, SLOW);

  it("F116: a member's ?fresh=1 is 403 and costs no upstream call", async () => {
    const res = await fleet("?fresh=1", member);
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  }, SLOW);
});
