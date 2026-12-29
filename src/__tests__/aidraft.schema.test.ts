// AID-U-080 for AI reply drafts -- migration 0061 through the
// real harness, on top of 0001..0060: the three new tables, the one-card-per-
// attempt key, the master switch seeded OFF, and the reply ledger it must not
// touch (drafts live beside sdr_reply_deadlines, never on it).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const FILE = "0061_ai_reply_drafts.sql";
const SQL = readFileSync(join(MIGRATIONS, FILE), "utf8");
/** The executable text: line comments removed, as the harness does. */
const CODE = SQL.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
const STATEMENTS = CODE.split(";").map((s) => s.trim()).filter((s) => s.length > 0);

const KB_COLS = ["id", "title", "category", "scope", "content", "active", "created_by",
  "updated_by", "created_at", "updated_at", "deleted_at"];
const DRAFT_COLS = ["id", "deadline_id", "attempt", "trigger", "requested_by", "status",
  "workspace", "lead_email", "qualified_type", "token_hash", "board_id", "card_id",
  "card_number", "card_session_id", "kb_sent", "kb_used", "thread_partial", "campaign_name",
  "prior_feedback", "draft_subject", "draft_text", "guard_state", "guard_action",
  "guard_instruction", "error", "agent_notes", "create_attempts", "next_attempt_at",
  "claimed_at", "card_created_at", "drafted_at", "used_at", "used_edited", "created_at",
  "updated_at"];
const LOG_COLS = ["id", "actor_email", "action", "target", "detail", "created_at"];
/** sdr_reply_deadlines as it stands on origin/master 9664aa2 (name:type:notnull). */
const LEDGER_COLS = ["id:INTEGER:0", "workspace:TEXT:1", "lead_email:TEXT:1", "email_id:TEXT:0",
  "received_at:TEXT:1", "deadline_at:TEXT:1", "state:TEXT:1", "lane:TEXT:0", "preview:TEXT:0",
  "pinged_at:TEXT:0", "ping_error:TEXT:0", "latency_min:REAL:0", "answered_at:TEXT:0",
  "created_at:TEXT:1", "eaccount:TEXT:0", "send_pinged_at:TEXT:0", "response_type:TEXT:0",
  "campaign_name:TEXT:0", "tag:TEXT:0"];

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.dispose();
});

type Col = { name: string; type: string; notnull: number; dflt_value: string | null };
async function cols(table: string): Promise<Col[]> {
  return (await h.env.DB.prepare(`PRAGMA table_info(${table})`).all<Col>()).results ?? [];
}
/** Indexed column lists of a table, e.g. "status,next_attempt_at" -> unique flag. */
async function indexes(table: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const list = (await h.env.DB.prepare(`PRAGMA index_list(${table})`)
    .all<{ name: string; unique: number }>()).results ?? [];
  for (const ix of list) {
    const info = (await h.env.DB.prepare(`PRAGMA index_info(${ix.name})`)
      .all<{ seqno: number; name: string }>()).results ?? [];
    out[info.sort((a, b) => a.seqno - b.seqno).map((c) => c.name).join(",")] = ix.unique;
  }
  return out;
}
const setting = () =>
  h.env.DB.prepare("SELECT value, updated_by FROM sdr_settings WHERE key = 'ai_responder.enabled'")
    .first<{ value: string; updated_by: string | null }>();
function insertDraft(deadlineId: number, attempt: number) {
  return h.env.DB.prepare(
    "INSERT INTO sdr_ai_drafts (deadline_id, attempt, trigger, status, workspace, lead_email, " +
      "token_hash, created_at, updated_at) VALUES (?, ?, 'auto', 'queued', 'westpeak', " +
      "'lead@example.com', 'h', '2026-11-30T10:00:00.000Z', '2026-11-30T10:00:00.000Z')",
  ).bind(deadlineId, attempt).run();
}

describe("migration 0061 (AI reply drafts)", () => {
  it("AID-U-080 0061 is the migration right after 0060 and is safe for the statement splitter", () => {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(FILE);
    expect(files[at - 1]).toBe("0060_roles_permissions.sql");
        // No ';' or '--' inside a comment or a string literal.
    for (const line of SQL.split("\n")) {
      const comment = line.includes("--") ? line.slice(line.indexOf("--") + 2) : "";
      expect(comment.includes(";") || comment.includes("--"), line).toBe(false);
    }
    for (const literal of CODE.match(/'[^']*'/g) ?? []) expect(literal).not.toMatch(/;|--/);
    // Every statement is re-runnable, and none of them touches the ledger.
    for (const stmt of STATEMENTS) {
      expect(stmt).toMatch(/^(CREATE (TABLE|INDEX) IF NOT EXISTS|INSERT INTO sdr_settings)/);
      expect(stmt).not.toMatch(/sdr_reply_deadlines|ALTER|DROP|\bBEGIN\b/i);
    }
  });

  it("AID-U-080 the three tables exist with every column of spec section 5", async () => {
    expect((await cols("sdr_ai_kb")).map((c) => c.name)).toEqual(KB_COLS);
    expect((await cols("sdr_ai_drafts")).map((c) => c.name)).toEqual(DRAFT_COLS);
    expect((await cols("sdr_ai_config_log")).map((c) => c.name)).toEqual(LOG_COLS);

    const d = Object.fromEntries((await cols("sdr_ai_drafts")).map((c) => [c.name, c]));
    for (const k of ["deadline_id", "attempt", "trigger", "status", "workspace", "lead_email",
      "token_hash", "thread_partial", "create_attempts", "created_at", "updated_at"]) {
      expect(d[k].notnull, k).toBe(1);
    }
    expect(d.thread_partial.dflt_value).toBe("0");
    expect(d.create_attempts.dflt_value).toBe("0");
    expect(d.card_number.type).toBe("INTEGER");
    expect(d.requested_by.notnull).toBe(0);
    const kb = Object.fromEntries((await cols("sdr_ai_kb")).map((c) => [c.name, c]));
    expect(kb.active.dflt_value).toBe("1");
    expect(kb.deleted_at.notnull).toBe(0);
  });

  it("AID-U-080 UNIQUE (deadline_id, attempt) and the lookup indexes exist", async () => {
    const drafts = await indexes("sdr_ai_drafts");
    expect(drafts["deadline_id,attempt"]).toBe(1);
    expect(drafts["status,next_attempt_at"]).toBe(0);
    expect(drafts["deadline_id,id"]).toBe(0);
    expect(drafts["card_created_at"]).toBe(0);
    expect((await indexes("sdr_ai_kb"))["deleted_at,active,scope"]).toBe(0);
    expect((await indexes("sdr_ai_config_log"))["created_at"]).toBe(0);

    await insertDraft(7, 1);
    await expect(insertDraft(7, 1)).rejects.toThrow(/UNIQUE/i);
    await insertDraft(7, 2);
    await insertDraft(8, 1);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ai_drafts").first<{ n: number }>();
    expect(n?.n).toBe(3);
  });

  it("AID-U-080 ai_responder.enabled is seeded 'off' and a re-run never switches it back", async () => {
    expect(await setting()).toEqual({ value: "off", updated_by: null });
    await h.env.DB.prepare(
      "UPDATE sdr_settings SET value = 'on', updated_by = 'jasper@westpeak.example' WHERE key = 'ai_responder.enabled'",
    ).run();
    await insertDraft(7, 1);
    for (const stmt of STATEMENTS) await h.env.DB.prepare(stmt).run();
    expect(await setting()).toEqual({ value: "on", updated_by: "jasper@westpeak.example" });
    expect((await cols("sdr_ai_drafts")).map((c) => c.name)).toEqual(DRAFT_COLS);
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ai_drafts").first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("AID-U-080 the migration leaves the sdr_reply_deadlines table alone", async () => {
    expect(CODE).not.toMatch(/(ALTER|CREATE|DROP)[^;]*sdr_reply_deadlines/i);
    const ledger = (await cols("sdr_reply_deadlines")).map((c) => `${c.name}:${c.type}:${c.notnull}`);
    expect(ledger).toEqual(expect.arrayContaining(LEDGER_COLS));
  });
});
