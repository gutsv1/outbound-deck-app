// DIR-U-013 (QA) -- a ledger write failing after delivery is
// reported, not hidden.
//
// AC (TASK-003-003 / spec §4.5 "D1 write of the ledger fails after delivery ->
// 200 with recorded:false", §14): the stub delivers; D1 throws on the
// sdr_directive_deliveries insert after the post -> POST targets:['westi'] is
// HTTP 200 with recorded:false, stub.posts.length 1.
//
// Pinned here beyond the AC:
//   A. the exact response shape on that path (counts only? deliveries[]? a
//      message?) -- the test plan's "deliveries[0].ok true in the response" is
//      kept as an it() so the divergence stays visible;
//   B. the sdr_directives header insert / message update failing (before any
//      post) vs the deliveries insert / counts update failing (after);
//   C. a two-agent send ['westi','saleout'] where the write fails -- nobody is
//      re-posted, nothing is silently retried, and what happens to the agent
//      after the failure;
//   D. what the next GET shows, and whether an immediate resend posts again
//      (the cooldown cannot be enforced without the row -- double-send risk);
//   E. an upstream failure + ledger failure (the "posted" flag);
//   F. the log line: present, names the failure, never carries the key/body;
//   G. what the SPA renders from that response + the merged history.
// Fault injection: h.env.DB is swapped for a wrapper whose prepare() returns a
// statement that throws for the matched SQL (the worker runs in-process, so
// the router sees the same env object), or the table is DROPPED from inside
// the stub on the first POST (a real D1 error).
// THE REAL JETHATCH API IS NEVER CALLED: stubbed by hostname. Keys are FAKE.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, type FleetSnapshot } from "../agents";
import { DIRECTIVE_COOLDOWN_MINUTES } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key-013";
const ADMIN = "qa.rae+dir013@westpeak.example";
const BODY = "## Inbound replies\n1. QA-013-BODY-MARKER answer within 4h";
const T0 = Date.parse("2026-10-02T15:10:00.000Z");
const SLOW = 30_000;

const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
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

interface Post { session: string; content: string }

let h: AuthHarness;
let admin: string;
let posts: Post[];
let realDb: D1Database;
/** Per-session scripted statuses (default 201) and a hook run on each POST. */
const script = new Map<string, number[]>();
let onPost: ((n: number) => Promise<void>) | null = null;

function stubJethatch(): Post[] {
  const list: Post[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    const m = /\/chat\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if (method !== "POST" || !m || typeof init?.body !== "string") throw new Error("unexpected JetHatch call " + method + " " + url.pathname);
    const session = decodeURIComponent(m[1]);
    list.push({ session, content: (JSON.parse(init.body) as { content: string }).content });
    if (onPost) await onPost(list.length);
    const status = script.get(session)?.shift() ?? 201;
    if (status !== 201) return new Response(JSON.stringify({ detail: "upstream boom" }), { status });
    return new Response(JSON.stringify({ id: `msg-${session}-${list.length}` }), {
      status: 201, headers: { "Content-Type": "application/json" },
    });
  });
  return list;
}

/** A D1 fault: statements whose SQL matches `match` throw while `armed()`;
 *  `skip` matched statements pass first; `mode` = throw at prepare() or at run(). */
interface Fault { match: RegExp; armed: () => boolean; skip?: number; mode?: "prepare" | "run"; message?: string }
function injectFault(f: Fault): { hits: () => number } {
  let seen = 0;
  let hits = 0;
  const message = f.message ?? "D1_ERROR: QA-injected SQLITE_BUSY: database is locked";
  const wrapper = {
    prepare(sql: string) {
      if (f.match.test(sql) && f.armed()) {
        seen += 1;
        if (seen > (f.skip ?? 0)) {
          hits += 1;
          if (f.mode === "prepare") throw new Error(message);
          const boom = async () => { throw new Error(message); };
          const stmt = { run: boom, all: boom, first: boom, raw: boom };
          return { ...stmt, bind: () => stmt };
        }
      }
      return realDb.prepare(sql);
    },
    batch: (s: D1PreparedStatement[]) => realDb.batch(s),
    exec: (q: string) => realDb.exec(q),
    dump: () => realDb.dump(),
  };
  h.env.DB = wrapper as unknown as D1Database;
  return { hits: () => hits };
}
const healDb = () => { h.env.DB = realDb; };

beforeEach(async () => {
  script.clear();
  onPost = null;
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  realDb = h.env.DB;
  admin = await h.sessionFor(await h.seedUser({ email: ADMIN, role: "admin", client_id: null }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
  posts = stubJethatch();
});

afterEach(async () => {
  healDb();
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function send(targets: "all" | string[]) {
  const res = await h.api("POST", "/api/directives", {
    cookie: admin, body: JSON.stringify({ body: BODY, targets, confirmed: true }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

interface Delivery { directive_id: number; agent_id: string; lane: string; session_id: string | null;
  ok: number; skipped: number; error: string | null; message_id: string | null }
interface Target { lane: string; available: boolean; blocked: string | null; cooldown_minutes: number | null;
  session: { id: string } | null; last: Delivery | null }
interface Hist { id: number; delivered: number; failed: number; skipped: number; message: string; deliveries: Delivery[] }
interface ListBody { targets: Target[]; history: Hist[]; limits: { sent_today: number } }

const deliveryRows = async () => (await realDb.prepare(
  "SELECT directive_id, agent_id, lane, session_id, ok, skipped, error, message_id FROM sdr_directive_deliveries ORDER BY rowid",
).all<Delivery>()).results ?? [];
const directiveRows = async () => (await realDb.prepare(
  "SELECT id, author, message, delivered, failed, skipped FROM sdr_directives ORDER BY id",
).all<{ id: number; author: string; message: string; delivered: number; failed: number; skipped: number }>()).results ?? [];

async function getList(): Promise<{ status: number; body: ListBody & { ok: boolean; error?: string } }> {
  const res = await h.api("GET", "/api/directives", { cookie: admin });
  return { status: res.status, body: await res.json() as ListBody & { ok: boolean; error?: string } };
}
const target = (b: ListBody, lane: string) => b.targets.find((t) => t.lane === lane)!;

/** Every console line the module wrote, flattened. */
function consoleSpies() {
  const warn = vi.spyOn(console, "warn");
  const log = vi.spyOn(console, "log");
  const error = vi.spyOn(console, "error");
  const lines = () => [...warn.mock.calls, ...log.mock.calls, ...error.mock.calls].map((c) => c.map(String).join(" "));
  return { warn, log, lines };
}

const DELIVERIES_INSERT = /^INSERT INTO sdr_directive_deliveries/;
const afterFirstPost = () => posts.length >= 1;

// Fix round 5b-1 (CR-6 + F90): every delivery is CLAIMED by a
// ledger row (ok = 1, error 'unconfirmed') BEFORE its post, and the post's
// outcome is written over that row afterwards (SETTLE). So "the ledger write
// after delivery" is now that UPDATE, and when it fails the claim row stays:
// the cooldown and the cap slot hold, and a resend cannot double-deliver.
// The response always carries deliveries[] (per agent, `recorded`) and
// not_attempted[]; one agent's ledger failure never stops the others.
const SETTLE = /^UPDATE sdr_directive_deliveries/;
const UNRECORDED_WESTI = { lane: "westi", ok: true, skipped: false, error: null, session_id: sess("westi"), recorded: false };

describe("DIR-U-013 A -- the outcome write (settle) throws after the post", () => {
  it("DIR-U-013 AC: 200 {ok:true, recorded:false, directive_id, deliveries}, exactly one POST, failure logged without key/body", async () => {
    const spies = consoleSpies();
    const fault = injectFault({ match: SETTLE, armed: afterFirstPost });
    const out = await send(["westi"]);

    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1, failed: 0, skipped: 0, not_attempted: [] });
    expect(out.body.deliveries).toEqual([expect.objectContaining(UNRECORDED_WESTI)]);
    expect(out.body.message).toBe(posts[0].content);
    expect(posts).toHaveLength(1);
    expect(posts[0].session).toBe(sess("westi"));
    expect(posts[0].content).toContain("#D-1");
    expect(fault.hits()).toBe(1); // one write attempted, not retried

    // The header row is there, framed, with the counts the response gave.
    const dir = await directiveRows();
    expect(dir).toHaveLength(1);
    expect(dir[0]).toMatchObject({ id: 1, author: ADMIN, delivered: 1, failed: 0, skipped: 0 });
    expect(dir[0].message).toBe(posts[0].content);
    // The claim row stays: ok = 1, 'unconfirmed', so the cooldown holds.
    expect(await deliveryRows()).toEqual([expect.objectContaining({ lane: "westi", ok: 1, skipped: 0, error: "unconfirmed", message_id: null })]);

    const lines = spies.lines();
    const fail = lines.filter((l) => l.startsWith("sdr_directive_write_failed -- "));
    expect(fail).toHaveLength(1);
    expect(fail[0]).toContain("QA-injected SQLITE_BUSY");
    // The success line (counts) is NOT emitted for an unrecorded send.
    expect(lines.some((l) => l.startsWith("sdr_directive {"))).toBe(false);
    for (const l of lines) {
      expect(l).not.toContain(JETHATCH_KEY);
      expect(l).not.toContain("QA-013-BODY-MARKER");
    }
    expect(out.text).not.toContain(JETHATCH_KEY);
  }, SLOW);

  it("DIR-U-013 AC literal: response.deliveries[0].ok === true", async () => {
    injectFault({ match: SETTLE, armed: afterFirstPost });
    const out = await send(["westi"]);
    const d = out.body.deliveries as Array<{ ok: unknown }>;
    expect(d[0].ok).toBe(true);
  }, SLOW);

  it("DIR-U-013 A2: prepare() itself throwing (sync) is handled the same way", async () => {
    injectFault({ match: SETTLE, armed: afterFirstPost, mode: "prepare" });
    const out = await send(["westi"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1 });
    expect(posts).toHaveLength(1);
  }, SLOW);

  it("DIR-U-013 A3: table DROPPED inside the stub on the first POST (real D1 error) -> 200 recorded:false, GET then 503", async () => {
    const spies = consoleSpies();
    onPost = async (n) => { if (n === 1) await realDb.prepare("DROP TABLE sdr_directive_deliveries").run(); };
    const out = await send(["westi"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1 });
    expect(out.body.deliveries).toEqual([expect.objectContaining(UNRECORDED_WESTI)]);
    expect(posts).toHaveLength(1);
    const fail = spies.lines().filter((l) => l.startsWith("sdr_directive_write_failed -- "));
    expect(fail).toHaveLength(1);
    expect(fail[0]).toMatch(/no such table: sdr_directive_deliveries/);
    for (const l of spies.lines()) expect(l).not.toContain(JETHATCH_KEY);
    // With the table gone the page cannot read at all: said, not hidden.
    const got = await getList();
    expect(got.status).toBe(503);
    expect(got.body).toEqual({ ok: false, error: "directives_unavailable" });
    expect(posts).toHaveLength(1);
  }, SLOW);
});

// ── B. Header insert vs outcome write vs counts update ───────────────────

describe("DIR-U-013 B -- which write fails decides 503-before vs 200-after", () => {
  it("DIR-U-013 B1: sdr_directives INSERT throws -> 503 directives_unavailable, nothing posted, nothing written", async () => {
    const spies = consoleSpies();
    injectFault({ match: /^INSERT INTO sdr_directives \(/, armed: () => true });
    const out = await send(["westi"]);
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ ok: false, error: "directives_unavailable" });
    expect(posts).toHaveLength(0);
    expect(await directiveRows()).toEqual([]);
    expect(await deliveryRows()).toEqual([]);
    expect(spies.lines().filter((l) => l.startsWith("sdr_directive_send_failed -- "))).toHaveLength(1);
    for (const l of spies.lines()) expect(l).not.toContain(JETHATCH_KEY);
  }, SLOW);

  it("DIR-U-013 B2 (F90e): the framing UPDATE (message) throws -> 503, nothing posted, and NO orphan header row", async () => {
    injectFault({ match: /^UPDATE sdr_directives SET message/, armed: () => true });
    const out = await send(["westi"]);
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ ok: false, error: "directives_unavailable" });
    expect(posts).toHaveLength(0);
    // Header and message are one batch: neither landed.
    expect(await directiveRows()).toEqual([]);
    healDb();
    const got = await getList();
    expect(got.body.history).toEqual([]);
  }, SLOW);

  it("DIR-U-013 B3: the counts UPDATE throws after delivery -> 200 recorded:false, but the delivery row exists so cooldown holds", async () => {
    const spies = consoleSpies();
    injectFault({ match: /^UPDATE sdr_directives SET delivered/, armed: afterFirstPost });
    const out = await send(["westi"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1 });
    expect(posts).toHaveLength(1);
    expect(await deliveryRows()).toEqual([expect.objectContaining({ lane: "westi", ok: 1, skipped: 0, error: null, session_id: sess("westi") })]);
    expect(spies.lines().filter((l) => l.startsWith("sdr_directive_write_failed -- "))).toHaveLength(1);
    healDb();
    const got = await getList();
    expect(target(got.body, "westi")).toMatchObject({ available: false, blocked: "cooldown", cooldown_minutes: DIRECTIVE_COOLDOWN_MINUTES });
    // The header counts stay 0/0/0 while deliveries[] shows the truth.
    expect(got.body.history[0]).toMatchObject({ id: 1, delivered: 0, failed: 0, skipped: 0 });
    expect(got.body.history[0].deliveries).toHaveLength(1);
    // A resend is refused by the cooldown: no double send on this path.
    const again = await send(["westi"]);
    expect(again.status).toBe(409);
    expect(posts).toHaveLength(1);
  }, SLOW);
});

// ── C. Two agents ─────────────────────────────────────────────────────────

describe("DIR-U-013 C -- ['westi','saleout'] with a ledger write failing", () => {
  it("DIR-U-013 C1 (F90b): westi's outcome write fails -> the send CONTINUES: both posted once, both on cooldown, westi reported unrecorded", async () => {
    const fault = injectFault({ match: SETTLE, armed: () => posts.length === 1 });
    const out = await send(["westi", "saleout"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 2, failed: 0, skipped: 0, not_attempted: [] });
    expect(out.body.deliveries).toEqual([
      expect.objectContaining(UNRECORDED_WESTI),
      expect.objectContaining({ lane: "saleout", ok: true, recorded: true }),
    ]);
    expect(posts.map((p) => p.session)).toEqual([sess("westi"), sess("saleout")]);
    expect(fault.hits()).toBe(1);
    expect((await deliveryRows()).map((r) => [r.lane, r.ok, r.error])).toEqual([["westi", 1, "unconfirmed"], ["saleout", 1, null]]);
    healDb();
    const got = await getList();
    for (const lane of ["westi", "saleout"]) expect(target(got.body, lane)).toMatchObject({ available: false, blocked: "cooldown" });
    expect(got.body.limits.sent_today).toBe(2);
    const again = await send(["westi", "saleout"]);
    expect(again.status).toBe(409);
    expect(posts).toHaveLength(2);
  }, SLOW);

  it("DIR-U-013 C2: only saleout's outcome write fails -> both posted once, both keep their cooldown; a resend posts to nobody", async () => {
    const fault = injectFault({ match: SETTLE, armed: () => posts.length >= 2 });
    const out = await send(["westi", "saleout"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 2 });
    expect(posts.map((p) => p.session)).toEqual([sess("westi"), sess("saleout")]);
    expect(fault.hits()).toBe(1);
    healDb();
    const again = await send(["westi", "saleout"]);
    expect(again.status).toBe(409);
    expect(posts).toHaveLength(2); // was: saleout posted AGAIN (double send)
  }, SLOW);

  it("DIR-U-013 C3 (CR-6, F90b): westi's CLAIM write fails -> westi is not posted (not_attempted), saleout still is", async () => {
    let once = true;
    injectFault({ match: DELIVERIES_INSERT, armed: () => { const hit = once; once = false; return hit; } });
    const out = await send(["westi", "saleout"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1, failed: 0, skipped: 1, not_attempted: ["westi"] });
    expect(out.body.deliveries).toEqual([
      expect.objectContaining({ lane: "westi", ok: false, skipped: true, error: "ledger_unavailable", recorded: false }),
      expect.objectContaining({ lane: "saleout", ok: true, recorded: true }),
    ]);
    expect(posts.map((p) => p.session)).toEqual([sess("saleout")]);
    expect((await deliveryRows()).map((r) => r.lane)).toEqual(["saleout"]);
  }, SLOW);
});

// ── D. Next GET and an immediate resend ───────────────────────────────────

describe("DIR-U-013 D -- the claim row holds the cooldown when the outcome write fails", () => {
  it("DIR-U-013 D1: next GET shows westi on cooldown (unconfirmed row), sent_today 1; an immediate resend is refused (no double send)", async () => {
    injectFault({ match: SETTLE, armed: afterFirstPost });
    const first = await send(["westi"]);
    expect(first.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 1 });
    healDb();

    const got = await getList();
    expect(got.status).toBe(200);
    expect(target(got.body, "westi")).toMatchObject({ available: false, blocked: "cooldown", cooldown_minutes: DIRECTIVE_COOLDOWN_MINUTES, session: null });
    expect(target(got.body, "westi").last).toMatchObject({ ok: 1, error: "unconfirmed" });
    expect(got.body.limits.sent_today).toBe(1);
    expect(got.body.history[0].deliveries).toEqual([expect.objectContaining({ lane: "westi", ok: 1, error: "unconfirmed" })]);

    const again = await send(["westi"]);
    expect(again.status).toBe(409);
    expect(posts.map((p) => p.session)).toEqual([sess("westi")]);
  }, SLOW);
});

// ── E. Upstream failure + ledger failure ─────────────────────────────────

describe("DIR-U-013 E -- the post FAILED upstream and the outcome could not be written", () => {
  it("DIR-U-013 E1 (F90c): 200 recorded:false, delivered 0 / failed 1 -- never claimed as a delivery; the claim fails closed", async () => {
    script.set(sess("westi"), [500]);
    injectFault({ match: SETTLE, armed: afterFirstPost });
    const out = await send(["westi"]);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, recorded: false, directive_id: 1, delivered: 0, failed: 1, skipped: 0 });
    expect(out.body.deliveries).toEqual([expect.objectContaining({ lane: "westi", ok: false, skipped: false, recorded: false })]);
    expect(posts).toHaveLength(1);
    // The row could not be released, so it still holds westi (fail closed).
    expect(await deliveryRows()).toEqual([expect.objectContaining({ lane: "westi", ok: 1, error: "unconfirmed" })]);
  }, SLOW);

  it("DIR-U-013 E2: a skipped-only first target whose row fails, and a claim that fails, before any post -> 503, nothing posted", async () => {
    // westi on cooldown (delivered 4 min ago), saleout open; every ledger
    // insert fails, so westi's skip row and saleout's claim both fail.
    await realDb.prepare(
      "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (99, ?, 'westi', 'westi', ?, 1, 0, NULL, 'm0', ?)",
    ).bind(agentId("westi"), sess("westi"), new Date(T0 - 4 * 60_000).toISOString()).run();
    injectFault({ match: DELIVERIES_INSERT, armed: () => true });
    const out = await send(["westi", "saleout"]);
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ ok: false, error: "directives_unavailable" });
    expect(posts).toHaveLength(0);
  }, SLOW);
});

// ── G. What the SPA shows the admin ──────────────────────────────────────

function loadSpa() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "" } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}

describe("DIR-U-013 G -- the result panel after an unrecorded send", () => {
  it("DIR-U-013 G1 (F90d): from the POST alone -- warning, '1 delivered', a Westi chip, the per-agent note and what was sent", async () => {
    injectFault({ match: SETTLE, armed: afterFirstPost });
    const out = await send(["westi"]);
    healDb();
    const run = loadSpa();
    // No re-read: the POST body is enough (F107).
    const html = String(run(`dirResultHtml(${JSON.stringify(out.body)})`));
    expect(html).toContain("Delivered but not fully recorded.");
    expect(html).toContain("SENT \u00b7 D-0001");
    expect(html).toContain('<div class="panel-note">1 delivered</div>');
    expect(html).toContain('<span class="pill dir-chip dl-ok">westi</span>');
    expect(html).toContain("westi received it. Its cooldown still holds; don\u2019t resend to westi.");
    expect(html).toContain("What was actually sent");
    expect(html).not.toContain(JETHATCH_KEY);
  }, SLOW);
});
