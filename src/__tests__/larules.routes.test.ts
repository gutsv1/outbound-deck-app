// ENG-INT-001..013 (LA-RL-001..011): Lead Automation rules + engine-switch
// routes (src/larules.ts) against the real router + D1 (createAuthHarness).
// LA_ENGINE_AVAILABLE (env) is unset by default; this suite sets it to "1"
// so the Phase 2 routes are live. The dark answer (503 engine_unavailable) is
// pinned in laapi.routes.test.ts (LA-RT-014), where the env stays unset.
// D1 only: nothing upstream is called (ENG-INT-012 throws on any fetch).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { laDayKey, techPeriod } from "../lacore";
import { SESSION_COOKIE } from "../types";

const mocks = vi.hoisted(() => ({ noTable: new Set<string>() }));
vi.mock("../lacategories", async (orig) => {
  const real = await orig<typeof import("../lacategories")>();
  return { ...real, hasCategoryTable: (b: never) => !mocks.noTable.has(b) && real.hasCategoryTable(b) };
});

const SLOW = 60_000;
const T0 = new Date("2026-12-03T21:00:00.000Z"); // 1:00 PM PT
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ago = (ms: number) => new Date(T0.getTime() - ms).toISOString();
type Json = Record<string, any>;

let h: AuthHarness; let admin: string;

async function userWith(email: string, appRole: string, perm?: string): Promise<{ id: number; cookie: string }> {
  const isAdmin = appRole.includes("admin");
  const id = await h.seedUser({ email, role: isAdmin ? "admin" : "member", client_id: isAdmin ? null : CLIENT_ID });
  await h.env.DB.prepare("UPDATE sdr_users SET app_role = ? WHERE id = ?").bind(appRole, id).run();
  if (perm) {
    await h.env.DB.prepare("INSERT INTO sdr_page_perms (user_id, page, level) VALUES (?, 'lead_automation', ?)").bind(id, perm).run();
  }
  return { id, cookie: await h.sessionFor(id) };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  mocks.noTable.clear();
  h = await createAuthHarness();
  (h.env as unknown as Record<string, string>).LA_ENGINE_AVAILABLE = "1";
  admin = (await userWith("pedro@westpeak.example", "admin")).cookie;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const send = async (method: string, path: string, body?: unknown, cookie: string | null = admin) => {
  const res = await h.api(method, path, { cookie, body });
  return { status: res.status, body: (await res.json()) as Json };
};

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function seedCamp(n: number, name: string, family: string, brand: string, o: Json = {}) {
  const c = { workspace: "westpeak", status: 1, leads_left: 2000, ...o };
  await h.env.DB.prepare(`INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status,
    leads, contacted, bounced, leads_left, leads_left_capped, fetched_at) VALUES (?, ?, ?, ?, ?, 'BuiltWith', ?, 3000,
    1000, 21, ?, 0, ?)`).bind(cid(n), c.workspace, name, family, brand, c.status, c.leads_left, ago(22 * MIN)).run();
}
const cp = (n: number, o: Json = {}) => seedCamp(n, `LEGACY · CloudPeak · BuiltWith ${n}`, "LEGACY", "CloudPeak", o);

const ruleBody = (n: number, o: Json = {}): Json => ({
  name: `Rule ${n}`, campaign_id: cid(n), technologies: ["Shopify"], countries: ["US", "CA", "GB", "IE"],
  min_unsent: 500, daily_cap: 2000, ...o,
});
/** A campaign + its rule through the API; returns the rule id. */
async function makeRule(n: number, o: Json = {}, camp: Json = {}): Promise<number> {
  await cp(n, camp);
  const r = await send("POST", "/api/lead-automation/rules", ruleBody(n, o));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.rule.id;
}
const setRule = (id: number, sql: string, ...binds: unknown[]) =>
  h.env.DB.prepare(`UPDATE lg_la_rules SET ${sql} WHERE id = ?`).bind(...binds, id).run();

let seq = 0;
async function seedRun(o: Json = {}): Promise<number> {
  const row: Json = {
    run_key: `rk-${++seq}`, origin: "engine", trigger: "stock_low", source: "builtwith", status: "done",
    started_at: ago(HOUR), created_at: ago(HOUR), ...o,
  };
  const cols = Object.keys(row);
  const r = await h.env.DB.prepare(
    `INSERT INTO lg_la_runs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...cols.map((c) => row[c])).first<{ id: number }>();
  return r!.id;
}
async function seedSetting(key: string, value: string) {
  await h.env.DB.prepare("INSERT OR REPLACE INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?)")
    .bind(key, value, ago(DAY)).run();
}
const engineOn = () => seedSetting("lead_automation.engine", "on");
const rows = async (sql: string, ...b: unknown[]) => (await h.env.DB.prepare(sql).bind(...b).all<Json>()).results ?? [];
const logs = () => rows("SELECT rule_id, actor, action, detail_json FROM lg_la_rule_log ORDER BY id");
const ruleRow = async (id: number) => (await rows("SELECT * FROM lg_la_rules WHERE id = ?", id))[0];
const setEnv = (o: Record<string, string | undefined>) => Object.assign(h.env as unknown as Json, o);
const ALL_KEYS = { BUILTWITH_API_KEY: "sekrit-bw", ELV_API_KEY: "sekrit-elv", INSTANTLY_KEY_WESTPEAK: "sekrit-wp",
  INSTANTLY_KEY_PELICANIQ: "sekrit-plq", INSTANTLY_KEY_INLUME: "sekrit-iv" };

describe("create (ENG-INT-001..003)", () => {
  it("ENG-INT-001 LA-RL-001 a new rule is disabled, brand + workspace come from the campaign row, require_first_name false, one create log", async () => {
    await seedCamp(1, "LEGACY · Inlume · BuiltWith", "LEGACY", "Inlume", { workspace: "westpeak" });
    const r = await send("POST", "/api/lead-automation/rules",
      ruleBody(1, { technologies: ["Shopify Plus", "WooCommerce"], countries: ["us", "UK", "US"] }));
    expect(r.status).toBe(201);
    expect(r.body.rule).toMatchObject({
      state: "disabled", state_label: "Disabled", brand: "inlume", brand_label: "Inlume", workspace: "westpeak",
      campaign_name: "LEGACY · Inlume · BuiltWith", require_first_name: false,
      technologies: ["Shopify-Plus", "WooCommerce"], countries: ["US", "GB"], open_run: null, last_run: null,
      loaded_today: 0, cap_left_today: 2000, notices: [], updated_by: "pedro@westpeak.example",
    });
    const row = await ruleRow(r.body.rule.id);
    expect(row).toMatchObject({ state: "disabled", brand: "inlume", workspace: "westpeak", require_first_name: 0,
      created_by: "pedro@westpeak.example", deleted_at: null, consecutive_failures: 0 });
    const l = await logs();
    expect(l.map((x) => [x.rule_id, x.actor, x.action])).toEqual([[r.body.rule.id, "pedro@westpeak.example", "create"]]);
    expect(JSON.parse(l[0].detail_json)).toMatchObject({ before: null, after: { state: "disabled", require_first_name: false } });
  }, SLOW);

  it("ENG-INT-002 LA-RL-002 one live rule per campaign; after a delete the campaign takes a new one", async () => {
    const id = await makeRule(1);
    const again = await send("POST", "/api/lead-automation/rules", ruleBody(1, { name: "Second" }));
    expect([again.status, again.body.error]).toEqual([409, "campaign_has_rule"]);
    expect((await send("DELETE", `/api/lead-automation/rules/${id}`)).status).toBe(200);
    const third = await send("POST", "/api/lead-automation/rules", ruleBody(1, { name: "Third" }));
    expect(third.status).toBe(201);
    expect(third.body.rule.id).not.toBe(id);
  }, SLOW);

  it("ENG-INT-003 LA-RL-003 only LEGACY CloudPeak / Inlume / Pelican; unknown campaign 404; bad body 400; nothing stored", async () => {
    await seedCamp(1, "NEW · CloudPeak · BuiltWith", "NEW", "CloudPeak");
    await seedCamp(2, "LEGACY · Bryt · BuiltWith", "LEGACY", "Bryt");
    await seedCamp(3, "LEGACY · SalesCanyon · BuiltWith", "LEGACY", "SalesCanyon");
    for (const n of [1, 2, 3]) {
      const r = await send("POST", "/api/lead-automation/rules", ruleBody(n));
      expect([r.status, r.body.error, r.body.field], `campaign ${n}`).toEqual([400, "invalid_rule", "campaign_id"]);
    }
    const missing = await send("POST", "/api/lead-automation/rules", ruleBody(9));
    expect([missing.status, missing.body.error]).toEqual([404, "campaign_not_found"]);
    await cp(4);
    for (const [patch, field] of [[{ name: "" }, "name"], [{ min_unsent: 1501 }, "min_unsent"],
      [{ daily_cap: 0 }, "daily_cap"], [{ countries: ["XX"] }, "countries"], [{ require_first_name: "yes" }, "require_first_name"]] as const) {
      const r = await send("POST", "/api/lead-automation/rules", ruleBody(4, patch));
      expect([r.status, r.body.error, r.body.field]).toEqual([400, "invalid_rule", field]);
    }
    const notJson = await send("POST", "/api/lead-automation/rules", "{nope");
    expect([notJson.status, notJson.body.field]).toEqual([400, "body"]);
    expect(await rows("SELECT id FROM lg_la_rules")).toEqual([]);
    expect(await logs()).toEqual([]);
  }, SLOW);
});

describe("enable (ENG-INT-004, ENG-INT-005)", () => {
  it("ENG-INT-004 LA-RL-004 enable needs confirm and a category table for the brand", async () => {
    const id = await makeRule(1);
    const bare = await send("POST", `/api/lead-automation/rules/${id}/enable`, {});
    expect([bare.status, bare.body.error]).toEqual([400, "confirm_required"]);
    expect((await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: "true" })).status).toBe(400);
    const ok = await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true });
    expect([ok.status, ok.body.rule.state, ok.body.rule.state_label]).toEqual([200, "enabled", "Enabled"]);
    expect((await logs()).map((l) => l.action)).toEqual(["create", "enable"]);
    // Enabling an enabled rule is a no-op: 200, no second log row.
    expect((await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true })).status).toBe(200);
    expect((await logs()).length).toBe(2);

    await seedCamp(2, "LEGACY · Pelican · BuiltWith", "LEGACY", "Pelican", { workspace: "pelicaniq" });
    const pid = (await send("POST", "/api/lead-automation/rules", ruleBody(2))).body.rule.id;
    mocks.noTable.add("pelicaniq");
    const refused = await send("POST", `/api/lead-automation/rules/${pid}/enable`, { confirm: true });
    expect([refused.status, refused.body.error]).toEqual([409, "category_table_missing"]);
    expect((await ruleRow(pid)).state).toBe("disabled");
  }, SLOW);

  it("ENG-INT-005 LA-RL-005 an auto-disabled rule stays off while its cause holds; GAP-2 three failures re-enable and reset the count", async () => {
    const bounce = await makeRule(1);
    const paused = await makeRule(2);
    const failures = await makeRule(3);
    await setRule(bounce, "state = 'auto_disabled', disabled_reason = 'bounce_rate', disabled_detail = '8.6%'");
    await setRule(paused, "state = 'auto_disabled', disabled_reason = 'campaign_auto_paused'");
    await setRule(failures, "state = 'auto_disabled', disabled_reason = 'consecutive_failures', consecutive_failures = 3");
    const enable = (id: number) => send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true });

    await h.env.DB.prepare("INSERT INTO lg_la_bounce_24h (campaign_id, sent_24h, bounced_24h, checked_at) VALUES (?, 500, 43, ?)")
      .bind(cid(1), ago(MIN)).run(); // 8.6 %
    let r = await enable(bounce);
    expect([r.status, r.body.error, r.body.reason]).toEqual([409, "cause_still_present", "bounce_rate"]);
    // A manual disable keeps the reason, so it is no way around the check.
    expect((await send("POST", `/api/lead-automation/rules/${bounce}/disable`)).status).toBe(200);
    expect((await enable(bounce)).body.error).toBe("cause_still_present");
    await h.env.DB.prepare("UPDATE lg_la_bounce_24h SET bounced_24h = 10 WHERE campaign_id = ?").bind(cid(1)).run(); // 2 %
    r = await enable(bounce);
    expect([r.status, r.body.rule.state, r.body.rule.disabled_reason]).toEqual([200, "enabled", null]);

    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET status = -2 WHERE campaign_id = ?").bind(cid(2)).run();
    r = await enable(paused);
    expect([r.status, r.body.reason]).toEqual([409, "campaign_auto_paused"]);
    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET status = 1 WHERE campaign_id = ?").bind(cid(2)).run();
    expect((await enable(paused)).status).toBe(200);

    r = await enable(failures);
    expect([r.status, r.body.rule.state, r.body.rule.consecutive_failures]).toEqual([200, "enabled", 0]);
    expect((await ruleRow(failures)).consecutive_failures).toBe(0);
  }, SLOW);
});

describe("permissions (ENG-INT-006)", () => {
  it("ENG-INT-006 LA-RL-006 edit manages rules but not enable / disable / run / switch; view and no session are refused", async () => {
    await engineOn();
    const id = await makeRule(1);
    await cp(2);
    const ed = (await userWith("ed@westpeak.example", "admin", "edit")).cookie;
    expect((await send("POST", "/api/lead-automation/rules", ruleBody(2), ed)).status).toBe(201);
    expect((await send("PUT", `/api/lead-automation/rules/${id}`, { daily_cap: 10 }, ed)).status).toBe(200);
    for (const [m, p, b] of [["POST", `/rules/${id}/enable`, { confirm: true }], ["POST", `/rules/${id}/disable`, undefined],
      ["POST", `/rules/${id}/run`, { confirm: true }], ["PUT", "/engine", { enabled: false }]] as const) {
      const r = await send(m, `/api/lead-automation${p}`, b, ed);
      expect([r.status, r.body.error], `${m} ${p}`).toEqual([403, "action_required"]);
    }
    const vw = (await userWith("vic@westpeak.example", "viewer", "view")).cookie;
    const writes = [["POST", "/rules", ruleBody(3)], ["PUT", `/rules/${id}`, { daily_cap: 5 }], ["DELETE", `/rules/${id}`, undefined],
      ["POST", `/rules/${id}/enable`, { confirm: true }], ["POST", `/rules/${id}/run`, { confirm: true }],
      ["PUT", "/engine", { enabled: true, confirm: true }]] as const;
    for (const [m, p, b] of writes) {
      const r = await send(m, `/api/lead-automation${p}`, b, vw);
      expect([r.status, r.body.error], `view ${m} ${p}`).toEqual([403, "forbidden_page"]);
      expect((await send(m, `/api/lead-automation${p}`, b, null)).status, `anon ${m} ${p}`).toBe(401);
    }
    expect((await ruleRow(id)).daily_cap).toBe(10);
    expect((await ruleRow(id)).deleted_at).toBeNull();
  }, SLOW);
});

describe("Run now refusals (TASK-004-026 m4, M1)", () => {
  it("P2FIX-m4-001 Run now is refused while the stored 24h bounce is >= 8% of >= 300 sends", async () => {
    const id = await makeRule(1, { daily_cap: 100 });
    await engineOn();
    await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true });
    const run = () => send("POST", `/api/lead-automation/rules/${id}/run`, { confirm: true });
    const bounce = (sent: number, bounced: number) => h.env.DB.prepare(`INSERT OR REPLACE INTO lg_la_bounce_24h
      (campaign_id, sent_24h, bounced_24h, checked_at) VALUES (?, ?, ?, ?)`).bind(cid(1), sent, bounced, ago(5 * MIN)).run();
    await bounce(400, 32);
    expect([(await run()).status, (await run()).body.error]).toEqual([409, "bounce_rate"]);
    await bounce(299, 100); // under 300 sends: not judged
    expect((await run()).status).toBe(202);
    expect(await rows("SELECT id FROM lg_la_runs WHERE rule_id = ?", id)).toHaveLength(1);
  }, SLOW);

  it("P2FIX-M1-010 Run now is refused once today's EmailListVerify ceiling is used", async () => {
    const id = await makeRule(1, { daily_cap: 100 });
    await engineOn();
    await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true });
    const run = () => send("POST", `/api/lead-automation/rules/${id}/run`, { confirm: true });
    const day = laDayKey(T0);
    const spend = (n: number) => h.env.DB.prepare(`INSERT OR REPLACE INTO lg_la_elv_sends (rule_id, day, sent, updated_at)
      VALUES (?, ?, ?, ?)`).bind(id, day, n, ago(MIN)).run();
    await spend(300);
    expect([(await run()).status, (await run()).body.error]).toEqual([409, "elv_ceiling_reached"]);
    await seedSetting("lead_automation.elv_ceiling_x", "4");
    await spend(399);
    expect((await run()).status).toBe(202);
  }, SLOW);
});

describe("Run now (ENG-INT-007)", () => {
  it("ENG-INT-007 LA-RL-007 queues one manual run and is refused in each blocked state", async () => {
    const id = await makeRule(1, { daily_cap: 100 });
    const run = (b: unknown = { confirm: true }) => send("POST", `/api/lead-automation/rules/${id}/run`, b);
    expect((await run({})).body.error).toBe("confirm_required");
    expect([(await run()).status, (await run()).body.error]).toEqual([409, "engine_off"]);
    await engineOn();
    expect((await run()).body.error).toBe("rule_disabled");
    await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true });
    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET status = 2 WHERE campaign_id = ?").bind(cid(1)).run();
    expect((await run()).body.error).toBe("campaign_not_active");
    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET status = 1 WHERE campaign_id = ?").bind(cid(1)).run();
    // 100 loaded earlier today (PT) uses the cap; yesterday's (PT) does not count.
    const today = await seedRun({ rule_id: id, loaded: 100, started_at: ago(2 * HOUR) });
    expect((await run()).body.error).toBe("daily_cap_reached");
    await h.env.DB.prepare("UPDATE lg_la_runs SET started_at = ? WHERE id = ?").bind(ago(14 * HOUR), today).run();
    const open = await seedRun({ rule_id: id, status: "running", started_at: ago(MIN) });
    expect((await run()).body.error).toBe("run_active");
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'done' WHERE id = ?").bind(open).run();

    const pair = await Promise.all([run(), run()]);
    expect(pair.map((r) => r.status).sort()).toEqual([202, 409]);
    const won = pair.find((r) => r.status === 202)!;
    expect(pair.find((r) => r.status === 409)!.body.error).toBe("run_active");
    const queued = await rows(`SELECT id, run_key, origin, "trigger", status, rule_id, campaign_id, workspace, brand, source,
      technologies_json, started_at, created_at FROM lg_la_runs WHERE status = 'queued'`);
    expect(queued).toEqual([expect.objectContaining({ id: won.body.run_id, origin: "engine", trigger: "manual",
      rule_id: id, campaign_id: cid(1), workspace: "westpeak", brand: "cloudpeak", source: "builtwith",
      technologies_json: '["Shopify"]', started_at: T0.toISOString(), created_at: T0.toISOString() })]);
    expect(queued[0].run_key).toMatch(/^la_[a-z0-9]+$/);
    expect((await ruleRow(id)).last_run_id).toBe(won.body.run_id);
    expect((await logs()).filter((l) => l.action === "run").length).toBe(1);
  }, SLOW);
});

describe("edit (ENG-INT-008)", () => {
  it("ENG-INT-008 LA-RL-008 technologies / countries locked during an open run; the cap is not; campaign_id never changes", async () => {
    const id = await makeRule(1);
    const put = (b: unknown) => send("PUT", `/api/lead-automation/rules/${id}`, b);
    const run = await seedRun({ rule_id: id, status: "queued", started_at: ago(MIN) });
    for (const b of [{ technologies: ["Magento"] }, { countries: ["US"] }, { technologies: ["Magento"], daily_cap: 9 }]) {
      const r = await put(b);
      expect([r.status, r.body.error], JSON.stringify(b)).toEqual([409, "run_active"]);
    }
    expect((await ruleRow(id)).daily_cap).toBe(2000);
    const cap = await put({ daily_cap: 750, name: "Renamed" });
    expect([cap.status, cap.body.rule.daily_cap, cap.body.rule.name]).toEqual([200, 750, "Renamed"]);
    // The same list is not a change, so it passes mid-run.
    expect((await put({ technologies: ["Shopify"] })).status).toBe(200);
    const camp = await put({ campaign_id: cid(2) });
    expect([camp.status, camp.body.error, camp.body.field]).toEqual([400, "invalid_rule", "campaign_id"]);
    expect([(await put({})).status, (await put({})).body.field]).toEqual([400, "body"]);
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'done' WHERE id = ?").bind(run).run();
    const after = await put({ technologies: ["Magento", "Shopify"], countries: ["US"] });
    expect([after.status, after.body.rule.technologies, after.body.rule.countries]).toEqual([200, ["Magento", "Shopify"], ["US"]]);
    expect((await ruleRow(id)).campaign_id).toBe(cid(1));
    expect((await send("PUT", "/api/lead-automation/rules/999", { daily_cap: 5 })).status).toBe(404);
  }, SLOW);
});

describe("engine switch (ENG-INT-009)", () => {
  it("ENG-INT-009 LA-RL-009 ON needs confirm and every key; OFF needs neither; each change is logged with rule_id null", async () => {
    await seedCamp(1, "LEGACY · Pelican · BuiltWith", "LEGACY", "Pelican", { workspace: "pelicaniq" });
    await send("POST", "/api/lead-automation/rules", ruleBody(1));
    const sw = (b: unknown) => send("PUT", "/api/lead-automation/engine", b);
    expect([(await sw({ enabled: true })).status, (await sw({ enabled: true })).body.error]).toEqual([400, "confirm_required"]);
    expect((await sw({ enabled: "on" })).body.error).toBe("invalid_body");
    let r = await sw({ enabled: true, confirm: true });
    expect([r.status, r.body.error, r.body.missing]).toEqual([409, "not_configured", ["builtwith", "elv", "instantly_pelicaniq"]]);
    setEnv({ ...ALL_KEYS, ELV_API_KEY: undefined, INSTANTLY_KEY_PELICANIQ: undefined });
    expect((await sw({ enabled: true, confirm: true })).body.missing).toEqual(["elv", "instantly_pelicaniq"]);
    setEnv(ALL_KEYS);
    r = await sw({ enabled: true, confirm: true });
    expect([r.status, r.body.engine.available, r.body.engine.enabled, r.body.engine.changed_by]).toEqual([200, true, true, "pedro@westpeak.example"]);
    expect(r.body.engine.configured).toMatchObject({ builtwith: true, elv: true });
    for (const v of Object.values(ALL_KEYS)) expect(JSON.stringify(r.body)).not.toContain(v);
    const setting = async () => (await rows("SELECT value FROM sdr_settings WHERE key = 'lead_automation.engine'"))[0]?.value;
    expect(await setting()).toBe("on");
    expect((await sw({ enabled: true, confirm: true })).status).toBe(200); // no-op
    r = await sw({ enabled: false });
    expect([r.status, r.body.engine.enabled, await setting()]).toEqual([200, false, "off"]);
    expect((await logs()).filter((l) => l.rule_id === null).map((l) => [l.action, JSON.parse(l.detail_json)]))
      .toEqual([["engine_on", { before: null, after: "on" }], ["engine_off", { before: "on", after: "off" }]]);
    expect((await rows("SELECT from_value, to_value FROM sdr_settings_log WHERE key = 'lead_automation.engine' ORDER BY id")))
      .toEqual([{ from_value: null, to_value: "on" }, { from_value: "on", to_value: "off" }]);
  }, SLOW);
});

describe("cross-origin + delete (ENG-INT-010, ENG-INT-011)", () => {
  it("ENG-INT-010 LA-RL-010 a foreign Origin is refused on every rules / engine write and nothing changes", async () => {
    const id = await makeRule(1);
    await cp(2);
    const before = JSON.stringify([await rows("SELECT * FROM lg_la_rules"), await logs(), await rows("SELECT * FROM sdr_settings")]);
    for (const [m, p, b] of [["POST", "/rules", ruleBody(2)], ["PUT", `/rules/${id}`, { daily_cap: 1 }], ["DELETE", `/rules/${id}`],
      ["POST", `/rules/${id}/enable`, { confirm: true }], ["POST", `/rules/${id}/disable`], ["POST", `/rules/${id}/run`, { confirm: true }],
      ["PUT", "/engine", { enabled: false }]] as const) {
      const res = await h.fetch(new Request(`${ORIGIN}/api/lead-automation${p}`, {
        method: m, body: b === undefined ? undefined : JSON.stringify(b),
        headers: { "Content-Type": "application/json", Origin: "https://evil.example", Cookie: `${SESSION_COOKIE}=${admin}` },
      }));
      expect([res.status, ((await res.json()) as Json).error], `${m} ${p}`).toEqual([403, "cross_origin"]);
    }
    expect(JSON.stringify([await rows("SELECT * FROM lg_la_rules"), await logs(), await rows("SELECT * FROM sdr_settings")])).toBe(before);
  }, SLOW);

  it("ENG-INT-011 LA-RL-011 delete is soft, keeps run history and the rule name; refused while a run is open", async () => {
    const a = await makeRule(1, { name: "Old rule" });
    const b = await makeRule(2);
    const past = await seedRun({ rule_id: a, campaign_id: cid(1) });
    await seedRun({ rule_id: b, status: "running", started_at: ago(MIN) });
    const del = await send("DELETE", `/api/lead-automation/rules/${a}`);
    expect([del.status, del.body]).toEqual([200, { ok: true }]);
    expect((await ruleRow(a)).deleted_at).toBe(T0.toISOString());
    const open = await send("DELETE", `/api/lead-automation/rules/${b}`);
    expect([open.status, open.body.error]).toEqual([409, "run_active"]);
    expect((await ruleRow(b)).deleted_at).toBeNull();
    const list = (await send("GET", "/api/lead-automation/runs")).body.runs;
    expect(list.find((r: Json) => r.id === past)).toMatchObject({ rule_id: a, rule_name: "Old rule" });
    expect((await send("GET", `/api/lead-automation/runs/${past}`)).body.run.rule_name).toBe("Old rule");
    const summary = (await send("GET", "/api/lead-automation")).body;
    expect(summary.rules.map((r: Json) => r.id)).toEqual([b]);
    expect(summary.campaigns.find((c: Json) => c.campaign_id === cid(1)).rule).toBeNull();
    expect((await send("DELETE", `/api/lead-automation/rules/${a}`)).status).toBe(404);
    expect((await send("PUT", `/api/lead-automation/rules/${a}`, { daily_cap: 3 })).status).toBe(404);
  }, SLOW);
});

describe("summary (ENG-INT-012)", () => {
  it("ENG-INT-012 LA-RT-010/012/013 summary lists rules with server texts and the engine block; D1 only", async () => {
    for (const f of ["../larules.ts", "../laapi.ts"]) {
      expect(readFileSync(new URL(f, import.meta.url), "utf8"), f).not.toMatch(/\bfetch\b/);
    }
    setEnv(ALL_KEYS);
    await engineOn();
    const id = await makeRule(1, { technologies: ["Shopify"], countries: ["US", "GB"] }, { leads_left: 300 });
    await cp(2);
    await setRule(id, `state = 'enabled', last_check_result = 'stock_ok', last_check_at = ?, notices_json = ?`,
      ago(22 * MIN), JSON.stringify([{ code: "first_name_fallback_missing", text: "No fallback." }]));
    const done = await seedRun({ rule_id: id, loaded: 968, started_at: ago(4 * HOUR), finished_at: ago(3 * HOUR) });
    await h.env.DB.prepare(`INSERT INTO lg_la_cursors (rule_id, tech, country, next_offset, exhausted_at, updated_at)
      VALUES (?, 'Shopify', 'UK', 'END', ?, ?), (?, 'Shopify', 'US', 'x1', NULL, ?)`)
      .bind(id, ago(HOUR), ago(HOUR), id, ago(HOUR)).run();
    await h.env.DB.prepare("INSERT INTO lg_la_bounce_24h (campaign_id, sent_24h, bounced_24h, checked_at) VALUES (?, 500, 7, ?)")
      .bind(cid(1), ago(MIN)).run();
    const outbound = vi.fn(async () => { throw new Error("no upstream allowed"); });
    vi.stubGlobal("fetch", outbound);
    const { status, body } = await send("GET", "/api/lead-automation");
    expect(status).toBe(200);
    expect(outbound).not.toHaveBeenCalled();
    expect(body.engine).toMatchObject({ available: true, enabled: true });
    expect(body.can).toEqual({ edit: true, action: true });
    for (const v of Object.values(ALL_KEYS)) expect(JSON.stringify(body)).not.toContain(v);
    expect(body.rules).toHaveLength(1);
    expect(body.rules[0]).toMatchObject({
      id, state: "enabled", brand: "cloudpeak", brand_label: "CloudPeak", countries_text: "US, GB",
      min_unsent: 500, daily_cap: 2000, require_first_name: false, loaded_today: 968, cap_left_today: 1032,
      last_check: { result: "stock_ok", text: "Stock at or above the minimum.", at_text: "22 min ago" },
      last_run: { id: done, status: "done", status_label: "Done", loaded: 968, at_text: "3 h ago" },
      open_run: null, disabled_reason: null, disabled_text: null,
      source_left: [{ tech: "Shopify", country: "US", exhausted: false }, { tech: "Shopify", country: "GB", exhausted: true }],
      notices: [{ code: "first_name_fallback_missing", text: "No fallback." }],
      updated_by: "pedro@westpeak.example", updated_text: "Dec 3",
    });
    const c1 = body.campaigns.find((c: Json) => c.campaign_id === cid(1));
    expect(c1).toMatchObject({ rule: { id, state: "enabled", threshold: 500 }, stock_level: "low",
      bounce_window: "24h", bounce_text: "1.4% 24h", bounce_level: "ok" });
    const c2 = body.campaigns.find((c: Json) => c.campaign_id === cid(2));
    expect(c2).toMatchObject({ rule: null, stock_level: "ok", bounce_window: "lifetime" });
  }, SLOW);
});

describe("log + slots + routing (ENG-INT-013, AD-7)", () => {
  it("ENG-INT-013 every person-made rule change writes exactly one log row; no-ops and refusals write none", async () => {
    setEnv(ALL_KEYS);
    const id = await makeRule(1);
    const p = `/api/lead-automation/rules/${id}`;
    await send("PUT", p, { daily_cap: 900 });
    await send("PUT", p, { daily_cap: 900 }); // no change
    await send("PUT", "/api/lead-automation/engine", { enabled: true, confirm: true });
    await send("POST", `${p}/enable`, { confirm: true });
    await send("POST", `${p}/run`, { confirm: true });
    await send("DELETE", p); // refused: run open
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'done' WHERE rule_id = ?").bind(id).run();
    await send("POST", `${p}/disable`);
    await send("POST", `${p}/disable`); // no change
    await send("DELETE", p);
    await send("PUT", "/api/lead-automation/engine", { enabled: false });
    const l = await logs();
    expect(l.map((x) => [x.rule_id, x.action])).toEqual([[id, "create"], [id, "update"], [null, "engine_on"], [id, "enable"],
      [id, "run"], [id, "disable"], [id, "delete"], [null, "engine_off"]]);
    for (const x of l) {
      expect(x.actor).toBe("pedro@westpeak.example");
      expect(Object.keys(JSON.parse(x.detail_json)).sort()).toEqual(["after", "before"]);
    }
    expect(JSON.parse(l[1].detail_json)).toEqual({ before: { daily_cap: 2000 }, after: { daily_cap: 900 } });
    // The auto-disable row (actor "system") is written by the engine (task 18).
  }, SLOW);

  it("LA-RL-012 AD-7 technologies are checked against the period's slot limit; already counted ones are free", async () => {
    const period = techPeriod(T0, null).period_start;
    await seedSetting("lead_automation.bw_tech_limit", "3");
    for (const t of ["Shopify", "Magento"]) {
      await h.env.DB.prepare("INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via) VALUES (?, ?, ?, 1, 'reported')")
        .bind(period, t, ago(DAY)).run();
    }
    await cp(1);
    const full = await send("POST", "/api/lead-automation/rules", ruleBody(1, { technologies: ["Wix", "Squarespace"] }));
    expect([full.status, full.body.error, full.body.field, full.body.used, full.body.limit]).toEqual([409, "tech_slots_full", "technologies", 2, 3]);
    const ok = await send("POST", "/api/lead-automation/rules", ruleBody(1, { technologies: ["shopify", "Magento", "Wix"] }));
    expect(ok.status).toBe(201);
    const id = ok.body.rule.id;
    const more = await send("PUT", `/api/lead-automation/rules/${id}`, { technologies: ["Wix", "Squarespace"] });
    expect([more.status, more.body.error]).toEqual([409, "tech_slots_full"]);
  }, SLOW);

  it("LA-RL-013 unknown rule paths and methods: 404 / 405; GET reads stay read-only", async () => {
    expect((await send("GET", "/api/lead-automation/rules")).status).toBe(405);
    expect((await send("GET", "/api/lead-automation/engine")).status).toBe(405);
    expect((await send("POST", "/api/lead-automation/rules/abc")).status).toBe(404);
    expect((await send("POST", "/api/lead-automation/rules/1/explode")).status).toBe(404);
    expect((await send("POST", "/api/lead-automation/rules/1")).status).toBe(405);
    expect((await send("GET", "/api/lead-automation/rules/1/enable")).status).toBe(405);
    expect((await send("POST", "/api/lead-automation/rules/77/disable")).status).toBe(404);
  }, SLOW);
});

describe("rules UI keys (task 22)", () => {
  it("LA-RL-014 summary rule_form + campaigns[].rule.text + 'All 18 demo countries'; a Run-now run's detail has started_by and stage_help", async () => {
    const id = await makeRule(1, { countries: ["US", "CA", "GB", "IE", "FR", "DE", "NL", "BE", "LU", "AT", "CH", "DK", "SE", "NO", "FI", "ES", "PT", "IT"] });
    await cp(2);
    const s = (await send("GET", "/api/lead-automation")).body;
    expect(s.rule_form.demo_countries).toHaveLength(18);
    expect(s.rule_form.default_countries).toEqual(["US", "CA", "GB", "IE"]);
    expect(s.rule_form.limits).toEqual({ name_max: 80, tech_max: 5, min_unsent_max: 1500, daily_cap_max: 20000 });
    expect(s.rule_form.texts.min_unsent_hint).toBe("Top up when fewer leads than this are waiting. Max 1,500.");
    expect(s.rule_form.texts.technologies_label).toBe("BuiltWith technologies (1 to 5)");
    expect(s.rule_form.brand_notes).toEqual({
      cloudpeak: "Microsoft-hosted inboxes and low-fit business types are excluded for this brand.",
      inlume: "No brand-specific exclusions.",
      pelicaniq: "Microsoft-hosted inboxes are excluded for this brand.",
    });
    expect(s.rule_form.category_table.status).toBe("approved");
    expect(s.rule_form.category_table.text).toBeNull();
    expect(s.rules[0].countries_text).toBe("All 18 demo countries");
    const byId = Object.fromEntries(s.campaigns.map((c: Json) => [c.campaign_id, c.rule]));
    expect(byId[cid(1)]).toEqual({ id, state: "disabled", threshold: 500, text: "Rule switched off" });
    expect(byId[cid(2)]).toBeNull();
    expect((await send("POST", `/api/lead-automation/rules/${id}/enable`, { confirm: true })).status).toBe(200);
    const on = (await send("GET", "/api/lead-automation")).body;
    expect(on.campaigns.find((c: Json) => c.campaign_id === cid(1)).rule.text).toBe("Below 500 → top up");
    await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES ('lead_automation.engine', 'on', 'x', ?)")
      .bind(T0.toISOString()).run();
    const run = await send("POST", `/api/lead-automation/rules/${id}/run`, { confirm: true });
    expect(run.status, JSON.stringify(run.body)).toBe(202);
    const q = (await send("GET", `/api/lead-automation/runs/${run.body.run_id}`)).body.run;
    expect(q.started_by).toBe("Run now · pedro@westpeak.example");
    expect(q.started_ago_text).toBeTruthy();
    expect(q.stage_help).toBe("Waiting for the engine to pick this run up. The page updates by itself.");
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'running', stage = 'verifying', eligible = 790, goal = 1000 WHERE id = ?").bind(run.body.run_id).run();
    const v = (await send("GET", `/api/lead-automation/runs/${run.body.run_id}`)).body.run;
    expect(v.stage_help).toBe("Checking 790 addresses with EmailListVerify. This step can take up to 25 minutes. The page updates by itself.");
  }, SLOW);
});
