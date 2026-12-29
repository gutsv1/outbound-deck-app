// DIR-U-004 for TASK-004-019 -- target resolution against PRODUCTION-SHAPED
// agent ids.
//
// The fixture ids below are UUIDs on purpose. The UI suite builds its targets
// with lane-shaped ids (`target("westi")`), which is exactly how the defect
// shipped: resolveTargets() deduped the rows by `agent.id` and then looked the
// result up by LANE KEY, so with real JetHatch ids every lane fell through,
// GET /api/directives answered `targets: []` in production and POST would
// have been a 409 (TASK-004-016 smoke, PR #10). This file fails on that code
// and passes on the fix.
//
// Like nudge.test.ts, the JetHatch origin is stubbed by hostname and refuses
// every non-GET: nothing here may reach a production agent.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { resolveTargets } from "../directives";

/** A FAKE key. */
const JETHATCH_KEY = "test-jethatch-key";
const MINUTE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();

/** The six lanes of migration 0011, with ids shaped like the real fleet's. */
const FLEET: { id: string; name: string; lane: string }[] = [
  { id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi", lane: "westi" },
  { id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout", lane: "saleout" },
  { id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein", lane: "salein" },
  { id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi", lane: "plqi" },
  { id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu", lane: "inlu" },
  { id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry", lane: "bry" },
];

const sessionIdOf = (agentId: string) => "sess-" + agentId.slice(0, 8);

function agentRow(f: { id: string; name: string }, over: Record<string, unknown> = {}) {
  return {
    id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
    error_message: null, last_error_at: null, started_at: minutesAgo(117 * 24 * 60),
    created_at: minutesAgo(117 * 24 * 60), updated_at: minutesAgo(2), ...over,
  };
}

function sessionRow(f: { id: string; name: string }) {
  return {
    id: sessionIdOf(f.id), agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
    token_used: 20_000, token_max: 200_000, tool_call_count: 42,
    active_orchestrator_skill_id: "skill-sdr", created_at: minutesAgo(600), updated_at: minutesAgo(2),
  };
}

const page = (data: unknown[]) =>
  new Response(JSON.stringify({ data, next_cursor: null }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });

/** GET-only JetHatch stub, chained after the harness's own fetch stub. Records
 *  every call so a case can prove the directives read path never wrote. */
function stubJethatch(fleet: { agent: Record<string, unknown>; sessions: unknown[] }[]) {
  const calls: string[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${url.pathname}`);
    if (method !== "GET") throw new Error(`unexpected ${method} to JetHatch: ${url.pathname}`);
    if (url.pathname.endsWith("/agents")) return page(fleet.map((f) => f.agent));
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 12, cpu_cores_used: 0.5, memory_percent: 31 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/chat\/sessions\/[^/]+\/messages$/.test(url.pathname)) return page([]);
    const agentId = url.searchParams.get("agent_id");
    return page(fleet.find((f) => f.agent.id === agentId)?.sessions ?? []);
  });
  return { calls };
}

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

const healthyFleet = () => FLEET.map((f) => ({ agent: agentRow(f), sessions: [sessionRow(f)] }));

interface DirectivesBody {
  ok: boolean;
  snapshot: { stale: boolean };
  targets: { lane: string; agent: { id: string }; session: { id: string } | null; available: boolean; blocked: string | null }[];
}

describe("DIR-U-004: six lane-named agents resolve to six orchestrator sessions", () => {
  it("DIR-U-004: with UUID agent ids every lane resolves to its own orchestrator session", async () => {
    const stub = stubJethatch(healthyFleet());
    // A read-only fleet refresh is what fills sdr_agent_fleet_cache in production too.
    expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);

    const resolved = await resolveTargets(h.env);
    expect(resolved.snapshot.stale).toBe(false);
    // Lane order, one row per lane -- the regression: this was [] before the fix.
    expect(resolved.targets.map((t) => t.lane)).toEqual(FLEET.map((f) => f.lane));
    for (const f of FLEET) {
      const target = resolved.targets.find((t) => t.lane === f.lane);
      expect(target?.agent.id).toBe(f.id);
      expect(target?.session?.id).toBe(sessionIdOf(f.id));
      expect(target?.available).toBe(true);
      expect(target?.blocked).toBeNull();
    }
    expect(new Set(resolved.targets.map((t) => t.session?.id)).size).toBe(6);

    // The route serves the same six, and the read path never wrote upstream.
    const res = await h.api("GET", "/api/directives", { cookie: admin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DirectivesBody;
    expect(body.targets.map((t) => t.agent.id)).toEqual(FLEET.map((f) => f.id));
    expect(body.targets.every((t) => t.available && t.session !== null)).toBe(true);
    expect(stub.calls.filter((c) => !c.startsWith("GET "))).toEqual([]);
  });

  it("DIR-U-004: a blocked lane still surfaces as a row with its reason, keyed by UUID", async () => {
    const fleet = healthyFleet();
    fleet[5].agent = agentRow(FLEET[5], { status: "stopped" }); // Bry
    stubJethatch(fleet);
    expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);

    const resolved = await resolveTargets(h.env);
    expect(resolved.targets).toHaveLength(6);
    const bry = resolved.targets.find((t) => t.lane === "bry");
    expect(bry?.agent.id).toBe(FLEET[5].id);
    expect(bry?.available).toBe(false);
    expect(bry?.blocked).toBe("agent_not_running");
    expect(resolved.targets.filter((t) => t.available)).toHaveLength(5);
  });
});

describe("F60: a body that is valid JSON but not an object is refused like bad JSON", () => {
  it("F60: null, an array, a number, a string -> 400 bad_json; nothing written, nothing sent", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("{}", { status: 500 });
    });
    for (const raw of ["null", "[]", "42", '"x"']) {
      const res = await h.api("POST", "/api/directives", { cookie: admin, body: raw });
      expect({ raw, status: res.status, body: await res.json() }).toEqual({ raw, status: 400, body: { ok: false, error: "bad_json" } });
    }
    expect(calls.filter((u) => u.includes("jethatch"))).toEqual([]);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});
