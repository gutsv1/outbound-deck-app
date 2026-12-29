// DIR-U-008 (QA) -- partial delivery: one 404 is recorded per
// agent and the others still land.
//
// AC (TASK-003-003 / spec §4.5, §7.4, §14): 6 targets, the stub answers 404 for
// one session -> HTTP 200 {ok, recorded, directive_id, delivered:5, failed:1,
// skipped:0}; that agent's row ok=0 skipped=0 error 'jethatch_session_not_found';
// sdr_directives counts equal the response; 6 delivery rows total.
//
// Pinned here beyond the AC (the per-agent ledger):
//   - the 404 on the FIRST agent in send order, the LAST, and two in the middle;
//   - exactly one POST and one ledger row per agent -- NO retry within the send
//     (the stub answers 404 then 201 for a dead session, so a retry would show
//     up as a second POST and a delivered row);
//   - the other agents still deliver, in lane order, ok=1 with message_id;
//   - the directive row is written once; its counts === the response;
//   - cooldown starts only for delivered agents; the failed agent is available
//     at once and a resend to it alone delivers (new directive id);
//   - GET /api/directives history carries the per-agent rows (the SPA's chips)
//     and the counts.
// TASK-005-178 (DIR-U-033) and TASK-005-182 (DIR-U-032) touched a single 404;
// this suite owns the per-agent ledger contract.
// THE REAL JETHATCH API IS NEVER CALLED: stubbed by hostname. Keys are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, type FleetSnapshot } from "../agents";
import { DIRECTIVE_COOLDOWN_MINUTES, DIRECTIVE_SEND_GAP_MS } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key-008";
const ADMIN = "qa.rae+dir008@westpeak.example";
const T0 = Date.parse("2026-10-02T15:10:00.000Z");
const SLOW = 30_000;

// Lane order = sdr_lanes.sort_order = send order.
const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
type Lane = (typeof LANES)[number];
const agentId = (l: string) => `00000000-0000-4000-8000-${l.padStart(12, "0")}`;
const sess = (l: string) => `sess-orch-${l}`;

function snapshot(at: Date): FleetSnapshot {
  const now = at.toISOString();
  return {
    agents: LANES.map((lane) => ({
      agent: {
        id: agentId(lane), organization_id: "org-1", name: lane, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: sess(lane), agent_id: agentId(lane), user_id: "user-1", title: `${lane} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface Post { session: string; content: string; at: number }

/** Per-session programmable JetHatch: `script[session]` is a queue of statuses
 *  consumed one per POST; when empty the session answers 201. Records every POST. */
function stubJethatch(script: Map<string, number[]>): Post[] {
  const posts: Post[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "POST" || typeof init?.body !== "string") throw new Error("unexpected JetHatch call " + method);
    const m = /\/chat\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if (!m) throw new Error("unexpected JetHatch path " + url.pathname);
    const session = decodeURIComponent(m[1]);
    posts.push({ session, content: (JSON.parse(init.body) as { content: string }).content, at: Date.now() });
    const status = script.get(session)?.shift() ?? 201;
    if (status === 404) return new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });
    return new Response(JSON.stringify({ id: `msg-${session}-${posts.length}` }), {
      status, headers: { "Content-Type": "application/json" },
    });
  });
  return posts;
}

interface Delivery { id: number; directive_id: number; agent_id: string; agent_name: string | null; lane: string;
  session_id: string | null; ok: number; skipped: number; error: string | null; message_id: string | null; sent_at: string }
interface Target { lane: string; available: boolean; blocked: string | null; cooldown_minutes: number | null;
  session: { id: string } | null; last: Delivery | null }
interface Hist { id: number; delivered: number; failed: number; skipped: number; message: string;
  deliveries: Delivery[] }

let h: AuthHarness;
let admin: string;
let posts: Post[];
const script = new Map<string, number[]>();

beforeEach(async () => {
  script.clear();
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: ADMIN, role: "admin", client_id: null }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
  posts = stubJethatch(script);
});

afterEach(async () => {
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A dead session: 404 on the first POST, 201 if anyone dared to ask again. */
const dead = (...lanes: Lane[]) => { for (const l of lanes) script.set(sess(l), [404, 201]); };

async function send(targets: "all" | string[]) {
  const res = await h.api("POST", "/api/directives", {
    cookie: admin, body: JSON.stringify({ body: "## Inbound replies\n1. Answer within 4h", targets, confirmed: true }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const deliveries = async (id: number) => (await h.env.DB.prepare(
  "SELECT rowid AS id, directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at FROM sdr_directive_deliveries WHERE directive_id = ? ORDER BY rowid",
).bind(id).all<Delivery>()).results ?? [];
const directiveRows = async () => (await h.env.DB.prepare(
  "SELECT id, delivered, failed, skipped FROM sdr_directives ORDER BY id",
).all<{ id: number; delivered: number; failed: number; skipped: number }>()).results ?? [];
const totalDeliveries = async () => Number((await h.env.DB.prepare(
  "SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first<{ n: number }>())?.n ?? 0);

async function getDirectives() {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  expect(res.status).toBe(200);
  return await res.json() as { targets: Target[]; history: Hist[]; limits: { sent_today: number } };
}

/** The whole per-agent contract for one all-six send with `failedLanes` 404ing. */
async function checkPartial(failedLanes: Lane[]) {
  dead(...failedLanes);
  const okLanes = LANES.filter((l) => !failedLanes.includes(l));
  const out = await send("all");

  // Response: 200, counts + per-agent deliveries[] (F90).
  expect(out.status).toBe(200);
  expect(out.body).toMatchObject({
    ok: true, recorded: true, directive_id: 1,
    delivered: okLanes.length, failed: failedLanes.length, skipped: 0,
  });

  // One POST per agent, in lane order; no retry of the 404 within the send.
  expect(posts.map((p) => p.session)).toEqual(LANES.map(sess));
  for (const l of failedLanes) expect(posts.filter((p) => p.session === sess(l))).toHaveLength(1);
  // The dead sessions' second scripted answer (201) was never consumed.
  for (const l of failedLanes) expect(script.get(sess(l))).toEqual([201]);

  // Directive row written once; its counts === the response.
  expect(await directiveRows()).toEqual([
    { id: 1, delivered: okLanes.length, failed: failedLanes.length, skipped: 0 },
  ]);

  // Six ledger rows, one per agent, in send order. sent_at is the real time
  // each post resolved (F87), and only Date is faked here, so all read T0.
  const rows = await deliveries(1);
  expect(rows).toHaveLength(6);
  expect(await totalDeliveries()).toBe(6);
  expect(rows.map((r) => r.lane)).toEqual([...LANES]);
  expect(new Set(rows.map((r) => r.agent_id)).size).toBe(6);
  for (const r of rows) expect(r.sent_at).toBe(new Date(T0).toISOString());
  for (const r of rows) {
    expect(r.agent_id).toBe(agentId(r.lane));
    expect(r.session_id).toBe(sess(r.lane));
    if (failedLanes.includes(r.lane as Lane)) {
      expect(r).toMatchObject({ ok: 0, skipped: 0, error: "jethatch_session_not_found", message_id: null });
    } else {
      expect(r).toMatchObject({ ok: 1, skipped: 0, error: null });
      expect(r.message_id).toMatch(new RegExp(`^msg-${sess(r.lane)}-\\d$`));
    }
  }

  // GET: cooldown only for delivered agents; failed agents available at once.
  const got = await getDirectives();
  expect(got.limits.sent_today).toBe(okLanes.length);
  for (const t of got.targets) {
    if (failedLanes.includes(t.lane as Lane)) {
      expect(t).toMatchObject({ available: true, blocked: null, cooldown_minutes: null, session: { id: sess(t.lane) } });
      expect(t.last).toMatchObject({ directive_id: 1, ok: 0, error: "jethatch_session_not_found" });
    } else {
      expect(t).toMatchObject({ available: false, blocked: "cooldown", cooldown_minutes: DIRECTIVE_COOLDOWN_MINUTES, session: null });
      expect(t.last).toMatchObject({ directive_id: 1, ok: 1, error: null });
    }
  }

  // History: the counts and the per-agent rows the chips render from.
  expect(got.history).toHaveLength(1);
  const hist = got.history[0];
  expect(hist).toMatchObject({ id: 1, delivered: okLanes.length, failed: failedLanes.length, skipped: 0 });
  expect(hist.deliveries).toHaveLength(6);
  // As shipped, history orders deliveries by agent_name.
  expect(hist.deliveries.map((d) => d.lane)).toEqual([...LANES].sort());
  for (const d of hist.deliveries) {
    const failed = failedLanes.includes(d.lane as Lane);
    expect(d).toMatchObject({
      directive_id: 1, agent_name: d.lane, session_id: sess(d.lane), skipped: 0,
      ok: failed ? 0 : 1, error: failed ? "jethatch_session_not_found" : null,
    });
  }
  return { okLanes };
}

describe("DIR-U-008: partial delivery is recorded per agent", () => {
  it("DIR-U-008 AC: one 404 on the LAST agent (bry) -> 200 {5,1,0}; bry ok=0 jethatch_session_not_found; 6 rows", async () => {
    await checkPartial(["bry"]);
  }, SLOW);

  it("DIR-U-008 one 404 on the FIRST agent (westi): the five after it still deliver in order", async () => {
    await checkPartial(["westi"]);
  }, SLOW);

  it("DIR-U-008 two 404s (salein, inlu): each recorded once, the four others deliver", async () => {
    await checkPartial(["salein", "inlu"]);
  }, SLOW);

  it("DIR-U-008 two 404s on the first AND last (westi, bry): the middle four deliver", async () => {
    await checkPartial(["westi", "bry"]);
  }, SLOW);

  it("DIR-U-008 the failed agent can be resent at once; the resend is a new directive with one row", async () => {
    await checkPartial(["plqi"]);
    posts.length = 0;
    // The first send's synthetic sent_at runs to T0 + 5 gaps; a real resend
    // cannot start before the first send finished. Well inside the cooldown.
    vi.setSystemTime(new Date(T0 + 6 * DIRECTIVE_SEND_GAP_MS));
    // Session is alive again (stub queue now [201]). No cooldown on a failure.
    const out = await send(["plqi"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: true, directive_id: 2, delivered: 1, failed: 0, skipped: 0 });
    expect(posts.map((p) => p.session)).toEqual([sess("plqi")]);
    const rows = await deliveries(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lane: "plqi", ok: 1, skipped: 0, error: null, session_id: sess("plqi") });
    // The first directive's ledger is untouched.
    expect((await deliveries(1)).find((r) => r.lane === "plqi")).toMatchObject({ ok: 0, error: "jethatch_session_not_found" });
    expect(await directiveRows()).toEqual([
      { id: 1, delivered: 5, failed: 1, skipped: 0 },
      { id: 2, delivered: 1, failed: 0, skipped: 0 },
    ]);
    // Now plqi is on cooldown too.
    const got = await getDirectives();
    expect(got.targets.find((t) => t.lane === "plqi")).toMatchObject({ blocked: "cooldown", available: false });
    expect(got.history.map((x) => x.id)).toEqual([2, 1]);
  }, SLOW);

  it("DIR-U-008 an immediate resend to all: delivered agents skip on cooldown, only the failed one is posted to", async () => {
    await checkPartial(["saleout"]);
    posts.length = 0;
    vi.setSystemTime(new Date(T0 + 6 * DIRECTIVE_SEND_GAP_MS));
    const out = await send("all");
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: true, directive_id: 2, delivered: 1, failed: 0, skipped: 5 });
    expect(posts.map((p) => p.session)).toEqual([sess("saleout")]);
    const rows = await deliveries(2);
    expect(rows).toHaveLength(6);
    for (const r of rows) {
      if (r.lane === "saleout") expect(r).toMatchObject({ ok: 1, skipped: 0, error: null, session_id: sess("saleout") });
      else expect(r).toMatchObject({ ok: 0, skipped: 1, error: "cooldown", session_id: null, message_id: null });
    }
  }, SLOW);
});
