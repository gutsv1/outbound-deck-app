// DIR-U-023 (QA) -- independent suite, written by qa-tester.
// The cooldown is surfaced on GET with minutes left and who sent, and expires
// at exactly 10 minutes.
//
// AC: POST targets:['westi'] as an admin, then GET at +0, +4m,
// +9m40s, +10m -> westi blocked 'cooldown' with cooldown_minutes 10, 6, 1
// (rounded up) and last.by === sender email; at exactly +10m blocked null,
// available true.
//
// Extended per the QA brief:
//   B  sub-minute sweep: +9m59.999s still 1, +10m00.001s available; every
//      probe equals ceil((10 min - age) / 1 min)
//   C  the POST decision agrees with GET at each instant (409 vs delivered)
//   D  a different admin sees the same sender (the original one)
//   E  a failed or skipped row never shows as cooldown
//   F  the SPA's 'N min left' / who-sent text (public/directives.js under
//      node:vm) matches the GET numbers
//   X  F95 (was a DEFECT, = TASK-005-195 NEW-1): a NEWER skipped row never
//      hides a live cooldown (spec 8.5: "newest row per agent with ok = 1")
//
// CONTRACT NOTE: spec 4.4 (F61, as shipped) says `last` is the raw ledger row;
// there is no `by` on it. "Who sent" is history[].author joined on
// last.directive_id (public/directives.js:265). The test-plan literal
// `last.by` was pinned with it.fails; F96 (fix round 5b-1) added it, so it
// is asserted with it now, beside the history join.
//
// F75 (copy 'min left' vs 'min') and F87 (synthetic sent_at) are known.
// The real JetHatch API is never called: stubbed by hostname, fake key.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, type FleetSnapshot } from "../agents";

const JH_KEY = "qa-fake-jethatch-key-023";
const ANNA = "anna.qa023@westpeak.example";
const BEN = "ben.qa023@westpeak.example";
const T0 = Date.parse("2026-10-07T14:20:00.000Z");
const SEC = 1000;
const MIN = 60_000;
const SLOW = 90_000;

const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
type Lane = (typeof LANES)[number];
const ID: Record<Lane, string> = {
  westi: "a0230000-0000-4000-8000-000000000001",
  saleout: "a0230000-0000-4000-8000-000000000002",
  salein: "a0230000-0000-4000-8000-000000000003",
  plqi: "a0230000-0000-4000-8000-000000000004",
  inlu: "a0230000-0000-4000-8000-000000000005",
  bry: "a0230000-0000-4000-8000-000000000006",
};
const NAME: Record<Lane, string> = { westi: "Westi", saleout: "Saleout", salein: "Salein", plqi: "plqi", inlu: "Inlu", bry: "Bry" };
const SESSION = (lane: string) => `sess-023-${lane}`;

function snapshot(at: number): FleetSnapshot {
  const now = new Date(at).toISOString();
  return {
    agents: LANES.map((l) => ({
      agent: {
        id: ID[l], organization_id: "org-qa", name: NAME[l], status: "running", cores: 2, memory: 4,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: SESSION(l), agent_id: ID[l], user_id: "u-qa", title: `${NAME[l]} orchestrator`,
        token_used: 1, token_max: 100_000, tool_call_count: 0, active_orchestrator_skill_id: "skill-qa",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; path: string; auth: string | null }
let jhCalls: JhCall[] = [];
/** Session ids whose POST answers 500 (failed delivery). */
let failing = new Set<string>();
function stubJethatch(): void {
  jhCalls = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    jhCalls.push({ method, path: url.pathname, auth: new Headers(init?.headers).get("Authorization") });
    if (method !== "POST") throw new Error("unexpected JetHatch " + method + " " + url.pathname);
    if ([...failing].some((s) => url.pathname.includes(s))) {
      return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ id: "msg-023-" + jhCalls.length }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
}
const postedSessions = (from: number) => jhCalls.slice(from).map((c) => c.path.split("/").find((p) => p.startsWith("sess-023-")));

let h: AuthHarness;
let anna: string;
let ben: string;
let clock = T0;

async function at(t: number): Promise<void> {
  clock = t;
  vi.setSystemTime(new Date(t));
  await recordFleet(h.env, snapshot(t), new Date(t)); // a fresh snapshot every instant
}

interface Row { directive_id: number; agent_id: string; ok: number; skipped: number; error: string | null; sent_at: string; session_id: string | null }
interface Target { lane: string; agent: { id: string | null; name: string | null }; session: { id: string } | null; available: boolean; blocked: string | null; cooldown_minutes: number | null; last: (Row & Record<string, unknown>) | null }
interface ListBody { ok: boolean; targets: Target[]; history: Array<{ id: number; author: string }>; limits: Record<string, number> }

async function list(cookie = anna): Promise<ListBody> {
  const res = await h.api("GET", "/api/directives", { cookie });
  expect(res.status).toBe(200);
  return await res.json() as ListBody;
}
const westi = (b: ListBody) => b.targets.find((t) => t.lane === "westi")!;
const sender = (b: ListBody, t: Target) => b.history.find((x) => x.id === t.last?.directive_id)?.author;

async function send(cookie: string, targets: unknown) {
  const before = jhCalls.length;
  const res = await h.api("POST", "/api/directives", { cookie, body: JSON.stringify({ body: "Reply to inbound within the cycle.", targets, confirmed: true }) });
  return { status: res.status, json: await res.json() as Record<string, any>, posted: postedSessions(before) };
}
const count = async (table: string) =>
  Number((await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0);
async function seedRow(r: { directive_id: number; author: string; lane: Lane; ok: number; skipped: number; error: string | null; at: number }) {
  await h.env.DB.prepare("INSERT OR IGNORE INTO sdr_directives (id, author, created_at, target_mode, targets_json, body, message) VALUES (?, ?, ?, 'selected', ?, 'qa', 'qa')")
    .bind(r.directive_id, r.author, new Date(r.at).toISOString(), JSON.stringify([r.lane])).run();
  await h.env.DB.prepare("INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(r.directive_id, ID[r.lane], NAME[r.lane], r.lane, r.ok ? SESSION(r.lane) : null, r.ok, r.skipped, r.error, r.ok ? "m" : null, new Date(r.at).toISOString()).run();
}

/** The SPA's own helpers over a GET body, in node:vm, at the faked clock, as `me`. */
function spa(body: ListBody, me = ANNA) {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "" } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`Date.now = () => ${clock}; state.me = { email: ${JSON.stringify(me)}, role: "admin" }`);
  const data = JSON.stringify(body);
  return {
    line: run(`dirStatusLine(${data}.targets.find((t) => t.lane === "westi"))`) as string,
    notices: run(`dirNoticesHtml(${data})`) as string,
  };
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JH_KEY;
  anna = await h.sessionFor(await h.seedUser({ email: ANNA, role: "admin", client_id: null }));
  ben = await h.sessionFor(await h.seedUser({ email: BEN, role: "admin", client_id: null }));
  failing = new Set();
  vi.useFakeTimers({ toFake: ["Date"] });
  stubJethatch();
  await at(T0);
});

afterEach(async () => {
  // Only message POSTs, all carrying the fake key; never an upstream GET.
  expect(jhCalls.filter((c) => c.method !== "POST")).toEqual([]);
  expect(jhCalls.every((c) => c.auth === `Bearer ${JH_KEY}`)).toBe(true);
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
});

/** POST ['westi'] as anna at T0: the AC's delivery. */
async function deliverAtT0() {
  const out = await send(anna, ["westi"]);
  expect(out.status).toBe(200);
  expect(out.json).toMatchObject({ ok: true, recorded: true, directive_id: 1, delivered: 1, failed: 0, skipped: 0 });
  expect(out.posted).toEqual([SESSION("westi")]);
}

describe("DIR-U-023 A: AC -- GET at +0, +4m, +9m40s, +10m", () => {
  it("DIR-U-023: cooldown_minutes 10 / 6 / 1, sender = anna@; at exactly +10m blocked null, available true", async () => {
    await deliverAtT0();
    for (const [off, left] of [[0, 10], [4 * MIN, 6], [9 * MIN + 40 * SEC, 1]] as const) {
      await at(T0 + off);
      const b = await list();
      const t = westi(b);
      expect(t, `+${off}ms`).toMatchObject({ available: false, blocked: "cooldown", cooldown_minutes: left, session: null });
      expect(t.last).toMatchObject({ directive_id: 1, agent_id: ID.westi, ok: 1, skipped: 0, error: null, sent_at: new Date(T0).toISOString() });
      expect(sender(b, t)).toBe(ANNA); // who sent, via history (spec 4.4, F61)
      expect(b.limits.cooldown_minutes).toBe(10);
      // only westi is on cooldown
      for (const o of b.targets.filter((x) => x.lane !== "westi")) expect(o).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
    }
    await at(T0 + 10 * MIN);
    const b = await list();
    expect(westi(b)).toMatchObject({ available: true, blocked: null, cooldown_minutes: null, session: { id: SESSION("westi") } });
    expect(westi(b).last).toMatchObject({ directive_id: 1, ok: 1 }); // the ledger row is still reported
  }, SLOW);

  it("[CONTRACT] F96: `last` carries the ledger columns plus `by` (the directive's author)", async () => {
    await deliverAtT0();
    const t = westi(await list());
    expect(Object.keys(t.last!).sort()).toEqual(
      ["agent_id", "agent_name", "by", "directive_id", "error", "lane", "message_id", "ok", "sent_at", "session_id", "skipped"]);
  }, SLOW);

  it("[CONTRACT] test-plan literal: last.by === sender email (F96)", async () => {
    await deliverAtT0();
    expect((westi(await list()).last as Record<string, unknown>).by).toBe(ANNA);
  }, SLOW);
});

describe("DIR-U-023 B: sub-minute boundaries -- remaining = ceil((10m - age) / 1m)", () => {
  it("probes from +0 to +15m, including +9m59.999s (1) and +10m00.001s (available)", async () => {
    await deliverAtT0();
    const probes = [0, 1, 59_999, MIN, MIN + 1, 4 * MIN - 1, 4 * MIN, 4 * MIN + 30 * SEC, 5 * MIN, 8 * MIN + 59_999,
      9 * MIN, 9 * MIN + 1, 9 * MIN + 40 * SEC, 10 * MIN - 1, 10 * MIN, 10 * MIN + 1, 11 * MIN, 15 * MIN];
    const got: Array<[number, number | null, boolean]> = [];
    for (const off of probes) {
      await at(T0 + off);
      const t = westi(await list());
      got.push([off, t.cooldown_minutes, t.available]);
      const want = Math.ceil((10 * MIN - off) / MIN);
      if (want > 0) expect(t, `+${off}ms`).toMatchObject({ blocked: "cooldown", cooldown_minutes: want, available: false });
      else expect(t, `+${off}ms`).toMatchObject({ blocked: null, cooldown_minutes: null, available: true });
    }
    expect(got.find(([o]) => o === 10 * MIN - 1)).toEqual([10 * MIN - 1, 1, false]);
    expect(got.find(([o]) => o === 10 * MIN + 1)).toEqual([10 * MIN + 1, null, true]);
    expect(got.find(([o]) => o === 1)).toEqual([1, 10, false]);
  }, SLOW);
});

describe("DIR-U-023 C: the POST decision agrees with GET at each instant", () => {
  it("+0, +4m, +9m40s, +9m59.999s: POST ['westi'] -> 409 no_targets_available with the same cooldown_minutes; nothing written, nothing posted", async () => {
    await deliverAtT0();
    for (const [off, left] of [[0, 10], [4 * MIN, 6], [9 * MIN + 40 * SEC, 1], [10 * MIN - 1, 1]] as const) {
      await at(T0 + off);
      const g = westi(await list());
      const p = await send(anna, ["westi"]);
      expect(p.status, `+${off}ms`).toBe(409);
      expect(p.json.error).toBe("no_targets_available");
      const pw = (p.json.targets as Target[]).find((t) => t.lane === "westi")!;
      expect(pw).toMatchObject({ blocked: "cooldown", cooldown_minutes: left });
      expect(pw.cooldown_minutes).toBe(g.cooldown_minutes);
      expect(p.posted).toEqual([]);
    }
    expect(await count("sdr_directives")).toBe(1);
    expect(await count("sdr_directive_deliveries")).toBe(1);
  }, SLOW);

  it("exactly +10m: GET available AND POST ['westi'] delivers; a fresh cooldown of 10 then starts, by the new sender", async () => {
    await deliverAtT0();
    await at(T0 + 10 * MIN);
    expect(westi(await list()).available).toBe(true);
    const p = await send(ben, ["westi"]);
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ directive_id: 2, delivered: 1, failed: 0, skipped: 0 });
    expect(p.posted).toEqual([SESSION("westi")]);
    const b = await list();
    expect(westi(b)).toMatchObject({ blocked: "cooldown", cooldown_minutes: 10 });
    expect(westi(b).last).toMatchObject({ directive_id: 2, ok: 1 });
    expect(sender(b, westi(b))).toBe(BEN);
  }, SLOW);

  it("+10m00.001s: GET available AND POST delivers", async () => {
    await deliverAtT0();
    await at(T0 + 10 * MIN + 1);
    expect(westi(await list())).toMatchObject({ available: true, blocked: null });
    const p = await send(anna, ["westi"]);
    expect(p.status).toBe(200);
    expect(p.posted).toEqual([SESSION("westi")]);
  }, SLOW);

  it("+9m59.999s with targets:'all': westi skipped 'cooldown' in the POST, matching GET; the other 5 delivered", async () => {
    await deliverAtT0();
    await at(T0 + 10 * MIN - 1);
    expect(westi(await list()).blocked).toBe("cooldown");
    const p = await send(anna, "all");
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ delivered: 5, failed: 0, skipped: 1 });
    expect(p.posted).not.toContain(SESSION("westi"));
    const row = await h.env.DB.prepare("SELECT ok, skipped, error, session_id FROM sdr_directive_deliveries WHERE directive_id = 2 AND lane = 'westi'").first();
    expect(row).toEqual({ ok: 0, skipped: 1, error: "cooldown", session_id: null });
  }, SLOW);
});

describe("DIR-U-023 D: a different admin sees the original sender", () => {
  it("ben@ reads GET: same cooldown_minutes, sender anna@ (not ben@); ben's POST is refused too (cooldown is per agent, not per author)", async () => {
    await deliverAtT0();
    await at(T0 + 4 * MIN);
    const a = await list(anna);
    const b = await list(ben);
    expect(westi(b)).toEqual(westi(a));
    expect(sender(b, westi(b))).toBe(ANNA);
    expect(sender(b, westi(b))).not.toBe(BEN);
    const ui = spa(b, BEN);
    expect(ui.notices).toContain("by " + ANNA);
    expect(ui.notices).not.toContain(BEN);
    const p = await send(ben, ["westi"]);
    expect(p.status).toBe(409);
    expect(p.posted).toEqual([]);
  }, SLOW);
});

describe("DIR-U-023 E: a failed or skipped row never shows as cooldown", () => {
  it("failed delivery through the route (JetHatch 500) -> GET at +0 and +4m: westi available, cooldown_minutes null; resend allowed", async () => {
    failing.add(SESSION("westi"));
    const p = await send(anna, ["westi"]);
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ delivered: 0, failed: 1, skipped: 0 });
    for (const off of [0, 4 * MIN]) {
      await at(T0 + off);
      const t = westi(await list());
      expect(t).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
      expect(t.last).toMatchObject({ ok: 0, skipped: 0 });
      expect(spa(await list()).line).toMatch(/^orchestrator session/);
    }
    failing.clear();
    const again = await send(anna, ["westi"]);
    expect(again.json).toMatchObject({ delivered: 1 });
  }, SLOW);

  it("a lone skipped row (error 'cooldown', 1 min old) -> available, not cooldown", async () => {
    await seedRow({ directive_id: 1, author: ANNA, lane: "westi", ok: 0, skipped: 1, error: "cooldown", at: T0 - MIN });
    expect(westi(await list())).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
  }, SLOW);

  it("a lone skipped row with error 'no_orchestrator_session' -> available", async () => {
    await seedRow({ directive_id: 1, author: ANNA, lane: "westi", ok: 0, skipped: 1, error: "no_orchestrator_session", at: T0 - 30 * SEC });
    expect(westi(await list())).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
  }, SLOW);
});

describe("DIR-U-023 F: the SPA text matches the GET numbers (public/directives.js:14, :264-270)", () => {
  it("row reason 'cooldown · N min left' and the notice (ago, by, can receive in N) at +0, +4m, +9m40s; gone at +10m", async () => {
    await deliverAtT0();
    const cases = [
      [0, 10, "just now", "10 minutes"],
      [4 * MIN, 6, "4 minutes ago", "6 minutes"],
      [9 * MIN + 40 * SEC, 1, "9 minutes ago", "1 minute."],
      [10 * MIN - 1, 1, "9 minutes ago", "1 minute."],
    ] as const;
    for (const [off, left, ago, inN] of cases) {
      await at(T0 + off);
      const b = await list();
      expect(westi(b).cooldown_minutes).toBe(left);
      const ui = spa(b);
      expect(ui.line).toBe(`cooldown · ${left} min left`); // F75: AC copy is 'cooldown · N min'
      expect(ui.notices).toContain("Westi is on cooldown.");
      expect(ui.notices).toContain(`delivered to it ${ago} by ${ANNA}`);
      expect(ui.notices).toContain(`it can receive another in ${inN}`);
    }
    await at(T0 + 10 * MIN);
    const ui = spa(await list());
    expect(ui.line).toMatch(/^orchestrator session · updated /);
    expect(ui.notices).not.toContain("on cooldown");
  }, SLOW);

  it("F96: the sender survives when the cooldown's directive is not in the newest 50 history rows (server-provided `by`)", async () => {
    await deliverAtT0();
    // 50 later directives within the window (e.g. repeated failed sends to
    // another agent, which use no cap and start no cooldown), seeded.
    for (let i = 2; i <= 51; i++) await seedRow({ directive_id: i, author: BEN, lane: "saleout", ok: 0, skipped: 0, error: "jethatch_http_500", at: T0 + i * SEC });
    await at(T0 + 2 * MIN);
    const b = await list();
    expect(westi(b)).toMatchObject({ blocked: "cooldown", cooldown_minutes: 8 });
    expect(sender(b, westi(b))).toBeUndefined(); // out of the history page...
    expect((westi(b).last as Record<string, unknown>).by).toBe(ANNA); // ...but on the target
    const ui = spa(b);
    expect(ui.notices).toContain("Westi is on cooldown.");
    expect(ui.notices).toContain("delivered to it 2 minutes ago by " + ANNA);
  }, SLOW);
});

describe("DIR-U-023 X: F95 -- a newer skipped row never hides a live cooldown", () => {
  async function maskedAt4m() {
    await deliverAtT0();
    await at(T0 + 4 * MIN);
    const p = await send(ben, ["westi", "saleout"]); // westi skipped 'cooldown', saleout delivered
    expect(p.json).toMatchObject({ delivered: 1, skipped: 1 });
    expect(p.posted).toEqual([SESSION("saleout")]);
  }

  it("spec 8.5 literal: after the mixed POST at +4m, GET still shows westi cooldown 6 (newest ok=1 row)", async () => {
    await maskedAt4m();
    expect(westi(await list())).toMatchObject({ blocked: "cooldown", cooldown_minutes: 6 });
  }, SLOW);
});
