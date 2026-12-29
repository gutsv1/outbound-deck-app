// MHSCHEMA-U-001..006 for TASK-004-002 -- migration 0029 (Mailbox Health Bar)
// through the real harness, on top of 0001..0028, plus the MH_* constants it
// must agree with.
//
// What is pinned: every spec section 7 table and index exists on a fresh D1,
// the columns the run decisions depend on exist (S1/C5 counters, S4 event
// claims, D2 component levels, D3 keyset indexes, D1 lane), the settings
// seeds are idempotent and never overwrite an operator's edit, and the file
// stays safe for the harness splitter.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";
import { INSTANTLY_WORKSPACES } from "../instantly";
import {
  MH_ABANDON_MINUTES,
  MH_CALLS_PER_TICK,
  MH_DAILY_CALLS_PER_WORKSPACE,
  MH_DEFAULT_WEIGHTS,
  MH_GREEN_MIN,
  MH_NAME_ALIASES_SETTING,
  MH_RED_BELOW,
  MH_REMOVED_SWEEPS,
  MH_WEIGHTS_SETTING,
  MH_WORKSPACES,
  MH_WORKSPACES_SQL,
} from "../types";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const M0029 = join(MIGRATIONS, "0029_sdr_mailbox_health.sql");

/** 0029 has no trigger, so a plain split after stripping line comments is
 *  exactly what the harness does to it. */
function statements0029(): string[] {
  return readFileSync(M0029, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

async function columns(table: string): Promise<string[]> {
  const rows = await h.env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return rows.results.map((r) => r.name);
}

async function setting(key: string): Promise<string | null> {
  const row = await h.env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

describe("MHSCHEMA-U-001: 0029 applies cleanly on a fresh D1 after 0001..0028", () => {
  it("creates every spec section 7 table and index", async () => {
    const names = (
      await h.env.DB.prepare("SELECT type, name FROM sqlite_master").all<{ type: string; name: string }>()
    ).results.map((r) => `${r.type}:${r.name}`);
    for (const n of [
      "table:sdr_mh_mailboxes",
      "table:sdr_mh_domains",
      "table:sdr_mh_history",
      "table:sdr_mh_events",
      "table:sdr_mh_spam_reports",
      "table:sdr_mh_guard_events",
      "table:sdr_mh_alerts",
      "table:sdr_mh_sweeps",
      "table:sdr_mh_calls",
      "index:idx_sdr_mh_mailboxes_level",
      "index:idx_sdr_mh_mailboxes_domain",
      "index:idx_sdr_mh_mailboxes_ws_lane",
      "index:idx_sdr_mh_mailboxes_seen",
      "index:idx_sdr_mh_domains_level",
      "index:idx_sdr_mh_events_at",
      "index:idx_sdr_mh_events_domain",
      "index:idx_sdr_mh_events_kind",
      "index:idx_sdr_mh_guard_decision",
      "index:idx_sdr_sent_replies_eaccount",
      "index:idx_sdr_sent_replies_workspace",
    ]) {
      expect(names, n).toContain(n);
    }
  });

  it("adds sdr_reply_deadlines.eaccount (GAP-2) and keeps the old rows readable", async () => {
    expect(await columns("sdr_reply_deadlines")).toContain("eaccount");
    await h.env.DB.prepare(
      "INSERT INTO sdr_reply_deadlines (workspace, lead_email, received_at, deadline_at, created_at) " +
        "VALUES ('salescanyon', 'l@x.com', 'r', 'd', 'c')",
    ).run();
    const row = await h.env.DB.prepare("SELECT eaccount, state FROM sdr_reply_deadlines").first();
    expect(row).toEqual({ eaccount: null, state: "open" });
  });

  it("the sent-replies indexes cover (eaccount, created_at) and (workspace, created_at)", async () => {
    const cols = async (idx: string) =>
      (await h.env.DB.prepare(`PRAGMA index_info(${idx})`).all<{ name: string }>()).results.map((r) => r.name);
    expect(await cols("idx_sdr_sent_replies_eaccount")).toEqual(["eaccount", "created_at"]);
    expect(await cols("idx_sdr_sent_replies_workspace")).toEqual(["workspace", "created_at"]);
  });

  it("re-running every CREATE statement of 0029 is a no-op (IF NOT EXISTS)", async () => {
    const creates = statements0029().filter((s) => /^CREATE /i.test(s));
    expect(creates.length).toBeGreaterThan(20);
    for (const s of creates) {
      expect(s, s.slice(0, 60)).toMatch(/IF NOT EXISTS/i);
      await h.env.DB.prepare(s).run();
    }
  });
});

describe("MHSCHEMA-U-002: columns the run decisions depend on", () => {
  it("mailboxes carry spec columns plus S1/C5 counters and D2 levels", async () => {
    const cols = await columns("sdr_mh_mailboxes");
    for (const c of [
      "email", "workspace", "domain", "lane", "first_name", "last_name", "status",
      "warmup_status", "warmup_score", "provider_code", "daily_limit", "instantly_created_at",
      "sent_7d", "bounced_7d", "spam_14d", "threads_gone_7d", "score", "level",
      "components_json", "red_streak", "bench", "bench_since", "first_seen_at",
      "last_seen_at", "updated_at",
      // decisions
      "component_levels_json", "seen_sweep_id", "last_scored_sweep_id",
      "missing_sweeps", "removed_at", "bench_event_at",
    ]) {
      expect(cols, c).toContain(c);
    }
  });

  it("domains carry DNS, D2 levels and prev_level (C3/A2)", async () => {
    const cols = await columns("sdr_mh_domains");
    for (const c of [
      "domain", "workspace", "lane", "mailboxes", "rated", "score", "level", "level_since",
      "spf", "dkim", "dmarc", "dns_detail", "dns_checked_at", "dns_due_at", "updated_at",
      "prev_level", "component_levels_json",
    ]) {
      expect(cols, c).toContain(c);
    }
  });

  it("events carry lane (D1) and sdr_mh_calls carries the S4 event claims", async () => {
    expect(await columns("sdr_mh_events")).toEqual(expect.arrayContaining(["lane", "shadow", "hp_delta"]));
    expect(await columns("sdr_mh_calls")).toEqual([
      "workspace", "day", "calls", "budget_event_at", "scope_event_at", "empty_event_at", // + code review S3
    ]);
  });

  it("code review N3: spam reports have a received_at index (sibling-spam window)", async () => {
    const r = await h.env.DB.prepare("PRAGMA index_info(idx_sdr_mh_spam_received)").all<{ name: string }>();
    expect(r.results.map((x) => x.name)).toEqual(["received_at"]);
  });

  it("D3: both actions sources have a (time, id) keyset index", async () => {
    const cols = async (idx: string) =>
      (await h.env.DB.prepare(`PRAGMA index_info(${idx})`).all<{ name: string }>()).results.map((r) => r.name);
    expect(await cols("idx_sdr_mh_guard_decision")).toEqual(["decision", "created_at", "id"]);
    expect(await cols("idx_sdr_mh_events_kind")).toEqual(["kind", "at", "id"]);
  });
});

describe("MHSCHEMA-U-003: settings seeds", () => {
  it("seeds weights equal to MH_DEFAULT_WEIGHTS and empty name aliases", async () => {
    expect(JSON.parse((await setting(MH_WEIGHTS_SETTING)) ?? "null")).toEqual(MH_DEFAULT_WEIGHTS);
    expect(JSON.parse((await setting(MH_NAME_ALIASES_SETTING)) ?? "null")).toEqual({});
    // The pre-existing seed is untouched.
    expect(await setting("intent_audit.mode")).toBe("shadow");
  });

  it("re-running the seeds is idempotent and keeps an operator's edit", async () => {
    const seeds = statements0029().filter((s) => /^INSERT INTO sdr_settings/i.test(s));
    expect(seeds).toHaveLength(2);
    const edited = '{"Ben":["Benjamin"]}';
    await h.env.DB.prepare("UPDATE sdr_settings SET value = ? WHERE key = ?")
      .bind(edited, MH_NAME_ALIASES_SETTING)
      .run();
    const before = await setting(MH_WEIGHTS_SETTING);
    for (let pass = 0; pass < 2; pass++) {
      for (const s of seeds) {
        const res = await h.env.DB.prepare(s).run();
        expect(res.meta.changes).toBe(0);
      }
    }
    expect(await setting(MH_WEIGHTS_SETTING)).toBe(before);
    expect(await setting(MH_NAME_ALIASES_SETTING)).toBe(edited);
    const n = await h.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_settings WHERE key LIKE 'mailbox_health.%'",
    ).first<{ n: number }>();
    expect(n?.n).toBe(2);
  });
});

describe("MHSCHEMA-U-004: defaults, CHECKs and the claim primitives", () => {
  const MB =
    "INSERT INTO sdr_mh_mailboxes (email, workspace, domain, first_seen_at, last_seen_at, updated_at" +
    "%COL%) VALUES ('a@d.com', 'westpeak', 'd.com', 'f', 'l', 'u'%VAL%)";

  it("a bare mailbox row is unrated, unbenched, unmapped, with zero counters", async () => {
    await h.env.DB.prepare(MB.replace("%COL%", "").replace("%VAL%", "")).run();
    const row = await h.env.DB.prepare(
      "SELECT lane, level, bench, red_streak, missing_sweeps, spam_14d, threads_gone_7d, score " +
        "FROM sdr_mh_mailboxes",
    ).first();
    expect(row).toEqual({
      lane: "unmapped", level: "unrated", bench: "none", red_streak: 0,
      missing_sweeps: 0, spam_14d: 0, threads_gone_7d: 0, score: null,
    });
  });

  it("rejects unknown level, bench, guard decision, alert state and sweep status", async () => {
    await expect(h.env.DB.prepare(MB.replace("%COL%", ", level").replace("%VAL%", ", 'removed'")).run())
      .rejects.toThrow(/CHECK/);
    await expect(h.env.DB.prepare(MB.replace("%COL%", ", bench").replace("%VAL%", ", 'benched'")).run())
      .rejects.toThrow(/CHECK/);
    await expect(
      h.env.DB.prepare(
        "INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision) VALUES ('c', 'right_mailbox', 'shadow', 'block')",
      ).run(),
    ).rejects.toThrow(/CHECK/);
    await expect(
      h.env.DB.prepare(
        "INSERT INTO sdr_mh_alerts (dedupe_key, kind, payload_json, created_at, state) VALUES ('k', 'x', '{}', 'c', 'queued')",
      ).run(),
    ).rejects.toThrow(/CHECK/);
    await expect(
      h.env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, status) VALUES ('s', 'scoring')").run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("alert dedupe: ON CONFLICT(dedupe_key) DO NOTHING keeps one row", async () => {
    const q = "INSERT INTO sdr_mh_alerts (dedupe_key, kind, payload_json, created_at) " +
      "VALUES ('domain_red:d.com:t', 'domain_red', '{}', 'c') ON CONFLICT(dedupe_key) DO NOTHING";
    expect((await h.env.DB.prepare(q).run()).meta.changes).toBe(1);
    expect((await h.env.DB.prepare(q).run()).meta.changes).toBe(0);
    const row = await h.env.DB.prepare("SELECT state, attempts FROM sdr_mh_alerts").first();
    expect(row).toEqual({ state: "pending", attempts: 0 });
  });

  it("daily budget: the guarded UPDATE claims until the cap, then changes === 0", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('inlume', '2026-11-01', ?)",
    ).bind(MH_DAILY_CALLS_PER_WORKSPACE - 1).run();
    const claim = () =>
      h.env.DB.prepare(
        "UPDATE sdr_mh_calls SET calls = calls + 1 WHERE workspace = 'inlume' AND day = '2026-11-01' " +
          "AND calls < ? RETURNING calls",
      ).bind(MH_DAILY_CALLS_PER_WORKSPACE).run();
    const first = await claim();
    expect(first.meta.changes).toBe(1);
    expect(first.results).toEqual([{ calls: MH_DAILY_CALLS_PER_WORKSPACE }]);
    expect((await claim()).meta.changes).toBe(0);
  });

  it("S4: the budget/scope event is claimable once per workspace per day", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_mh_calls (workspace, day) VALUES ('inlume', '2026-11-01')",
    ).run();
    for (const col of ["budget_event_at", "scope_event_at"]) {
      const q = `UPDATE sdr_mh_calls SET ${col} = 't' WHERE workspace = 'inlume' ` +
        `AND day = '2026-11-01' AND ${col} IS NULL`;
      expect((await h.env.DB.prepare(q).run()).meta.changes, col).toBe(1);
      expect((await h.env.DB.prepare(q).run()).meta.changes, col).toBe(0);
    }
  });

  it("a new sweep defaults to running with an empty cursor and zero calls", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at) VALUES ('s')").run();
    const row = await h.env.DB.prepare(
      "SELECT status, cursor_json, calls, finished_at FROM sdr_mh_sweeps",
    ).first();
    expect(row).toEqual({ status: "running", cursor_json: "{}", calls: 0, finished_at: null });
  });
});

describe("MHSCHEMA-U-005: MH_* constants", () => {
  it("MH_WORKSPACES = the real Instantly workspaces: inlume / bryt live in westpeak (2026-11-02)", () => {
    expect(MH_WORKSPACES).toEqual(["westpeak", "salescanyon", "pelicaniq"]);
    expect(MH_WORKSPACES as readonly string[]).not.toContain("inlume");
    expect(MH_WORKSPACES as readonly string[]).not.toContain("bryt");
    // send-reply is unchanged: it still accepts inlume and still rejects bryt
    expect(INSTANTLY_WORKSPACES as readonly string[]).toContain("inlume");
    expect(INSTANTLY_WORKSPACES as readonly string[]).not.toContain("bryt");
  });

  it("MH_WORKSPACES drops salescanyon_ws2 (2026-11-02); send paths keep it", () => {
    expect(MH_WORKSPACES as readonly string[]).not.toContain("salescanyon_ws2");
    expect(MH_WORKSPACES_SQL).toBe("('westpeak', 'salescanyon', 'pelicaniq')");
    expect(INSTANTLY_WORKSPACES as readonly string[]).toContain("salescanyon_ws2");
  });

  it("pins the plan's numbers", () => {
    expect([MH_GREEN_MIN, MH_RED_BELOW]).toEqual([70, 40]);
    expect([MH_CALLS_PER_TICK, MH_DAILY_CALLS_PER_WORKSPACE]).toEqual([25, 3000]);
    expect([MH_ABANDON_MINUTES, MH_REMOVED_SWEEPS]).toEqual([30, 2]);
    expect(Object.values(MH_DEFAULT_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
    expect(Object.isFrozen(MH_DEFAULT_WEIGHTS)).toBe(true);
  });
});

describe("MHSCHEMA-U-006: 0029 is safe for the harness splitter", () => {
  it("has no ; (or --) inside a string literal", () => {
    const sql = readFileSync(M0029, "utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    const literals = sql.match(/'(?:[^']|'')*'/g) ?? [];
    expect(literals.length).toBeGreaterThan(0);
    for (const lit of literals) {
      expect(lit, lit).not.toMatch(/;/);
      expect(lit, lit).not.toMatch(/--/);
    }
  });
});

describe("MHSCHEMA-U-008: one Mailbox Health migration (M1)", () => {
  it("0029 is the only migration that shapes an sdr_mh_ table; the ex-0030/0031 files are gone", () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain("0029_sdr_mailbox_health.sql");
    expect(files.filter((f) => /^003[01]_sdr_mh_(?!fold_inlume_bryt)/.test(f))).toEqual([]);
    const strip = (f: string) => readFileSync(join(MIGRATIONS, f), "utf8").replace(/--.*$/gm, "");
    // 0030_sdr_mh_fold_inlume_bryt is data only (lane backfill): UPDATEs, no DDL.
    const DATA_ONLY = "0030_sdr_mh_fold_inlume_bryt.sql";
    expect(files).toContain(DATA_ONLY);
    const stmts = strip(DATA_ONLY).split(";").map((x) => x.trim()).filter(Boolean);
    expect(stmts.length).toBeGreaterThan(0);
    for (const st of stmts) expect(st).toMatch(/^UPDATE sdr_mh_\w+ SET lane = CASE/);
    // 0032_sdr_mh_dbl (Spamhaus DBL, 2026-11-02) is additive: one new table + its index, nothing else.
    const DBL = "0032_sdr_mh_dbl.sql";
    expect(files).toContain(DBL);
    const dbl = strip(DBL).split(";").map((x) => x.trim()).filter(Boolean);
    expect(dbl.map((st) => st.split("(")[0].trim())).toEqual([
      "CREATE TABLE IF NOT EXISTS sdr_mh_dbl", "CREATE INDEX IF NOT EXISTS idx_sdr_mh_dbl_state ON sdr_mh_dbl",
    ]);
    expect(files.filter((f) => !["0029_sdr_mailbox_health.sql", DATA_ONLY, DBL].includes(f) && /\bsdr_mh_/.test(strip(f)))).toEqual([]);
  });

  it("0029 alone carries the former 0030 claim columns and 0031 scorer columns", async () => {
    expect(await columns("sdr_mh_alerts")).toEqual(expect.arrayContaining(["claimed_by", "claimed_until"]));
    expect(await columns("sdr_mh_mailboxes")).toEqual(
      expect.arrayContaining(["prev_workspace", "prev_level", "snapshot_json", "badges_json"]),
    );
    expect(await columns("sdr_mh_domains")).toEqual(expect.arrayContaining(["snapshot_json", "badges_json"]));
    expect(statements0029().some((s) => /^ALTER TABLE sdr_mh_/i.test(s))).toBe(false);
  });
});
