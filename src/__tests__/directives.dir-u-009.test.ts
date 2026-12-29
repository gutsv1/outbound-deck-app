// DIR-U-009 (QA) -- an agent delivered to 4 minutes ago by
// another admin is skipped; a failed delivery does not block.
//
// AC: ledger row ok=1 for westi at now-4m (directive by pam@)
// and a failed ok=0 row for saleout at now-4m, both seeded directly; POST
// targets:'all' as toby@ -> delivered 5, skipped 1; westi's row ok=0,
// skipped=1, error 'cooldown', no POST to westi; saleout delivered.
//
// Extended per the QA brief:
//   - boundary: exactly 10:00 old is available, 9:59 (and 9:59.999) is not
//   - a skipped (cooldown) row does not itself start or extend a cooldown
//   - explicit targets:['westi'] alone -> 409 no_targets_available (spec
//     EC-010 / 4.5), not directive_cooldown, not a 200 with skipped:1
//   - cooldown is keyed by agent_id: not by lane, session, or author
//   - GET /api/directives agrees with the POST decision, incl. the SPA text
//     "cooldown · N min left"
//   - F95 (was DEFECT NEW-1): spec 5.7 / 8.5 say the cooldown is the newest
//     row WITH ok = 1; a newer skipped/failed row must not hide it. Landed in
//     fix round 5b-1 with the defect pins dropped.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED: stubbed by hostname,
// fake keys. Only `Date` is faked, so `now` is fixed per step.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";

const JETHATCH_KEY = "qa-fake-jethatch-key-009";
const PAM = "pam@westpeak.example";
const TOBY = "toby@westpeak.example";
const T0 = Date.parse("2026-10-02T15:10:00.000Z");
const SEC = 1000;
const MIN = 60_000;
const GAP = 300; // DIRECTIVE_SEND_GAP_MS

const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
type Lane = (typeof LANES)[number];
type FleetEntry = { id: string; name: string; session: string; status?: string };
const ID: Record<Lane, string> = {
  westi: "86a54382-d617-4d83-ae0e-4a2f699c9a05",
  saleout: "585b8b01-8928-4e0a-a6c6-a690a7423960",
  salein: "cbd5678a-c31d-4c96-acef-990d55ff8524",
  plqi: "035c07cb-45c9-43ce-a3e9-ded65aad7970",
  inlu: "352571db-fd0d-4748-a18f-b9a931315088",
  bry: "789083de-4629-4b92-a5e5-c711a34947a7",
};
const NAME: Record<Lane, string> = { westi: "Westi", saleout: "Saleout", salein: "Salein", plqi: "plqi", inlu: "Inlu", bry: "Bry" };
const SESSION = (lane: string) => `sess-orch-${lane}`;
const defaultFleet = (): FleetEntry[] => LANES.map((l) => ({ id: ID[l], name: NAME[l], session: SESSION(l) }));

function snapshot(at: Date, fleet: FleetEntry[]): FleetSnapshot {
  const now = at.toISOString();
  return {
    agents: fleet.map((f) => ({
      agent: {
        id: f.id, organization_id: "org-1", name: f.name, status: f.status ?? "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: f.session, agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; path: string; auth: string | null; body?: string }
function stubJethatch(): { calls: JhCall[] } {
  const calls: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: url.pathname, auth: new Headers(init?.headers).get("Authorization"),
      ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (method !== "POST") throw new Error("unexpected JetHatch " + method + " " + url.pathname);
    return new Response(JSON.stringify({ id: "msg-" + calls.length }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
  return { calls };
}

let h: AuthHarness;
let pam: string;
let toby: string;
let jh: { calls: JhCall[] };
let pd: AcCall[];
let clock = T0;
let fleet: FleetEntry[] = defaultFleet();

async function setClock(t: number, f: FleetEntry[] = fleet): Promise<void> {
  clock = t;
  fleet = f;
  vi.setSystemTime(new Date(t));
  await recordFleet(h.env, snapshot(new Date(t), f), new Date(t)); // fresh snapshot
}

interface DeliveryRow { directive_id: number; agent_id: string; agent_name: string | null; lane: string | null; session_id: string | null; ok: number; skipped: number; error: string | null; message_id: string | null; sent_at: string }
const iso = (t: number) => new Date(t).toISOString();

/** A directive row written directly (seeding history the way another admin's send would). */
async function seedDirective(id: number, author: string, at: number, targets: unknown = "all"): Promise<void> {
  await h.env.DB.prepare(
    "INSERT INTO sdr_directives (id, author, created_at, target_mode, targets_json, body, message, delivered, failed, skipped) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0)",
  ).bind(id, author, iso(at), targets === "all" ? "all" : "selected", JSON.stringify(targets), "seeded by QA", "seeded by QA").run();
}
async function seedDelivery(row: Partial<DeliveryRow> & { directive_id: number; agent_id: string; ok: number; sent_at: string }): Promise<void> {
  await h.env.DB.prepare(
    "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(row.directive_id, row.agent_id, row.agent_name ?? null, row.lane ?? null, row.session_id ?? null,
    row.ok, row.skipped ?? 0, row.error ?? null, row.message_id ?? null, row.sent_at).run();
}
const okRow = (directive_id: number, lane: Lane, at: number) => ({
  directive_id, agent_id: ID[lane], agent_name: NAME[lane], lane, session_id: SESSION(lane), ok: 1, skipped: 0,
  error: null, message_id: "msg-seed-" + lane, sent_at: iso(at),
});
const failedRow = (directive_id: number, lane: Lane, at: number, error = "jethatch_rate_limited") => ({
  directive_id, agent_id: ID[lane], agent_name: NAME[lane], lane, session_id: SESSION(lane), ok: 0, skipped: 0,
  error, message_id: null, sent_at: iso(at),
});
const skippedRow = (directive_id: number, lane: Lane, at: number, error = "cooldown") => ({
  directive_id, agent_id: ID[lane], agent_name: NAME[lane], lane, session_id: null, ok: 0, skipped: 1,
  error, message_id: null, sent_at: iso(at),
});

async function deliveries(id: number): Promise<DeliveryRow[]> {
  return (await h.env.DB.prepare(
    "SELECT directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at FROM sdr_directive_deliveries WHERE directive_id = ? ORDER BY sent_at, rowid",
  ).bind(id).all<DeliveryRow>()).results ?? [];
}
async function directiveCount(): Promise<number> {
  return Number((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>())?.n ?? 0);
}

async function send(cookie: string, targets: unknown, body = "Answer every inbound reply within the cycle.") {
  const before = jh.calls.length;
  const res = await h.api("POST", "/api/directives", { cookie, body: JSON.stringify({ body, targets, confirmed: true }) });
  const json = await res.json() as Record<string, unknown>;
  const posted = jh.calls.slice(before).map((c) => c.path.split("/")[5]);
  return { status: res.status, json, posted };
}

interface Target { lane: string; agent: { id: string | null; name: string | null; status: string | null }; session: { id: string } | null; available: boolean; blocked: string | null; cooldown_minutes: number | null; last: DeliveryRow | null }
interface ListBody { ok: boolean; targets: Target[]; history: Array<{ id: number; author: string }>; limits: Record<string, number>; snapshot: Record<string, unknown> }
async function list(cookie = toby): Promise<ListBody> {
  const res = await h.api("GET", "/api/directives", { cookie });
  expect(res.status).toBe(200);
  return await res.json() as ListBody;
}
const byLane = (body: ListBody, lane: string) => body.targets.find((t) => t.lane === lane)!;

/** The SPA's own text for a GET body, rendered in node:vm (DIR-UI loader shape) at the faked clock. */
function spa(body: ListBody): { status: (lane: string) => string; notices: string } {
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
  run(`Date.now = () => ${clock}; state.me = { email: ${JSON.stringify(TOBY)}, role: "admin" }`);
  const data = JSON.stringify(body);
  return {
    status: (lane) => run(`dirStatusLine(${data}.targets.find((t) => t.lane === ${JSON.stringify(lane)}))`) as string,
    notices: run(`dirNoticesHtml(${data})`) as string,
  };
}

/** The AC fixture: pam's directive #1 at now-4m -- westi delivered, saleout failed. */
async function seedAc(at = clock - 4 * MIN): Promise<void> {
  await seedDirective(1, PAM, at);
  await seedDelivery(okRow(1, "westi", at));
  await seedDelivery(failedRow(1, "saleout", at));
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  h.env.PIPEDRIVE_API_TOKEN = "qa-fake-pipedrive-token-009";
  pam = await h.sessionFor(await h.seedUser({ email: PAM, role: "admin", client_id: null }));
  toby = await h.sessionFor(await h.seedUser({ email: TOBY, role: "admin", client_id: null }));
  vi.useFakeTimers({ toFake: ["Date"] });
  pd = stubPipedrive();
  jh = stubJethatch();
  await setClock(T0, defaultFleet());
});

afterEach(async () => {
  // Never an upstream GET: both routes ran off the cached fleet. Never Pipedrive.
  expect(jh.calls.filter((c) => c.method !== "POST")).toEqual([]);
  expect(jh.calls.every((c) => c.auth === `Bearer ${JETHATCH_KEY}`)).toBe(true);
  expect(pd).toEqual([]);
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SLOW = 60_000;
const OTHERS: Lane[] = ["saleout", "salein", "plqi", "inlu", "bry"];

describe("DIR-U-009: an agent delivered to 4 min ago by another admin is skipped; a failed delivery does not block", () => {
  it("DIR-U-009 AC: seeded ok=1 westi (pam@, now-4m) + failed saleout (now-4m) -> toby@ 'all' delivers 5, skips westi 'cooldown', no POST to westi", async () => {
    await seedAc();
    const out = await send(toby, "all");
    expect(out.status).toBe(200);
    expect(out.json).toMatchObject({ ok: true, recorded: true, directive_id: 2, delivered: 5, failed: 0, skipped: 1 });
    expect(out.posted).toEqual(OTHERS.map(SESSION)); // lane order, westi absent
    expect(out.posted).not.toContain(SESSION("westi"));
    const rows = await deliveries(2);
    expect(rows).toHaveLength(6);
    expect(rows.find((r) => r.lane === "westi")).toEqual({
      directive_id: 2, agent_id: ID.westi, agent_name: "Westi", lane: "westi", session_id: null,
      ok: 0, skipped: 1, error: "cooldown", message_id: null, sent_at: iso(clock),
    });
    // saleout's failed row 4 min ago did not block it.
    expect(rows.find((r) => r.lane === "saleout")).toMatchObject({ agent_id: ID.saleout, session_id: SESSION("saleout"), ok: 1, skipped: 0, error: null });
    for (const lane of OTHERS) expect(rows.find((r) => r.lane === lane)).toMatchObject({ ok: 1, skipped: 0, error: null, session_id: SESSION(lane) });
    const d = await h.env.DB.prepare("SELECT author, delivered, failed, skipped FROM sdr_directives WHERE id = 2").first();
    expect(d).toEqual({ author: TOBY, delivered: 5, failed: 0, skipped: 1 });
    // The seeded rows are untouched.
    expect((await deliveries(1)).sort((a, b) => a.lane!.localeCompare(b.lane!)))
      .toEqual([failedRow(1, "saleout", clock - 4 * MIN), okRow(1, "westi", clock - 4 * MIN)]);
  }, SLOW);

  it("DIR-U-009 (two sessions, EC-024): pam@ sends ['westi'] through the route, 4 min later toby@ 'all' -> same outcome", async () => {
    const first = await send(pam, ["westi"]);
    expect(first.json).toMatchObject({ delivered: 1, failed: 0, skipped: 0 });
    expect(first.posted).toEqual([SESSION("westi")]);
    await setClock(clock + 4 * MIN);
    const out = await send(toby, "all");
    expect(out.json).toMatchObject({ ok: true, recorded: true, directive_id: 2, delivered: 5, failed: 0, skipped: 1 });
    expect(out.posted).toEqual(OTHERS.map(SESSION));
    expect((await deliveries(2)).find((r) => r.lane === "westi")).toMatchObject({ ok: 0, skipped: 1, error: "cooldown", session_id: null });
  }, SLOW);

  it("DIR-U-009: GET before the POST agrees with the POST decision -- westi 'cooldown · 6 min left' by pam@, saleout available, every other lane available", async () => {
    await seedAc();
    const before = await list();
    const w = byLane(before, "westi");
    expect(w).toMatchObject({ available: false, blocked: "cooldown", cooldown_minutes: 6, session: null });
    expect(w.last).toMatchObject({ directive_id: 1, ok: 1, sent_at: iso(clock - 4 * MIN) });
    expect(byLane(before, "saleout")).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
    expect(byLane(before, "saleout").last).toMatchObject({ directive_id: 1, ok: 0, error: "jethatch_rate_limited" });
    const ui = spa(before);
    expect(ui.status("westi")).toBe("cooldown · 6 min left");
    expect(ui.status("saleout")).toMatch(/^orchestrator session/);
    expect(ui.notices).toContain("Westi is on cooldown.");
    expect(ui.notices).toContain("4 minutes ago by " + PAM);
    expect(ui.notices).toContain("in 6 minutes");
    expect(ui.notices).not.toContain("Saleout is on cooldown");
    const available = before.targets.filter((t) => t.available).map((t) => t.lane);
    const out = await send(toby, "all");
    // Exactly the lanes GET called available were posted to.
    expect(out.posted).toEqual(available.map(SESSION));
    expect(before.targets.filter((t) => !t.available).map((t) => t.lane)).toEqual(["westi"]);
  }, SLOW);

  it("DIR-U-009 boundary: ok=1 at exactly now-10:00 is available; 9:59.999 / 9:59 / 4:00 / 0 are cooldown (exclusive at 10:00); cooldown_minutes = 10 - floor(age)", async () => {
    const cases: Array<{ age: number; blocked: boolean; left: number | null }> = [
      { age: 0, blocked: true, left: 10 },
      { age: 1, blocked: true, left: 10 },
      { age: 59 * SEC, blocked: true, left: 10 },
      { age: 1 * MIN, blocked: true, left: 9 },
      { age: 4 * MIN, blocked: true, left: 6 },
      { age: 9 * MIN + 59 * SEC, blocked: true, left: 1 },
      { age: 10 * MIN - 1, blocked: true, left: 1 },
      { age: 10 * MIN, blocked: false, left: null },
      { age: 10 * MIN + 1, blocked: false, left: null },
      { age: 11 * MIN, blocked: false, left: null },
    ];
    let id = 100;
    for (const c of cases) {
      await h.env.DB.prepare("DELETE FROM sdr_directive_deliveries").run();
      await seedDirective(++id, PAM, clock - c.age);
      await seedDelivery(okRow(id, "westi", clock - c.age));
      const t = byLane(await list(), "westi");
      expect({ age: c.age, blocked: t.blocked, left: t.cooldown_minutes, available: t.available })
        .toEqual({ age: c.age, blocked: c.blocked ? "cooldown" : null, left: c.left, available: !c.blocked });
      const out = await send(toby, ["westi", "salein"]);
      expect({ age: c.age, status: out.status, posted: out.posted, json: { delivered: out.json.delivered, skipped: out.json.skipped } }).toEqual({
        age: c.age, status: 200,
        posted: c.blocked ? [SESSION("salein")] : [SESSION("westi"), SESSION("salein")],
        json: { delivered: c.blocked ? 1 : 2, skipped: c.blocked ? 1 : 0 },
      });
      id = Number(out.json.directive_id);
    }
  }, 120_000);

  it("DIR-U-009: a skipped (cooldown) row does not start or extend a cooldown -- expired ok=1 at -14m + skipped at -4m -> delivered; a skipped row alone at -1m -> delivered", async () => {
    await seedDirective(1, PAM, clock - 14 * MIN);
    await seedDelivery(okRow(1, "westi", clock - 14 * MIN));
    await seedDirective(2, TOBY, clock - 4 * MIN);
    await seedDelivery(skippedRow(2, "westi", clock - 4 * MIN));
    await seedDirective(3, TOBY, clock - 1 * MIN);
    await seedDelivery(skippedRow(3, "plqi", clock - 1 * MIN));
    const g = await list();
    expect(byLane(g, "westi")).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
    expect(byLane(g, "plqi")).toMatchObject({ available: true, blocked: null, cooldown_minutes: null });
    const out = await send(toby, ["westi", "plqi"]);
    expect(out.json).toMatchObject({ delivered: 2, failed: 0, skipped: 0 });
    expect(out.posted).toEqual([SESSION("westi"), SESSION("plqi")]);
  }, SLOW);

  it("DIR-U-009: a failed row never starts a cooldown, whatever its age (0 s, 1 min, 4 min) or error", async () => {
    await seedDirective(1, PAM, clock);
    await seedDelivery(failedRow(1, "saleout", clock, "jethatch_key_rejected"));
    await seedDelivery(failedRow(1, "salein", clock - 1 * MIN, "jethatch_unreachable"));
    await seedDelivery(failedRow(1, "bry", clock - 4 * MIN, "jethatch_session_not_found"));
    const g = await list();
    for (const lane of ["saleout", "salein", "bry"]) expect(byLane(g, lane)).toMatchObject({ available: true, blocked: null });
    const out = await send(toby, ["saleout", "salein", "bry"]);
    expect(out.json).toMatchObject({ delivered: 3, failed: 0, skipped: 0 });
  }, SLOW);

  it("DIR-U-009 (spec EC-010 / 4.5): explicit targets:['westi'] alone on cooldown -> 409 no_targets_available (not directive_cooldown, not 200 skipped); no directive row, no POST", async () => {
    await seedAc();
    const before = await directiveCount();
    const out = await send(toby, ["westi"]);
    expect(out.status).toBe(409);
    expect(out.json.error).toBe("no_targets_available");
    expect(out.json.ok).toBe(false);
    expect(out.json.error).not.toBe("directive_cooldown");
    const t = (out.json.targets as Target[]).find((x) => x.lane === "westi")!;
    expect(t).toMatchObject({ blocked: "cooldown", cooldown_minutes: 6, available: false });
    expect(out.posted).toEqual([]);
    expect(await directiveCount()).toBe(before);
    expect(await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first()).toEqual({ n: 2 });
    // ...whereas westi beside an available lane is a 200 with westi skipped.
    const mixed = await send(toby, ["westi", "saleout"]);
    expect(mixed.status).toBe(200);
    expect(mixed.json).toMatchObject({ delivered: 1, skipped: 1 });
    expect(mixed.posted).toEqual([SESSION("saleout")]);
  }, SLOW);

  it("DIR-U-009: the cooldown is per agent, not per author -- pam@'s, toby@'s own, and an author-less ledger row all block", async () => {
    await seedDirective(1, PAM, clock - 4 * MIN);
    await seedDelivery(okRow(1, "westi", clock - 4 * MIN));
    await seedDirective(2, TOBY, clock - 3 * MIN);
    await seedDelivery(okRow(2, "plqi", clock - 3 * MIN));
    await seedDelivery(okRow(999, "bry", clock - 2 * MIN)); // no sdr_directives row at all
    for (const cookie of [toby, pam]) {
      const g = await list(cookie);
      expect(["westi", "plqi", "bry"].map((l) => [l, byLane(g, l).blocked, byLane(g, l).cooldown_minutes]))
        .toEqual([["westi", "cooldown", 6], ["plqi", "cooldown", 7], ["bry", "cooldown", 8]]);
    }
    const out = await send(pam, "all");
    expect(out.json).toMatchObject({ delivered: 3, skipped: 3 });
    expect(out.posted).toEqual(["saleout", "salein", "inlu"].map(SESSION));
  }, SLOW);

  it("DIR-U-009: keyed by agent_id -- a new orchestrator session, or a row recorded under another lane/session, keeps the agent's cooldown", async () => {
    await seedDirective(1, PAM, clock - 4 * MIN);
    // Same agent id, but the row says lane 'salein' and an old session.
    await seedDelivery({ ...okRow(1, "westi", clock - 4 * MIN), lane: "salein", session_id: "sess-old-westi", agent_name: "Westi (old)" });
    // Westi's orchestrator session changed since.
    await setClock(clock, fleet.map((f) => f.id === ID.westi ? { ...f, session: "sess-orch-westi-v2" } : f));
    const g = await list();
    expect(byLane(g, "westi")).toMatchObject({ blocked: "cooldown", cooldown_minutes: 6 });
    expect(byLane(g, "salein")).toMatchObject({ blocked: null, available: true });
    const out = await send(toby, ["westi", "salein"]);
    expect(out.json).toMatchObject({ delivered: 1, skipped: 1 });
    expect(out.posted).toEqual([SESSION("salein")]);
  }, SLOW);

  it("DIR-U-009: an agent moved to another lane keeps its cooldown there; the agent now on its old lane is not blocked (pinned: keyed by agent, not lane)", async () => {
    await seedAc(); // westi's agent delivered 4 min ago
    // The Westi agent is renamed 'Saleout' (moves lane); the old Saleout agent goes;
    // a brand-new agent takes the name Westi.
    const NEW_WESTI = "11111111-2222-4333-8444-555555555555";
    await setClock(clock, [
      { id: ID.westi, name: "Saleout", session: "sess-orch-moved" },
      { id: NEW_WESTI, name: "Westi", session: "sess-orch-new-westi" },
      ...defaultFleet().filter((f) => f.id !== ID.westi && f.id !== ID.saleout),
    ]);
    const g = await list();
    expect(byLane(g, "saleout")).toMatchObject({ agent: { id: ID.westi, name: "Saleout" }, blocked: "cooldown", cooldown_minutes: 6, available: false });
    expect(byLane(g, "westi")).toMatchObject({ agent: { id: NEW_WESTI }, blocked: null, available: true, last: null });
    const out = await send(toby, "all");
    expect(out.json).toMatchObject({ delivered: 5, skipped: 1 });
    expect(out.posted).toContain("sess-orch-new-westi");
    expect(out.posted).not.toContain("sess-orch-moved");
    expect((await deliveries(2)).find((r) => r.agent_id === ID.westi)).toMatchObject({ lane: "saleout", skipped: 1, error: "cooldown" });
  }, SLOW);

  it("DIR-U-009: renamed out of every lane -> the lane is blocked agent_not_in_snapshot (not cooldown); renamed back within the window -> cooldown again", async () => {
    await seedAc();
    await setClock(clock, fleet.map((f) => f.id === ID.westi ? { ...f, name: "Westi-paused" } : f));
    expect(byLane(await list(), "westi")).toMatchObject({ blocked: "agent_not_in_snapshot", agent: { id: null } });
    await setClock(clock + 1 * MIN, defaultFleet());
    expect(byLane(await list(), "westi")).toMatchObject({ blocked: "cooldown", cooldown_minutes: 5, agent: { id: ID.westi } });
  }, SLOW);
});

describe("DIR-U-009 / F95: a newer non-ok ledger row never hides a live cooldown (spec 5.7: 'newest row per agent with ok = 1')", () => {
  /** pam@ delivers to westi at T0; toby@'s 'all' at T0+4m skips it (cooldown row); at T0+6m westi is 4 min from free. */
  async function chain() {
    const first = await send(pam, ["westi"]);
    expect(first.posted).toEqual([SESSION("westi")]);
    await setClock(T0 + 4 * MIN);
    const second = await send(toby, "all");
    expect(second.json).toMatchObject({ delivered: 5, skipped: 1 });
    expect(second.posted).not.toContain(SESSION("westi"));
    await setClock(T0 + 6 * MIN);
  }

  it("F95: at T0+6m westi is still on cooldown: GET blocked 'cooldown' 4 min left; POST ['westi'] -> 409 no_targets_available, no second POST", async () => {
    await chain();
    expect(byLane(await list(), "westi")).toMatchObject({ blocked: "cooldown", cooldown_minutes: 4 });
    const third = await send(toby, ["westi"]);
    expect(third.status).toBe(409);
    expect(third.posted).toEqual([]);
  }, SLOW);

  it("F95/F96: after the skip, `last` is the newest row (toby@'s skip) and `last_delivered` the cooldown row (pam@'s); the SPA notice names pam@, 6 minutes ago", async () => {
    await chain();
    const g = await list();
    const w = byLane(g, "westi") as Target & { last_delivered: (DeliveryRow & { by: string | null }) | null };
    expect(w.last).toMatchObject({ directive_id: 2, ok: 0, skipped: 1, error: "cooldown", by: TOBY });
    expect(w.last_delivered).toMatchObject({ directive_id: 1, ok: 1, skipped: 0, error: null, sent_at: iso(T0), by: PAM });
    const ui = spa(g);
    expect(ui.status("westi")).toBe("cooldown · 4 min left");
    // The other five are on toby@'s 2-minute-old cooldown; westi's notice is pam@'s.
    const notice = ui.notices.split("</div></div>").find((n) => n.includes("Westi is on cooldown."))!;
    expect(notice).toContain("6 minutes ago by " + PAM);
    expect(notice).toContain("in 4 minutes");
    expect(notice).not.toContain(TOBY);
  }, SLOW);

  const hiders: Array<[string, (id: number, at: number) => Partial<DeliveryRow> & { directive_id: number; agent_id: string; ok: number; sent_at: string }]> = [
    ["skipped 'cooldown'", (id, at) => skippedRow(id, "westi", at, "cooldown")],
    ["skipped 'agent_not_running'", (id, at) => skippedRow(id, "westi", at, "agent_not_running")],
    ["skipped 'no_orchestrator_session'", (id, at) => skippedRow(id, "westi", at, "no_orchestrator_session")],
    ["skipped 'daily_cap'", (id, at) => skippedRow(id, "westi", at, "daily_cap")],
    ["failed upstream (e.g. via the F87 race)", (id, at) => failedRow(id, "westi", at)],
  ];
  for (const [label, row] of hiders) {
    it(`F95: ok=1 at -6m then a newer ${label} row at -4m -> still cooldown, 4 min left`, async () => {
      await seedDirective(1, PAM, clock - 6 * MIN);
      await seedDelivery(okRow(1, "westi", clock - 6 * MIN));
      await seedDirective(2, TOBY, clock - 4 * MIN);
      await seedDelivery(row(2, clock - 4 * MIN));
      expect(byLane(await list(), "westi")).toMatchObject({ blocked: "cooldown", cooldown_minutes: 4 });
    }, SLOW);
  }
});
