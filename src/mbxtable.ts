// Mailbox Health table read: GET /api/mailboxes/table (TASK-004-014,
// spec 6, mockup B, UI-RT-010/011, UI-INT-004).
//
// WHY THIS FILE EXISTS: bulk triage sorts and pages 6,000+ mailboxes in
// SQL. The sort key is the one caller choice that shapes SQL text, so it
// is looked up in TABLE_SORT and nothing else: an unknown key (or
// "score;DROP TABLE x") is simply `score`, and `dir` is one of two
// literals. Every filter value is a bound parameter.
// - Missing values (score, bounce rate, warmup) sort LAST in both
//   directions; every order ends with email ASC, so paging with ties never
//   skips or repeats a mailbox (UI-INT-004).
// - q matches an email OR domain substring (case-insensitive: stored
//   addresses are lower-case and q is lower-cased).
// - Removed mailboxes never appear and never count (UI-RT-014).
// 2 statements (+ the caller's 2 for sweep status). D1 only.

import { dblView } from "./mbxdomains";
import { isStale, staleAfterMin, type StaleMap } from "./mbxfleet";
import { bounceRate, rowStale, statusWord, warmupWord } from "./mbxrows";
import { MH_WORKSPACES_SQL } from "./types";

export const TABLE_SORT_KEYS = [
  "score", "bounce_rate", "sent_7d", "spam_14d", "warmup", "email", "domain", "workspace", "lane", "updated",
] as const;
export type TableSort = (typeof TABLE_SORT_KEYS)[number];
export type SortDir = "asc" | "desc";

/** nulls = "missing goes last" flag (always ASC); expr takes the dir. */
const TABLE_SORT: Readonly<Record<TableSort, { nulls?: string; expr: string }>> = {
  score: { nulls: "(m.score IS NULL)", expr: "m.score" },
  bounce_rate: { nulls: "(COALESCE(m.sent_7d, 0) = 0)", expr: "CAST(m.bounced_7d AS REAL) / m.sent_7d" },
  sent_7d: { nulls: "(m.sent_7d IS NULL)", expr: "m.sent_7d" },
  spam_14d: { expr: "m.spam_14d" },
  warmup: { nulls: "(m.warmup_score IS NULL)", expr: "m.warmup_score" },
  email: { expr: "m.email" },
  domain: { expr: "m.domain" },
  workspace: { expr: "m.workspace" },
  lane: { expr: "m.lane" },
  updated: { expr: "m.updated_at" },
};

/** The ONLY way an ORDER BY is built for the table. */
export function tableOrderBy(sort: string, dir: string): string {
  const spec = Object.prototype.hasOwnProperty.call(TABLE_SORT, sort) ? TABLE_SORT[sort as TableSort] : TABLE_SORT.score;
  const d = dir === "desc" ? "DESC" : "ASC";
  return `${spec.nulls ? `${spec.nulls} ASC, ` : ""}${spec.expr} ${d}, m.email ASC`;
}

export interface TableQuery {
  sort: TableSort; dir: SortDir; level: string | null; workspace: string | null; lane: string | null;
  q: string | null; limit: number; offset: number;
}

const WHERE = `m.removed_at IS NULL AND m.workspace IN ${MH_WORKSPACES_SQL} AND (?1 IS NULL OR m.level = ?1) AND (?2 IS NULL OR m.workspace = ?2)
  AND (?3 IS NULL OR m.lane = ?3) AND (?4 IS NULL OR instr(m.email, ?4) > 0 OR instr(m.domain, ?4) > 0)`;
const COLS = `m.email, m.domain, m.workspace, m.lane, m.score, m.level, m.sent_7d, m.bounced_7d, m.spam_14d,
  m.warmup_score, m.status, m.warmup_status, m.bench, m.updated_at, m.last_seen_at,
  (SELECT json_array(b.state, b.codes) FROM sdr_mh_dbl b WHERE b.domain = m.domain) AS dbl_json`;

type Row = {
  email: string; domain: string; workspace: string; lane: string; score: number | null; level: string;
  sent_7d: number | null; bounced_7d: number | null; spam_14d: number | null; warmup_score: number | null;
  status: number | null; warmup_status: number | null; bench: string; updated_at: string | null; last_seen_at: string | null;
  dbl_json: string | null;
};

function dblOf(raw: string | null) {
  try {
    const a = JSON.parse(raw ?? "null") as unknown;
    return Array.isArray(a) ? dblView(a[0], a[1]) : dblView(null, null);
  } catch {
    return dblView(null, null);
  }
}

export async function readTable(
  db: D1Database, q: TableQuery, stale: StaleMap, now: Date,
): Promise<{ total: number; rows: Record<string, unknown>[] }> {
  const binds = [q.level, q.workspace, q.lane, q.q];
  const [page, count] = await Promise.all([
    db.prepare(`SELECT ${COLS} FROM sdr_mh_mailboxes m WHERE ${WHERE} ORDER BY ${tableOrderBy(q.sort, q.dir)} LIMIT ?5 OFFSET ?6`)
      .bind(...binds, q.limit, q.offset).all<Row>(),
    db.prepare(`SELECT COUNT(*) AS n FROM sdr_mh_mailboxes m WHERE ${WHERE}`).bind(...binds).first<{ n: number }>(),
  ]);
  const rows = (page.results ?? []).map((m) => ({
    email: m.email, domain: m.domain, workspace: m.workspace, lane: m.lane,
    score: m.score === null ? null : Number(m.score), level: m.level,
    sent_7d: m.sent_7d, bounced_7d: m.bounced_7d, bounce_rate: bounceRate(m.sent_7d, m.bounced_7d),
    spam_14d: Number(m.spam_14d ?? 0), warmup_score: m.warmup_score,
    status: statusWord(m.status), warmup_status: warmupWord(m.warmup_status), bench: m.bench,
    updated_at: m.updated_at, stale: rowStale(m.last_seen_at, isStale(stale, m.workspace), now, staleAfterMin(stale, m.workspace)),
    dbl: dblOf(m.dbl_json),
  }));
  return { total: Number(count?.n ?? 0), rows };
}
