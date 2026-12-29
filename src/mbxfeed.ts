// Mailbox Health damage feed reads + labels (spec 6/8, M3).
//
// WHY THIS FILE EXISTS: the feed mixes events from four writers (scoring,
// reply-sla spam reports, guards, sweep faults). The SPA must never decide
// what a kind means or how old "4 min ago" is, so every label and time
// text is made here. Kinds this file does not know are passed through with
// the kind itself as the label (a new writer never breaks the screen).
// - guard_would_block with shadow = 0 was written in ACTIVE mode: labelled
//   "Guard blocked", never "would block" (G6).
// - Paging: newest first by (at, id); `before` is the last event id seen.
//   The cursor row's own `at` is looked up inside the same statement, and
//   a pruned cursor row falls back to id order (no error, no repeat).
// D1 only. Imports ./types only.

import { MH_EVENT_DETAIL_MAX, MH_WORKSPACES_SQL } from "./types";

export const MH_FEED_LABELS: Readonly<Record<string, string>> = {
  spam_report: "Lead reports spam folder",
  thread_gone: "Thread gone",
  status_error: "Instantly sending error",
  warmup_drop: "Warmup drop",
  bounce_spike: "Bounce spike",
  dns_fail: "DNS record missing",
  level_red: "Turned red",
  healed: "Back to green",
  dbl_listed: "Spamhaus DBL listed",
  dbl_delisted: "Off the Spamhaus DBL",
  would_bench: "Would bench",
  guard_would_block: "Guard would block",
  moved: "Moved workspace",
  removed: "Removed from Instantly",
  scope_missing: "Key lacks scope",
  budget_exhausted: "Daily call budget reached",
  empty_list: "Instantly listed no mailboxes",
};
export const MH_FEED_KINDS = Object.keys(MH_FEED_LABELS);

export function feedLabel(kind: string, shadow: boolean): string {
  if (kind === "guard_would_block" && !shadow) return "Guard blocked";
  return MH_FEED_LABELS[kind] ?? kind;
}

/** "just now" / "4 min ago" / "3 h ago" / "2 d ago"; null for no time. */
export function agoText(iso: string | null | undefined, now: Date): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  const min = Math.floor(Math.max(0, now.getTime() - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / (24 * 60))} d ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "14:45 UTC" today, "31 Oct 22:10 UTC" on another UTC day. */
export function utcText(iso: string | null | undefined, now: Date): string | null {
  const t = iso ? new Date(iso) : null;
  if (!t || !Number.isFinite(t.getTime())) return null;
  const hm = t.toISOString().slice(11, 16);
  if (t.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)) return `${hm} UTC`;
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${hm} UTC`;
}

interface EventRow {
  id: number; at: string; kind: string; severity: string; hp_delta: number | null;
  workspace: string | null; lane: string | null; domain: string | null; email: string | null;
  detail: string | null; shadow: number;
}

export interface FeedItem {
  id: number; at: string; kind: string; label: string; severity: string; hp_delta: number | null;
  workspace: string | null; lane: string | null; domain: string | null; email: string | null;
  text: string; shadow: boolean; ago_text: string | null;
}

export function feedItem(r: EventRow, now: Date): FeedItem {
  const shadow = Number(r.shadow) === 1;
  const label = feedLabel(r.kind, shadow);
  return {
    id: r.id, at: r.at, kind: r.kind, label, severity: r.severity,
    hp_delta: r.hp_delta === null || r.hp_delta === undefined ? null : Number(r.hp_delta),
    workspace: r.workspace, lane: r.lane, domain: r.domain, email: r.email,
    text: (r.detail ?? label).slice(0, MH_EVENT_DETAIL_MAX), shadow, ago_text: agoText(r.at, now),
  };
}

export interface FeedQuery {
  kind?: string | null; domain?: string | null; email?: string | null;
  since?: string | null; before?: number | null; limit: number;
}

// Code review S6: two FIXED statements so SQLite can use an index. The time
// window is unconditional (`at >= ?`, '' when the caller has none), and the
// domain case has its own statement on idx_sdr_mh_events_domain (domain,
// at[, rowid]) -- a drill-down of a quiet domain no longer walks 30 days of
// fleet events. Optional kind/email filters and the cursor stay residual.
const FEED_TAIL = `AND (workspace IS NULL OR workspace IN ${MH_WORKSPACES_SQL}) AND (?1 IS NULL OR kind = ?1) AND (?3 IS NULL OR email = ?3)
    AND (?5 IS NULL OR CASE WHEN (SELECT at FROM c) IS NULL THEN id < ?5
         ELSE (at < (SELECT at FROM c) OR (at = (SELECT at FROM c) AND id < ?5)) END)
  ORDER BY at DESC, id DESC LIMIT ?6`;
const FEED_HEAD = `WITH c AS (SELECT at FROM sdr_mh_events WHERE id = ?5)
  SELECT id, at, kind, severity, hp_delta, workspace, lane, domain, email, detail, shadow
  FROM sdr_mh_events`;
export const FEED_SQL = `${FEED_HEAD} WHERE at >= ?4 ${FEED_TAIL}`;
export const FEED_DOMAIN_SQL = `${FEED_HEAD} WHERE domain = ?2 AND at >= ?4 ${FEED_TAIL}`;

/** One statement. Newest first; next_before = last id when more remain. */
export async function readFeed(
  db: D1Database, q: FeedQuery, now: Date,
): Promise<{ events: FeedItem[]; next_before: number | null }> {
  const sql = q.domain ? FEED_DOMAIN_SQL : FEED_SQL;
  const res = await db.prepare(sql).bind(
    q.kind ?? null, q.domain ?? null, q.email ?? null, q.since ?? "", q.before ?? null, q.limit + 1,
  ).all<EventRow>();
  const rows = res.results ?? [];
  const page = rows.slice(0, q.limit);
  return {
    events: page.map((r) => feedItem(r, now)),
    next_before: rows.length > q.limit && page.length > 0 ? page[page.length - 1].id : null,
  };
}
