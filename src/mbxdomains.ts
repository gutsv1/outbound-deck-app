// Mailbox Health read routes: domain cards and the domain drill-down
// (spec 6, mockups A/D, decisions U3, D2, D4, GAP-D9/D13).
//
// WHY THIS FILE EXISTS: one query shape serves the summary's first page AND
// "Show 60 more" (GET /api/mailboxes/domains), so the two can never order
// or count differently (UI-INT-003).
// - Order: worst = rated by score ascending, Unrated AFTER every rated
//   domain (U3), then domain A-Z; best = score descending, Unrated still
//   last; name = A-Z. The ORDER BY comes from CARD_ORDER by key only.
// - Counts, badges and bench numbers are read LIVE from the domain's
//   non-removed mailboxes (UI-RT-014), so a mailbox that left or went green
//   changes the card on the next read, not the next scoring.
// - Drill-down: exact domain match; mailboxes worst first, Unrated last,
//   ties by email, at most MH_DRILL_MAX_MAILBOXES; per-component values AND
//   levels (D2: the browser never applies thresholds); workspace, lane,
//   counts and stale flags (D4); <= 30 days of history ascending, a day with
//   no row is absent (no fabricated zeros); feed of the last 24 h.
// D1 only.

import { badgesFor, dblCodeText, type MhLevel } from "./mailboxhealth";
import { isStale, type StaleMap } from "./mbxfleet";
import { MH_TREND_DAYS, MH_WORKSPACES_SQL } from "./types";

export const CARD_SORTS = ["worst", "best", "name"] as const;
export type CardSort = (typeof CARD_SORTS)[number];

/** The ONLY ORDER BY text the card query can use. */
const CARD_ORDER: Readonly<Record<CardSort, string>> = {
  worst: "(d.score IS NULL), d.score ASC, d.domain ASC",
  best: "(d.score IS NULL), d.score DESC, d.domain ASC",
  name: "d.domain ASC",
};

export interface CardQuery {
  sort: CardSort; level: string | null; workspace: string | null; lane: string | null;
  q: string | null; limit: number; offset: number;
}

const CARD_WHERE = `EXISTS (SELECT 1 FROM sdr_mh_mailboxes m WHERE m.domain = d.domain AND m.removed_at IS NULL
    AND m.workspace IN ${MH_WORKSPACES_SQL}) AND (d.workspace IS NULL OR d.workspace IN ${MH_WORKSPACES_SQL})
  AND (?1 IS NULL OR d.level = ?1) AND (?2 IS NULL OR d.workspace = ?2)
  AND (?3 IS NULL OR d.lane = ?3) AND (?4 IS NULL OR instr(d.domain, ?4) > 0)`;

/** [mailboxes, rated, would_bench, paused] over live mailboxes. */
const LIVE_AGG = `(SELECT json_array(COUNT(*), COALESCE(SUM(m.level <> 'unrated'), 0),
    COALESCE(SUM(m.bench = 'would_bench'), 0), COALESCE(SUM(m.bench = 'paused'), 0))
  FROM sdr_mh_mailboxes m WHERE m.domain = d.domain AND m.removed_at IS NULL AND m.workspace IN ${MH_WORKSPACES_SQL})`;

const cardSql = (sort: CardSort) => `SELECT d.domain, d.workspace, d.lane, d.score, d.level,
  d.spf, d.dkim, d.dmarc, ${LIVE_AGG} AS agg, b.state AS dbl_state, b.codes AS dbl_codes
  FROM sdr_mh_domains d LEFT JOIN sdr_mh_dbl b ON b.domain = d.domain WHERE ${CARD_WHERE}
  ORDER BY ${CARD_ORDER[sort] ?? CARD_ORDER.worst} LIMIT ?5 OFFSET ?6`;

const COUNT_SQL = `SELECT COUNT(*) AS n FROM sdr_mh_domains d WHERE ${CARD_WHERE}`;

const TREND_SQL = `SELECT key, day, score FROM sdr_mh_history
  WHERE scope = 'domain' AND day >= ?1 AND key IN (SELECT value FROM json_each(?2))
  ORDER BY key, day`;

const DAY_MS = 86_400_000;
/** First UTC day of an n-day window ending today. */
export const windowStart = (now: Date, days: number) => new Date(now.getTime() - (days - 1) * DAY_MS).toISOString().slice(0, 10);

export interface DomainCard {
  domain: string; workspace: string | null; lane: string; score: number | null; level: MhLevel;
  mailboxes: number; rated: number; badges: string[]; bench_counts: { would_bench: number; paused: number };
  dns: { spf: string; dkim: string; dmarc: string }; stale: boolean; trend_7d: (number | null)[];
  dbl: DblView;
}

/** The Spamhaus DBL state as every MH route shows it (2026-11-02). */
export interface DblView { state: "listed" | "clean" | "unknown"; codes: string[]; code_text: string | null }

export function dblView(state: unknown, codesRaw: unknown): DblView {
  const st = state === "listed" || state === "clean" ? state : "unknown";
  let codes: string[] = [];
  try {
    const a: unknown = JSON.parse(typeof codesRaw === "string" ? codesRaw : "[]");
    if (Array.isArray(a)) codes = a.filter((x): x is string => typeof x === "string");
  } catch { /* none */ }
  if (st !== "listed") codes = [];
  return { state: st, codes, code_text: codes.length ? dblCodeText(codes) : null };
}

interface CardDb {
  domain: string; workspace: string | null; lane: string; score: number | null; level: MhLevel;
  spf: string; dkim: string; dmarc: string; agg: string; dbl_state: string | null; dbl_codes: string | null;
}

function aggOf(raw: string): [number, number, number, number] {
  try {
    const a = JSON.parse(raw) as unknown[];
    return [0, 1, 2, 3].map((i) => Number(a[i] ?? 0)) as [number, number, number, number];
  } catch {
    return [0, 0, 0, 0];
  }
}

/** Page + filtered total + 7-day trends: 3 statements. */
export async function readCards(
  db: D1Database, q: CardQuery, stale: StaleMap, now: Date,
): Promise<{ domains: DomainCard[]; total_domains: number }> {
  const binds = [q.level, q.workspace, q.lane, q.q];
  const [page, count] = await Promise.all([
    db.prepare(cardSql(q.sort)).bind(...binds, q.limit, q.offset).all<CardDb>(),
    db.prepare(COUNT_SQL).bind(...binds).first<{ n: number }>(),
  ]);
  const rows = page.results ?? [];
  const trend = new Map<string, (number | null)[]>();
  if (rows.length > 0) {
    const t = await db.prepare(TREND_SQL).bind(windowStart(now, MH_TREND_DAYS), JSON.stringify(rows.map((r) => r.domain)))
      .all<{ key: string; day: string; score: number | null }>();
    for (const h of t.results ?? []) {
      const list = trend.get(h.key) ?? [];
      list.push(h.score === null ? null : Number(h.score));
      trend.set(h.key, list);
    }
  }
  const domains = rows.map((r): DomainCard => {
    const [n, rated, wouldBench, paused] = aggOf(r.agg);
    const dbl = dblView(r.dbl_state, r.dbl_codes);
    return {
      domain: r.domain, workspace: r.workspace, lane: r.lane,
      score: r.score === null ? null : Number(r.score), level: r.level, mailboxes: n, rated,
      badges: badgesFor({ level: r.level, would_bench: wouldBench, paused, dmarc: r.dmarc as "pass" | "fail" | "unknown", dbl: dbl.state === "listed" }),
      bench_counts: { would_bench: wouldBench, paused },
      dns: { spf: r.spf, dkim: r.dkim, dmarc: r.dmarc },
      stale: isStale(stale, r.workspace), trend_7d: trend.get(r.domain) ?? [], dbl,
    };
  });
  return { domains, total_domains: Number(count?.n ?? 0) };
}
