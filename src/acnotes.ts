// The Adam Stone note index (task 5): the incremental cursor
// over GET /notes that feeds both the intent audit and the reply SLA page.
//
// ── WHY THIS IS ITS OWN MODULE ───────────────────────────────────────────────
//
// Both features need every note the AI SDR wrote, classified once, and
// neither may call Pipedrive on a page load. So one cursor-driven indexer
// pulls the notes into sdr_ac_notes (PK = note id, THE dedupe key) and the
// audit (src/audit.ts) and the SLA read work from D1 only. Keeping the
// paging here, away from the audit's own state machine, also puts the
// manual backfill (task 8) on the same code path with a different cursor.
//
// ── FIVE RULES ────────────────────────────────────────────────────────────────
//
//   1. ONE DAY PER REQUEST, ALWAYS. start_date = end_date = cursor.day and
//      user_id = SDR_OWNER_ID on every call (spec 6.1): the cursor is an
//      offset INSIDE a day, so a tick can never sweep the whole account.
//   2. OVERLAP, THEN DEDUPE. Every run re-reads one page behind the offset
//      (ACNOTES_OVERLAP_PAGES): a note deleted between pages shifts the
//      offsets by one, and the re-read picks up what moved into the gap.
//      INSERT OR IGNORE makes the re-read free. A run allowed only one
//      request (amber) widens it to overlap + next page, or it would never
//      move (CR-4).
//   3. ADVANCE ONLY PAST APPLIED PAGES. The cursor moves after each page's
//      batch lands, so a 429 on page 3 leaves it at the end of page 2 with
//      last_error set and nothing lost (spec 8.3). last_error is the
//      client's `detail`, never a URL: Pipedrive URLs carry the token.
//   4. THE LIVE CURSOR IS NOT THE BACKFILL. `ac_notes` is seeded at TODAY on
//      its first run (clarifications decision 4: no automatic 14-day
//      backfill). `ac_backfill` is created and advanced only by the admin
//      route; nothing on the cron path names it.
//   5. THE PIPELINE DECIDES THE LANE (clarifications decision 1). A note
//      carries no pipeline id, so a deal is attributed from what is known
//      when its note lands -- pipeline (rollup cache or sdr_deals.pd_*),
//      else the bot's own sdr_deals.lane, else the campaign prefix of an
//      inbound note, else the literal 'unmapped' -- and ONE GET /deals/{id}
//      per inbound deal (lookupDealPipelines, capped per run, three
//      attempts) later re-attributes its rollup, notes and audit rows. A
//      known pipeline no lane claims (73, BigShelf) is 'unmapped' and FINAL:
//      the rollup upsert only lets a stronger source replace a weaker one.
//
// GAP-6: whether /notes filters start_date in UTC or company time is
// unverified. The first page of each day logs `sdr_ac_notes_probe` with the
// first and last add_time it saw; if those straddle a company-time midnight,
// widen end_date to day+1 in the listNotes() call below (one line).
//
// Log tags: sdr_ac_notes, sdr_ac_notes_probe.

import type { CursorStatus, Env, LaneSource, SdrAcNoteCursor, SdrLane } from "./types";
import {
  ACNOTES_DAY_ROLLOVER_HOURS,
  ACNOTES_DEAL_LOOKUP_ATTEMPTS,
  ACNOTES_OVERLAP_PAGES,
  ACNOTES_PAGE_SIZE,
  ACNOTES_RETENTION_DAYS,
  INTENT_GRACE_MINUTES,
  ROLLUP_RETENTION_DAYS,
  SDR_OWNER_ID,
  UNMAPPED_LANE,
} from "./types";
import { dealMissing, getDealLite, listNotes, type DealLite, type PipedriveNote, type PipedriveResult } from "./pipedrive";
import {
  campaignOf,
  classifyIntent,
  headOf,
  laneForCampaign,
  noteTags,
  stripHtml,
  type CampaignRule,
} from "./intent";
// Pure, imports nothing acnotes needs back: no cycle.
import { laneForPipeline } from "./reconcile";

const TAG = "sdr_ac_notes";

/** The cron-driven cursor row. */
export const LIVE_CURSOR = "ac_notes";
/** The admin-route cursor row (task 8). Named here so the two can never be
 *  spelt differently; the cron path never passes it. */
export const BACKFILL_CURSOR = "ac_backfill";
/** Note rows pruned per run (spec 5.3). */
export const ACNOTES_PRUNE_LIMIT = 500;

// ── Days ─────────────────────────────────────────────────────────────────────

/** `YYYY-MM-DD` in UTC. The cursor's `day` is always this shape. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return utcDay(d);
}

/** True once `now` is ACNOTES_DAY_ROLLOVER_HOURS past the end of `day`:
 *  the rollover waits for late-arriving notes before leaving a day. */
export function dayIsSettled(day: string, now: Date): boolean {
  const end = Date.parse(`${nextDay(day)}T00:00:00Z`);
  return now.getTime() >= end + ACNOTES_DAY_ROLLOVER_HOURS * 3_600_000;
}

// ── The cursor row ───────────────────────────────────────────────────────────

const CURSOR_COLUMNS =
  "name, day, offset, status, seed_day, end_day, started_by, started_at, pages_total, " +
  "last_note_id, last_add_time, last_run_at, pages_last_run, last_error";

export async function readCursor(env: Env, name: string): Promise<SdrAcNoteCursor | null> {
  return env.DB.prepare(`SELECT ${CURSOR_COLUMNS} FROM sdr_ac_note_cursor WHERE name = ?`)
    .bind(name)
    .first<SdrAcNoteCursor>();
}

/** Creates the row at `day`, offset 0, `paging`. ON CONFLICT DO NOTHING: two
 *  overlapping first runs cannot reseed each other, and the row read back
 *  is the one that won. `endDay` (exclusive) and `by` are the backfill's. */
export async function seedCursor(
  env: Env,
  name: string,
  day: string,
  endDay: string | null,
  by: string | null,
  now: Date,
): Promise<SdrAcNoteCursor> {
  await env.DB.prepare(
    "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, end_day, started_by, started_at) " +
      "VALUES (?, ?, 0, 'paging', ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING",
  )
    .bind(name, day, day, endDay, by, now.toISOString())
    .run();
  const row = await readCursor(env, name);
  if (row === null) throw new Error(`cursor_seed_failed: ${name}`);
  return row;
}

export interface CursorAdvance {
  day: string;
  offset: number;
  status: CursorStatus;
  /** Newest note of the page; null keeps the stored value. */
  last_note_id: number | null;
  last_add_time: string | null;
  pages_last_run: number;
  /** Added to pages_total: 1 for an applied page, 0 when only recording an error. */
  pages_delta: number;
  last_error: string | null;
}

/** One UPDATE per applied page (rule 3). Clears `last_error` on a good page
 *  and sets it on a bad one, so the row always says how the LAST attempt
 *  went. The `offset` column name is a SQLite keyword that works unquoted
 *  (verified in the harness, task 1 handoff). */
export async function advanceCursor(env: Env, name: string, a: CursorAdvance, now: Date): Promise<void> {
  await env.DB.prepare(
    "UPDATE sdr_ac_note_cursor SET day = ?, offset = ?, status = ?, " +
      "last_note_id = COALESCE(?, last_note_id), last_add_time = COALESCE(?, last_add_time), " +
      "last_run_at = ?, pages_last_run = ?, pages_total = pages_total + ?, last_error = ? " +
      "WHERE name = ?",
  )
    .bind(
      a.day, a.offset, a.status, a.last_note_id, a.last_add_time,
      now.toISOString(), a.pages_last_run, a.pages_delta, a.last_error, name,
    )
    .run();
}

/** F97: when the LIVE index started failing, so /audit can say "Pipedrive
 *  failing since 10:20Z" instead of a "Last run 0 min ago" that resets on
 *  every failed tick. One sdr_settings row (no migration), written only on a
 *  transition: the first failure stamps it (overwriting a stale row), later
 *  failures keep it, the first good run deletes it. Never throws. */
export const INDEX_FAILING_SINCE_KEY = "intent_audit.index_failing_since";

async function recordFailingSince(env: Env, prev: string | null, next: string | null, now: Date): Promise<void> {
  try {
    if (next !== null) {
      await env.DB.prepare(
        "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?1, ?2, NULL, ?2) ON CONFLICT(key) DO " +
          (prev === null ? "UPDATE SET value = excluded.value, updated_at = excluded.updated_at" : "NOTHING"),
      ).bind(INDEX_FAILING_SINCE_KEY, now.toISOString()).run();
    } else if (prev !== null) {
      await env.DB.prepare("DELETE FROM sdr_settings WHERE key = ?").bind(INDEX_FAILING_SINCE_KEY).run();
    }
  } catch (err) {
    console.warn(`${TAG}_failing_since ${String(err).slice(0, 200)}`);
  }
}

// ── Lane attribution (rule 5) ─────────────────────────────────────────────────

/** The two small tables every decision reads, loaded once per run. */
export interface LaneContext {
  lanes: Pick<SdrLane, "key" | "pipeline_id">[];
  rules: CampaignRule[];
}

export async function loadLaneContext(env: Env): Promise<LaneContext> {
  const [lanes, rules] = await env.DB.batch([
    env.DB.prepare("SELECT key, pipeline_id FROM sdr_lanes WHERE active = 1"),
    env.DB.prepare("SELECT prefix, lane FROM sdr_lane_campaign_rules"),
  ]);
  return {
    lanes: (lanes.results ?? []) as Pick<SdrLane, "key" | "pipeline_id">[],
    rules: (rules.results ?? []) as CampaignRule[],
  };
}

export interface LaneDecision {
  lane: string;
  source: LaneSource;
}

/** What is known about a deal when one of its notes is indexed. */
export interface DealFacts {
  /** The rollup's cached lookup, else the reconcile's sdr_deals.pd_pipeline_id. */
  pipeline_id: number | null;
  /** sdr_deals.lane: the agent's own report. */
  bot_lane: string | null;
}

/** First rule that answers wins. A KNOWN pipeline answers alone: when no
 *  lane claims it (73, BigShelf) the deal is 'unmapped' however the campaign
 *  reads. The bot's report comes next, then the campaign prefix (inbound
 *  notes only -- `campaign` is null on every other note), else 'unmapped'. */
export function laneForNote(ctx: LaneContext, facts: DealFacts, campaign: string | null): LaneDecision {
  if (facts.pipeline_id !== null) {
    const lane = laneForPipeline(ctx.lanes, facts.pipeline_id);
    return lane === null ? { lane: UNMAPPED_LANE, source: "unmapped" } : { lane, source: "pipeline" };
  }
  if (facts.bot_lane) return { lane: facts.bot_lane, source: "bot" };
  const byCampaign = laneForCampaign(ctx.rules, campaign);
  if (byCampaign !== null) return { lane: byCampaign, source: "campaign" };
  return { lane: UNMAPPED_LANE, source: "unmapped" };
}

/** How firmly a lane is held: the rollup upsert lets a decision replace the
 *  stored one only when it outranks it, so a campaign guess never overwrites
 *  the bot's report and nothing overwrites a pipeline answer. */
const LANE_RANK: Record<LaneSource, number> = { pipeline: 3, bot: 2, campaign: 1, unmapped: 0 };

/** The stored row's rank, in SQL. A row whose pipeline is KNOWN ranks as a
 *  pipeline answer even when that answer was 'unmapped' (73 is final). */
const STORED_RANK_SQL =
  "CASE WHEN pd_pipeline_id IS NOT NULL OR lane_source = 'pipeline' THEN 3 " +
  "WHEN lane_source = 'bot' THEN 2 WHEN lane_source = 'campaign' THEN 1 ELSE 0 END";

function rankOf(facts: DealFacts, decision: LaneDecision): number {
  return facts.pipeline_id !== null ? LANE_RANK.pipeline : LANE_RANK[decision.source];
}

/** A deal's facts plus the lane the page holds for it so far. */
interface HeldLane extends DealFacts {
  lane: string;
  source: LaneSource;
  /** -1 when no rollup row exists yet: anything beats nothing. */
  rank: number;
}

/** D1 binds at most 100 parameters per statement. */
const IN_CHUNK = 50;

/** What the rollup cache and sdr_deals already say about the page's deals,
 *  so a reply note on a deal the campaign attributed last week inherits that
 *  lane and a deal whose pipeline the reconcile has seen is never guessed. */
async function readHeldLanes(env: Env, dealIds: number[]): Promise<Map<number, HeldLane>> {
  const held = new Map<number, HeldLane>();
  for (let i = 0; i < dealIds.length; i += IN_CHUNK) {
    const chunk = dealIds.slice(i, i + IN_CHUNK);
    const marks = chunk.map(() => "?").join(", ");
    const [rollups, deals] = await env.DB.batch([
      env.DB.prepare(
        `SELECT deal_id, lane, lane_source, pd_pipeline_id FROM sdr_ac_deal_rollup WHERE deal_id IN (${marks})`,
      ).bind(...chunk),
      env.DB.prepare(`SELECT deal_id, lane, pd_pipeline_id FROM sdr_deals WHERE deal_id IN (${marks})`).bind(...chunk),
    ]);
    for (const r of (rollups.results ?? []) as { deal_id: number; lane: string; lane_source: LaneSource | null; pd_pipeline_id: number | null }[]) {
      const source = r.lane_source ?? "unmapped";
      held.set(r.deal_id, {
        pipeline_id: r.pd_pipeline_id, bot_lane: null, lane: r.lane, source,
        rank: r.pd_pipeline_id !== null ? LANE_RANK.pipeline : LANE_RANK[source],
      });
    }
    for (const d of (deals.results ?? []) as { deal_id: number; lane: string; pd_pipeline_id: number | null }[]) {
      const h = held.get(d.deal_id) ?? { pipeline_id: null, bot_lane: null, lane: UNMAPPED_LANE, source: "unmapped" as LaneSource, rank: -1 };
      h.bot_lane = d.lane;
      h.pipeline_id ??= d.pd_pipeline_id;
      held.set(d.deal_id, h);
    }
  }
  return held;
}

// ── Applying a page ──────────────────────────────────────────────────────────

export interface IndexedPage {
  /** Notes new to sdr_ac_notes on this page. */
  applied: number;
  /** Of those, inbound ones. */
  inbound: number;
  /** Of those, inbound with an intent other than OTHER: one audit row each
   *  unless the (deal, intent) pair already had one. */
  flagged: number;
  /** Rows without an add_time: never stored (they cannot be ordered). */
  stampless: number;
  /** The page's newest note, for the cursor's display columns. */
  last: { note_id: number; add_time: string } | null;
}

/** The SLA stamps (spec 5.4), DERIVED rather than accumulated (CR-5): the
 *  earliest inbound, the earliest reply strictly after it, the earliest
 *  cap, the earliest inbound strictly after the cap and the earliest reply
 *  strictly after THAT. The candidates are the deal's notes in sdr_ac_notes
 *  PLUS the row's own stored stamps (each one is a real note of that kind,
 *  and it is the only memory of notes already pruned at 45 days while the
 *  rollup lives 90). A minimum over a set does not care in which order the
 *  set was filled, so the backfill indexing 10-05 after the live cursor
 *  indexed 10-06 lands on the same row as the other way round; and a row
 *  an older build left too late is pulled back by the next recompute.
 *  `deal` is the SQL that names the deal: `?1` in the indexer's upsert,
 *  the outer row in REPAIR_ROLLUPS_SQL. Ties prefer the note row (o = 0). */
function stampsCte(deal: string): string {
  // The stored stamps unpivoted through json_each, not five more UNION arms:
  // D1 caps the terms of a compound SELECT well below SQLite's default.
  const own = (col: string, head: string, i: number, p: number, c: number) =>
    `json_object('t', x.${col}, 'h', ${head}, 'i', ${i}, 'p', ${p}, 'c', ${c})`;
  const j = (k: string) => `json_extract(j.value, '$.${k}')`;
  return (
    "WITH s AS (SELECT add_time AS t, head AS h, inbound AS i, reply AS p, cap AS c, 0 AS o " +
    `FROM sdr_ac_notes WHERE deal_id = ${deal} ` +
    `UNION ALL SELECT ${j("t")}, ${j("h")}, ${j("i")}, ${j("p")}, ${j("c")}, 1 ` +
    "FROM sdr_ac_deal_rollup x, json_each(json_array(" +
    [
      own("first_inbound_at", "x.first_inbound_head", 1, 0, 0),
      own("first_reply_at", "x.first_reply_head", 0, 1, 0),
      own("cap_at", "x.cap_head", 0, 0, 1),
      own("inbound_after_cap_at", "NULL", 1, 0, 0),
      own("reply_after_cap_at", "x.reply_after_cap_head", 0, 1, 0),
    ].join(", ") +
    `)) j WHERE x.deal_id = ${deal} AND ${j("t")} IS NOT NULL` +
    "), fi AS (SELECT t, h FROM s WHERE i = 1 ORDER BY t, o LIMIT 1), " +
    "cp AS (SELECT t, h FROM s WHERE c = 1 ORDER BY t, o LIMIT 1), " +
    "fr AS (SELECT t, h FROM s WHERE p = 1 AND t > (SELECT t FROM fi) ORDER BY t, o LIMIT 1), " +
    "ia AS (SELECT t FROM s WHERE i = 1 AND t > (SELECT t FROM cp) ORDER BY t, o LIMIT 1), " +
    "ra AS (SELECT t, h FROM s WHERE p = 1 AND t > (SELECT t FROM ia) ORDER BY t, o LIMIT 1) "
  );
}

/** The nine stamp columns, and the CTE's answer for each, in that order. */
const STAMP_COLUMNS =
  "first_inbound_at, first_inbound_head, first_reply_at, first_reply_head, cap_at, cap_head, " +
  "inbound_after_cap_at, reply_after_cap_at, reply_after_cap_head";
const STAMP_VALUES =
  "(SELECT t FROM fi), (SELECT h FROM fi), (SELECT t FROM fr), (SELECT h FROM fr), " +
  "(SELECT t FROM cp), (SELECT h FROM cp), (SELECT t FROM ia), (SELECT t FROM ra), (SELECT h FROM ra)";

// ── The page's writes, a constant number of statements (CR-8) ────────────
// Cloudflare caps D1 at 1,000 queries per Worker invocation (Workers Paid;
// each statement of a batch counts), and one statement per note, per flag
// and per deal put a busy 5-page tick near 1,000 and a backfill call well
// over it. So each kind of write below is ONE statement for the whole
// page, its rows passed as a JSON array (?1) and unpacked by json_each, in
// the page's add_time order. A page costs the same ~10 statements however
// many notes, flags and deals it carries (d1budget.cr8.test.ts pins it).
// D1 binds at most 100 parameters, so JSON is also what makes one
// statement per page possible at all.

/** `json_extract(value, '$.k')` for the json_each row. */
const jv = (k: string) => `json_extract(value, '$.${k}')`;

/** This deal's field `k` from the page's JSON (?1), inside DO UPDATE. */
const mine = (k: string) =>
  `(SELECT json_extract(p.value, '$.${k}') FROM json_each(?1) AS p WHERE json_extract(p.value, '$.d') = excluded.deal_id)`;

/** The rollup rows the page touches, one per deal: created if missing; an
 *  existing row is touched only when the page brings it something -- a
 *  lane that outranks the stored one (the decision's rank rides in the
 *  JSON), a first campaign, or a note not indexed yet (`ns`, the deal's note
 *  ids: this runs BEFORE the note INSERTs) -- so an overlap re-read leaves
 *  the row byte-identical, updated_at included. The stamps are
 *  ROLLUP_STAMPS_SQL's, last in the batch. ?1 JSON [{d, l, s, c, r, ns}] ?2 now */
const ROLLUP_LANES_SQL =
  "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, lane_source, campaign, updated_at) " +
  `SELECT ${jv("d")}, ${jv("l")}, ${jv("s")}, ${jv("c")}, ?2 FROM json_each(?1) WHERE 1 ` +
  "ON CONFLICT(deal_id) DO UPDATE SET " +
  `lane = CASE WHEN ${mine("r")} > (${STORED_RANK_SQL}) THEN excluded.lane ELSE lane END, ` +
  `lane_source = CASE WHEN ${mine("r")} > (${STORED_RANK_SQL}) THEN excluded.lane_source ELSE lane_source END, ` +
  "campaign = COALESCE(campaign, excluded.campaign), updated_at = excluded.updated_at " +
  `WHERE ${mine("r")} > (${STORED_RANK_SQL}) OR (campaign IS NULL AND excluded.campaign IS NOT NULL) ` +
  `OR EXISTS (SELECT 1 FROM json_each(${mine("ns")}) AS q WHERE q.value NOT IN (SELECT note_id FROM sdr_ac_notes))`;

/** The stamps of every rollup row, re-derived (stampsCte): the repair, run
 *  over the whole table, and the indexer's, run over the page's deals AFTER
 *  their notes are in sdr_ac_notes. Idempotent, so no "applied once" gate:
 *  an overlap re-read recomputes the same answer. */
const STAMPS_UPDATE_SQL =
  `UPDATE sdr_ac_deal_rollup SET (${STAMP_COLUMNS}) = (` +
  stampsCte("sdr_ac_deal_rollup.deal_id") +
  `SELECT ${STAMP_VALUES})`;

/** ?1 JSON [deal ids] */
const ROLLUP_STAMPS_SQL = `${STAMPS_UPDATE_SQL} WHERE deal_id IN (SELECT value FROM json_each(?1))`;

/** The one-off repair for rollups an older build left order-dependent
 *  (CR-5): every row's stamps re-derived in one D1-only statement, no
 *  Pipedrive call. scripts/repair-sla-rollups.sql is this text (a test pins
 *  it); DEPLOY.md says when to run it. Idempotent: a correct row is
 *  rewritten with the values it already holds. */
export const REPAIR_ROLLUPS_SQL = STAMPS_UPDATE_SQL;

/** The audit rows for the page's flagged inbounds (spec 5.5), each gated on
 *  its note not being indexed yet (the note INSERTs come later in the
 *  batch); one row per (deal, intent). On conflict the row is RE-ARMED for
 *  a newer inbound only when its last outcome made no task (CR-3):
 *  would_create, skipped_closed, skipped_stale, failed. `created` /
 *  `exists` keep the slot (one task per deal and intent), and `pending` is
 *  already going to be checked. Rows apply in array (add_time) order, as
 *  the one-statement-per-note version did.
 *  ?1 JSON [{d, i, n, p, l, t, ca, v}] ?2 detected_at */
const AUDIT_SQL =
  "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, " +
  `detected_at, check_after, verbatim) SELECT ${jv("d")}, ${jv("i")}, ${jv("n")}, ${jv("p")}, ${jv("l")}, ` +
  `${jv("t")}, ?2, ${jv("ca")}, ${jv("v")} FROM json_each(?1) ` +
  `WHERE NOT EXISTS (SELECT 1 FROM sdr_ac_notes WHERE note_id = ${jv("n")}) ` +
  "ON CONFLICT(deal_id, intent) DO UPDATE SET note_id = excluded.note_id, " +
  "note_add_time = excluded.note_add_time, verbatim = excluded.verbatim, person_id = excluded.person_id, " +
  "lane = excluded.lane, detected_at = excluded.detected_at, check_after = excluded.check_after, " +
  "action = 'pending', attempts = 0, last_error = NULL, claimed_by = NULL " +
  "WHERE sdr_intent_audit.action IN ('would_create', 'skipped_closed', 'skipped_stale', 'failed') " +
  "AND excluded.note_add_time > sdr_intent_audit.note_add_time";

/** The notes themselves, INSERT OR IGNORE (PK = note id, the dedupe key).
 *  Run once per kind (plain, inbound, flagged inbound) so each statement's
 *  `changes` is that kind's count of NEW notes.
 *  ?1 JSON [{n, d, p, t, ib, rp, cp, i, l, c, h}] ?2 fetched_at */
const NOTE_SQL =
  "INSERT OR IGNORE INTO sdr_ac_notes (note_id, deal_id, person_id, add_time, inbound, reply, cap, " +
  `intent, lane, campaign, head, fetched_at) SELECT ${jv("n")}, ${jv("d")}, ${jv("p")}, ${jv("t")}, ` +
  `${jv("ib")}, ${jv("rp")}, ${jv("cp")}, ${jv("i")}, ${jv("l")}, ${jv("c")}, ${jv("h")}, ?2 FROM json_each(?1)`;

const noLane = (): HeldLane => ({ pipeline_id: null, bot_lane: null, lane: UNMAPPED_LANE, source: "unmapped", rank: -1 });

/** One DB.batch per page, in add_time order (the API's sort is unverified,
 *  plan 6 risk 1, so the page is sorted here). Per note, in this order: the
 *  audit row for a flagged inbound, then the note's own INSERT OR IGNORE --
 *  after, because the audit row is gated on the note not existing yet. Then
 *  ONE rollup upsert per deal on the page, which re-derives the stamps from
 *  the notes just written (CR-5). `applied` is the note INSERT's `changes`. Intent is
 *  computed for inbound notes only: the fixture freezes classifyIntent() on
 *  reply notes too, where it is meaningless (task 3 handoff). The lane is
 *  decided PER DEAL, from what is already known (readHeldLanes) improved by
 *  the page's own inbound notes, before any statement is built: every note
 *  of a deal on this page carries the same lane. (Across pages, an early
 *  reply keeps its lane until the deal's lookup lands.) */
export async function indexNotes(env: Env, notes: PipedriveNote[], now: Date, ctx?: LaneContext): Promise<IndexedPage> {
  const out: IndexedPage = { applied: 0, inbound: 0, flagged: 0, stampless: 0, last: null };
  const stamped = notes.filter((n): n is PipedriveNote & { add_time: string } => n.add_time !== null);
  out.stampless = notes.length - stamped.length;
  if (stamped.length === 0) return out;
  stamped.sort((a, b) => (a.add_time < b.add_time ? -1 : a.add_time > b.add_time ? 1 : a.id - b.id));
  const lanes = ctx ?? (await loadLaneContext(env));
  const held = await readHeldLanes(env, [...new Set(stamped.map((n) => n.deal_id))]);
  const fetched = now.toISOString();
  const prepared = stamped.map((n) => {
    const tags = noteTags(n.content);
    return {
      n,
      tags,
      classified: tags.inbound ? classifyIntent(n.content) : null,
      campaign: tags.inbound ? campaignOf(n.content) : null,
      head: headOf(stripHtml(n.content)),
    };
  });
  // Pass 1: the lane each deal holds by the end of the page, so every note
  // on it -- a reply indexed before its inbound included -- carries it.
  for (const p of prepared) {
    const h = held.get(p.n.deal_id) ?? noLane();
    const decision = laneForNote(lanes, h, p.campaign);
    const rank = rankOf(h, decision);
    if (rank > h.rank) Object.assign(h, { lane: decision.lane, source: decision.source, rank });
    held.set(p.n.deal_id, h);
  }
  // Pass 2: the rows, in add_time order, as JSON for the page's few
  // statements (CR-8). A deal's first campaign on the page is the one its
  // rollup may take (first wins).
  const audits: Record<string, unknown>[] = [];
  const kinds: Record<"plain" | "inbound" | "flagged", Record<string, unknown>[]> = { plain: [], inbound: [], flagged: [] };
  const deals = new Map<number, Record<string, unknown>>();
  for (const { n, tags, classified, campaign, head } of prepared) {
    const h = held.get(n.deal_id) ?? noLane();
    const seen = deals.get(n.deal_id);
    if (seen === undefined) deals.set(n.deal_id, { d: n.deal_id, l: h.lane, s: h.source, c: campaign, r: h.rank, ns: [n.id] });
    else {
      seen.c ??= campaign;
      (seen.ns as number[]).push(n.id);
    }
    const flagged = classified !== null && classified.intent !== "OTHER";
    if (flagged) {
      const checkAfter = new Date(Date.parse(n.add_time) + INTENT_GRACE_MINUTES * 60_000).toISOString();
      audits.push({
        d: n.deal_id, i: classified.intent, n: n.id, p: n.person_id, l: h.lane, t: n.add_time, ca: checkAfter, v: classified.verbatim,
      });
    }
    kinds[flagged ? "flagged" : tags.inbound ? "inbound" : "plain"].push({
      n: n.id, d: n.deal_id, p: n.person_id, t: n.add_time, ib: tags.inbound, rp: tags.reply, cp: tags.cap,
      i: classified?.intent ?? null, l: h.lane, c: campaign, h: head,
    });
    out.last = { note_id: n.id, add_time: n.add_time };
  }
  const page = (sql: string, rows: unknown[]) => env.DB.prepare(sql).bind(JSON.stringify(rows), fetched);
  // The audit rows and the rollup lanes BEFORE the notes (both ask whether
  // a note is new); the rollup stamps LAST, re-derived from the notes just written (CR-5). One
  // batch, so the page lands whole or not at all.
  const stmts: D1PreparedStatement[] = [];
  if (audits.length > 0) stmts.push(page(AUDIT_SQL, audits));
  stmts.push(page(ROLLUP_LANES_SQL, [...deals.values()]));
  const at: Partial<Record<keyof typeof kinds, number>> = {};
  for (const k of ["plain", "inbound", "flagged"] as const) {
    if (kinds[k].length === 0) continue;
    at[k] = stmts.length;
    stmts.push(page(NOTE_SQL, kinds[k]));
  }
  stmts.push(env.DB.prepare(ROLLUP_STAMPS_SQL).bind(JSON.stringify([...deals.keys()])));
  const results = await env.DB.batch(stmts);
  const landed = (k: keyof typeof kinds) => (at[k] === undefined ? 0 : results[at[k]!].meta.changes ?? 0);
  out.inbound = landed("inbound") + landed("flagged");
  out.flagged = landed("flagged");
  out.applied = landed("plain") + out.inbound;
  return out;
}


// ── The page loop (spec 7.2) ─────────────────────────────────────────────────

export interface FetchResult {
  /** The row after the run; null only when no cursor exists. */
  cursor: SdrAcNoteCursor | null;
  /** 'cursor_missing' | 'done', else null when pages were attempted. */
  skipped: string | null;
  pages: number;
  notes: number;
  inbound: number;
  /** New inbound notes that produced (or deduped onto) an audit row. */
  flagged: number;
  /** The `start` of the run's first request, for the log line. */
  from: number | null;
  last_error: string | null;
}

/** Pages `cursorName` by at most `maxPages` requests (the caller's quota
 *  decision) and applies each page as it lands. Only the live cursor is
 *  seeded here, at today (rule 4); any other missing cursor is the caller's
 *  to create, so the cron can never start a backfill by accident.
 *
 *  Per page: 100 rows (`more`) => offset = next_start, continue; a short
 *  page on a past day that is settled => day+1 / offset 0 and STOP (the new
 *  day is paged from the next run, which is what ACN-U-004 pins); a short
 *  page on a past day not yet settled => stay; a short page on today =>
 *  caught_up at offset = count. A backfill whose next day would reach its
 *  exclusive end_day is `done` on that day's short page, settled or not
 *  (F52: the backfill must always be able to finish). Never throws: a D1 failure is recorded on
 *  the cursor like a Pipedrive one. */
export async function fetchAcNotesPage(
  env: Env,
  cursorName: string,
  now: Date,
  maxPages: number,
): Promise<FetchResult> {
  const today = utcDay(now);
  let cursor = await readCursor(env, cursorName);
  if (cursor === null) {
    if (cursorName !== LIVE_CURSOR) {
      return { cursor: null, skipped: "cursor_missing", pages: 0, notes: 0, inbound: 0, flagged: 0, from: null, last_error: null };
    }
    cursor = await seedCursor(env, LIVE_CURSOR, today, null, null, now);
  }
  const result: FetchResult = { cursor, skipped: null, pages: 0, notes: 0, inbound: 0, flagged: 0, from: null, last_error: null };
  const prevError = cursor.last_error ?? null;
  if (cursor.status === "done") {
    result.skipped = "done";
    return result;
  }

  let { day, offset } = cursor;
  // Widened: the early return above narrowed it away from `done`.
  let status: CursorStatus = cursor.status;
  // Rule 2: the first request of a run starts one page behind the offset.
  let start = Math.max(0, offset - ACNOTES_OVERLAP_PAGES * ACNOTES_PAGE_SIZE);
  result.from = start;
  const advance = (patch: Partial<CursorAdvance>) =>
    advanceCursor(env, cursorName, {
      day, offset, status, last_note_id: null, last_add_time: null,
      pages_last_run: result.pages, pages_delta: 0, last_error: null, ...patch,
    }, now);

  try {
    // Lanes and campaign rules: two tiny tables, read once per run.
    const laneCtx = await loadLaneContext(env);
    while (result.pages < maxPages) {
      // Nothing applied for this day yet: the page below is the day's first.
      const firstOfDay = offset === 0 && start === 0;
      // CR-4: a run allowed no more requests than the overlap (amber: one)
      // would spend them all re-reading what it already applied and never
      // move. Its first request is widened instead to cover the overlap AND
      // the next page: same request count, the overlap guard kept.
      const widen = result.pages === 0 && maxPages <= ACNOTES_OVERLAP_PAGES ? offset - start : 0;
      const page = await listNotes(env, { userId: SDR_OWNER_ID, day, start, limit: ACNOTES_PAGE_SIZE + widen });
      result.pages += 1;
      if (!page.ok) {
        // Rule 3: nothing from this page was applied, the cursor stays where
        // the last batch left it; only last_error moves.
        result.last_error = page.detail;
        await advance({ last_error: page.detail });
        break;
      }
      const { notes, more, next_start, raw_count } = page.data;
      if (firstOfDay) {
        // GAP-6 probe, see the header. add_time only -- never the URL.
        console.log(`${TAG}_probe ${JSON.stringify({
          day, rows: notes.length,
          first_add_time: notes[0]?.add_time ?? null,
          last_add_time: notes.at(-1)?.add_time ?? null,
        })}`);
      }
      const applied = await indexNotes(env, notes, now, laneCtx);
      result.notes += applied.applied;
      result.inbound += applied.inbound;
      result.flagged += applied.flagged;
      const last = applied.last
        ? { last_note_id: applied.last.note_id, last_add_time: applied.last.add_time, pages_delta: 1 }
        : { pages_delta: 1 };

      if (more && next_start !== null) {
        offset = next_start;
        status = "paging";
        await advance(last);
        start = next_start;
        continue;
      }
      // A short page: the day is exhausted as of now. The offset is the next
      // RAW start, so dropped rows (inactive, no id) count too (F13).
      offset = start + raw_count;
      if (day < today) {
        const following = nextDay(day);
        // A backfill's FINAL day finishes on its short page without waiting
        // for the rollover (F52). end_day is the live cursor's seed day, so
        // that day can only be unsettled between 00:00Z and the rollover on
        // the live cursor's first day -- and waiting there answered done:false
        // to every call for up to two hours while each call re-read a page.
        const final = cursor.end_day !== null && following >= cursor.end_day;
        if (!final && !dayIsSettled(day, now)) {
          status = "paging";
          await advance(last);
          break;
        }
        if (final) {
          status = "done";
          await advance(last);
          break;
        }
        day = following;
        offset = 0;
        status = "paging";
        await advance(last);
        break;
      }
      status = "caught_up";
      await advance(last);
      break;
    }
  } catch (err) {
    const detail = String(err).slice(0, 200);
    result.last_error = detail;
    console.warn(`${TAG}_failed ${detail}`);
    try {
      await advance({ last_error: detail });
    } catch {
      // The cursor write itself failed; the warning above is the record.
    }
  }
  if (cursorName === LIVE_CURSOR) await recordFailingSince(env, prevError, result.last_error, now);
  result.cursor = await readCursor(env, cursorName);
  return result;
}

// ── Deal lookups (rule 5) ─────────────────────────────────────────────────────

export interface LookupResult {
  attempted: number;
  landed: number;
  failed: number;
  /** The first failure's detail (status + body snippet, never a URL). */
  last_error: string | null;
}

/** ONE GET /deals/{id} per inbound deal whose pipeline is still unknown,
 *  newest inbound first, at most `cap` per run and
 *  ACNOTES_DEAL_LOOKUP_ATTEMPTS per deal. A landed lookup caches pipeline /
 *  status / person on the rollup and re-attributes the deal's rollup, notes
 *  and audit rows in one batch (lane_source 'pipeline', or 'unmapped' for a
 *  pipeline no lane claims). A retryable failure (429, 5xx, network) burns
 *  one attempt and ENDS this run's lookups -- the budget is the reason a
 *  lookup fails that way; a terminal one (404, deleted deal) burns them all.
 *  Deals with no inbound yet are not looked up: neither the SLA nor the
 *  audit needs their lane, and the budget is finite (plan 6 risk 3).
 *  `seen`, when passed, collects every answer that SAYS something about the
 *  deal (a landed deal, or a missing one) so the same tick's verifier does
 *  not ask again (F78). */
export async function lookupDealPipelines(
  env: Env,
  now: Date,
  cap: number,
  seen?: Map<number, PipedriveResult<DealLite>>,
): Promise<LookupResult> {
  const out: LookupResult = { attempted: 0, landed: 0, failed: 0, last_error: null };
  if (cap <= 0) return out;
  const due =
    (
      await env.DB.prepare(
        "SELECT deal_id FROM sdr_ac_deal_rollup WHERE pd_pipeline_id IS NULL AND pd_lookup_attempts < ? " +
          "AND first_inbound_at IS NOT NULL ORDER BY first_inbound_at DESC LIMIT ?",
      )
        .bind(ACNOTES_DEAL_LOOKUP_ATTEMPTS, cap)
        .all<{ deal_id: number }>()
    ).results ?? [];
  if (due.length === 0) return out;
  const { lanes } = await loadLaneContext(env);
  const stamp = now.toISOString();
  for (const { deal_id } of due) {
    out.attempted += 1;
    const res = await getDealLite(env, deal_id);
    if (res.ok || dealMissing(res)) seen?.set(deal_id, res);
    if (!res.ok) {
      out.failed += 1;
      out.last_error ??= res.detail;
      await env.DB.prepare(
        "UPDATE sdr_ac_deal_rollup SET pd_lookup_attempts = CASE WHEN ?1 THEN pd_lookup_attempts + 1 ELSE ?2 END, " +
          "pd_looked_up_at = ?3, updated_at = ?3 WHERE deal_id = ?4",
      )
        .bind(res.retryable ? 1 : 0, ACNOTES_DEAL_LOOKUP_ATTEMPTS, stamp, deal_id)
        .run();
      if (res.retryable) break;
      continue;
    }
    const lane = laneForPipeline(lanes, res.data.pipeline_id);
    const decided: LaneDecision = lane === null ? { lane: UNMAPPED_LANE, source: "unmapped" } : { lane, source: "pipeline" };
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE sdr_ac_deal_rollup SET pd_pipeline_id = ?1, pd_status = ?2, pd_person_id = ?3, " +
          "pd_lookup_attempts = pd_lookup_attempts + 1, pd_looked_up_at = ?4, lane = ?5, lane_source = ?6, " +
          "updated_at = ?4 WHERE deal_id = ?7",
      ).bind(res.data.pipeline_id, res.data.status, res.data.person_id, stamp, decided.lane, decided.source, deal_id),
      env.DB.prepare("UPDATE sdr_ac_notes SET lane = ? WHERE deal_id = ?").bind(decided.lane, deal_id),
      env.DB.prepare("UPDATE sdr_intent_audit SET lane = ? WHERE deal_id = ?").bind(decided.lane, deal_id),
    ]);
    out.landed += 1;
  }
  return out;
}

// ── Retention ────────────────────────────────────────────────────────────────

export interface PruneResult {
  notes: number;
  rollups: number;
}

/** End-of-run retention (spec 5.3, 5.4): notes older than
 *  ACNOTES_RETENTION_DAYS by add_time, at most ACNOTES_PRUNE_LIMIT per run
 *  via a keyed subquery (the pruneRuns() shape in reconcile.ts -- D1 has no
 *  DELETE ... LIMIT); rollups older than ROLLUP_RETENTION_DAYS by
 *  first_inbound_at. A rollup with no inbound yet is never pruned here. */
export async function pruneAcNotes(env: Env, now: Date): Promise<PruneResult> {
  const notesBefore = new Date(now.getTime() - ACNOTES_RETENTION_DAYS * 86_400_000).toISOString();
  const rollupsBefore = new Date(now.getTime() - ROLLUP_RETENTION_DAYS * 86_400_000).toISOString();
  const [notes, rollups] = await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM sdr_ac_notes WHERE note_id IN " +
        "(SELECT note_id FROM sdr_ac_notes WHERE add_time < ? ORDER BY add_time LIMIT ?)",
    ).bind(notesBefore, ACNOTES_PRUNE_LIMIT),
    env.DB.prepare("DELETE FROM sdr_ac_deal_rollup WHERE first_inbound_at < ?").bind(rollupsBefore),
  ]);
  return { notes: notes.meta.changes ?? 0, rollups: rollups.meta.changes ?? 0 };
}
