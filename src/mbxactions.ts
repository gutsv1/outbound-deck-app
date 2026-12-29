// Mailbox Health "Would have acted": GET /api/mailboxes/actions
// (spec 6, mockup E, decisions D1, D3, G6, T3).
//
// WHY THIS FILE EXISTS: in shadow mode this list is the ONLY evidence an
// operator has before switching guards or bench to active, so it must
// neither drop nor double-count a decision.
// - Rows from TWO tables: shadow benches (sdr_mh_events kind would_bench)
//   and guard decisions would_block|blocked (sdr_mh_guard_events; never
//   pass/unknown/no_signoff). Ids collide across them, so paging uses the
//   combined key (at, source, id), ordered at DESC, source DESC, id DESC
//   (D3); the cursor is that triple, opaque to the browser.
// - lane= filters both tables exactly (D1); type= picks one kind; days=
//   1|7|30 bounds both by time. Counts follow days and lane, NOT type, so
//   the tiles still work as a type picker (GAP-D10).
// - sent: the real send outcome through sent_reply_id -> sdr_sent_replies
//   (T3): 1 true, 0 false, no linked row null (duplicate / guard error),
//   never guessed. decision blocked (active mode) reads "Blocked" (G6).
// - time_text: "14:45 UTC" today, "31 Oct 22:10 UTC" older (GAP-D7); the
//   browser has no clock (MH-UI-U-007), so the day cut is made here.
// 2 statements. D1 only.

import { utcText } from "./mbxfeed";
import type { ActionsCursor } from "./mbxparams";
import { MH_WORKSPACES_SQL } from "./types";

export const ACTION_TYPES = ["all", "bench", "right_mailbox", "persona_name"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

const ROWS_SQL = `WITH r AS (
  SELECT at, 'e' AS src, id, 'bench' AS type, 'would_bench' AS decision, workspace, lane,
    NULL AS agent, NULL AS deal_id, email AS eaccount, NULL AS expected, NULL AS observed,
    detail AS reason, NULL AS reason_code, NULL AS sent, NULL AS mode
  FROM sdr_mh_events
  WHERE kind = 'would_bench' AND (workspace IS NULL OR workspace IN ${MH_WORKSPACES_SQL})
    AND at >= ?1 AND (?2 IS NULL OR lane = ?2) AND ?3 IN ('all', 'bench')
  UNION ALL
  SELECT g.created_at, 'g', g.id, g.guard, g.decision, g.workspace, g.lane, g.agent, g.deal_id, g.eaccount,
    g.expected, g.observed, NULL, g.reason, s.sent, g.mode
  FROM sdr_mh_guard_events g LEFT JOIN sdr_sent_replies s ON s.id = g.sent_reply_id
  WHERE g.decision IN ('would_block', 'blocked') AND g.created_at >= ?1 AND (?2 IS NULL OR g.lane = ?2)
    AND (?3 = 'all' OR g.guard = ?3)
)
SELECT * FROM r
WHERE ?4 IS NULL OR at < ?4 OR (at = ?4 AND (src < ?5 OR (src = ?5 AND id < ?6)))
ORDER BY at DESC, src DESC, id DESC LIMIT ?7`;

const COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM sdr_mh_events WHERE kind = 'would_bench'
     AND (workspace IS NULL OR workspace IN ${MH_WORKSPACES_SQL}) AND at >= ?1 AND (?2 IS NULL OR lane = ?2)) AS bench,
  (SELECT COUNT(*) FROM sdr_mh_guard_events WHERE guard = 'right_mailbox' AND decision IN ('would_block', 'blocked')
     AND created_at >= ?1 AND (?2 IS NULL OR lane = ?2)) AS right_mailbox,
  (SELECT COUNT(*) FROM sdr_mh_guard_events WHERE guard = 'persona_name' AND decision IN ('would_block', 'blocked')
     AND created_at >= ?1 AND (?2 IS NULL OR lane = ?2)) AS persona_name,
  (SELECT COUNT(*) FROM sdr_mh_guard_events WHERE decision = 'pass'
     AND created_at >= ?1 AND (?2 IS NULL OR lane = ?2)) AS passed`;

export interface ActionCounts { bench: number; right_mailbox: number; persona_name: number; passed: number }

export async function readActionCounts(db: D1Database, since: string, lane: string | null): Promise<ActionCounts> {
  const r = await db.prepare(COUNTS_SQL).bind(since, lane).first<Record<string, number>>();
  return {
    bench: Number(r?.bench ?? 0), right_mailbox: Number(r?.right_mailbox ?? 0),
    persona_name: Number(r?.persona_name ?? 0), passed: Number(r?.passed ?? 0),
  };
}

export const openActions = (c: ActionCounts) => c.bench + c.right_mailbox + c.persona_name;

type Row = {
  at: string; src: "e" | "g"; id: number; type: string; decision: string; workspace: string | null;
  lane: string | null; agent: string | null; deal_id: number | null; eaccount: string | null;
  expected: string | null; observed: string | null; reason: string | null; reason_code: string | null;
  sent: number | null; mode: string | null;
};

const cap = (v: string | null) => (v ? v.charAt(0).toUpperCase() + v.slice(1) : "?");

/** Reason text the tab shows (mockup E), made from the stored facts. */
function reasonText(r: Row): string {
  if (r.src === "e") return r.reason ?? "Would bench";
  if (r.type === "right_mailbox") return `Expected ${r.expected ?? "?"} (the lead wrote to it)`;
  return `Signed “${cap(r.observed)}”, mailbox persona is ${cap(r.expected)}`;
}

function outcome(r: Row): { sent: boolean | null; what_happened: string } {
  if (r.src === "e") return { sent: null, what_happened: "Not paused (shadow)" };
  const sent = r.sent === null || r.sent === undefined ? null : Number(r.sent) === 1;
  if (r.decision === "blocked") return { sent, what_happened: sent ? "Blocked (but sent)" : "Blocked (not sent)" };
  if (sent === true) return { sent, what_happened: "Sent anyway (shadow)" };
  if (sent === false) return { sent, what_happened: "Not sent (refused by another guard)" };
  return { sent, what_happened: "No send recorded (duplicate or guard error)" };
}

export function actionRow(r: Row, now: Date = new Date()): Record<string, unknown> {
  const eaccount = r.eaccount;
  return {
    id: Number(r.id), source: r.src === "e" ? "bench" : "guard", key: `${r.src}:${r.id}`, at: r.at,
    time_text: utcText(r.at === null || r.at === undefined ? null : String(r.at), now),
    type: r.type, decision: r.decision,
    decision_label: r.decision === "blocked" ? "Blocked" : r.decision === "would_bench" ? "Would bench" : "Would block",
    lane: r.lane, agent: r.agent, deal_id: r.deal_id === null ? null : Number(r.deal_id), workspace: r.workspace,
    eaccount, domain: eaccount && eaccount.includes("@") ? eaccount.split("@")[1] : null,
    expected: r.type === "right_mailbox" ? r.expected : null,
    reason: reasonText(r), reason_code: r.reason_code, ...outcome(r),
  };
}

export interface ActionsQuery {
  type: ActionType; since: string; lane: string | null; cursor: ActionsCursor | null; limit: number; now?: Date;
}

/** One page + the cursor of its last row when more remain. */
export async function readActions(
  db: D1Database, q: ActionsQuery,
): Promise<{ rows: Record<string, unknown>[]; next: ActionsCursor | null }> {
  const c = q.cursor;
  const res = await db.prepare(ROWS_SQL).bind(
    q.since, q.lane, q.type, c?.at ?? null, c?.src ?? null, c?.id ?? null, q.limit + 1,
  ).all<Row>();
  const all = res.results ?? [];
  const page = all.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    rows: page.map((r) => actionRow(r, q.now)),
    next: all.length > q.limit && last ? { at: last.at, src: last.src, id: Number(last.id) } : null,
  };
}
