// LA-SCH-001..004 for Lead Automation Phase 1 -- migration
// 0068 through the real harness, on top of 0001..0067: the run ledger, its
// events and the tech-slot meter, no sdr_settings seed, a unique run_key,
// and the admin-only lead_automation page key (plan AD-1, AD-13).
// The Phase 2 parts of LA-SCH-001/003 (rules, leads, the lg_cz_rows(domain)
// index) are pinned by the 0069 suite.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";
import { APP_ROLES, PAGES, ROLE_DEFAULTS, pageForApi } from "../users";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const M0068 = join(MIGRATIONS, "0068_lead_automation.sql");

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

function insertRun(runKey: string, extra: Record<string, unknown> = {}) {
  const cols: Record<string, unknown> = {
    run_key: runKey,
    origin: "script",
    trigger: "external",
    source: "builtwith",
    status: "running",
    started_at: "2026-12-04T10:00:00.000Z",
    created_at: "2026-12-04T10:00:00.000Z",
    ...extra,
  };
  const names = Object.keys(cols).map((c) => `"${c}"`).join(", ");
  const marks = Object.keys(cols).map(() => "?").join(", ");
  return h.env.DB.prepare(`INSERT INTO lg_la_runs (${names}) VALUES (${marks})`)
    .bind(...Object.values(cols))
    .run();
}

const RUN_COLUMNS = [
  "id", "run_key", "origin", "reporter", "trigger", "rule_id", "campaign_id", "campaign_name",
  "workspace", "brand", "source", "technologies_json", "countries_json", "status", "stage", "goal",
  "pulled", "filtered_out", "eligible", "verified", "loaded", "skipped_existing", "load_failed",
  "filter_json", "verify_json", "load_json", "stock_before", "stock_after", "failure_code",
  "failure_reason", "cursor_json", "attempts", "lease_until", "next_attempt_at", "started_at",
  "heartbeat_at", "finished_at", "alert_state", "alert_attempts", "alert_claimed_until", "created_at",
];

describe("LA-SCH-001: 0068 applies on top of 0001..0067", () => {
  it("LA-SCH-001 lands after 0067 and creates the three P1 tables and their indexes", async () => {
    // 0066/0067 are taken on master (AD-1), so the ledger is 0068.
    expect(existsSync(join(MIGRATIONS, "0067_pd_flow_seen.sql"))).toBe(true);
    expect(existsSync(M0068)).toBe(true);
    const names = (
      await h.env.DB.prepare("SELECT type, name FROM sqlite_master").all<{ type: string; name: string }>()
    ).results.map((r) => `${r.type}:${r.name}`);
    for (const n of [
      "table:lg_la_runs",
      "table:lg_la_run_events",
      "table:lg_la_tech_usage",
      "index:idx_lg_la_runs_started",
      "index:idx_lg_la_runs_due",
      "index:idx_lg_la_runs_rule",
      "index:idx_lg_la_runs_campaign",
      "index:idx_lg_la_run_events_run",
    ]) {
      expect(names, n).toContain(n);
    }
  });

  it("LA-SCH-001 lg_la_runs carries every spec 5.1 column, engine-only ones nullable", async () => {
    const cols = (
      await h.env.DB.prepare("PRAGMA table_info(lg_la_runs)").all<{ name: string; notnull: number }>()
    ).results;
    expect(cols.map((c) => c.name)).toEqual(RUN_COLUMNS);
    const notNull = cols.filter((c) => c.notnull === 1).map((c) => c.name).sort();
    expect(notNull).toEqual([
      "alert_attempts", "attempts", "countries_json", "created_at", "origin", "run_key", "source",
      "status", "technologies_json", "trigger",
    ]);
    // A reported run with no engine columns is a valid row.
    await insertRun("ext-min");
    const row = await h.env.DB.prepare(
      "SELECT rule_id, goal, cursor_json, lease_until, next_attempt_at, attempts, alert_state, " +
        "alert_attempts, technologies_json, countries_json, pulled FROM lg_la_runs WHERE run_key = 'ext-min'",
    ).first();
    expect(row).toEqual({
      rule_id: null, goal: null, cursor_json: null, lease_until: null, next_attempt_at: null,
      attempts: 0, alert_state: null, alert_attempts: 0, technologies_json: "[]",
      countries_json: "[]", pulled: null,
    });
  });

  it("LA-SCH-001 0068 only creates lg_la_ objects and alters no existing table", () => {
    const sql = readFileSync(M0068, "utf8");
    const body = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(body).not.toMatch(/\b(ALTER|DROP|INSERT|UPDATE|DELETE)\b/i);
    const stmts = body.split(";").map((s) => s.trim()).filter(Boolean);
    expect(stmts.length).toBe(8);
    for (const s of stmts) {
      expect(s, s).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS \w+( ON lg_la_\w+)?/);
      expect(s, s).toMatch(/lg_la_/);
    }
    // The harness splits on ';', so no comment line may carry one.
    for (const l of sql.split("\n").filter((x) => x.trim().startsWith("--"))) {
      expect(l, l).not.toContain(";");
    }
  });

  it("LA-SCH-001 the CHECKs refuse unknown origin, status, stage and alert_state", async () => {
    await expect(insertRun("bad-origin", { origin: "cron" })).rejects.toThrow(/CHECK/);
    await expect(insertRun("bad-status", { status: "stalled" })).rejects.toThrow(/CHECK/);
    await expect(insertRun("bad-stage", { stage: "uploading" })).rejects.toThrow(/CHECK/);
    await expect(insertRun("bad-alert", { alert_state: "retry" })).rejects.toThrow(/CHECK/);
    await expect(insertRun("bad-trigger", { trigger: "cron" })).rejects.toThrow(/CHECK/);
    await expect(insertRun("bad-source", { source: "apollo" })).rejects.toThrow(/CHECK/);
    await insertRun("ok-engine", { origin: "engine", trigger: "stock_low", stage: "pulling", alert_state: "pending" });
  });

  it("LA-SCH-001 run events and the tech meter accept their spec values", async () => {
    await insertRun("ev-1");
    await h.env.DB.prepare(
      "INSERT INTO lg_la_run_events (run_id, kind, at) VALUES (1, 'reported', '2026-12-04T10:00:00Z')",
    ).run();
    await expect(
      h.env.DB.prepare("INSERT INTO lg_la_run_events (run_id, kind, at) VALUES (1, 'bogus', 'x')").run(),
    ).rejects.toThrow(/CHECK/);
    const tech = "INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, via) VALUES (?, ?, ?, ?)";
    await h.env.DB.prepare(tech).bind("2026-12-01", "Shopify", "2026-12-04T10:00:00Z", "reported").run();
    await expect(
      h.env.DB.prepare(tech).bind("2026-12-01", "Shopify", "2026-12-04T11:00:00Z", "outbound-deck").run(),
    ).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(
      h.env.DB.prepare(tech).bind("2026-12-01", "Wix", "2026-12-04T11:00:00Z", "manual").run(),
    ).rejects.toThrow(/CHECK/);
  });
});

describe("LA-SCH-002: no settings seed", () => {
  it("LA-SCH-002 sdr_settings has no lead_automation.% row after migrations", async () => {
    const n = await h.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_settings WHERE key LIKE 'lead_automation.%'",
    ).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("LA-SCH-003: uniqueness (Phase 1 part)", () => {
  it("LA-SCH-003 a duplicate run_key is refused", async () => {
    await insertRun("leadgen-refill-2026-12-04T10");
    await expect(insertRun("leadgen-refill-2026-12-04T10", { origin: "agent" })).rejects.toThrow(/UNIQUE/);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_la_runs").first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("LA-SCH-003 ON CONFLICT(run_key) upserts the same row", async () => {
    await insertRun("k-upsert");
    await h.env.DB.prepare(
      "INSERT INTO lg_la_runs (run_key, origin, \"trigger\", source, status, created_at) " +
        "VALUES ('k-upsert', 'script', 'external', 'builtwith', 'done', 'c') " +
        "ON CONFLICT(run_key) DO UPDATE SET status = excluded.status",
    ).run();
    const rows = (await h.env.DB.prepare("SELECT status FROM lg_la_runs").all()).results;
    expect(rows).toEqual([{ status: "done" }]);
  });
});

describe("LA-SCH-004: page key", () => {
  it("LA-SCH-004 PAGES contains lead_automation in SDR Ops, after Lead Sources", () => {
    expect(PAGES.filter((p) => p.key === "lead_automation")).toEqual([
      { key: "lead_automation", label: "Lead Automation", group: "SDR Ops", api: ["/api/lead-automation"] },
    ]);
    const keys = PAGES.map((p) => p.key);
    expect(keys.indexOf("lead_automation")).toBe(keys.indexOf("leadsources") + 1);
    expect(pageForApi("/api/lead-automation")).toBe("lead_automation");
    expect(pageForApi("/api/lead-automation/runs/7")).toBe("lead_automation");
    expect(pageForApi("/api/leadsources")).toBe("leadsources");
  });

  it("LA-SCH-004 Admin and Super Admin default to action, every other role to none", () => {
    expect(ROLE_DEFAULTS.super_admin.lead_automation).toBe("action");
    expect(ROLE_DEFAULTS.admin.lead_automation).toBe("action");
    for (const role of APP_ROLES.filter((r) => r !== "super_admin" && r !== "admin")) {
      expect(ROLE_DEFAULTS[role].lead_automation, role).toBe("none");
    }
  });
});
