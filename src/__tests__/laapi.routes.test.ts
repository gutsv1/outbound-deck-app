// LA-RT-001..013 (MON-UNIT-039..051): Lead Automation read routes against the
// real router + D1 schema (createAuthHarness), clock pinned (fake Date only).
// D1 only: no upstream is stubbed except the throwing fetch of LA-RT-010.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { techPeriod } from "../lacore";

const SLOW = 60_000;
const T0 = new Date("2026-12-03T21:00:00.000Z"); // 1:00 PM PT
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ago = (ms: number) => new Date(T0.getTime() - ms).toISOString();
type Json = Record<string, any>;

let h: AuthHarness; let admin: string;

async function userWith(email: string, appRole: string): Promise<{ id: number; cookie: string }> {
  const isAdmin = appRole.includes("admin");
  const id = await h.seedUser({ email, role: isAdmin ? "admin" : "member", client_id: isAdmin ? null : CLIENT_ID });
  await h.env.DB.prepare("UPDATE sdr_users SET app_role = ? WHERE id = ?").bind(appRole, id).run();
  return { id, cookie: await h.sessionFor(id) };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createAuthHarness();
  admin = (await userWith("pedro@westpeak.example", "admin")).cookie;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const get = async (path: string, cookie: string | null = admin): Promise<{ status: number; body: Json }> => {
  const res = await h.api("GET", path, { cookie });
  return { status: res.status, body: (await res.json()) as Json };
};

let seq = 0;
/** One lg_la_runs row; defaults = a done script run started 1 h ago. */
async function seedRun(o: Json = {}): Promise<number> {
  const row: Json = {
    run_key: `rk-${++seq}`, origin: "script", trigger: "external", source: "other", status: "done",
    started_at: ago(HOUR), created_at: ago(HOUR), ...o,
  };
  const cols = Object.keys(row);
  const r = await h.env.DB.prepare(
    `INSERT INTO lg_la_runs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...cols.map((c) => row[c])).first<{ id: number }>();
  return r!.id;
}

async function seedSetting(key: string, value: string, by: string | null = null, at = ago(2 * DAY)) {
  await h.env.DB.prepare(
    "INSERT OR REPLACE INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)",
  ).bind(key, value, by, at).run();
}

const ids = (b: Json): number[] => b.runs.map((r: Json) => r.id).sort((a: number, c: number) => a - c);
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

const ROUTES = ["/api/lead-automation", "/api/lead-automation/runs", "/api/lead-automation/runs/RUN"];

describe("access (LA-RT-001, LA-RT-002)", () => {
  it("LA-RT-001 no session 401; Viewer / Member / Manager 403 forbidden_page; Admin and Super Admin 200", async () => {
    const run = String(await seedRun());
    const paths = ROUTES.map((p) => p.replace("RUN", run));
    for (const p of paths) expect((await get(p, null)).status, p).toBe(401);
    for (const role of ["viewer", "member", "manager"]) {
      const { cookie } = await userWith(`${role}@westpeak.example`, role);
      for (const p of paths) {
        const r = await get(p, cookie);
        expect([r.status, r.body.error], `${role} ${p}`).toEqual([403, "forbidden_page"]);
      }
    }
    for (const role of ["admin", "super_admin"]) {
      const { cookie } = await userWith(`${role}2@westpeak.example`, role);
      for (const p of paths) expect((await get(p, cookie)).status, `${role} ${p}`).toBe(200);
    }
  }, SLOW);

  it("LA-RT-002 a per-user view grant reads all three GETs and every write is refused; a none row removes an Admin", async () => {
    const run = String(await seedRun());
    const v = await userWith("vic@westpeak.example", "viewer");
    await h.env.DB.prepare("INSERT INTO sdr_page_perms (user_id, page, level) VALUES (?, 'lead_automation', 'view')").bind(v.id).run();
    for (const p of ROUTES.map((x) => x.replace("RUN", run))) expect((await get(p, v.cookie)).status, p).toBe(200);
    expect((await get("/api/lead-automation", v.cookie)).body.can).toEqual({ edit: false, action: false });
    expect((await get("/api/lead-automation")).body.can).toEqual({ edit: true, action: true });
    for (const [m, p] of [["POST", "/api/lead-automation"], ["PUT", "/api/lead-automation/runs"], ["DELETE", `/api/lead-automation/runs/${run}`]]) {
      expect((await h.api(m, p, { cookie: v.cookie, body: {} })).status, `${m} ${p}`).toBe(403);
      expect((await h.api(m, p, { cookie: admin, body: {} })).status, `admin ${m} ${p}`).toBe(405);
    }
    const a = await userWith("ann@westpeak.example", "admin");
    await h.env.DB.prepare("INSERT INTO sdr_page_perms (user_id, page, level) VALUES (?, 'lead_automation', 'none')").bind(a.id).run();
    expect((await get("/api/lead-automation", a.cookie)).status).toBe(403);
  }, SLOW);
});

describe("summary (LA-RT-003..005, LA-RT-013)", () => {
  it("LA-RT-003 tiles give exact counts for 1, 7 and 30 days; a bad days falls back to 7", async () => {
    await seedRun({ status: "done", started_at: ago(12 * HOUR), finished_at: ago(11 * HOUR), loaded: 100 });
    await seedRun({ status: "failed", started_at: ago(3 * DAY), finished_at: ago(3 * DAY - 10 * MIN), loaded: 5, failure_code: "reported" });
    await seedRun({ status: "partial", started_at: ago(20 * DAY), finished_at: ago(20 * DAY), loaded: 50 });
    await seedRun({ status: "done", started_at: ago(40 * DAY), finished_at: ago(40 * DAY), loaded: 1000 });
    const newest = await seedRun({ status: "running", started_at: ago(10 * MIN), heartbeat_at: ago(5 * MIN) });
    await seedRun({ status: "running", started_at: ago(2 * HOUR), heartbeat_at: ago(HOUR) });
    const common = { stalled: 1, loaded_24h: 100, last_run_text: "10 min ago", last_failure_text: "2 d ago",
      stalled_text: "no report for 1 h", last_run_ref: `#${newest}` };
    const want: Record<string, Json> = {
      "1": { window_days: 1, runs: 3, running: 1, failed: 0, partial: 0, loaded: 100, ...common },
      "7": { window_days: 7, runs: 4, running: 1, failed: 1, partial: 0, loaded: 105, ...common },
      "30": { window_days: 30, runs: 5, running: 1, failed: 1, partial: 1, loaded: 155, ...common },
      "99": { window_days: 7, runs: 4, running: 1, failed: 1, partial: 0, loaded: 105, ...common },
      "abc": { window_days: 7, runs: 4, running: 1, failed: 1, partial: 0, loaded: 105, ...common },
    };
    for (const [d, tiles] of Object.entries(want)) {
      const r = await get(`/api/lead-automation?days=${d}`);
      expect(r.status).toBe(200);
      expect(r.body.tiles, `days=${d}`).toEqual({ ...tiles, window_text: tiles.window_days === 1 ? "24 h" : `${tiles.window_days} days` });
    }
    expect((await get("/api/lead-automation")).body.tiles.window_days).toBe(7);
  }, SLOW);
});

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function seedCamp(n: number, name: string, family: string, brand: string, o: Json = {}) {
  const c = { workspace: "westpeak", kind: "BuiltWith", status: 1, leads: 3000, contacted: 1000, bounced: 21,
    leads_left: 2000, leads_left_capped: 0, fetched_at: ago(22 * MIN), ...o };
  await h.env.DB.prepare(`INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status,
    leads, contacted, bounced, leads_left, leads_left_capped, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(cid(n), c.workspace, name, family, brand, c.kind, c.status, c.leads, c.contacted, c.bounced, c.leads_left,
      c.leads_left_capped, c.fetched_at).run();
}
async function seedPace(n: number, perDay: number) {
  for (let d = 1; d <= 7; d++) {
    await h.env.DB.prepare("INSERT INTO sdr_cold_daily (campaign_id, day, new_contacted, fetched_at) VALUES (?, ?, ?, ?)")
      .bind(cid(n), ago(d * DAY).slice(0, 10), perDay, ago(HOUR)).run();
  }
}

describe("campaign stock (LA-RT-004)", () => {
  it("LA-RT-004 only LEGACY CloudPeak / Inlume / Pelican; capped 1,500+; stock levels; stale at 121 min; lifetime bounce; rule null", async () => {
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak", { leads_left: 312 });
    await seedCamp(2, "LEGACY · Inlume · Store Leads", "LEGACY", "Inlume", { workspace: "inlume", leads_left: 1500, leads_left_capped: 1 });
    await seedCamp(3, "LEGACY · Pelican · BuiltWith", "LEGACY", "Pelican", { workspace: "pelicaniq", leads_left: 0, status: 2 });
    await seedCamp(4, "LEGACY · CloudPeak · Store Leads", "LEGACY", "CloudPeak", { leads_left: 50, fetched_at: ago(121 * MIN), bounced: 80 });
    await seedCamp(5, "LEGACY · Inlume · Generic", "LEGACY", "Inlume", { leads_left: null, contacted: 0, bounced: 0 });
    await seedCamp(6, "NEW · CloudPeak · Decision-maker", "NEW", "CloudPeak");
    await seedCamp(7, "LEGACY · Bryt · BuiltWith", "LEGACY", "Bryt");
    await seedCamp(8, "LEGACY · SalesCanyon · Generic", "LEGACY", "SalesCanyon");
    await seedPace(1, 100);
    await seedPace(4, 100);
    const { body } = await get("/api/lead-automation");
    const by = Object.fromEntries(body.campaigns.map((c: Json) => [c.campaign_id, c]));
    expect(Object.keys(by).sort()).toEqual([1, 2, 3, 4, 5].map(cid));
    expect(by[cid(1)]).toEqual({
      campaign_id: cid(1), name: "LEGACY · CloudPeak · BuiltWith", brand: "cloudpeak", brand_label: "CloudPeak",
      workspace: "westpeak", status: 1, status_text: "Active", sendable: true,
      unsent: 312, unsent_capped: false, unsent_text: "312", days_left_text: "3 days", stock_level: "ok",
      bounce_window: "lifetime", bounce_pct: null, bounce_text: "2.1% lifetime", bounce_level: "ok",
      synced_text: "22 min ago", stale: false, rule: null,
    });
    expect(by[cid(2)]).toMatchObject({ brand: "inlume", unsent_text: "1,500+", unsent_capped: true, stock_level: "ok", days_left_text: "—" });
    expect(by[cid(3)]).toMatchObject({ brand: "pelicaniq", brand_label: "PelicanIQ", stock_level: "empty", status_text: "Paused", sendable: false });
    expect(by[cid(4)]).toMatchObject({ stale: true, stock_level: "unknown", synced_text: "2 h ago", days_left_text: "<1 day",
      bounce_text: "8.0% lifetime", bounce_level: "warn", bounce_pct: null });
    expect(by[cid(5)]).toMatchObject({ unsent: null, unsent_text: "—", stock_level: "unknown", bounce_text: "—", bounce_level: "unknown" });
  }, SLOW);
});

describe("slot meter and phase flag (LA-RT-005, LA-RT-013)", () => {
  it("LA-RT-005 used = distinct technologies of the current period; limit 190 or the setting; level and used_text from the server", async () => {
    const cur = techPeriod(T0, null).period_start;
    const prev = techPeriod(new Date(T0.getTime() - 40 * DAY), null).period_start;
    const ins = (p: string, tech: string, at: string, calls: number, via: string) => h.env.DB.prepare(
      "INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via) VALUES (?, ?, ?, ?, ?)",
    ).bind(p, tech, at, calls, via).run();
    await ins(cur, "Shopify", "2026-12-01T18:00:00.000Z", 41, "outbound-deck");
    await ins(cur, "WooCommerce-Checkout", "2026-12-02T18:00:00.000Z", 6, "reported");
    for (let i = 3; i <= 8; i++) await ins(cur, `Tech${i}`, `2026-12-03T0${i}:00:00.000Z`, 1, "reported");
    await ins(prev, "Shopify", "2026-11-02T18:00:00.000Z", 9, "reported");
    await ins(prev, "Magento", "2026-11-03T18:00:00.000Z", 3, "reported");
    let s = (await get("/api/lead-automation")).body.tech_slots;
    expect(s).toMatchObject({ used: 8, limit: 190, level: "ok", used_text: "8 / 190", period_start: "2026-12-01", period_end: "2026-12-31" });
    expect(s.technologies[0]).toEqual({ tech: "Shopify", first_used_text: "Dec 1", calls: 41, via: "outbound-deck" });
    expect(s.technologies[1]).toEqual({ tech: "WooCommerce-Checkout", first_used_text: "Dec 2", calls: 6, via: "reported" });
    expect(s.technologies.map((t: Json) => t.tech)).not.toContain("Magento");
    await seedSetting("lead_automation.bw_tech_limit", "10");
    s = (await get("/api/lead-automation")).body.tech_slots;
    expect(s).toMatchObject({ used: 8, limit: 10, level: "warn", used_text: "8 / 10" });
    await seedSetting("lead_automation.bw_tech_limit", "8");
    expect((await get("/api/lead-automation")).body.tech_slots).toMatchObject({ level: "full", used_text: "8 / 8" });
  }, SLOW);

  it("LA-RT-013 engine.available false, rules [] and every campaign's rule null while the engine is not wired", async () => {
    await seedSetting("lead_automation.engine", "on", "pedro@westpeak.example");
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak");
    const { body } = await get("/api/lead-automation");
    expect(body.engine).toMatchObject({ available: false, enabled: false, changed_by: "pedro@westpeak.example", changed_text: "2 d ago" });
    expect(body.rules).toEqual([]);
    expect(body.rule_form).toBeUndefined(); // task 22: the dialog data ships only with the engine
    expect(body.campaigns.map((c: Json) => c.rule)).toEqual([null]);
  }, SLOW);

  it("LA-RT-014 task 17/25: while env LA_ENGINE_AVAILABLE is not \"1\" every rules / engine write answers 503 engine_unavailable", async () => {
    (h.env as unknown as Json).LA_ENGINE_AVAILABLE = "true"; // only the exact "1" opens it
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak");
    const body = { name: "R", campaign_id: cid(1), technologies: ["Shopify"], countries: ["US"], min_unsent: 5, daily_cap: 5 };
    for (const [m, p, b] of [["POST", "/rules", body], ["PUT", "/rules/1", { daily_cap: 2 }], ["DELETE", "/rules/1", undefined],
      ["POST", "/rules/1/enable", { confirm: true }], ["POST", "/rules/1/disable", undefined],
      ["POST", "/rules/1/run", { confirm: true }], ["PUT", "/engine", { enabled: true, confirm: true }]] as const) {
      const res = await h.api(m, `/api/lead-automation${p}`, { cookie: admin, body: b });
      expect([res.status, ((await res.json()) as Json).error], `${m} ${p}`).toEqual([503, "engine_unavailable"]);
    }
    const n = await h.env.DB.prepare("SELECT (SELECT COUNT(*) FROM lg_la_rules) + (SELECT COUNT(*) FROM lg_la_rule_log) AS n").first<Json>();
    expect(n!.n).toBe(0);
  }, SLOW);

  it("LA-RT-015 task 25: the secret alone opens and closes the engine (no code deploy)", async () => {
    await seedSetting("lead_automation.engine", "on", "pedro@westpeak.example");
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak");
    const env = h.env as unknown as Json;
    env.LA_ENGINE_AVAILABLE = "1"; // wrangler secret put LA_ENGINE_AVAILABLE -> 1
    let { body } = await get("/api/lead-automation");
    expect(body.engine).toMatchObject({ available: true, enabled: true });
    expect(body.rule_form).toBeDefined();
    delete env.LA_ENGINE_AVAILABLE; // wrangler secret delete LA_ENGINE_AVAILABLE
    ({ body } = await get("/api/lead-automation"));
    expect(body.engine).toMatchObject({ available: false, enabled: false });
    expect(body.rule_form).toBeUndefined();
    const res = await h.api("PUT", "/api/lead-automation/engine", { cookie: admin, body: { enabled: false } });
    expect(res.status).toBe(503);
  }, SLOW);
});

describe("run log (LA-RT-006..008)", () => {
  it("LA-RT-006 filters narrow alone and combined; problems = failed + partial + stalled; unknown values fall back", async () => {
    const C1 = cid(1), C2 = cid(2), C3 = cid(3);
    const r1 = await seedRun({ brand: "cloudpeak", campaign_id: C1, status: "done", started_at: ago(HOUR) });
    const r2 = await seedRun({ origin: "agent", brand: "inlume", campaign_id: C2, status: "failed", started_at: ago(2 * HOUR) });
    const r3 = await seedRun({ brand: "pelicaniq", campaign_id: C3, status: "partial", started_at: ago(3 * HOUR) });
    const r4 = await seedRun({ brand: "cloudpeak", campaign_id: C1, status: "running", started_at: ago(20 * MIN), heartbeat_at: ago(MIN) });
    const r5 = await seedRun({ origin: "agent", brand: "cloudpeak", campaign_id: C1, status: "running", started_at: ago(2 * HOUR), heartbeat_at: ago(45 * MIN) });
    const r6 = await seedRun({ brand: "inlume", campaign_id: C2, status: "skipped", started_at: ago(4 * HOUR) });
    const r7 = await seedRun({ brand: "cloudpeak", campaign_id: C1, status: "failed", started_at: ago(10 * DAY) });
    const r8 = await seedRun({ origin: "engine", trigger: "stock_low", rule_id: 3, brand: "cloudpeak", campaign_id: C1, status: "done", started_at: ago(2 * DAY) });
    const cases: [string, number[]][] = [
      ["", [r1, r2, r3, r4, r5, r6, r8]],
      ["status=done", [r1, r8]], ["status=failed", [r2]], ["status=partial", [r3]], ["status=skipped", [r6]],
      ["status=running", [r4]], ["status=stalled", [r5]], ["status=problems", [r2, r3, r5]],
      ["origin=agent", [r2, r5]], ["origin=engine", [r8]], ["brand=inlume", [r2, r6]],
      [`campaign=${C1}`, [r1, r4, r5, r8]], ["rule=3", [r8]], ["days=1", [r1, r2, r3, r4, r5, r6]],
      ["days=30&status=failed", [r2, r7]], ["origin=script&brand=cloudpeak", [r1, r4]],
      ["status=problems&brand=cloudpeak", [r5]], [`status=done&campaign=${C1}&origin=engine`, [r8]],
    ];
    for (const [q, want] of cases) {
      const r = await get(`/api/lead-automation/runs?${q}`);
      expect(r.status, q).toBe(200);
      expect(ids(r.body), q).toEqual(sorted(want));
    }
    const bad = await get("/api/lead-automation/runs?status=bogus&brand=bryt&days=2&origin=x&campaign=%27;--&rule=-1");
    expect(bad.status).toBe(200);
    expect(bad.body.filters).toEqual({ status: null, origin: null, brand: null, source: null, campaign: null, rule: null, days: 7 });
    expect(ids(bad.body)).toEqual(sorted([r1, r2, r3, r4, r5, r6, r8]));
    expect((await get("/api/lead-automation/runs?status=problems&days=30")).body.filters)
      .toEqual({ status: "problems", origin: null, brand: null, source: null, campaign: null, rule: null, days: 30 });
  }, SLOW);

  it("LA-RT-007 120 runs page 50 / 50 / 20 with no row twice or missing, 40 sharing a started_at; bad limit / cursor fall back", async () => {
    const stmts = [];
    for (let i = 0; i < 120; i++) {
      const at = i < 40 ? ago(5 * HOUR) : ago(i * MIN);
      stmts.push(h.env.DB.prepare(`INSERT INTO lg_la_runs (run_key, origin, "trigger", source, status, started_at, created_at)
        VALUES (?, 'script', 'external', 'other', 'done', ?, ?)`).bind(`pg-${i}`, at, at));
    }
    await h.env.DB.batch(stmts);
    const seen: number[] = []; const sizes: number[] = [];
    let before: string | null = null;
    do {
      const r: { body: Json } = await get(`/api/lead-automation/runs${before ? `?before=${before}` : ""}`);
      sizes.push(r.body.runs.length);
      seen.push(...r.body.runs.map((x: Json) => x.id));
      before = r.body.next_before;
    } while (before && sizes.length < 10);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
    const first = (await get("/api/lead-automation/runs")).body.runs.map((x: Json) => x.id);
    for (const q of ["limit=0", "limit=101", "limit=abc", "before=!!!", "before=Zm9v", "before="]) {
      expect((await get(`/api/lead-automation/runs?${q}`)).body.runs.map((x: Json) => x.id), q).toEqual(first);
    }
    expect((await get("/api/lead-automation/runs?limit=100")).body.runs).toHaveLength(100);
    const one = (await get("/api/lead-automation/runs?limit=1")).body;
    expect(one.runs).toHaveLength(1);
    expect(one.next_before).toEqual(expect.any(String));
  }, SLOW);

  it("LA-RT-008 a running run with a 31-min-old heartbeat is stalled: in stalled and problems, not running", async () => {
    const stale = await seedRun({ status: "running", started_at: ago(2 * HOUR), heartbeat_at: ago(31 * MIN) });
    const live = await seedRun({ status: "running", started_at: ago(2 * HOUR), heartbeat_at: ago(29 * MIN) });
    const all = (await get("/api/lead-automation/runs")).body.runs;
    expect(all.find((r: Json) => r.id === stale)).toMatchObject({ status: "running", display_status: "stalled", status_label: "Stalled", level: "warn" });
    expect(all.find((r: Json) => r.id === live)).toMatchObject({ display_status: "running", status_label: "Running", level: "live" });
    expect(ids((await get("/api/lead-automation/runs?status=stalled")).body)).toEqual([stale]);
    expect(ids((await get("/api/lead-automation/runs?status=problems")).body)).toEqual([stale]);
    expect(ids((await get("/api/lead-automation/runs?status=running")).body)).toEqual([live]);
  }, SLOW);
});

describe("run detail (LA-RT-009)", () => {
  it("LA-RT-009 sorted breakdowns with labels, events in order, counts_consistent; unknown / non-numeric id 404", async () => {
    const id = await seedRun({
      origin: "agent", reporter: "lg_refill.py", brand: "cloudpeak", campaign_id: cid(1), campaign_name: "LEGACY · CloudPeak · BuiltWith",
      source: "builtwith", technologies_json: '["Shopify"]', countries_json: '["US","CA","GB","IE"]', status: "done", stage: "loading",
      pulled: 4200, filtered_out: 2910, eligible: 1290, verified: 1012, loaded: 968, skipped_existing: 44, load_failed: 0,
      filter_json: '{"country":610,"duplicate_domain":1492,"free_mail":808}',
      verify_json: '{"ok":1012,"unknown":40,"ok_for_all":141}', load_json: '{"duplicated_leads":31,"in_blocklist":9}',
      stock_before: 312, stock_after: 1280, started_at: "2026-12-04T02:05:00.000Z", finished_at: "2026-12-04T02:09:12.000Z",
      alert_state: null,
    });
    const ev = (kind: string, stage: string | null, detail: unknown, at: string) => h.env.DB.prepare(
      "INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, kind, stage, JSON.stringify(detail), at).run();
    await ev("created", "pulling", { reporter: "lg_refill.py", status: "running", stage: "pulling", counts: {} }, "2026-12-04T02:05:07.000Z");
    await ev("reported", "filtering", { status: "running", stage: "filtering", counts: { pulled: 4200 } }, "2026-12-04T02:07:40.000Z");
    await ev("finished", "loading", { status: "done", stage: "loading", counts: { loaded: 968, skipped_existing: 44 } }, "2026-12-04T02:09:12.000Z");
    const { status, body } = await get(`/api/lead-automation/runs/${id}`);
    expect(status).toBe(200);
    expect(body.run).toMatchObject({
      id, origin_label: "Agent", reporter: "lg_refill.py", trigger_label: "Reported", brand_label: "CloudPeak",
      technologies: ["Shopify"], countries_text: "4 countries", display_status: "done", level: "ok", stage_label: "Loading",
      started_text: "Dec 3, 6:05 PM PT", duration_text: "4 min 12 s", finished_text: "Dec 3, 6:09 PM PT",
      alerted: false, failure_text: null, counts_consistent: true, stock_before: 312, stock_after_text: "≈1,280", attempts: 0,
    });
    expect(body.run.filter_breakdown).toEqual([
      { reason: "duplicate_domain", label: "Already loaded before (same domain)", count: 1492 },
      { reason: "free_mail", label: "Free-mail address only", count: 808 },
      { reason: "country", label: "Outside the demo countries", count: 610 },
    ]);
    expect(body.run.verify_breakdown).toEqual([{ result: "ok", label: "ok — loaded or ready", count: 1012 },
      { result: "ok_for_all", label: "ok_for_all (catch-all) — not loaded", count: 141 }, { result: "unknown", label: "Unknown", count: 40 }]);
    expect(body.run.load_breakdown).toEqual({ duplicated_leads: 31, in_blocklist: 9 });
    // Task 7 (MON-UX-E-005): the detail's words come from the server.
    expect(body.run).toMatchObject({
      load_rows: [{ key: "duplicated_leads", label: "Already in the workspace (duplicate lead)", count: 31 },
        { key: "in_blocklist", label: "On the Instantly block list", count: 9 }],
      load_text: "31 duplicates · 9 on block list", origin_text: "Agent · lg_refill.py", countries: ["US", "CA", "GB", "IE"],
      counts_text: "4,200 pulled, 2,910 filtered out, 1,290 eligible, 1,012 verified, 968 loaded, 44 already in the workspace, 0 failed to load.",
      campaign_known: false,
    });
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak");
    expect((await get(`/api/lead-automation/runs/${id}`)).body.run.campaign_known).toBe(true);
    expect(body.events.map((e: Json) => [e.kind, e.at_text, e.text])).toEqual([
      ["created", "6:05:07 PM", "Run reported by lg_refill.py."],
      ["reported", "6:07:40 PM", "4,200 pulled."],
      ["finished", "6:09:12 PM", "Done. 968 loaded, 44 already in the workspace."],
    ]);
    const bad = await seedRun({ pulled: 100, filtered_out: 10, eligible: 50 });
    expect((await get(`/api/lead-automation/runs/${bad}`)).body.run.counts_consistent).toBe(false);
    const list = (await get("/api/lead-automation/runs")).body.runs.find((r: Json) => r.id === id);
    expect(Object.keys(list).sort()).toEqual(["alerted", "brand", "brand_label", "campaign_id", "campaign_name", "countries_text",
      "counts", "display_status", "duration_text", "failure_code", "failure_text", "goal", "id", "level", "origin",
      "origin_label", "reporter", "rule_id", "rule_name", "run_key", "source", "stage", "stage_label", "started_text", "status",
      "status_label", "technologies", "trigger", "trigger_label", "source_label", "status_note"].sort());
    for (const p of ["999999", "abc", "0", "1.5", "-1"]) {
      const r = await get(`/api/lead-automation/runs/${p}`);
      expect([r.status, r.body.error], p).toEqual([404, "not_found"]);
    }
  }, SLOW);
});

describe("resilience (LA-RT-010..012)", () => {
  it("LA-RT-010 src/laapi.ts names no fetch; with every outbound call throwing, all three GETs answer 200", async () => {
    const code = readFileSync(new URL("../laapi.ts", import.meta.url), "utf8");
    expect(code).not.toMatch(/\bfetch\b/);
    const id = await seedRun();
    await seedCamp(1, "LEGACY · CloudPeak · BuiltWith", "LEGACY", "CloudPeak");
    const outbound = vi.fn(async () => { throw new Error("no network in read routes"); });
    vi.stubGlobal("fetch", outbound);
    for (const p of ROUTES) expect((await get(p.replace("RUN", String(id)))).status, p).toBe(200);
    expect(outbound).not.toHaveBeenCalled();
  }, SLOW);

  it("LA-RT-011 a broken table answers 503 lead_automation_unavailable, not a 500", async () => {
    const id = await seedRun();
    await h.env.DB.prepare("DROP TABLE lg_la_runs").run();
    for (const p of ROUTES) {
      const r = await get(p.replace("RUN", String(id)));
      expect([r.status, r.body], p).toEqual([503, { ok: false, error: "lead_automation_unavailable" }]);
    }
  }, SLOW);

  it("LA-RT-012 engine.configured holds booleans only and no secret value appears in any body", async () => {
    const env = h.env as unknown as Record<string, string>;
    const secrets = {
      LEADGEN_INGEST_TOKEN: "sekrit-ingest-7f3a", SLACK_WEBHOOK_LEAD_AUTOMATION: "https://hooks.slack.test/sekrit-la",
      SLACK_WEBHOOK_URL: "https://hooks.slack.test/sekrit-url", INSTANTLY_KEY_WESTPEAK: "sekrit-inst-wp",
      INSTANTLY_KEY_INLUME: "sekrit-inst-iv", BUILTWITH_API_KEY: "sekrit-bw", ELV_API_KEY: "sekrit-elv",
    };
    Object.assign(env, secrets);
    const id = await seedRun({ failure_code: "reported", failure_reason: "boom", status: "failed" });
    await seedCamp(1, "LEGACY · Inlume · BuiltWith", "LEGACY", "Inlume", { workspace: "inlume" });
    const { body } = await get("/api/lead-automation");
    expect(body.engine.configured).toEqual({
      builtwith: true, elv: true, slack: true, instantly: { westpeak: true, pelicaniq: false, inlume: true },
    });
    for (const p of ROUTES) {
      const text = JSON.stringify((await get(p.replace("RUN", String(id)))).body);
      for (const v of Object.values(secrets)) expect(text, p).not.toContain(v);
      expect(text).not.toMatch(/sekrit/);
    }
  }, SLOW);
});

describe("page texts for the SPA (task 6)", () => {
  it("LA-RT-014 stalled row status_note, filtered total, stalled tile text, last-run ref, period text and window options come from the server", async () => {
    const stalled = await seedRun({ status: "running", started_at: ago(3 * HOUR), heartbeat_at: ago(161 * MIN) });
    await seedRun({ origin: "engine", trigger: "manual", status: "running", started_at: ago(2 * HOUR), heartbeat_at: ago(40 * MIN) });
    const newest = await seedRun({ brand: "inlume", started_at: ago(12 * MIN) });
    await seedRun({ status: "failed", failure_code: "reported", started_at: ago(5 * HOUR) });
    const list = (await get("/api/lead-automation/runs")).body;
    expect(list.total).toBe(4);
    const byId = new Map(list.runs.map((r: Json) => [r.id, r]));
    expect((byId.get(stalled) as Json).status_note).toBe("No report from the loader for 2 h 41 min. It will be marked failed after 6 h.");
    expect(list.runs.find((r: Json) => r.origin === "engine").status_note).toBe("No progress for 40 min.");
    expect((byId.get(newest) as Json).status_note).toBeNull();
    expect((byId.get(newest) as Json).source_label).toBe("Other");
    const probs = (await get("/api/lead-automation/runs?status=problems&limit=1")).body;
    expect(probs.runs.length).toBe(1);
    expect(probs.total).toBe(3);
    const s = (await get("/api/lead-automation")).body;
    expect(s.tiles).toMatchObject({ stalled: 2, stalled_text: "no report for 2 h 41 min", last_run_text: "12 min ago", last_run_ref: `#${newest} · Inlume`, window_text: "7 days" });
    expect(s.window_options).toEqual([{ days: 1, label: "Last 24 hours" }, { days: 7, label: "Last 7 days" }, { days: 30, label: "Last 30 days" }]);
    expect(s.tech_slots.period_text).toBe("Dec 1 – Dec 31");
    expect((await get("/api/lead-automation?days=1")).body.tiles.window_text).toBe("24 h");
  }, SLOW);

  it("LA-RT-015 an empty ledger: total 0, no stalled text, no last-run ref", async () => {
    expect((await get("/api/lead-automation/runs")).body.total).toBe(0);
    expect((await get("/api/lead-automation")).body.tiles).toMatchObject({ stalled: 0, stalled_text: null, last_run_ref: null, last_run_text: null });
  }, SLOW);
});
