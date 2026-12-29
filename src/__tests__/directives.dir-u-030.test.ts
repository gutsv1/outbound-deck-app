// DIR-U-030 (QA) -- responses never leak the JetHatch key, and
// the 409 no_targets_available explains every blocked target.
//
// Every directives response path is driven through the real router as an
// ADMIN (createAuthHarness + sessionFor): GET list, successful POST, partial
// delivery, upstream 4xx/5xx/timeout (including a stub that ECHOES the
// Authorization header back in its error body), validation refusals, 429
// daily cap, 503 unconfigured / D1-unusable, and the 409. For each one the
// fake key -- and any "Bearer <key>" value -- is searched for in the response
// body, every response header, every sdr_directives / sdr_directive_deliveries
// row, and everything written to the console.
//
// The 409 cases build every blocked reason resolveTargets() knows from STATE,
// not from a fixture of the answer: agent missing from the snapshot, agent
// renamed upstream, stale snapshot without a fresh sample, no session, a
// non-orchestrator session, a stopped agent, and a cooldown primed by a real
// earlier POST. `unconfigured` cannot reach a 409 (POST is 503 first) and
// `daily_cap` cannot either (POST is 429 first); both are pinned on their own
// paths below.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED. Keys are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";
import { SESSION_COOKIE } from "../types";
import { postSessionMessage, redactDetail } from "../jethatch";

const KEY = "qa-fake-key-7f3c";
const BEARER = `Bearer ${KEY}`;

const FLEET = [
  { lane: "westi", id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi" },
  { lane: "saleout", id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout" },
  { lane: "salein", id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein" },
  { lane: "plqi", id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi" },
  { lane: "inlu", id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu" },
  { lane: "bry", id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry" },
];
const LANES = FLEET.map((f) => f.lane);
const sessOf = (id: string) => "sess-" + id.slice(0, 8);

type AgentOver = { omit?: boolean; name?: string; status?: string; session?: "orchestrator" | "chat" | null };

function snapshot(over: Record<string, AgentOver> = {}, at = new Date()): FleetSnapshot {
  const now = at.toISOString();
  return {
    agents: FLEET.filter((f) => !over[f.lane]?.omit).map((f) => {
      const o = over[f.lane] ?? {};
      const kind = o.session === undefined ? "orchestrator" : o.session;
      return {
        agent: {
          id: f.id, organization_id: "org-1", name: o.name ?? f.name, status: o.status ?? "running", cores: 4,
          memory: 16, error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
        },
        session: kind === null ? null : {
          id: sessOf(f.id), agent_id: f.id, user_id: "user-1",
          title: kind === "orchestrator" ? `${f.name} SDR orchestrator` : `${f.name} ad-hoc chat`,
          token_used: 1, token_max: 200_000, tool_call_count: 1,
          active_orchestrator_skill_id: kind === "orchestrator" ? "skill-sdr" : null,
          created_at: now, updated_at: now,
        },
        session_error: null, metrics: null, message: null,
      };
    }),
  } as unknown as FleetSnapshot;
}

type Behaviour = { status: number; body: string; type?: string } | { throws: () => unknown };
interface JhCall { method: string; path: string; auth: string | null; body?: string }

/** By-origin JetHatch stub. Default per POST: 201 {id}. `per` maps a session
 *  id to a failure. GETs answer an empty page (directives must never GET). */
function stubJethatch(per: Record<string, Behaviour> = {}): { calls: JhCall[]; posts: JhCall[] } {
  const calls: JhCall[] = [];
  const posts: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const auth = new Headers(init?.headers).get("Authorization");
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, auth,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method === "GET") {
      return new Response(JSON.stringify({ data: [], next_cursor: null }), { status: 200 });
    }
    posts.push(call);
    const sid = url.pathname.split("/")[5] ?? "";
    const b = per[sid];
    if (b && "throws" in b) throw b.throws();
    if (b) return new Response(b.body, { status: b.status, headers: { "Content-Type": b.type ?? "text/plain" } });
    return new Response(JSON.stringify({ id: "msg-" + posts.length }), {
      status: 201, headers: { "Content-Type": "application/json" },
    });
  });
  return { calls, posts };
}

let h: AuthHarness;
let admin: string;
let consoleLines: string[];
let leaks: string[];

/** Records every place the key or its bearer value shows up. */
function scan(where: string, text: string): void {
  if (text.includes(KEY)) leaks.push(`${where}: contains key`);
  if (text.includes(BEARER)) leaks.push(`${where}: contains bearer`);
}

interface Out { status: number; text: string; json: any; headers: Record<string, string> }

async function send(method: string, body?: unknown, rawBody?: string, label = ""): Promise<Out> {
  const res = rawBody !== undefined
    ? await h.fetch(new Request("https://outbound-deck.test/api/directives", {
      method, headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${admin}` }, body: rawBody,
    }))
    : await h.api(method, "/api/directives", { cookie: admin, body });
  const text = await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  const tag = `${method} ${label || res.status}`;
  scan(`${tag} body`, text);
  scan(`${tag} headers`, JSON.stringify(headers));
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* scanned as text */ }
  return { status: res.status, text, json, headers };
}

async function dumpTables(): Promise<{ directives: any[]; deliveries: any[] }> {
  const d = await h.env.DB.prepare("SELECT * FROM sdr_directives ORDER BY id").all();
  const r = await h.env.DB.prepare("SELECT * FROM sdr_directive_deliveries ORDER BY directive_id, agent_id").all();
  return { directives: d.results ?? [], deliveries: r.results ?? [] };
}

async function scanD1(): Promise<{ directives: any[]; deliveries: any[] }> {
  const t = await dumpTables();
  for (const row of t.directives) scan(`D1 sdr_directives#${row.id}`, JSON.stringify(row));
  for (const row of t.deliveries) scan(`D1 sdr_directive_deliveries ${row.lane}`, JSON.stringify(row));
  return t;
}

function scanConsole(): void {
  consoleLines.forEach((l, i) => scan(`console[${i}]`, l));
}

const BODY = "## QA directive\nKeep replying within 4h.";
const ALL = { body: BODY, targets: "all", confirmed: true };

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = KEY;
  h.env.PIPEDRIVE_API_TOKEN = "qa-fake-pipedrive-token";
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  stubPipedrive();
  leaks = [];
  consoleLines = [];
  for (const m of ["log", "warn", "error", "info"] as const) {
    const orig = console[m].bind(console);
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" "));
      void orig;
    });
  }
});

afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Leak scan over every response path ──────────────────────────────────────

describe("DIR-U-030: the key never leaves the Worker", () => {
  it("DIR-U-030: GET 200 -> POST all 200 -> GET history: key sent upstream, absent from every response, header, D1 row and log", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    const before = await send("GET");
    expect(before.status).toBe(200);
    expect(before.json.snapshot.configured).toBe(true);
    const post = await send("POST", ALL);
    expect(post.status).toBe(200);
    expect(post.json).toMatchObject({ ok: true, recorded: true, delivered: 6, failed: 0, skipped: 0 });
    // The key WAS in play: every upstream POST carried it as a bearer header.
    expect(jh.posts).toHaveLength(6);
    expect(jh.posts.every((p) => p.auth === BEARER)).toBe(true);
    const after = await send("GET");
    expect(after.status).toBe(200);
    expect(after.json.history).toHaveLength(1);
    await scanD1();
    scanConsole();
    expect(leaks).toEqual([]);
  }, 20_000);

  it("DIR-U-030: validation refusals (bad_json, confirmation, empty, too long, bad chars, bad targets) -- no key, no rows, no calls", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    const bad = await send("POST", undefined, "{not json " + KEY);
    expect(bad.status).toBe(400);
    expect(bad.json).toEqual({ ok: false, error: "bad_json" });
    const cases: [unknown, string][] = [
      [{ ...ALL, confirmed: false }, "confirmation_required"],
      [{ ...ALL, confirmed: "true" }, "confirmation_required"],
      [{ ...ALL, body: "   " }, "directive_empty"],
      [{ ...ALL, body: "a".repeat(4097) }, "directive_too_long"],
      [{ ...ALL, body: "x\u0007y" }, "directive_bad_chars"],
      [{ ...ALL, targets: [] }, "targets_invalid"],
      [{ ...ALL, targets: "some" }, "targets_invalid"],
      [{ ...ALL, targets: ["BAD LANE!"] }, "targets_invalid"],
      [{ ...ALL, targets: [7] }, "targets_invalid"],
    ];
    const statuses: Record<string, number> = {};
    for (const [body, code] of cases) {
      const out = await send("POST", body, undefined, code);
      expect([400, 422]).toContain(out.status);
      expect(out.json.ok).toBe(false);
      expect(out.json.error).toBe(code);
      statuses[code] = out.status;
    }
    // Spec 4.5: 400 for every refusal (F51, fix round 4).
    expect(statuses).toEqual({
      confirmation_required: 400, directive_empty: 400, directive_too_long: 400,
      directive_bad_chars: 400, targets_invalid: 400,
    });
    expect(jh.calls).toEqual([]);
    const t = await scanD1();
    expect(t).toEqual({ directives: [], deliveries: [] });
    scanConsole();
    expect(leaks).toEqual([]);
  });

  // Upstream answers an error AND echoes the request's Authorization header in
  // its body -- what a debugging proxy, a WAF page or a verbose framework
  // error does. Statuses other than 401/403/404/429 fall through to
  // `jethatch_${status}: ${raw}` in postSessionMessage().
  for (const status of [400, 422, 500, 502, 503, 504]) {
    it(`DIR-U-030: upstream ${status} echoing "Authorization: Bearer <key>" -> recorded failure, key in no response/header/D1 row/log`, async () => {
      await recordFleet(h.env, snapshot(), new Date());
      const westi = sessOf(FLEET[0].id);
      const jh = stubJethatch({
        [westi]: { status, body: `upstream error; request headers: {"Authorization": "${BEARER}"} token=${KEY}` },
      });
      const post = await send("POST", { ...ALL, targets: ["westi"] }, undefined, `echo-${status}`);
      expect(post.status).toBe(200);
      expect(post.json).toMatchObject({ ok: true, recorded: true, delivered: 0, failed: 1, skipped: 0 });
      expect(jh.posts).toHaveLength(1);
      expect(jh.posts[0].auth).toBe(BEARER);
      const t = await scanD1();
      expect(t.deliveries).toHaveLength(1);
      expect(String(t.deliveries[0].error)).toMatch(new RegExp(`^jethatch_${status}`));
      await send("GET", undefined, undefined, `history-after-${status}`);
      scanConsole();
      expect(leaks).toEqual([]);
    });
  }

  it("DIR-U-030: partial delivery -- 201 / 403 echo / 404 / 429 echo / timeout / network error: named details, no key anywhere", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const s = FLEET.map((f) => sessOf(f.id));
    const echo = `denied for ${BEARER}`;
    const jh = stubJethatch({
      [s[1]]: { status: 403, body: echo },
      [s[2]]: { status: 404, body: echo },
      [s[3]]: { status: 429, body: echo },
      [s[4]]: { throws: () => new DOMException("The operation was aborted due to timeout", "TimeoutError") },
      [s[5]]: { throws: () => new TypeError("fetch failed") },
    });
    const post = await send("POST", ALL, undefined, "partial");
    expect(post.status).toBe(200);
    expect(post.json).toMatchObject({ ok: true, recorded: true, directive_id: 1, delivered: 1, failed: 5, skipped: 0 });
    expect(jh.posts).toHaveLength(6);
    const t = await scanD1();
    const byLane = Object.fromEntries(t.deliveries.map((d) => [d.lane, d.error]));
    expect(byLane).toEqual({
      westi: null,
      saleout: "jethatch_key_rejected",
      salein: "jethatch_session_not_found",
      plqi: "jethatch_rate_limited",
      inlu: "jethatch_unreachable: TimeoutError: The operation was aborted due to timeout",
      bry: "jethatch_unreachable: TypeError: fetch failed",
    });
    const get = await send("GET", undefined, undefined, "history-partial");
    expect(get.json.history[0].deliveries).toHaveLength(6);
    scanConsole();
    expect(leaks).toEqual([]);
  }, 20_000);

  it("DIR-U-030: a thrown fetch error whose message carries the bearer is not surfaced to the client or D1", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    stubJethatch({
      [sessOf(FLEET[0].id)]: { throws: () => new Error(`connect ECONNRESET (Authorization: ${BEARER})`) },
    });
    const post = await send("POST", { ...ALL, targets: ["westi"] }, undefined, "throw-echo");
    expect(post.status).toBe(200);
    expect(post.json).toMatchObject({ delivered: 0, failed: 1 });
    await scanD1();
    await send("GET", undefined, undefined, "history-throw-echo");
    scanConsole();
    expect(leaks).toEqual([]);
  });

  it("DIR-U-030: 429 directive_daily_cap and GET daily_cap rows -- no key", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    const now = new Date().toISOString();
    await h.env.DB.prepare(
      "INSERT INTO sdr_directives (author, created_at, target_mode, targets_json, body, message) VALUES ('seed@x', ?, 'all', '\"all\"', 'b', 'm')",
    ).bind(now).run();
    for (let i = 0; i < 20; i++) {
      await h.env.DB.prepare(
        "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (1, ?, 'X', 'westi', 's', 1, 0, NULL, 'm', ?)",
      ).bind("seed-agent-" + i, now).run();
    }
    const post = await send("POST", ALL, undefined, "cap");
    expect(post.status).toBe(429);
    expect(post.json).toEqual({ ok: false, error: "directive_daily_cap", sent_today: 20 });
    const get = await send("GET", undefined, undefined, "cap");
    expect(get.json.targets.map((t: any) => t.blocked)).toEqual(Array(6).fill("daily_cap"));
    expect(jh.posts).toEqual([]);
    await scanD1();
    scanConsole();
    expect(leaks).toEqual([]);
  });

  it("DIR-U-030: 503 jethatch_unconfigured (key unset) and GET blocked:unconfigured", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    h.env.JETHATCH_API_KEY = undefined;
    const post = await send("POST", ALL, undefined, "unconfigured");
    expect(post.status).toBe(503);
    expect(post.json).toEqual({ ok: false, error: "jethatch_unconfigured" });
    const get = await send("GET", undefined, undefined, "unconfigured");
    expect(get.json.snapshot.configured).toBe(false);
    expect(get.json.targets.map((t: any) => t.blocked)).toEqual(Array(6).fill("unconfigured"));
    expect(jh.calls).toEqual([]);
    expect(await scanD1()).toEqual({ directives: [], deliveries: [] });
    expect(leaks).toEqual([]);
  });

  it("DIR-U-030: 503 directives_unavailable when D1 is unusable -- fixed body, no internals, no key", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    await h.env.DB.prepare("DROP TABLE sdr_directive_deliveries").run();
    const post = await send("POST", ALL, undefined, "d1-down");
    expect(post.status).toBe(503);
    expect(post.text).toBe(JSON.stringify({ ok: false, error: "directives_unavailable" }));
    const get = await send("GET", undefined, undefined, "d1-down");
    expect(get.status).toBe(503);
    expect(get.text).toBe(JSON.stringify({ ok: false, error: "directives_unavailable" }));
    expect(jh.posts).toEqual([]);
    scanConsole();
    expect(leaks).toEqual([]);
  });
});

// ── The 409 ─────────────────────────────────────────────────────────────────

function target409(t: any) {
  return { lane: t.lane, available: t.available, blocked: t.blocked, cooldown_minutes: t.cooldown_minutes };
}

describe("DIR-U-030: the 409 explains every blocked target", () => {
  it("DIR-U-030: AC literal -- all six on cooldown after a real send -> 409, 6 targets each blocked:cooldown, nothing sent or written", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    expect((await send("POST", ALL, undefined, "prime")).status).toBe(200);
    const rowsBefore = await dumpTables();
    const postsBefore = jh.posts.length;
    const out = await send("POST", ALL, undefined, "all-cooldown");
    expect(out.status).toBe(409);
    expect(out.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(out.json)).toEqual(["ok", "error", "targets"]);
    expect(out.json.ok).toBe(false);
    expect(out.json.error).toBe("no_targets_available");
    expect(out.json.targets).toHaveLength(6);
    expect(out.json.targets.map(target409)).toEqual(
      LANES.map((lane) => ({ lane, available: false, blocked: "cooldown", cooldown_minutes: 10 })),
    );
    for (const t of out.json.targets) {
      expect(Object.keys(t).sort()).toEqual(
        ["agent", "available", "blocked", "cooldown_minutes", "label", "lane", "last", "last_delivered", "session"],
      );
      expect(t.last).toMatchObject({ directive_id: 1, ok: 1, error: null });
    }
    expect(jh.posts.length).toBe(postsBefore);
    expect(await dumpTables()).toEqual(rowsBefore);
    await scanD1();
    scanConsole();
    expect(leaks).toEqual([]);
  }, 20_000);

  it("DIR-U-030: one target per distinct reason -> 409 lists all six with their specific reason; nothing sent, nothing written", async () => {
    // Prime inlu's cooldown with a real one-agent send while the rest are broken.
    const broken: Record<string, AgentOver> = {
      westi: { omit: true },                 // agent missing from the snapshot
      saleout: { session: null },            // agent present, no session at all
      salein: { session: "chat" },           // newest session is not an orchestrator
      plqi: { status: "stopped" },           // orchestrator session, agent stopped
      bry: { name: "Bry v2" },               // renamed upstream -> no lane match
    };
    await recordFleet(h.env, snapshot(broken), new Date());
    const jh = stubJethatch();
    const prime = await send("POST", { ...ALL, targets: ["inlu"] }, undefined, "prime-inlu");
    expect(prime.status).toBe(200);
    expect(prime.json).toMatchObject({ delivered: 1, failed: 0 });
    const rowsBefore = await dumpTables();
    const postsBefore = jh.posts.length;

    const out = await send("POST", ALL, undefined, "every-reason");
    expect(out.status).toBe(409);
    expect(out.json.error).toBe("no_targets_available");
    expect(out.json.targets.map(target409)).toEqual([
      { lane: "westi", available: false, blocked: "agent_not_in_snapshot", cooldown_minutes: null },
      { lane: "saleout", available: false, blocked: "no_orchestrator_session", cooldown_minutes: null },
      { lane: "salein", available: false, blocked: "no_orchestrator_session", cooldown_minutes: null },
      { lane: "plqi", available: false, blocked: "agent_not_running", cooldown_minutes: null },
      { lane: "inlu", available: false, blocked: "cooldown", cooldown_minutes: 10 },
      { lane: "bry", available: false, blocked: "agent_not_in_snapshot", cooldown_minutes: null },
    ]);
    const byLane = Object.fromEntries(out.json.targets.map((t: any) => [t.lane, t]));
    // F63: a lane with no agent reports a null agent, not a "lane:<key>" placeholder marked running.
    expect(byLane.westi.agent).toEqual({ id: null, name: null, status: null });
    expect(byLane.westi.session).toBeNull();
    expect(byLane.saleout.session).toBeNull();
    expect(byLane.plqi.agent.status).toBe("stopped");
    expect(byLane.inlu.last).toMatchObject({ lane: "inlu", ok: 1 });
    // The same picture the page draws from GET.
    const get = await send("GET", undefined, undefined, "every-reason");
    expect(get.json.targets.map(target409)).toEqual(out.json.targets.map(target409));
    expect(jh.posts.length).toBe(postsBefore);
    expect(await dumpTables()).toEqual(rowsBefore);
    await scanD1();
    scanConsole();
    expect(leaks).toEqual([]);
  }, 20_000);

  it("DIR-U-030: stale snapshot (20 min) with only stale run samples -> 409, every lane agent_not_in_snapshot", async () => {
    const old = new Date(Date.now() - 20 * 60_000);
    await recordFleet(h.env, snapshot({}, old), old);
    for (const f of FLEET) {
      await h.env.DB.prepare(
        "INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id) VALUES (?, ?, 5, ?, ?)",
      ).bind(f.id, old.toISOString(), old.toISOString(), sessOf(f.id)).run();
    }
    const jh = stubJethatch();
    const out = await send("POST", ALL, undefined, "stale");
    expect(out.status).toBe(409);
    expect(out.json.targets.map(target409)).toEqual(
      LANES.map((lane) => ({ lane, available: false, blocked: "agent_not_in_snapshot", cooldown_minutes: null })),
    );
    expect(jh.posts).toEqual([]);
    expect(await dumpTables()).toEqual({ directives: [], deliveries: [] });
    expect(leaks).toEqual([]);
  });

  it("DIR-U-030: NOT all-or-nothing (spec §4.5) -- one available + five blocked -> 200, posts only to the available one, skips recorded with reasons", async () => {
    await recordFleet(h.env, snapshot({
      saleout: { session: null }, salein: { session: "chat" }, plqi: { status: "stopped" },
      inlu: { omit: true }, bry: { name: "Bry v2" },
    }), new Date());
    const jh = stubJethatch();
    const out = await send("POST", ALL, undefined, "mixed");
    expect(out.status).toBe(200);
    expect(out.json).toMatchObject({ ok: true, recorded: true, directive_id: 1, delivered: 1, failed: 0, skipped: 5 });
    expect(jh.posts.map((p) => p.path)).toEqual([`/api/v1/chat/sessions/${sessOf(FLEET[0].id)}/messages`]);
    const t = await scanD1();
    expect(Object.fromEntries(t.deliveries.map((d) => [d.lane, [d.ok, d.skipped, d.error]]))).toEqual({
      westi: [1, 0, null],
      saleout: [0, 1, "no_orchestrator_session"],
      salein: [0, 1, "no_orchestrator_session"],
      plqi: [0, 1, "agent_not_running"],
      inlu: [0, 1, "agent_not_in_snapshot"],
      bry: [0, 1, "agent_not_in_snapshot"],
    });
    scanConsole();
    expect(leaks).toEqual([]);
  }, 20_000);

  it("DIR-U-030: selected lane blocked while others are free -> 409 lists all six lanes, the selected one with its reason; nothing written", async () => {
    await recordFleet(h.env, snapshot({ saleout: { session: null } }), new Date());
    const jh = stubJethatch();
    const out = await send("POST", { ...ALL, targets: ["saleout"] }, undefined, "selected-blocked");
    expect(out.status).toBe(409);
    expect(out.json.error).toBe("no_targets_available");
    expect(out.json.targets.map(target409)).toEqual(LANES.map((lane) => (
      lane === "saleout"
        ? { lane, available: false, blocked: "no_orchestrator_session", cooldown_minutes: null }
        : { lane, available: true, blocked: null, cooldown_minutes: null }
    )));
    expect(jh.posts).toEqual([]);
    expect(await dumpTables()).toEqual({ directives: [], deliveries: [] });
  });

  // Spec §4.5: `targets` not "all" or a non-empty array of ACTIVE lane keys ->
  // 400 targets_invalid; AC line 1194: unknown target lanes are rejected
  // before any D1 write or upstream call.
  it("DIR-U-030: unknown lane alone -> 400 targets_invalid (spec), not a 409 that never names the lane", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    const out = await send("POST", { ...ALL, targets: ["nope-lane"] }, undefined, "unknown-lane");
    expect(jh.posts).toEqual([]);
    expect(await dumpTables()).toEqual({ directives: [], deliveries: [] });
    expect({ status: out.status, error: out.json.error }).toEqual({ status: 400, error: "targets_invalid" });
  });

  it("DIR-U-030: known + unknown lane -> 400 targets_invalid (spec), not a silent send to the known one", async () => {
    await recordFleet(h.env, snapshot(), new Date());
    const jh = stubJethatch();
    const out = await send("POST", { ...ALL, targets: ["westi", "nope-lane"] }, undefined, "mixed-unknown");
    expect({ status: out.status, error: out.json.error, posts: jh.posts.length }).toEqual(
      { status: 400, error: "targets_invalid", posts: 0 },
    );
  });
});

describe("F46: redactDetail() (src/jethatch.ts) -- the one scrub every caller's detail passes through", () => {
  const env = { JETHATCH_API_KEY: KEY } as unknown as Parameters<typeof redactDetail>[0];

  it("F46: removes the key literal and any Bearer value; leaves other text alone", () => {
    expect(redactDetail(env, `{"error":"bad","echo":"${BEARER}"}`)).toBe('{"error":"bad","echo":"Bearer [redacted]"}');
    expect(redactDetail(env, `token=${KEY}&x=1`)).toBe("token=[redacted]&x=1");
    expect(redactDetail(env, "authorization: bearer someOtherToken123")).toBe("authorization: Bearer [redacted]");
    expect(redactDetail(env, "plain upstream error")).toBe("plain upstream error");
    expect(redactDetail({} as typeof env, "no key configured")).toBe("no key configured");
  });

  it("F46: a key straddling the 160-char cut leaves no prefix in a stored nudge/directive detail", async () => {
    const pad = "x".repeat(150);
    vi.stubGlobal("fetch", async () => new Response(pad + KEY + " tail", { status: 500 }));
    const out = await postSessionMessage(env, "sess-1", "hello");
    expect(out.ok).toBe(false);
    const detail = out.ok ? "" : out.detail;
    expect(detail.startsWith("jethatch_500: ")).toBe(true);
    expect(detail).not.toContain(KEY.slice(0, 6));
  });
});
