// ENG-UNIT-034 + the Phase 2 parts of LA-SCH-001/003 for Lead Automation
// -- migration 0069 through the real harness, on top of
// 0001..0068: rules, rule log, leads, cursors, 24h bounce, the
// lg_cz_rows(domain) index, the partial unique indexes, the CHECKs, the
// engine-run shape in the 0068 ledger, and the Phase 2 constants.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";
import {
  LA_AUTO_PAUSED_STATUSES, LA_BOUNCE_DISABLE_PCT, LA_BOUNCE_MIN_SENT_24H,
  LA_CANDIDATE_RETENTION_DAYS, LA_DEMO_COUNTRIES, LA_DNS_LOOKUPS_PER_TICK,
  LA_ELV_WAIT_MINUTES, laEngineAvailable, LA_ENGLISH_COUNTRIES, LA_LOAD_CHUNK,
  LA_MAX_CONSECUTIVE_FAILURES, LA_RULE_COOLDOWN_MIN, LA_RUN_MAX_LEADS,
  LA_SITE_PROBES_PER_TICK, LA_STAGE_MAX_ATTEMPTS, MH_DOH_LOOKUPS_PER_TICK,
} from "../types";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const FILE = "0069_lead_automation_engine.sql";
const SQL = readFileSync(join(MIGRATIONS, FILE), "utf8");
const T = "2026-12-04T10:00:00.000Z";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

function insert(table: string, cols: Record<string, unknown>) {
  const names = Object.keys(cols).map((c) => `"${c}"`).join(", ");
  const marks = Object.keys(cols).map(() => "?").join(", ");
  return h.env.DB.prepare(`INSERT INTO ${table} (${names}) VALUES (${marks})`)
    .bind(...Object.values(cols))
    .run();
}

function rule(extra: Record<string, unknown> = {}) {
  return insert("lg_la_rules", {
    name: "CloudPeak Shopify",
    campaign_id: "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424",
    workspace: "westpeak",
    brand: "cloudpeak",
    min_unsent: 500,
    daily_cap: 2000,
    created_at: T,
    updated_at: T,
    ...extra,
  });
}

function lead(extra: Record<string, unknown> = {}) {
  return insert("lg_la_leads", {
    run_id: 1,
    rule_id: 1,
    workspace: "westpeak",
    brand: "cloudpeak",
    campaign_id: "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424",
    domain: "shop.example",
    email: "owner@shop.example",
    created_at: T,
    ...extra,
  });
}

async function columns(table: string) {
  return (
    await h.env.DB.prepare(`PRAGMA table_info(${table})`).all<{
      name: string; notnull: number; dflt_value: string | null; pk: number;
    }>()
  ).results;
}

describe("ENG-UNIT-034: 0069 applies on top of 0001..0068", () => {
  it("ENG-UNIT-034 0069 is the migration right after 0068 and the only 0069", () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0068_lead_automation.sql");
    expect(files.filter((f) => f.startsWith("0069"))).toEqual([FILE]);
  });

  it("ENG-UNIT-034 LA-SCH-001 creates the five engine tables and their indexes", async () => {
    const names = (
      await h.env.DB.prepare("SELECT type, name FROM sqlite_master").all<{ type: string; name: string }>()
    ).results.map((r) => `${r.type}:${r.name}`);
    for (const n of [
      "table:lg_la_rules", "table:lg_la_rule_log", "table:lg_la_leads", "table:lg_la_cursors",
      "table:lg_la_bounce_24h", "index:uq_lg_la_rules_campaign", "index:idx_lg_la_rules_state",
      "index:idx_lg_la_rule_log_rule", "index:uq_lg_la_leads_live_domain", "index:idx_lg_la_leads_run",
      "index:idx_lg_la_leads_email", "index:idx_lg_la_leads_created", "index:lg_cz_rows_domain",
      // the 0068 ledger is still there
      "table:lg_la_runs", "table:lg_la_run_events", "table:lg_la_tech_usage",
      // TASK-004-024 additions
      "index:idx_lg_la_runs_alert_due", "table:lg_la_tech_runs", "index:idx_lg_la_tech_runs_run",
    ]) {
      expect(names, n).toContain(n);
    }
  });

  it("ENG-UNIT-034 LA-SCH-001 lg_cz_rows(domain) is indexed and the history read uses it", async () => {
    const info = (
      await h.env.DB.prepare("PRAGMA index_info(lg_cz_rows_domain)").all<{ name: string }>()
    ).results.map((r) => r.name);
    expect(info).toEqual(["domain"]);
    const plan = (
      await h.env.DB.prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM lg_cz_rows WHERE domain = ? AND load_status = 'uploaded'",
      ).bind("shop.example").all<{ detail: string }>()
    ).results.map((r) => r.detail).join(" | ");
    expect(plan).toMatch(/lg_cz_rows_domain/);
  });

  it("ENG-UNIT-034 LA-SCH-001 only re-runnable CREATEs (plus the one lg_la_runs copy-rebuild), lg_la_ only except the lg_cz_rows index", () => {
    const body = SQL.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const all = body.split(";").map((s) => s.trim()).filter(Boolean);
    // TASK-004-024: the only non-CREATE statements are the 1:1 rebuild of
    // lg_la_runs that widens its source CHECK, in this order.
    const rebuild = all.filter((s) => !/^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS /.test(s));
    expect(rebuild.map((s) => s.split("(")[0].replace(/\s+/g, " ").trim())).toEqual([
      "CREATE TABLE lg_la_runs_new", "INSERT INTO lg_la_runs_new", "DROP TABLE lg_la_runs",
      "ALTER TABLE lg_la_runs_new RENAME TO lg_la_runs",
    ]);
    expect(rebuild[1]).toMatch(/\bFROM lg_la_runs$/);
    expect(rebuild[1]).not.toMatch(/\bWHERE\b/);
    const stmts = all.filter((s) => !rebuild.includes(s));
    expect(body.replace(rebuild.join(" "), "")).not.toMatch(/\b(UPDATE|DELETE)\b/i);
    expect(stmts.length).toBe(20);
    const outside = stmts.filter((s) => !/lg_la_/.test(s));
    expect(outside).toEqual(["CREATE INDEX IF NOT EXISTS lg_cz_rows_domain ON lg_cz_rows (domain)"]);
    for (const s of stmts) {
      expect(s, s).toMatch(/^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS \w+/);
    }
    // The harness splits on ';': none in a comment or a string literal.
    for (const l of SQL.split("\n").filter((x) => x.includes("--"))) {
      const comment = l.slice(l.indexOf("--") + 2);
      expect(comment.includes(";") || comment.includes("--"), l).toBe(false);
    }
    for (const lit of body.match(/'[^']*'/g) ?? []) expect(lit).not.toMatch(/;|--/);
  });
});

describe("ENG-UNIT-034: columns, defaults and CHECKs", () => {
  it("ENG-UNIT-034 lg_la_rules carries the spec 5.1 columns plus notices_json", async () => {
    const cols = await columns("lg_la_rules");
    expect(cols.map((c) => c.name)).toEqual([
      "id", "name", "campaign_id", "campaign_name", "workspace", "brand", "technologies_json",
      "countries_json", "min_unsent", "daily_cap", "require_first_name", "state", "disabled_reason",
      "disabled_detail", "consecutive_failures", "notices_json", "last_check_at", "last_check_result",
      "last_run_id", "created_by", "updated_by", "created_at", "updated_at", "deleted_at",
      // 0071 (TASK-004-026 m5): the auto-disable Slack card and its retry state.
      "alert_state", "alert_attempts", "alert_claimed_until", "alert_text",
    ]);
    await rule();
    // AD-4: require_first_name defaults to false. A new rule is created disabled.
    expect(
      await h.env.DB.prepare(
        "SELECT require_first_name, state, disabled_reason, consecutive_failures, notices_json, " +
          "technologies_json, countries_json, deleted_at FROM lg_la_rules",
      ).first(),
    ).toEqual({
      require_first_name: 0, state: "disabled", disabled_reason: null, consecutive_failures: 0,
      notices_json: "[]", technologies_json: "[]", countries_json: "[]", deleted_at: null,
    });
  });

  it("ENG-UNIT-034 lg_la_leads, lg_la_cursors, lg_la_bounce_24h and lg_la_rule_log columns", async () => {
    expect((await columns("lg_la_leads")).map((c) => c.name)).toEqual([
      "id", "run_id", "rule_id", "workspace", "brand", "campaign_id", "domain", "email", "first_name",
      "company", "website", "country", "vertical", "tech", "vars_json", "mx_class", "elv_result",
      "state", "exclude_reason", "created_at", "loaded_at", "verified_at",
    ]);
    const cur = await columns("lg_la_cursors");
    expect(cur.map((c) => c.name)).toEqual([
      "rule_id", "tech", "country", "next_offset", "exhausted_at", "pulled_total", "updated_at",
      // 0072: the run that advanced the cursor and where it stood before.
      "held_run_id", "held_from_offset",
    ]);
    expect(cur.filter((c) => c.pk > 0).map((c) => c.name)).toEqual(["rule_id", "tech", "country"]);
    expect((await columns("lg_la_bounce_24h")).map((c) => c.name)).toEqual([
      "campaign_id", "sent_24h", "bounced_24h", "checked_at",
    ]);
    expect((await columns("lg_la_rule_log")).map((c) => c.name)).toEqual([
      "id", "rule_id", "actor", "action", "detail_json", "at",
    ]);
    // A nameless lead is a valid row (AD-4): first_name defaults to ''.
    await lead();
    expect(
      await h.env.DB.prepare("SELECT first_name, state, mx_class, elv_result, vars_json FROM lg_la_leads").first(),
    ).toEqual({ first_name: "", state: "candidate", mx_class: null, elv_result: null, vars_json: "{}" });
  });

  it("ENG-UNIT-034 the CHECKs refuse unknown brand, state, reason, flag and mx_class", async () => {
    await expect(rule({ brand: "bryt" })).rejects.toThrow(/CHECK/);
    await expect(rule({ state: "paused" })).rejects.toThrow(/CHECK/);
    await expect(rule({ disabled_reason: "manual" })).rejects.toThrow(/CHECK/);
    await expect(rule({ require_first_name: 2 })).rejects.toThrow(/CHECK/);
    await expect(lead({ state: "loaded" })).rejects.toThrow(/CHECK/);
    await expect(lead({ mx_class: "google" })).rejects.toThrow(/CHECK/);
    await expect(lead({ brand: "salescanyon" })).rejects.toThrow(/CHECK/);
    for (const reason of ["campaign_auto_paused", "bounce_rate", "consecutive_failures"]) {
      await rule({ campaign_id: `c-${reason}`, state: "auto_disabled", disabled_reason: reason });
    }
    for (const [i, state] of ["candidate", "excluded", "verified", "queued", "uploaded",
      "skipped_existing", "load_failed"].entries()) {
      await lead({ domain: `d${i}.example`, state, mx_class: i % 2 ? "microsoft" : "other" });
    }
    await insert("lg_la_rule_log", { rule_id: null, actor: "system", action: "engine_on", at: T });
  });
});

describe("LA-SCH-003: uniqueness (Phase 2 part)", () => {
  it("LA-SCH-003 a second non-deleted rule for one campaign is refused, a soft-deleted one frees it", async () => {
    await rule();
    await expect(rule({ name: "again" })).rejects.toThrow(/UNIQUE/);
    await h.env.DB.prepare("UPDATE lg_la_rules SET deleted_at = ? WHERE id = 1").bind(T).run();
    await rule({ name: "replacement" });
    await expect(rule({ name: "third" })).rejects.toThrow(/UNIQUE/);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_la_rules").first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it("LA-SCH-003 two live leads for one (workspace, domain) are refused", async () => {
    await lead();
    for (const state of ["candidate", "verified", "queued", "uploaded"]) {
      await expect(lead({ email: "x@shop.example", state }), state).rejects.toThrow(/UNIQUE/);
    }
    // Dead rows do not hold the domain, and another workspace is separate (R-11).
    for (const state of ["excluded", "skipped_existing", "load_failed"]) {
      await lead({ email: "x@shop.example", state });
    }
    await lead({ workspace: "pelicaniq", brand: "pelicaniq" });
    // Once the live row is excluded the domain can come back as a candidate.
    await h.env.DB.prepare("UPDATE lg_la_leads SET state = 'excluded' WHERE id = 1").run();
    await lead({ email: "y@shop.example" });
  });

  it("LA-SCH-003 cursors are one row per (rule, tech, country), bounce one row per campaign", async () => {
    const cur = { rule_id: 1, tech: "Shopify", country: "US", next_offset: "abc", updated_at: T };
    await insert("lg_la_cursors", cur);
    await expect(insert("lg_la_cursors", cur)).rejects.toThrow(/UNIQUE|PRIMARY/);
    await insert("lg_la_cursors", { ...cur, country: "GB" });
    const up =
      "INSERT INTO lg_la_bounce_24h (campaign_id, sent_24h, bounced_24h, checked_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(campaign_id) DO UPDATE SET sent_24h = excluded.sent_24h, " +
      "bounced_24h = excluded.bounced_24h, checked_at = excluded.checked_at";
    await h.env.DB.prepare(up).bind("c1", 300, 24, T).run();
    await h.env.DB.prepare(up).bind("c1", 310, 25, "2026-12-04T11:00:00.000Z").run();
    expect((await h.env.DB.prepare("SELECT * FROM lg_la_bounce_24h").all()).results).toEqual([
      { campaign_id: "c1", sent_24h: 310, bounced_24h: 25, checked_at: "2026-12-04T11:00:00.000Z" },
    ]);
  });
});

describe("ENG-UNIT-034: engine runs fit the 0068 ledger", () => {
  it("ENG-UNIT-034 an engine run (origin engine, builtwith, queued) is valid and pages by started_at", async () => {
    // Engine runs must set started_at at creation: the run log keyset is
    // (started_at, id) and a NULL started_at row would never be listed.
    for (const [key, trigger] of [["la_01A", "manual"], ["la_01B", "stock_low"]]) {
      await insert("lg_la_runs", {
        run_key: key, origin: "engine", trigger, rule_id: 1, source: "builtwith",
        status: "queued", stage: "preflight", goal: 500, started_at: T, created_at: T,
      });
    }
    const page = (
      await h.env.DB.prepare(
        "SELECT run_key FROM lg_la_runs WHERE started_at <= ? ORDER BY started_at DESC, id DESC LIMIT 50",
      ).bind(T).all<{ run_key: string }>()
    ).results.map((r) => r.run_key);
    expect(page).toEqual(["la_01B", "la_01A"]);
  });
});

describe("ENG-UNIT-034: Phase 2 constants (spec 5.4 with AD-2, AD-5)", () => {
  it("ENG-UNIT-034 demo and English countries, bounce rule, auto-paused statuses", () => {
    expect([...LA_DEMO_COUNTRIES]).toEqual([
      "US", "CA", "GB", "IE", "FR", "DE", "NL", "BE", "LU",
      "AT", "CH", "DK", "SE", "NO", "FI", "ES", "PT", "IT",
    ]);
    expect(new Set(LA_DEMO_COUNTRIES).size).toBe(18);
    expect([...LA_ENGLISH_COUNTRIES]).toEqual(["US", "CA", "GB", "IE"]);
    for (const c of LA_ENGLISH_COUNTRIES) expect(LA_DEMO_COUNTRIES as readonly string[]).toContain(c);
    expect(LA_DEMO_COUNTRIES as readonly string[]).not.toContain("UK");
    expect(LA_BOUNCE_DISABLE_PCT).toBe(8);
    expect(LA_BOUNCE_MIN_SENT_24H).toBe(300);
    expect([...LA_AUTO_PAUSED_STATUSES]).toEqual([-1, -2, -99]);
  });

  it("ENG-UNIT-034 run limits, retries, retention and per-tick budgets; engine still unavailable", () => {
    expect(LA_RUN_MAX_LEADS).toBe(2000);
    expect(LA_RULE_COOLDOWN_MIN).toBe(60);
    expect(LA_MAX_CONSECUTIVE_FAILURES).toBe(3);
    expect(LA_ELV_WAIT_MINUTES).toBe(25);
    expect(LA_STAGE_MAX_ATTEMPTS).toBe(5);
    expect(LA_CANDIDATE_RETENTION_DAYS).toBe(90);
    expect(LA_LOAD_CHUNK).toBe(500);
    expect(LA_RUN_MAX_LEADS % LA_LOAD_CHUNK).toBe(0);
    expect(LA_DNS_LOOKUPS_PER_TICK).toBeGreaterThan(0);
    expect(LA_DNS_LOOKUPS_PER_TICK).toBeLessThan(MH_DOH_LOOKUPS_PER_TICK);
    expect(LA_SITE_PROBES_PER_TICK).toBeGreaterThan(0);
    expect(LA_SITE_PROBES_PER_TICK).toBeLessThanOrEqual(LA_DNS_LOOKUPS_PER_TICK);
    // AD-10 (task 25): dark unless the Worker secret is exactly "1".
    expect(laEngineAvailable({})).toBe(false);
    expect(laEngineAvailable(undefined)).toBe(false);
    for (const v of ["", "0", "true", "yes", " 1", "1 ", "01"]) expect(laEngineAvailable({ LA_ENGINE_AVAILABLE: v }), v).toBe(false);
    expect(laEngineAvailable({ LA_ENGINE_AVAILABLE: "1" })).toBe(true);
  });
});
