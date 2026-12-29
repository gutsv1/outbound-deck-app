// AGENT-U-* for TASK-004-023 -- GET /api/agents, the derived health states,
// and the fleet cache.
//
// THE REAL JETHATCH API IS NEVER CALLED FROM HERE. The production key is a
// Worker secret that can start, stop and message live agents, and a test that
// reached the real API would be reading -- or worse, acting on -- Westpeak's
// running fleet. Every case stubs `globalThis.fetch`, and the stub COUNTS its
// requests, because "the cache prevents repeat upstream calls" is a property
// about a number of requests and cannot be asserted any other way.
//
// The state rules are tested as PURE FUNCTIONS at their boundaries, with no
// harness at all. They are thresholds; the whole reason they live on the
// server (src/agents.ts) rather than in public/agents.js is that only here can
// a test put a value on each side of one.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import {
  agentSignals,
  agentState,
  pickSession,
  tokenPercent,
  BURNING_PERCENT,
  ERROR_RECENT_MINUTES,
  FLEET_TTL_SECONDS,
  QUIET_MINUTES,
  STALLED_MINUTES,
  STATE_RANK,
  type StateInput,
} from "../agents";
import {
  orchestratorNote,
  runState,
  stallStreak,
  CPU_IDLE_PERCENT,
  QUOTE_MAX_AGE_MINUTES,
  RUN_ACTIVE_MINUTES,
  STALL_SAMPLES,
  STALL_SAMPLE_MAX_GAP_MINUTES,
  type RunSample,
} from "../runstate";

/** A FAKE key. See the header. */
const JETHATCH_KEY = "test-jethatch-key";

let h: AuthHarness;
let admin: string;
let member: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
  member = await h.sessionFor(
    await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }),
  );
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const MINUTE = 60_000;

/** An ISO timestamp `mins` minutes in the past. Negative is the FUTURE, which
 *  is a case this file deliberately exercises. */
function minutesAgo(mins: number): string {
  return new Date(Date.now() - mins * MINUTE).toISOString();
}

interface Fixture {
  agent: Record<string, unknown>;
  sessions: Record<string, unknown>[];
  /** The agent's CPU reading. `undefined` means the fixture
   *  does not care and the stub serves an idle box; an explicit `null` means
   *  the metrics CALL FAILS, which is a different thing entirely and the
   *  distinction several cases below turn on. */
  cpu?: number | null;
  /** The newest assistant message in the orchestrator session, or null for a
   *  session with no prose to quote. */
  says?: { content: string | null; created_at?: string; role?: string } | null;
}

/** A healthy agent: running, up 117 days, session touched two minutes ago --
 *  the shape all six production agents have when nothing is wrong. */
function fixture(
  name: string,
  over: Record<string, unknown> = {},
  sessionOver: Record<string, unknown> = {},
  extra: Pick<Fixture, "cpu" | "says"> = {},
): Fixture {
  const id = `agent-${name.toLowerCase()}`;
  return {
    ...extra,
    agent: {
      id,
      organization_id: "org-1",
      name,
      status: "running",
      cores: 4,
      memory: 16,
      error_message: null,
      last_error_at: null,
      started_at: minutesAgo(117 * 24 * 60),
      created_at: minutesAgo(117 * 24 * 60),
      updated_at: minutesAgo(2),
      ...over,
    },
    sessions: [
      {
        id: `session-${name.toLowerCase()}`,
        agent_id: id,
        user_id: "user-1",
        title: `${name} SDR orchestrator`,
        token_used: 20_000,
        token_max: 200_000,
        tool_call_count: 42,
        active_orchestrator_skill_id: "skill-sdr",
        created_at: minutesAgo(600),
        updated_at: minutesAgo(2),
        ...sessionOver,
      },
    ],
  };
}

interface Stub {
  /** Every JetHatch request this test made. Its LENGTH is the assertion. */
  calls: string[];
}

/** Routes the JetHatch origin to a stub and CHAINS everything else onto the
 *  fetch already in place.
 *
 *  Chaining rather than replacing matters for the reason status.test.ts gives:
 *  createAuthHarness() has itself stubbed `fetch` to reach the fake Google IdP
 *  and the Mailgun sink, and Miniflare's own bindings speak HTTP. Swallowing
 *  those would break the very session reads these cases depend on.
 *
 *  The base URL is NOT overridden -- this intercepts the real default host, so
 *  a typo in JETHATCH_API_BASE_DEFAULT fails here rather than in production. */
/** `touch` makes the stub report a session `updated_at` of NOW on every read,
 *  modelling an orchestrator that keeps writing to its session -- the
 *  deception in the incident, where "last activity 13s ago" stayed true for
 *  twelve hours while nothing ran. `only` limits that to one agent id. */
interface StubOpts {
  touch?: boolean;
  only?: string;
}

function stubJethatch(
  fleet: Fixture[],
  respond?: (url: URL) => Response | null,
  opts: StubOpts = {},
): Stub {
  const stub: Stub = { calls: [] };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);

    stub.calls.push(url.pathname + url.search);
    const override = respond ? respond(url) : null;
    if (override) return override;

    if (url.pathname.endsWith("/agents")) {
      return page(fleet.map((f) => f.agent));
    }

    // GET /agents/{id}/metrics -- a BARE object, not the {data,next_cursor}
    // envelope the collections use. Modelled exactly, because a client that
    // unwrapped `.data` here would read undefined CPU forever and report a
    // healthy fleet as unreadable.
    const metrics = url.pathname.match(/\/agents\/([^/]+)\/metrics$/);
    if (metrics) {
      const f = fleet.find((x) => x.agent.id === metrics[1]);
      // `cpu: null` in the fixture means the CALL fails. Anything else, and
      // the default, is an idle box -- the reading Saleout and plqi genuinely
      // give between cycles.
      if (f && f.cpu === null) return new Response("no metrics", { status: 503 });
      return new Response(
        JSON.stringify({
          agent_id: metrics[1],
          timestamp: new Date().toISOString(),
          cpu_usage: f?.cpu ?? 0,
          cpu_cores_used: 0.01,
          memory_percent: 31.2,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // GET /chat/sessions/{id}/messages
    const messages = url.pathname.match(/\/chat\/sessions\/([^/]+)\/messages$/);
    if (messages) {
      const f = fleet.find((x) => x.sessions.some((s) => s.id === messages[1]));
      const says = f?.says;
      if (says === null || says === undefined) return page([]);
      return page([
        {
          id: "msg-1",
          role: says.role ?? "assistant",
          content: says.content,
          seq: 12,
          created_at: says.created_at ?? minutesAgo(1),
        },
      ]);
    }

    const agentId = url.searchParams.get("agent_id");
    const sessions = fleet.find((f) => f.agent.id === agentId)?.sessions ?? [];
    const touch = opts.touch && (!opts.only || opts.only === agentId);
    return page(touch ? sessions.map((s) => ({ ...s, updated_at: new Date().toISOString() })) : sessions);
  });
  return stub;
}

function page(data: unknown[]): Response {
  return new Response(JSON.stringify({ data, next_cursor: null }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const fleetApi = (cookie: string | null = admin) => h.api("GET", "/api/agents", { cookie });

/** How many of the stub's calls were the agent LIST, i.e. how many full fleet
 *  reads happened. One per uncached page load, never more. */
const listCalls = (stub: Stub) => stub.calls.filter((c) => c.includes("/agents?")).length;

// ── The state rules, at their boundaries ─────────────────────────────────────

/** A running agent with nothing wrong. Each case below moves ONE field. */
function input(over: Partial<StateInput> = {}): StateInput {
  return {
    status: "running",
    error_message: null,
    last_error_minutes: null,
    idle_minutes: 2,
    token_percent: 10,
    ...over,
  };
}

describe("AGENT-U: the derived states, at the boundary", () => {
  it("AGENT-U-001: exactly 30 minutes idle is not yet stalled; 31 is", () => {
    // "> 30 min" was the ask. A boundary has to fall on one side, and this is
    // the side the words put it on.
    expect(agentState(input({ idle_minutes: STALLED_MINUTES }))).toBe("ok");
    expect(agentState(input({ idle_minutes: STALLED_MINUTES + 1 }))).toBe("stalled");
  });

  it("AGENT-U-002: exactly 2 hours idle is still stalled; past it is quiet", () => {
    expect(agentState(input({ idle_minutes: QUIET_MINUTES }))).toBe("stalled");
    expect(agentState(input({ idle_minutes: QUIET_MINUTES + 1 }))).toBe("quiet");
  });

  it("AGENT-U-003: quiet and stalled are EXCLUSIVE -- one row, one chip", () => {
    const s = agentSignals(input({ idle_minutes: 12 * 60 }));
    expect(s.quiet).toBe(true);
    expect(s.stalled).toBe(false);
  });

  it("AGENT-U-004: 79% of the context window is fine; 80% is burning", () => {
    expect(agentState(input({ token_percent: BURNING_PERCENT - 1 }))).toBe("ok");
    expect(agentState(input({ token_percent: BURNING_PERCENT }))).toBe("burning");
  });

  it("AGENT-U-005: an error_message errors the agent whatever else is true", () => {
    expect(agentState(input({ error_message: "container OOM" }))).toBe("errored");
    // Whitespace is not an error message. An upstream that writes "" or " "
    // instead of null must not light the whole fleet red.
    expect(agentState(input({ error_message: "   " }))).toBe("ok");
  });
});

describe("AGENT-U: the state rules, continued", () => {
  it("AGENT-U-006: last_error_at is 'recent' up to the hour, and history after", () => {
    expect(agentState(input({ last_error_minutes: ERROR_RECENT_MINUTES }))).toBe("errored");
    // An error from this morning on an agent that has worked fine since is
    // history. Red that never clears is red nobody reads.
    expect(agentState(input({ last_error_minutes: ERROR_RECENT_MINUTES + 1 }))).toBe("ok");
  });

  it("AGENT-U-007: a stopped agent is STOPPED, not stalled -- it is off, not stuck", () => {
    // Both idle rules are defined only for a running agent. A stopped one has
    // no session to have stopped touching.
    const stopped = input({ status: "stopped", idle_minutes: 20 * 60 });
    expect(agentState(stopped)).toBe("stopped");
    expect(agentSignals(stopped).quiet).toBe(false);
    expect(agentSignals(stopped).stalled).toBe(false);
  });

  it("AGENT-U-008: a stopped agent that errored still reports the error", () => {
    expect(agentState(input({ status: "stopped", error_message: "boot failed" }))).toBe("errored");
  });

  it("AGENT-U-009: an UNKNOWN idle age fires neither rule", () => {
    // Null is "not measured", never "not long". An agent whose age cannot be
    // read must not be accused of being stuck, nor cleared of it.
    const s = agentSignals(input({ idle_minutes: null }));
    expect(s.stalled).toBe(false);
    expect(s.quiet).toBe(false);
    expect(agentState(input({ idle_minutes: null }))).toBe("ok");
  });

  it("AGENT-U-010: signals are reported alongside the winning state", () => {
    // The chip shows one state; the row still has to be able to say "and it
    // is at 94% of its context".
    const wedged = input({ idle_minutes: 12 * 60, token_percent: 94 });
    expect(agentState(wedged)).toBe("quiet");
    expect(agentSignals(wedged).burning).toBe(true);
  });

  it("AGENT-U-011: severity ranks unhealthy above healthy, longest-broken first", () => {
    expect(STATE_RANK.errored).toBeGreaterThan(STATE_RANK.quiet);
    expect(STATE_RANK.quiet).toBeGreaterThan(STATE_RANK.stalled);
    expect(STATE_RANK.stalled).toBeGreaterThan(STATE_RANK.burning);
    expect(STATE_RANK.burning).toBeGreaterThan(STATE_RANK.stopped);
    expect(STATE_RANK.stopped).toBeGreaterThan(STATE_RANK.ok);
  });
});

describe("AGENT-U: tokenPercent, and which session is measured", () => {
  it("AGENT-U-012: percent floors, so 79.6% never rounds up into 'burning'", () => {
    expect(tokenPercent(79_600, 100_000)).toBe(79);
    expect(tokenPercent(80_000, 100_000)).toBe(80);
  });

  it("AGENT-U-013: no limit to divide by is UNMEASURED, not 0%", () => {
    // 0 would render as a fresh, empty context window -- the opposite of "we
    // do not know", and on the wrong side of the burning threshold.
    expect(tokenPercent(500, 0)).toBeNull();
    expect(tokenPercent(500, null)).toBeNull();
    expect(tokenPercent(null, 200_000)).toBeNull();
  });

  it("AGENT-U-014: the ORCHESTRATOR session wins over a newer plain chat", () => {
    // The failure this whole page exists for: an agent whose SDR loop has been
    // wedged for 12 hours must not read as healthy because somebody said hello
    // to it a minute ago in a different session.
    const chat = { id: "s-chat", updated_at: minutesAgo(1), active_orchestrator_skill_id: null };
    const loop = { id: "s-loop", updated_at: minutesAgo(720), active_orchestrator_skill_id: "sk" };
    expect(pickSession([chat, loop] as never)?.id).toBe("s-loop");
  });

  it("AGENT-U-015: with no orchestrator session, the newest chat is used", () => {
    const chat = { id: "s-chat", updated_at: minutesAgo(1), active_orchestrator_skill_id: null };
    expect(pickSession([chat] as never)?.id).toBe("s-chat");
    expect(pickSession([])).toBeNull();
  });
});

// ── The route ────────────────────────────────────────────────────────────────

interface FleetBody {
  configured: boolean;
  ok: boolean;
  agents: {
    id: string;
    name: string;
    state: string;
    idle_minutes: number | null;
    uptime_minutes: number | null;
    error_message: string | null;
    run: {
      state: string;
      reason: string | null;
      cpu_usage: number | null;
      zero_streak: number;
    };
    note: { summary: string; quote: string; minutes_ago: number | null } | null;
    session: {
      title: string;
      idle_minutes: number | null;
      tool_call_count: number | null;
      token_percent: number | null;
      is_orchestrator: boolean;
    } | null;
  }[];
  needs_attention: number;
  run_stalled: number;
  cached: boolean;
  last_error: string | null;
}

/** The real fleet, one of each state. Saleout is the agent from the incident:
 *  running, uptime climbing, and a session that stopped moving 12 hours ago. */
function productionish(): Fixture[] {
  return [
    fixture("Westi"),
    fixture("Saleout", {}, { updated_at: minutesAgo(12 * 60), tool_call_count: 3 }),
    fixture("Bry", {}, { token_used: 170_000, token_max: 200_000 }),
    fixture("Inlu", { error_message: "runtime exited (137)" }),
    fixture("plqi", { status: "stopped" }),
  ];
}

describe("AGENT-U: GET /api/agents", () => {
  it("AGENT-U-016: SORTS THE BROKEN ONES TO THE TOP, not into a wall of green", async () => {
    // The stated failure mode to avoid. Asserted as an ORDER, because a page
    // that merely contained the stalled agent somewhere would still have lost
    // it among four healthy tiles.
    stubJethatch(productionish());
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.agents.map((a) => `${a.name}:${a.state}`)).toEqual([
      "Inlu:errored",
      "Saleout:quiet",
      "Bry:burning",
      "plqi:stopped",
      "Westi:ok",
    ]);
    expect(body.needs_attention).toBe(3);
  });

  it("AGENT-U-017: reports the session the rules were decided on", async () => {
    stubJethatch(productionish());
    const body = (await (await fleetApi()).json()) as FleetBody;
    const saleout = body.agents.find((a) => a.name === "Saleout");
    expect(saleout?.session?.is_orchestrator).toBe(true);
    expect(saleout?.session?.tool_call_count).toBe(3);
    // ~12 hours, and it is the number the "quiet" chip is claiming.
    expect(saleout?.session?.idle_minutes).toBeGreaterThanOrEqual(719);
    // The agent is still `running` with a climbing uptime -- which is exactly
    // why every field the API reports directly said it was fine.
    expect(saleout?.uptime_minutes).toBeGreaterThan(100 * 24 * 60);
  });
});

describe("AGENT-U: who may read it", () => {
  it("AGENT-U-018: a MEMBER is refused -- this page is internal operations", async () => {
    // INVERTED by TASK-004-024. This originally asserted that a member read
    // the identical fleet, on TASK-004-022's line that watching the pipeline
    // is not an administrative privilege. That line still holds for
    // /api/status; it does not hold here, because this page answers the
    // question by naming the machinery -- agent names, runtime error
    // messages, session titles, and the orchestrator's own prose about which
    // item it is on. That is Westpeak's internal operational detail.
    //
    // Kept as a case rather than deleted: the fact that a member CANNOT read
    // this is now a property worth pinning, and the file should still record
    // that the question was asked.
    const stub = stubJethatch(productionish());
    const res = await fleetApi(member);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "admin_required" });
    // 403 distinctly, NOT the gate's 401 -- the member is signed in, they are
    // just not an admin, and the browser draws a different screen for each.
    expect(res.status).not.toBe(401);
    // And the refusal is FIRST: a member cannot make this Worker spend
    // JetHatch's rate limit on a page they may not see.
    expect(stub.calls).toEqual([]);
  });

  it("AGENT-U-018b: an ADMIN still reads the whole fleet", async () => {
    // The other half of the inversion. Nothing about the answer changed for
    // the people who may see it -- the gate moved, the report did not.
    stubJethatch(productionish());
    const body = (await (await fleetApi(admin)).json()) as FleetBody;
    expect(body.agents.map((a) => a.name)).toEqual(["Inlu", "Saleout", "Bry", "plqi", "Westi"]);
    expect(body.needs_attention).toBe(3);
  });

  it("AGENT-U-019: an anonymous caller is refused by the router's gate", async () => {
    // The fleet is not for the open internet. /api/health is the one route
    // that answers without a session, and it says nothing about this.
    const stub = stubJethatch(productionish());
    const res = await fleetApi(null);
    expect(res.status).toBe(401);
    expect(stub.calls).toEqual([]);
  });
});

describe("AGENT-U: the cache", () => {
  it("AGENT-U-020: a second page load inside the TTL costs NO upstream call", async () => {
    // The property the brief asks for, asserted the only way it can be: by
    // counting requests. Six agents cost 1 + 6 calls per real read, against a
    // 100/minute upstream limit -- an uncached page with two people watching
    // would burn a quarter of it doing nothing but looking.
    const stub = stubJethatch(productionish());

    const first = (await (await fleetApi()).json()) as FleetBody;
    expect(first.cached).toBe(false);
    const after = stub.calls.length;
    expect(listCalls(stub)).toBe(1);

    const second = (await (await fleetApi()).json()) as FleetBody;
    expect(second.cached).toBe(true);
    expect(stub.calls.length).toBe(after);
    // And it is the same answer, not a degraded one.
    expect(second.agents.map((a) => a.name)).toEqual(first.agents.map((a) => a.name));
  });
});

/** Moves the cache row's `checked_at`. Negative minutes put it in the FUTURE. */
async function setCheckedAt(mins: number): Promise<void> {
  await h.env.DB.prepare("UPDATE sdr_agent_fleet_cache SET checked_at = ? WHERE name = 'current'")
    .bind(minutesAgo(mins))
    .run();
}

describe("AGENT-U: the cache, continued", () => {
  it("AGENT-U-021: a checked_at IN THE FUTURE is stale, not infinitely fresh", async () => {
    // THE BUG THIS REPO HAS ALREADY SHIPPED ONCE. A row timestamped ahead of
    // the clock makes `now - checked_at` negative, which is less than any TTL,
    // so the cache reports itself fresh forever and the fleet stops
    // refreshing -- silently, which is the one way a monitor must never fail.
    // A host with a fast clock, a hand-edited row or a D1 restore all make it.
    const stub = stubJethatch(productionish());
    await fleetApi();
    expect(listCalls(stub)).toBe(1);

    await setCheckedAt(-60); // an hour into the future
    const body = (await (await fleetApi()).json()) as FleetBody;

    expect(listCalls(stub)).toBe(2);
    expect(body.cached).toBe(false);
  });

  it("AGENT-U-022: a row older than the TTL is refreshed", async () => {
    const stub = stubJethatch(productionish());
    await fleetApi();
    await setCheckedAt(FLEET_TTL_SECONDS / 60 + 1);
    await fleetApi();
    expect(listCalls(stub)).toBe(2);
  });

  it("AGENT-U-023: the STATES are re-derived on every read, never cached", async () => {
    // THE REASON 0008 STORES THE RAW SNAPSHOT. If the cache held the derived
    // states, an agent that stopped moving would keep reporting `ok` until the
    // TTL expired -- a monitor lagging the thing it monitors by design.
    //
    // The stored session is 30.9 minutes old when it is written, which floors
    // to 30 and is NOT yet stalled. Thirty seconds later it floors to 31 and
    // is -- while the cache row itself is still comfortably inside its 60s
    // TTL, so nothing has been re-read upstream.
    const base = Date.now();
    const stub = stubJethatch([
      fixture("Westi", {}, { updated_at: new Date(base - 1_854_000).toISOString() }),
    ]);
    const fresh = (await (await fleetApi()).json()) as FleetBody;
    expect(fresh.agents[0].state).toBe("ok");

    vi.spyOn(Date, "now").mockReturnValue(base + 30_000);
    const later = (await (await fleetApi()).json()) as FleetBody;

    expect(listCalls(stub)).toBe(1);
    expect(later.cached).toBe(true);
    expect(later.agents[0].state).toBe("stalled");
  });
});

describe("AGENT-U: failing soft", () => {
  it("AGENT-U-024: an UNREACHABLE upstream is a visible error, never a 500", async () => {
    // The rule the whole feature is built around: a third party being down
    // must not make Outbound Deck look down. A 5xx here would be the monitor
    // taking out the monitoring.
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(raw).hostname.endsWith("jethatch.example")) throw new Error("ECONNREFUSED");
      return previous(input as RequestInfo, init);
    });

    const res = await fleetApi();
    expect(res.status).toBe(200);
    const body = (await res.json()) as FleetBody;
    expect(body.ok).toBe(false);
    expect(body.configured).toBe(true);
    expect(body.last_error).toContain("jethatch_unreachable");
  });

  it("AGENT-U-025: a REJECTED key says so in words, and does not leak the key", async () => {
    const stub = stubJethatch([], () => new Response("nope", { status: 401 }));
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.ok).toBe(false);
    // "the key was rejected" is an instruction; "upstream said 401" is a
    // number to go look up.
    expect(body.last_error).toBe("jethatch_key_rejected");
    expect(JSON.stringify(body)).not.toContain(JETHATCH_KEY);
    // It gave up after the LIST call rather than trying every agent.
    expect(stub.calls.length).toBe(1);
  });

  it("AGENT-U-026: a failed refresh KEEPS the last known fleet, and dates it", async () => {
    // `checked_at` moves and `observed_at` does not, so the page can still
    // show the fleet while saying the last check failed. The alternative --
    // blanking the list -- throws away the only information there is.
    const stub = stubJethatch(productionish());
    await fleetApi();
    await setCheckedAt(5);

    stub.calls.length = 0;
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(raw).hostname.endsWith("jethatch.example")) throw new Error("ECONNREFUSED");
      return previous(input as RequestInfo, init);
    });

    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.last_error).toContain("jethatch_unreachable");
    expect(body.agents.map((a) => a.name)).toEqual(["Inlu", "Saleout", "Bry", "plqi", "Westi"]);
  });
});

describe("AGENT-U: failing soft, continued", () => {
  it("AGENT-U-027: a failed refresh HOLDS THE TTL, so a bad key is not probed per load", async () => {
    // Rule 2 of the cache. Without it, a rotated key would be retried on every
    // page load -- the monitor becoming the problem it exists to prevent, and
    // doing it against somebody else's rate limit.
    const stub = stubJethatch([], () => new Response("nope", { status: 401 }));
    await fleetApi();
    await fleetApi();
    await fleetApi();
    expect(stub.calls.length).toBe(1);
  });

  it("AGENT-U-028: an UNSET key never calls out at all, and says it is unconfigured", async () => {
    // Fails CLOSED (R-4). "Not deployed yet" and "deployed and broken" are
    // different sentences and the page must not conflate them.
    delete h.env.JETHATCH_API_KEY;
    const stub = stubJethatch(productionish());
    const res = await fleetApi();
    expect(res.status).toBe(200);
    const body = (await res.json()) as FleetBody;
    expect(body.configured).toBe(false);
    expect(body.agents).toEqual([]);
    expect(stub.calls).toEqual([]);
  });

  it("AGENT-U-029: ONE agent's sessions failing does not lose the other four", async () => {
    // A per-agent failure is reported on that agent's row. Dropping the whole
    // page because one call 500'd is the behaviour this feature replaces.
    const stub = stubJethatch(productionish(), (url) =>
      url.searchParams.get("agent_id") === "agent-westi"
        ? new Response("boom", { status: 500 })
        : null,
    );
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.agents.length).toBe(5);
    const westi = body.agents.find((a) => a.name === "Westi");
    expect(westi?.session).toBeNull();
    // Still drawn, and still not accused of being stalled on evidence that was
    // never read: with no session the idle age falls back to `started_at`.
    expect(westi?.state).toBe("quiet");
    // 15 = 1 agent list + 5 sessions + 5 metrics + 4 messages. Was 6 before
    // TASK-004-024 added the metrics and message reads.
    //
    // FOUR messages, not five: Westi's session call failed, so there is no
    // session id to ask about and the call is not attempted. That is the
    // assertion worth keeping here -- a per-agent failure must not cascade
    // into a request against a session this code never learned the id of.
    expect(stub.calls.length).toBe(15);
    expect(stub.calls.filter((c) => c.includes("/messages")).length).toBe(4);
    expect(stub.calls.filter((c) => c.endsWith("/metrics")).length).toBe(5);
  });

  it("AGENT-U-030: an empty fleet is an empty list, not an error", async () => {
    stubJethatch([]);
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.ok).toBe(true);
    expect(body.agents).toEqual([]);
    expect(body.needs_attention).toBe(0);
  });
});

// ═══ TASK-004-024: IS THE ORCHESTRATOR ACTUALLY RUNNING ═════════════════════
//
// The rules are pure functions of (samples, thresholds, now), which is the
// whole reason 0009 stores raw readings. So they are tested with no harness,
// no network and no agent -- the only way to put a value on each side of a
// threshold.

/** A reading taken `agoMin` minutes ago, whose session had last been touched
 *  `sessionAge` minutes before THAT sample was taken.
 *
 *  `sessionAge` is measured from the SAMPLE, not from now, because that is how
 *  the rule reads it: the question is what the session was claiming at the
 *  moment the CPU was read. */
function runSample(agoMin: number, cpu: number | null, sessionAge = 0, sessionId = "s1"): RunSample {
  const at = Date.now() - agoMin * MINUTE;
  return {
    sampled_at: new Date(at).toISOString(),
    cpu_usage: cpu,
    session_updated_at: new Date(at - sessionAge * MINUTE).toISOString(),
    session_id: sessionId,
  };
}

/** N zero-CPU samples one minute apart, session freshly touched at each --
 *  the shape of the twelve-hour incident. Newest first. */
function zeroRun(n: number, sessionAge = 0): RunSample[] {
  return Array.from({ length: n }, (_, i) => runSample(i, 0, sessionAge));
}

const verdict = (samples: RunSample[], status = "running") =>
  runState({ status, samples, cpu_cores_used: null, memory_percent: null }, Date.now());

describe("AGENT-U: the run state, at its boundaries", () => {
  it("AGENT-U-031: ONE zero-CPU sample is NOT a stall -- it is the normal reading", async () => {
    // THE FALSE POSITIVE THIS RULE EXISTS TO AVOID. Saleout (3fe49ab2) and
    // plqi (962b7ae6) both read cpu_usage 0.0 while genuinely idle between
    // cycles. A panel that called one 0.0 a fault would be wrong about most of
    // the fleet most of the time and would be ignored within a day.
    const one = verdict(zeroRun(1));
    expect(one.state).toBe("idle");
    expect(one.zero_streak).toBe(1);

    // And two is still not enough: two readings can both land inside a single
    // quiet gap between two cycles of ordinary work.
    expect(verdict(zeroRun(2)).state).toBe("idle");
  });

  it("AGENT-U-032: N CONSECUTIVE zero-CPU samples ARE a stall", async () => {
    // The incident, reduced to its evidence: the session insisted it was
    // working at every reading, and the CPU was at rest at every reading.
    const stalled = verdict(zeroRun(STALL_SAMPLES));
    expect(stalled.state).toBe("stalled");
    expect(stalled.zero_streak).toBe(STALL_SAMPLES);
    expect(stalled.stall_samples).toBe(STALL_SAMPLES);

    // Asserted AT the boundary from below too, so N cannot be quietly
    // off-by-one: one fewer is still idle.
    expect(verdict(zeroRun(STALL_SAMPLES - 1)).state).toBe("idle");
  });

  it("AGENT-U-033: idle between cycles reads IDLE, not stalled -- the session went quiet too", async () => {
    // The structural reason the rule is safe, and the thing that separates a
    // healthy 0.0 from a broken one. A genuinely idle orchestrator is not
    // writing to its session either, so `updated_at` ages past
    // RUN_ACTIVE_MINUTES and the streak never starts. It takes a session
    // CLAIMING to be mid-work, at every reading, to accumulate one.
    const idle = verdict(zeroRun(STALL_SAMPLES + 2, RUN_ACTIVE_MINUTES + 1));
    expect(idle.state).toBe("idle");
    expect(idle.zero_streak).toBe(0);
    // `idle` is not a fault and carries no reason to explain away.
    expect(idle.reason).toBeNull();
  });

  it("AGENT-U-034: the session-active window is checked AT EACH SAMPLE, not once", async () => {
    // Exactly at RUN_ACTIVE_MINUTES the session still counts as claiming to be
    // active; past it, it does not -- and one sample outside the window breaks
    // the run, because a single burst of activity must not make every older
    // reading look active in retrospect.
    expect(verdict(zeroRun(STALL_SAMPLES, RUN_ACTIVE_MINUTES)).state).toBe("stalled");
    expect(verdict(zeroRun(STALL_SAMPLES, RUN_ACTIVE_MINUTES + 0.01)).state).toBe("idle");

    // Newest two look stalled, the third had a quiet session. Not a stall.
    const mixed = [runSample(0, 0), runSample(1, 0), runSample(2, 0, RUN_ACTIVE_MINUTES + 5)];
    expect(stallStreak(mixed)).toBe(2);
    expect(verdict(mixed).state).toBe("idle");
  });

  it("AGENT-U-035: a BUSY sample breaks the run, and CPU at the threshold is 'at rest'", async () => {
    // At or below CPU_IDLE_PERCENT is at rest; above it is working. A
    // container at rest still shows a fraction of a percent of its own
    // supervisor, which is why the line is not drawn at exactly zero.
    expect(verdict([runSample(0, CPU_IDLE_PERCENT), ...zeroRun(4).slice(1)]).state).toBe("stalled");
    expect(verdict([runSample(0, CPU_IDLE_PERCENT + 0.1), ...zeroRun(4).slice(1)]).state).toBe(
      "working",
    );

    // A busy reading anywhere in the run resets it -- the agent demonstrably
    // did something, so whatever silence came before was not continuous.
    expect(stallStreak([runSample(0, 0), runSample(1, 55), runSample(2, 0), runSample(3, 0)])).toBe(1);
  });

  it("AGENT-U-036: a GAP IN OBSERVATION breaks the run -- consecutive means in time", async () => {
    // Samples are written only when somebody loads the page and the cache is
    // cold, so "the last three rows" can span three days. Three zero readings
    // taken a day apart are three unrelated glimpses of an idle agent, not
    // evidence of a continuous stall.
    const spread = [
      runSample(0, 0),
      runSample(STALL_SAMPLE_MAX_GAP_MINUTES + 1, 0),
      runSample(STALL_SAMPLE_MAX_GAP_MINUTES + 2, 0),
    ];
    expect(stallStreak(spread)).toBe(1);
    expect(verdict(spread).state).toBe("idle");

    // Inside the tolerance, the same three readings do count.
    const close = [
      runSample(0, 0),
      runSample(STALL_SAMPLE_MAX_GAP_MINUTES, 0),
      runSample(STALL_SAMPLE_MAX_GAP_MINUTES * 2, 0),
    ];
    expect(stallStreak(close)).toBe(3);
  });

  it("AGENT-U-037: a NEW SESSION breaks the run -- a fresh loop is not the old one's silence", async () => {
    const restarted = [runSample(0, 0), runSample(1, 0), runSample(2, 0, 0, "s-previous")];
    expect(stallStreak(restarted)).toBe(2);
    expect(verdict(restarted).state).toBe("idle");
  });

  it("AGENT-U-038: an UNREADABLE metric is not an idle one", async () => {
    // The distinction 0009 stores NULL for. If a failed metrics call were
    // flattened into 0.0, an outage in somebody else's API would manufacture a
    // stall on a perfectly healthy fleet -- a monitor inventing the incident
    // it is supposed to detect.
    const unreadable = verdict([runSample(0, null), ...zeroRun(4).slice(1)]);
    expect(unreadable.state).toBe("down");
    expect(unreadable.reason).toBe("metrics_unreachable");
    expect(unreadable.zero_streak).toBe(0);
    expect(unreadable.cpu_usage).toBeNull();
  });

  it("AGENT-U-039: a stopped agent is DOWN, and says which kind of down", async () => {
    expect(verdict(zeroRun(STALL_SAMPLES), "stopped")).toMatchObject({
      state: "down",
      reason: "agent_not_running",
    });
    // A running agent we have never sampled is not accused of being dead --
    // it is reported as unread. Only reachable in the window between this
    // migration landing and the first refresh.
    expect(verdict([])).toMatchObject({ state: "down", reason: "no_reading_yet" });
  });

  it("AGENT-U-040: WORKING is the plain case, and reports the reading it was decided on", async () => {
    const busy = runState(
      { status: "running", samples: [runSample(0, 42.5)], cpu_cores_used: 1.7, memory_percent: 58 },
      Date.now(),
    );
    expect(busy.state).toBe("working");
    expect(busy.reason).toBeNull();
    expect(busy.cpu_usage).toBe(42.5);
    expect(busy.cpu_cores_used).toBe(1.7);
    // Dated, never presented as live: the newest sample can be a minute old.
    expect(busy.sampled_minutes_ago).toBeLessThan(1);
  });
});

describe("AGENT-U: what it said it was doing (best effort)", () => {
  const said = (content: string | null, agoMin = 1, role = "assistant") =>
    orchestratorNote({ role, content, created_at: minutesAgo(agoMin) }, Date.now());

  it("AGENT-U-041: A PARSE FAILURE CANNOT TOUCH THE RUN STATE", async () => {
    // THE LOAD-BEARING PROPERTY OF THIS WHOLE SECTION. These agents report in
    // prose with no contract; the moment somebody rewords a prompt, every
    // pattern stops matching. That must cost a line of decoration and nothing
    // else -- the CPU verdict is a measurement and does not depend on anyone's
    // wording.
    const samples = zeroRun(STALL_SAMPLES);
    // The verdict's DECISION, not its display fields: `sampled_minutes_ago` is
    // a function of the clock and moves between two calls a millisecond apart,
    // which says nothing about the parser.
    const decision = (s: RunSample[]) => {
      const v = verdict(s);
      return { state: v.state, reason: v.reason, zero_streak: v.zero_streak };
    };
    const before = decision(samples);

    // Prose nothing can be pulled out of, prose that is absent, and a message
    // that is not the orchestrator's at all.
    expect(said("ok, carrying on with the thing")?.summary).toBe("");
    expect(said(null)).toBeNull();
    expect(said("Phase 2, claiming 800153", 1, "user")).toBeNull();

    // Same samples, same verdict. The note is computed from a different input
    // and is not an argument to runState() at all.
    expect(decision(samples)).toEqual(before);
    expect(before.state).toBe("stalled");
  });

  it("AGENT-U-042: pulls phase, item, progress and the failed queue out of prose", async () => {
    expect(said("Phase 2, claiming 800153 for enrichment")).toMatchObject({
      phase: 2,
      item: "800153",
      summary: "Phase 2, claiming 800153",
    });
    expect(said("Sweep complete — 395/395 done, failed queue: 1 waiting")).toMatchObject({
      done: 395,
      total: 395,
      failed_waiting: 1,
      summary: "395/395 done, failed queue: 1 waiting",
    });
  });

  it("AGENT-U-043: each pattern fails on its OWN -- a reworded phase keeps the count", async () => {
    // Independent regexes rather than one grammar over the sentence, because
    // the input has no grammar. Half a reading is worth more than none.
    const note = said("Chugging along in stage two. 120/1144 done so far.");
    expect(note?.phase).toBeNull();
    expect(note?.summary).toBe("120/1144 done");
  });

  it("AGENT-U-044: 'Phase 2' is not mistaken for the item being worked on", async () => {
    // The item pattern needs four-plus digits AND a verb in front of it, so
    // the small numbers in "Phase 2" and "395/395" cannot be read as a deal id.
    expect(said("Phase 2, 395/395 done")?.item).toBeNull();
  });

  it("AGENT-U-045: an UNPARSEABLE message still quotes, and the quote is dated", async () => {
    // Nothing matched, so there is no summary to render -- but the sentence
    // itself is still evidence a human can read, and it is labelled with when
    // it was written rather than presented as live state.
    const note = said("Waiting on the enrichment provider to come back.", 4);
    expect(note?.summary).toBe("");
    expect(note?.quote).toBe("Waiting on the enrichment provider to come back.");
    expect(note?.minutes_ago).toBe(4);
    expect(note?.at).toBeTruthy();
  });

  it("AGENT-U-046: a quote too old to mean anything is DROPPED, not shown stale", async () => {
    // Also the backstop for the undocumented message ordering: if upstream
    // paginates oldest-first, the "newest" message we pick is one of the
    // session's first and will be hours stale on any busy session. Dropping it
    // turns a confidently wrong line into a missing one.
    expect(said("Phase 2, claiming 800153", QUOTE_MAX_AGE_MINUTES - 1)).not.toBeNull();
    expect(said("Phase 2, claiming 800153", QUOTE_MAX_AGE_MINUTES + 1)).toBeNull();
  });

  it("AGENT-U-047: takes the headline line and truncates visibly", async () => {
    const note = said(`**Phase 3** — claiming 904881\n\nthen a long tail of detail`);
    expect(note?.quote).toBe("Phase 3 — claiming 904881");
    expect(said("x".repeat(400))?.quote).toMatch(/…$/);
    expect(said("x".repeat(400))?.quote.length).toBeLessThanOrEqual(220);
  });
});

// ── Through the route, with samples that actually accumulate ─────────────────

/** Drives the clock so consecutive reads are real, separate refreshes.
 *
 *  Advancing past FLEET_TTL_SECONDS is what makes the next call a refresh and
 *  therefore a new sample -- the same mechanism production uses. Nothing here
 *  edits the sample table directly: the point is to prove the streak is built
 *  by ordinary page loads. */
function clockFrom(base: number): (ms: number) => void {
  let at = base;
  vi.spyOn(Date, "now").mockImplementation(() => at);
  return (ms: number) => {
    at += ms;
  };
}

const TTL_PLUS = (FLEET_TTL_SECONDS + 1) * 1000;

describe("AGENT-U: the run state, through the route", () => {
  it("AGENT-U-048: three ordinary page loads a minute apart build the stall", async () => {
    // END TO END, the way it happens in production: nobody writes samples by
    // hand, they accumulate because somebody kept the page open. `touch` makes
    // the session report a fresh `updated_at` on every read, which is exactly
    // what the wedged orchestrator did -- "last activity 13s ago" for twelve
    // hours while the box ran nothing.
    const tick = clockFrom(Date.now());
    stubJethatch([fixture("Saleout", {}, {}, { cpu: 0 })], undefined, { touch: true });

    const first = (await (await fleetApi()).json()) as FleetBody;
    expect(first.agents[0].run.state).toBe("idle");
    expect(first.needs_attention).toBe(0);

    tick(TTL_PLUS);
    expect(((await (await fleetApi()).json()) as FleetBody).agents[0].run.state).toBe("idle");

    tick(TTL_PLUS);
    const third = (await (await fleetApi()).json()) as FleetBody;
    expect(third.agents[0].run.state).toBe("stalled");
    expect(third.agents[0].run.zero_streak).toBe(3);

    // AND IT REACHES THE HEADLINE. The agent is `ok` by every health rule --
    // its session is moving, so it is not idle, not errored, not stopped --
    // which is the entire deception. A headline of "all agents working" over a
    // row that says Stalled would be the incident in a smaller font.
    expect(third.agents[0].state).toBe("ok");
    expect(third.run_stalled).toBe(1);
    expect(third.needs_attention).toBe(1);
  });

  it("AGENT-U-049: a CACHE HIT takes no sample, so refreshing cannot fake a stall", async () => {
    // What makes STALL_SAMPLES readable as a duration. Ten page loads in a
    // minute must not be able to manufacture ten readings of one instant.
    const tick = clockFrom(Date.now());
    const stub = stubJethatch([fixture("Saleout", {}, {}, { cpu: 0 })], undefined, { touch: true });

    for (let i = 0; i < 6; i += 1) await fleetApi();
    expect(listCalls(stub)).toBe(1);
    expect(((await (await fleetApi()).json()) as FleetBody).agents[0].run.zero_streak).toBe(1);

    // Only the clock moving past the TTL buys another sample.
    tick(TTL_PLUS);
    await fleetApi();
    expect(listCalls(stub)).toBe(2);
    expect(((await (await fleetApi()).json()) as FleetBody).agents[0].run.zero_streak).toBe(2);
  });

  it("AGENT-U-050: a genuinely idle agent never trips it, however long you watch", async () => {
    // Saleout and plqi, between cycles, sampled well past N. The session is
    // NOT touched (no `touch`), so it ages out of the active window and the
    // streak never starts. This is the case the whole N-sample rule exists to
    // not break.
    const tick = clockFrom(Date.now());
    stubJethatch([fixture("plqi", {}, { updated_at: minutesAgo(9) }, { cpu: 0 })]);

    for (let i = 0; i < STALL_SAMPLES + 3; i += 1) {
      await fleetApi();
      tick(TTL_PLUS);
    }
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.agents[0].run.state).toBe("idle");
    expect(body.agents[0].run.zero_streak).toBe(0);
    expect(body.needs_attention).toBe(0);
    expect(body.run_stalled).toBe(0);
  });

  it("AGENT-U-051: UNREACHABLE METRICS degrade visibly -- a 200 that says so, not a 500", async () => {
    // One agent's metrics 503. The page is still 200, the other agents still
    // draw, and the affected row says its CPU could not be read rather than
    // claiming the agent is dead or silently reporting it as idle.
    stubJethatch([fixture("Westi"), fixture("Bry", {}, {}, { cpu: null })]);
    const res = await fleetApi();
    expect(res.status).toBe(200);

    const body = (await res.json()) as FleetBody;
    expect(body.ok).toBe(true);
    expect(body.agents.length).toBe(2);
    const bry = body.agents.find((a) => a.name === "Bry");
    expect(bry?.run).toMatchObject({ state: "down", reason: "metrics_unreachable", cpu_usage: null });
    // Not counted as needing attention: that is OUR call failing, not an agent
    // in trouble, and six rows crying outage over an API blip is noise.
    expect(body.needs_attention).toBe(0);
    // Its neighbour is unaffected.
    expect(body.agents.find((a) => a.name === "Westi")?.run.state).toBe("idle");
  });

  it("AGENT-U-052: the quote rides along, and its absence changes nothing", async () => {
    stubJethatch([
      fixture("Westi", {}, {}, { cpu: 12, says: { content: "Phase 2, claiming 800153" } }),
      fixture("Bry", {}, {}, { cpu: 12, says: null }),
    ]);
    const body = (await (await fleetApi()).json()) as FleetBody;

    expect(body.agents.find((a) => a.name === "Westi")?.note?.summary).toBe(
      "Phase 2, claiming 800153",
    );
    // No message to quote: the field is null and the row simply has no line.
    // Both agents still have the run state they were measured into.
    expect(body.agents.find((a) => a.name === "Bry")?.note).toBeNull();
    expect(body.agents.every((a) => a.run.state === "working")).toBe(true);
  });

  it("AGENT-U-053: a stalled orchestrator SORTS ABOVE the healthy rows", async () => {
    // The sort is the point of the page. A stalled orchestrator is usually
    // `ok` by the health rules, so without a lift it would sort to the bottom
    // underneath the green ones -- the exact failure the sort exists to stop.
    const tick = clockFrom(Date.now());
    stubJethatch(
      [fixture("Aaa", {}, {}, { cpu: 30 }), fixture("Zzz", {}, {}, { cpu: 0 })],
      undefined,
      { touch: true, only: "agent-zzz" },
    );

    for (let i = 0; i < STALL_SAMPLES - 1; i += 1) {
      await fleetApi();
      tick(TTL_PLUS);
    }
    const body = (await (await fleetApi()).json()) as FleetBody;
    expect(body.agents[0].name).toBe("Zzz");
    expect(body.agents[0].run.state).toBe("stalled");
    expect(body.agents[0].state).toBe("ok");
  });
});
