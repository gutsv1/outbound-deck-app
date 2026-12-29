// Mailbox Health drill-down read: GET /api/mailboxes/domains/:domain
// (spec 6, mockup D, D2/D4, GAP-D5/D9/D13).
//
// WHY THIS FILE EXISTS: the drill-down is where an admin decides a domain
// is really broken, so every number on it must be the stored scoring
// result, not a re-derivation: components and their levels come from what
// scoring wrote (D2), badges from the live bench states, history straight
// from sdr_mh_history (<= 30 UTC days ending today, ascending, missing days
// absent, an unrated day = score null).
// - Exact domain match on the indexed column (never a substring).
// - Mailboxes: live only (removed_at IS NULL), worst first, Unrated last,
//   ties by email; capped at MH_DRILL_MAX_MAILBOXES with the true total.
// - events: this domain, last MH_FEED_HOURS, newest first, <= 50 (GAP-D13).
// - Texts the browser may not derive (MH-UI-U-007): dns
//   checked_text (utcText) and an unrated mailbox's rate_note ("needs 20 to
//   rate" -- the rating floor stays server-side).
// Returns null when the domain is unknown or has no live mailbox (404).
// 4 statements (+ the caller's 2 for sweep status). D1 only.

import { badgesFor, type MhLevel } from "./mailboxhealth";
import { dblView, windowStart } from "./mbxdomains";
import { readFeed, utcText, type FeedItem } from "./mbxfeed";
import { isStale, staleAfterMin, type StaleMap } from "./mbxfleet";
import { bounceRate, componentsOf, rowStale, statusWord, warmupWord } from "./mbxrows";
import { MH_DRILL_MAX_MAILBOXES, MH_EVENTS_LIMIT, MH_FEED_HOURS, MH_HISTORY_DAYS, MH_MIN_SENDS, MH_WORKSPACES_SQL } from "./types";

const DOMAIN_SQL = `SELECT d.domain, d.workspace, d.lane, d.score, d.level, d.spf, d.dkim, d.dmarc, d.dns_detail,
  d.dns_checked_at, d.components_json, d.component_levels_json, b.state AS dbl_state, b.codes AS dbl_codes,
  b.listed_since AS dbl_listed_since, b.checked_at AS dbl_checked_at, b.error AS dbl_error, b.error_at AS dbl_error_at
  FROM sdr_mh_domains d LEFT JOIN sdr_mh_dbl b ON b.domain = d.domain
  WHERE d.domain = ?1 AND (d.workspace IS NULL OR d.workspace IN ${MH_WORKSPACES_SQL})`;

const MAILBOXES_SQL = `SELECT email, first_name, last_name, workspace, lane, score, level, components_json,
  component_levels_json, sent_7d, bounced_7d, spam_14d, threads_gone_7d, status, warmup_status, warmup_score,
  bench, bench_since, last_seen_at, updated_at,
  COUNT(*) OVER () AS total, SUM(level <> 'unrated') OVER () AS rated,
  SUM(bench = 'would_bench') OVER () AS would_bench, SUM(bench = 'paused') OVER () AS paused
  FROM sdr_mh_mailboxes WHERE domain = ?1 AND removed_at IS NULL AND workspace IN ${MH_WORKSPACES_SQL}
  ORDER BY (score IS NULL), score ASC, email ASC LIMIT ?2`;

const HISTORY_SQL = `SELECT scope, key, day, score, level FROM sdr_mh_history
  WHERE day >= ?1 AND ((scope = 'domain' AND key = ?2)
    OR (scope = 'mailbox' AND key IN (SELECT email FROM sdr_mh_mailboxes WHERE domain = ?2 AND removed_at IS NULL
      AND workspace IN ${MH_WORKSPACES_SQL})))
  ORDER BY day ASC`;

type Row = Record<string, unknown>;
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export interface HistoryPoint { day: string; score: number | null }

export async function readDrillDown(
  db: D1Database, domain: string, stale: StaleMap, now: Date,
): Promise<Record<string, unknown> | null> {
  const [d, mbs, hist, feed] = await Promise.all([
    db.prepare(DOMAIN_SQL).bind(domain).first<Row>(),
    db.prepare(MAILBOXES_SQL).bind(domain, MH_DRILL_MAX_MAILBOXES).all<Row>(),
    db.prepare(HISTORY_SQL).bind(windowStart(now, MH_HISTORY_DAYS), domain).all<Row>(),
    readFeed(db, {
      domain, since: new Date(now.getTime() - MH_FEED_HOURS * 3_600_000).toISOString(), limit: MH_EVENTS_LIMIT,
    }, now),
  ]);
  const rows = mbs.results ?? [];
  if (!d || rows.length === 0) return null;

  const history = new Map<string, HistoryPoint[]>();
  for (const h of hist.results ?? []) {
    const key = `${h.scope}:${h.key}`;
    const list = history.get(key) ?? [];
    list.push({ day: String(h.day), score: h.level === "unrated" ? null : n(h.score) });
    history.set(key, list);
  }
  const workspace = s(d.workspace);
  const domainStale = isStale(stale, workspace);
  const first = rows[0];
  const level = String(d.level) as MhLevel;
  const dmarc = String(d.dmarc) as "pass" | "fail" | "unknown";
  const wouldBench = Number(first.would_bench ?? 0);
  const paused = Number(first.paused ?? 0);
  const total = Number(first.total ?? rows.length);
  const dbl = dblView(d.dbl_state, d.dbl_codes);

  const mailboxes = rows.map((m) => ({
    email: String(m.email), first_name: s(m.first_name), last_name: s(m.last_name),
    workspace: s(m.workspace), lane: s(m.lane), score: n(m.score), level: String(m.level),
    ...componentsOf(s(m.components_json), s(m.component_levels_json)),
    sent_7d: n(m.sent_7d), bounced_7d: n(m.bounced_7d), bounce_rate: bounceRate(n(m.sent_7d), n(m.bounced_7d)),
    spam_14d: Number(m.spam_14d ?? 0), threads_gone_7d: Number(m.threads_gone_7d ?? 0),
    status: statusWord(n(m.status)), status_code: n(m.status),
    warmup_status: warmupWord(n(m.warmup_status)), warmup_status_code: n(m.warmup_status),
    warmup_score: n(m.warmup_score), bench: String(m.bench), bench_since: s(m.bench_since),
    rate_note: String(m.level) === "unrated" && (n(m.sent_7d) ?? 0) < MH_MIN_SENDS ? `needs ${MH_MIN_SENDS} to rate` : null,
    last_seen_at: s(m.last_seen_at), updated_at: s(m.updated_at),
    stale: rowStale(s(m.last_seen_at), isStale(stale, s(m.workspace)), now, staleAfterMin(stale, s(m.workspace))),
    history_30d: history.get(`mailbox:${m.email}`) ?? [],
  }));

  return {
    domain: {
      domain, workspace, lane: s(d.lane), score: n(d.score), level,
      badges: badgesFor({ level, would_bench: wouldBench, paused, dmarc, dbl: dbl.state === "listed" }),
      bench_counts: { would_bench: wouldBench, paused },
      dns: { spf: s(d.spf), dkim: s(d.dkim), dmarc, checked_at: s(d.dns_checked_at),
        checked_text: utcText(s(d.dns_checked_at), now), detail: s(d.dns_detail) },
      // Spamhaus DBL: error = the last lookup was refused / failed (state kept).
      dbl: {
        ...dbl, listed_since: s(d.dbl_listed_since), listed_text: utcText(s(d.dbl_listed_since), now),
        checked_at: s(d.dbl_checked_at), checked_text: utcText(s(d.dbl_checked_at), now),
        error: s(d.dbl_error), error_at: s(d.dbl_error_at),
      },
      ...componentsOf(s(d.components_json), s(d.component_levels_json)),
      mailboxes: total, rated: Number(first.rated ?? 0), mailboxes_shown: mailboxes.length,
      capped: total > mailboxes.length, stale: domainStale,
      history_30d: history.get(`domain:${domain}`) ?? [],
    },
    mailboxes,
    events: feed.events satisfies FeedItem[],
  };
}
