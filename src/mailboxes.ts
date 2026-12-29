// Mailbox Health admin read routes (spec 3/6, MH-11).
//
// WHY THIS FILE EXISTS: the Mailboxes screen is opened exactly when sending
// is in trouble - often while Instantly, Slack or DNS are the thing that is
// down. So every route here reads D1 ONLY: no fetch, no Instantly reader,
// no write of any kind (MH-IN-U-003 / UI-RT-002 scan this file and its
// mbx*.ts helpers). An upstream outage can never degrade these pages.
//
// Routes (router: session required; here: admin required, first line):
//   GET /api/mailboxes                  fleet + last sweep + first card page + feed head
//   GET /api/mailboxes/domains          next card page only ("Show 60 more")
//   GET /api/mailboxes/table            flat sortable / filterable / paged list
//   GET /api/mailboxes/domains/:domain  drill-down (404 not_found for bad/unknown)
//   GET /api/mailboxes/events           damage feed, cursor `before` = event id
//   GET /api/mailboxes/actions          Would have acted (D1 lane, D3 cursor)
// Rules:
// - member -> 403 admin_required; any D1 error -> 503 mailboxes_unavailable
//   (never a 500); every answer Cache-Control: no-store.
// - Bad query values fall back to defaults or are clamped, never a 400.
// - Every judgement (level, badges, stale, banners, labels, "N min ago",
//   component levels) is computed server-side (MH-UI-U-007, D2).
// - Modes: guards = readGuardMode (only the literal "active", G3); bench is
//   always "shadow" in v1 whatever MH_BENCH_MODE says (spec 5).
// Log tag: sdr_mailboxes (codes only, never row data).

import { ACTION_TYPES, openActions, readActionCounts, readActions, type ActionType } from "./mbxactions";
import { CARD_SORTS, readCards, type CardQuery, type CardSort } from "./mbxdomains";
import { readDrillDown } from "./mbxdrill";
import { MH_FEED_KINDS, readFeed } from "./mbxfeed";
import { readFleetCounts, readSweepStatus, staleMap } from "./mbxfleet";
import {
  decodeCursor, domainParam, encodeCursor, enumParam, idParam, laneParam, levelParam, limitParam, offsetParam,
  qParam, textParam, workspaceParam,
} from "./mbxparams";
import { readTable, TABLE_SORT_KEYS, type SortDir, type TableSort } from "./mbxtable";
import { readGuardMode } from "./mailboxguard";
import {
  MH_ACTIONS_DAYS, MH_ACTIONS_DEFAULT_DAYS, MH_CARDS_LIMIT, MH_CARDS_MAX, MH_EVENTS_LIMIT, MH_EVENTS_MAX,
  MH_FEED_HOURS, MH_TABLE_LIMIT, MH_TABLE_MAX, type Env, type SdrUser,
} from "./types";

const LOG = "sdr_mailboxes";
const DAY_MS = 86_400_000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const forbidden = () => json({ ok: false, error: "admin_required" }, 403);
const notFound = () => json({ ok: false, error: "not_found" }, 404);

/** Admin gate + the 503 boundary every route shares. */
async function guarded(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "mailboxes_unavailable" }, 503);
  }
}

const modes = (env: Env) => ({ guards: readGuardMode(env), bench: "shadow" as const });

/** sort/level/workspace/lane/q/limit/offset of the card list. */
export function parseCardQuery(url: URL): CardQuery {
  return {
    sort: enumParam<CardSort>(url, "sort", CARD_SORTS, "worst"),
    level: levelParam(url), workspace: workspaceParam(url), lane: laneParam(url), q: qParam(url),
    limit: limitParam(url, MH_CARDS_LIMIT, MH_CARDS_MAX), offset: offsetParam(url),
  };
}

/** GET /api/mailboxes: 8 statements whatever the fleet size (UI-RT-016). */
export async function handleMailboxes(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guarded(user, "summary", async () => {
    const db = env.DB;
    const q = parseCardQuery(url);
    const [[sweep, fleet], feed, counts] = await Promise.all([
      // S9: the fleet's stale count uses each workspace's own freshness.
      readSweepStatus(env, now).then(async (s) => [s, await readFleetCounts(env, now, s)] as const),
      readFeed(db, { since: new Date(now.getTime() - MH_FEED_HOURS * 3_600_000).toISOString(), limit: MH_EVENTS_LIMIT }, now),
      readActionCounts(db, new Date(now.getTime() - MH_ACTIONS_DEFAULT_DAYS * DAY_MS).toISOString(), null),
    ]);
    // No completed sweep yet: nothing is scored, show no cards (mockup C).
    const cards = sweep.ever_completed ? await readCards(db, q, staleMap(sweep), now) : { domains: [], total_domains: 0 };
    return json({
      ok: true,
      fleet: { ...fleet, last_sweep: sweep },
      modes: modes(env),
      filters: q,
      domains: cards.domains,
      total_domains: cards.total_domains,
      feed: feed.events,
      feed_next_before: feed.next_before,
      actions_open: openActions(counts),
    });
  });
}

/** GET /api/mailboxes/domains: the next card page, no fleet, no feed. */
export async function handleMailboxDomains(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guarded(user, "domains", async () => {
    const sweep = await readSweepStatus(env, now);
    const cards = sweep.ever_completed
      ? await readCards(env.DB, parseCardQuery(url), staleMap(sweep), now)
      : { domains: [], total_domains: 0 };
    return json({ ok: true, domains: cards.domains, total_domains: cards.total_domains });
  });
}

/** GET /api/mailboxes/table */
export async function handleMailboxTable(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guarded(user, "table", async () => {
    const q = {
      sort: enumParam<TableSort>(url, "sort", TABLE_SORT_KEYS, "score"),
      dir: enumParam<SortDir>(url, "dir", ["asc", "desc"], "asc"),
      level: levelParam(url), workspace: workspaceParam(url), lane: laneParam(url), q: qParam(url),
      limit: limitParam(url, MH_TABLE_LIMIT, MH_TABLE_MAX), offset: offsetParam(url),
    };
    const sweep = await readSweepStatus(env, now);
    const t = await readTable(env.DB, q, staleMap(sweep), now);
    return json({ ok: true, filters: q, total: t.total, rows: t.rows });
  });
}

/** GET /api/mailboxes/domains/:domain (segment as matched by the router). */
export async function handleMailboxDomain(env: Env, user: SdrUser, segment: string, now = new Date()): Promise<Response> {
  return guarded(user, "drilldown", async () => {
    const domain = domainParam(segment);
    if (!domain) return notFound();
    const sweep = await readSweepStatus(env, now);
    const body = await readDrillDown(env.DB, domain, staleMap(sweep), now);
    return body ? json({ ok: true, today: now.toISOString().slice(0, 10), ...body }) : notFound();
  });
}

/** GET /api/mailboxes/events?kind&domain&email&before&limit */
export async function handleMailboxEvents(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guarded(user, "events", async () => {
    const kind = (url.searchParams.get("kind") ?? "").trim().toLowerCase();
    const feed = await readFeed(env.DB, {
      kind: MH_FEED_KINDS.includes(kind) ? kind : null,
      domain: textParam(url, "domain", 253), email: textParam(url, "email", 200),
      before: idParam(url, "before"), limit: limitParam(url, MH_EVENTS_LIMIT, MH_EVENTS_MAX),
    }, now);
    return json({ ok: true, events: feed.events, next_before: feed.next_before });
  });
}

/** GET /api/mailboxes/actions?type&days&lane&limit&before */
export async function handleMailboxActions(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guarded(user, "actions", async () => {
    const type = enumParam<ActionType>(url, "type", ACTION_TYPES, "all");
    const rawDays = Number((url.searchParams.get("days") ?? "").trim());
    const days = (MH_ACTIONS_DAYS as readonly number[]).includes(rawDays) ? rawDays : MH_ACTIONS_DEFAULT_DAYS;
    const lane = laneParam(url);
    const limit = limitParam(url, MH_EVENTS_LIMIT, MH_EVENTS_MAX);
    const since = new Date(now.getTime() - days * DAY_MS).toISOString();
    const [counts, page] = await Promise.all([
      readActionCounts(env.DB, since, lane),
      readActions(env.DB, { type, since, lane, cursor: decodeCursor(url.searchParams.get("before")), limit, now }),
    ]);
    return json({
      ok: true, modes: modes(env), filters: { type, days, lane, limit }, counts,
      rows: page.rows, next_before: page.next ? encodeCursor(page.next) : null,
    });
  });
}
