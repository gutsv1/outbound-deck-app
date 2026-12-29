// SDROPS-SCHEMA-001..003 for TASK-004-026 (task 1) -- migration 0015 through
// the real harness, on top of 0001..0014: the eight SDR Ops tables and their
// indexes exist, the seeds are what every later task assumes (shadow mode,
// pipeline-first lane ids, six campaign rules and no BigShelf), and the
// anonymous /api/health body did not move a byte.
//
// The seed assertions are the point of the file. The indexer, the audit and
// the SLA page all branch on these rows, so a drifted seed would surface as
// a wrong lane or a live Pipedrive write three tasks from here, not as a
// schema error.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";
import { AUDIT_CRON, UNMAPPED_LANE } from "../types";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

const TABLES = [
  "sdr_settings",
  "sdr_ac_note_cursor",
  "sdr_ac_notes",
  "sdr_ac_deal_rollup",
  "sdr_intent_audit",
  "sdr_lane_campaign_rules",
  "sdr_directives",
  "sdr_directive_deliveries",
];

const INDEXES = [
  "idx_sdr_acn_deal",
  "idx_sdr_acn_add",
  "idx_sdr_acr_inbound",
  "idx_sdr_acr_lookup",
  "idx_sdr_ia_detected",
  "idx_sdr_ia_pending",
  "idx_sdr_dd_agent",
];

/** sqlite_master rows of one type, name -> creating SQL. */
async function master(type: "table" | "index"): Promise<Map<string, string | null>> {
  const rows = (
    await h.env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = ?")
      .bind(type)
      .all<{ name: string; sql: string | null }>()
  ).results ?? [];
  return new Map(rows.map((r) => [r.name, r.sql]));
}

async function columns(table: string): Promise<string[]> {
  const rows = (await h.env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>())
    .results ?? [];
  return rows.map((r) => r.name);
}

describe("SDROPS-SCHEMA-001: 0015 applies on top of 0001..0014", () => {
  it("creates all eight tables and every index", async () => {
    const tables = await master("table");
    for (const t of TABLES) expect(tables.has(t), t).toBe(true);
    const indexes = await master("index");
    for (const i of INDEXES) expect(indexes.has(i), i).toBe(true);
    // The lookup index is PARTIAL: it is the "still needs a GET /deals/{id}"
    // work queue, and a full index would make every looked-up deal a hit.
    expect(indexes.get("idx_sdr_acr_lookup")).toMatch(/WHERE pd_pipeline_id IS NULL/);
    expect(indexes.get("idx_sdr_ia_pending")).toMatch(/WHERE action = 'pending'/);
  });

  it("carries the plan's deltas over spec 5: cursor columns, rollup lookup columns, skipped_stale", async () => {
    const cursor = await columns("sdr_ac_note_cursor");
    for (const c of ["status", "seed_day", "end_day", "started_by", "started_at", "pages_total", "offset"]) {
      expect(cursor, c).toContain(c);
    }
    const rollup = await columns("sdr_ac_deal_rollup");
    for (const c of ["pd_pipeline_id", "pd_status", "pd_person_id", "pd_lookup_attempts", "pd_looked_up_at", "lane_source", "campaign"]) {
      expect(rollup, c).toContain(c);
    }
    const audit = (await master("table")).get("sdr_intent_audit") ?? "";
    expect(audit).toMatch(/'skipped_stale'/);
    expect(audit).toMatch(/'skipped_closed'/);
  });

  it("lane columns are NOT NULL and default to the literal 'unmapped', never NULL (decision 1)", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_notes (note_id, add_time, head, fetched_at) VALUES (1, '2026-10-02T10:00:00Z', 'hi', '2026-10-02T10:05:00Z')",
    ).run();
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_deal_rollup (deal_id, updated_at) VALUES (7, '2026-10-02T10:05:00Z')",
    ).run();
    await h.env.DB.prepare(
      "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, note_add_time, detected_at, check_after, verbatim) " +
        "VALUES (7, 'PHONE_REQUEST', 1, '2026-10-02T10:00:00Z', '2026-10-02T10:05:00Z', '2026-10-02T10:30:00Z', 'call me')",
    ).run();
    const note = await h.env.DB.prepare("SELECT lane FROM sdr_ac_notes WHERE note_id = 1").first<{ lane: string }>();
    const rollup = await h.env.DB.prepare("SELECT lane FROM sdr_ac_deal_rollup WHERE deal_id = 7").first<{ lane: string }>();
    const audit = await h.env.DB.prepare("SELECT lane, action FROM sdr_intent_audit WHERE deal_id = 7").first<{ lane: string; action: string }>();
    expect(note?.lane).toBe(UNMAPPED_LANE);
    expect(rollup?.lane).toBe(UNMAPPED_LANE);
    expect(audit).toEqual({ lane: UNMAPPED_LANE, action: "pending" });
    // The (deal, intent) PK is THE dedupe rule: the second insert is a no-op.
    const again = await h.env.DB.prepare(
      "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, note_add_time, detected_at, check_after, verbatim) " +
        "VALUES (7, 'PHONE_REQUEST', 2, '2026-10-02T11:00:00Z', '2026-10-02T11:05:00Z', '2026-10-02T11:30:00Z', 'again') " +
        "ON CONFLICT(deal_id, intent) DO NOTHING",
    ).run();
    expect(again.meta.changes).toBe(0);
  });

  it("`offset` is usable unquoted as a cursor column (SQLite keyword fallback)", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset) VALUES ('ac_notes', '2026-10-02', 300)",
    ).run();
    const row = await h.env.DB.prepare(
      "SELECT offset, status, pages_total FROM sdr_ac_note_cursor WHERE name = 'ac_notes'",
    ).first<{ offset: number; status: string; pages_total: number }>();
    expect(row).toEqual({ offset: 300, status: "paging", pages_total: 0 });
  });
});

describe("SDROPS-SCHEMA-002: the seeds", () => {
  it("intent_audit.mode is shadow, with a NULL updated_by -- nobody flipped it", async () => {
    const row = await h.env.DB.prepare(
      "SELECT value, updated_by FROM sdr_settings WHERE key = 'intent_audit.mode'",
    ).first<{ value: string; updated_by: string | null }>();
    expect(row).toEqual({ value: "shadow", updated_by: null });
    // Exactly one non-mailbox-health settings row: the seed is ON CONFLICT DO
    // NOTHING. 0029 adds the two mailbox_health.* seeds (MHSCHEMA-U-003) and
    // 0061 the ai_responder.enabled seed (AID-U-080).
    const n = await h.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_settings WHERE key NOT LIKE 'mailbox_health.%' " +
        "AND key NOT LIKE 'ai_responder.%'",
    ).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("sdr_lanes.pipeline_id is exactly 12/37/45/59/63/66 -- 63 is no longer claimed twice", async () => {
    const rows = (
      await h.env.DB.prepare("SELECT key, pipeline_id FROM sdr_lanes ORDER BY sort_order")
        .all<{ key: string; pipeline_id: number | null }>()
    ).results ?? [];
    expect(rows).toEqual([
      { key: "westi", pipeline_id: 12 },
      { key: "saleout", pipeline_id: 63 },
      { key: "salein", pipeline_id: 66 },
      { key: "plqi", pipeline_id: 59 },
      { key: "inlu", pipeline_id: 37 },
      { key: "bry", pipeline_id: 45 },
    ]);
    const ids = rows.map((r) => r.pipeline_id).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(ids).toEqual([12, 37, 45, 59, 63, 66]);
  });

  it("six campaign rules, none of them BigShelf (pipeline 73 stays unmapped)", async () => {
    const rows = (
      await h.env.DB.prepare("SELECT prefix, lane FROM sdr_lane_campaign_rules ORDER BY prefix")
        .all<{ prefix: string; lane: string }>()
    ).results ?? [];
    expect(rows).toHaveLength(6);
    expect(rows.some((r) => r.prefix.startsWith("BigShelf"))).toBe(false);
    expect(Object.fromEntries(rows.map((r) => [r.prefix, r.lane]))).toEqual({
      "Westpeak ": "westi",
      "Wayback ": "westi",
      "SC v17 ": "saleout",
      "PLQ ": "plqi",
      "Inlume": "inlu",
      "Bryt ": "bry",
    });
    // NOCASE on the prefix: a lower-cased Campaign line still finds the rule.
    const hit = await h.env.DB.prepare(
      "SELECT lane FROM sdr_lane_campaign_rules WHERE prefix = 'westpeak '",
    ).first<{ lane: string }>();
    expect(hit?.lane).toBe("westi");
  });
});

describe("SDROPS-SCHEMA-003: nothing else moved", () => {
  it("the anonymous GET /api/health body is byte-identical to the one health.test.ts pins", async () => {
    const res = await h.fetch(new Request("https://outbound-deck.test/api/health"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(JSON.stringify({ ok: true, db: true, r2: true }));
  });

  it("the third cron slot is the string index.ts will dispatch on, and a tick on it is harmless today", async () => {
    expect(AUDIT_CRON).toBe("*/10 * * * *");
    // GAP-2: the slot must exist in wrangler.toml or the dispatch never fires.
    const toml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "wrangler.toml"), "utf8");
    const crons = /crons\s*=\s*\[([^\]]*)\]/.exec(toml)?.[1] ?? "";
    expect(crons).toContain(`"${AUDIT_CRON}"`);
    expect(crons).toContain('"* * * * *"');
    expect(crons).toContain('"0 3 * * *"');
    // The dispatch exists (task 5) and runs the audit, which fails closed on
    // this harness's unset PIPEDRIVE_API_TOKEN (R-4): no call, no cursor row.
    // What is pinned: no throw, no cursor row.
    await h.tick(AUDIT_CRON);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_note_cursor").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});
