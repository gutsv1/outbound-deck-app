// Lead Automation read routes (2026-12-04, run a629f256, Phase 1 task 5).
//
// WHY this file exists: the Lead Automation page needs one summary (tiles,
// campaign stock, BuiltWith slot meter, engine block), a filtered, paged run
// log and one run's detail. All of it is read from D1 here and every label,
// level and text is computed on the server by lacore (the SPA does no Date
// math and holds no thresholds).
//
// Rules:
//  - D1 ONLY. This file never calls out to the network (LA-RT-010 scans it).
//  - Page gating (lead_automation >= view) is the router's; this file only
//    reports can.edit / can.action for the page to hide controls.
//  - Any D1 error -> 503 lead_automation_unavailable, never a 500 (LA-RT-011).
//  - An unknown filter value falls back to its default and is echoed back as
//    the default in filters{}: never a 400 (spec 4.3).
//  - Paging is a keyset on (started_at DESC, id DESC); the cursor is opaque
//    base64url of "<started_at>|<id>". A bad cursor means the first page.
//  - "stalled" is display-only: computed from heartbeat_at in SQL for the
//    filter and by lacore.displayStatus for the row, with the same cutoff.
//  - engine.configured holds booleans only; no secret value is ever echoed.
//  - Phase 1 (laEngineAvailable(env) false): rules [] and every campaign's rule
//    is null (AD-10). Once true (task 17): rules[] from larules, each
//    campaign's {id, state, threshold}, the stock level against that
//    threshold and the 24h bounce figure when lg_la_bounce_24h has a row.

import { campaignStatusLabel } from "./czloadapi";
import {
  ageText, bounce24hView, bounceLifetimeView, brandLabel, breakdownRows, countriesText, countsConsistent, daysLeftText,
  displayStatus, durationText, eventText, failureText, isTerminal, laBrandOf, LA_BRANDS, LA_COUNTERS,
  LA_ORIGINS, LA_RUN_FILTER_STATUSES, LA_SOURCES, LA_WINDOW_DAYS, numText, originLabel, ptClockText, ptDateTimeText,
  periodText, ptDayText, sourceLabel, stageLabel, stalledNote, stalledTileText, statusLabel, statusLevel, stockView,
  techPeriod, techSlotLimit, techSlotView, triggerLabel, verifyRows, verifyResultLabel, loadRows, loadText,
  countsSentence, originText, ruleStockText, stageHelpText, windowOptions, windowText, type LaCounts,
} from "./lacore";
import { engineBlock, readRuleViews, ruleFormBlock, type LaRuleView } from "./larules";
import { can } from "./users";
import { laEngineAvailable, LA_STALL_MINUTES, type Env, type SdrUser } from "./types";

const LOG = "sdr_lead_automation";
const PAGE = "lead_automation";
const DEFAULT_DAYS = 7;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const CAMPAIGN_RE = /^[A-Za-z0-9-]{1,64}$/;
/** Cold-campaign brands (sdr_cold_campaigns.brand) the page lists (spec 4.2). */
const COLD_BRANDS = ["CloudPeak", "Inlume", "Pelican"];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function unavailable(where: string, err: unknown): Response {
  const msg = err instanceof Error ? err.message.slice(0, 160) : "error";
  console.warn(`${LOG} read_unavailable ${JSON.stringify({ where, error: msg })}`);
  return json({ ok: false, error: "lead_automation_unavailable" }, 503);
}

/** days = 1 | 7 | 30, else 7. */
export function parseDays(v: string | null): number {
  const n = Number(v);
  return (LA_WINDOW_DAYS as readonly number[]).includes(n) && String(n) === (v ?? "").trim() ? n : DEFAULT_DAYS;
}

const oneOf = <T extends string>(list: readonly T[], v: string | null): T | null =>
  v != null && (list as readonly string[]).includes(v) ? (v as T) : null;

const isoAgo = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString();
const stallCutoff = (now: Date) => isoAgo(now, LA_STALL_MINUTES * 60_000);

// -- Keyset cursor -----------------------------------------------------------

export function encodeCursor(startedAt: string, id: number): string {
  return btoa(`${startedAt}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** null for anything that is not a cursor this file produced. */
export function decodeCursor(v: string | null): { started_at: string; id: number } | null {
  if (!v || v.length > 200 || !/^[A-Za-z0-9_-]+$/.test(v)) return null;
  let raw: string;
  try { raw = atob(v.replace(/-/g, "+").replace(/_/g, "/")); } catch { return null; }
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|(\d{1,12})$/.exec(raw);
  return m ? { started_at: m[1], id: Number(m[2]) } : null;
}

// -- Run rows ----------------------------------------------------------------

interface RunRow {
  id: number; run_key: string; origin: string; reporter: string | null; trigger: string; rule_id: number | null;
  rule_name: string | null;
  campaign_id: string | null; campaign_name: string | null; brand: string | null; source: string;
  technologies_json: string; countries_json: string; status: string; stage: string | null; goal: number | null;
  pulled: number | null; filtered_out: number | null; eligible: number | null; verified: number | null;
  loaded: number | null; skipped_existing: number | null; load_failed: number | null;
  filter_json: string | null; verify_json: string | null; load_json: string | null;
  stock_before: number | null; stock_after: number | null; failure_code: string | null; failure_reason: string | null;
  attempts: number; started_at: string | null; heartbeat_at: string | null; finished_at: string | null;
  alert_state: string | null; pull_since?: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null || raw === "") return fallback;
  try { return (JSON.parse(raw) as T) ?? fallback; } catch { return fallback; }
}
const asObject = (v: unknown): Record<string, number> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : null;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const countsOf = (r: RunRow): LaCounts =>
  Object.fromEntries(LA_COUNTERS.map((c) => [c, r[c] ?? null])) as LaCounts;

/** The run-list object (spec 4.3). */
export function runListItem(r: RunRow, now: Date) {
  const shown = displayStatus(r, now);
  // A live run's duration runs to now; a terminal one to its finish.
  const end = isTerminal(r.status) ? r.finished_at : now.toISOString();
  return {
    id: r.id, run_key: r.run_key, origin: r.origin, origin_label: originLabel(r.origin),
    reporter: r.reporter, trigger: r.trigger, trigger_label: triggerLabel(r.trigger),
    rule_id: r.rule_id, rule_name: r.rule_name ?? null, campaign_id: r.campaign_id, campaign_name: r.campaign_name,
    brand: r.brand, brand_label: brandLabel(r.brand), source: r.source,
    technologies: strings(parseJson(r.technologies_json, [])),
    countries_text: countriesText(strings(parseJson(r.countries_json, []))),
    status: r.status, display_status: shown, status_label: statusLabel(shown), level: statusLevel(shown),
    stage: r.stage, stage_label: stageLabel(r.stage),
    counts: countsOf(r), goal: r.goal,
    failure_code: r.failure_code, failure_text: failureText(r.failure_code, r.failure_reason),
    started_text: ptDateTimeText(r.started_at), duration_text: durationText(r.started_at, end),
    alerted: r.alert_state === "sent",
    // Task 6: the page draws these verbatim (no thresholds in the SPA).
    source_label: sourceLabel(r.source),
    status_note: shown === "stalled" ? stalledNote(r.origin, r.heartbeat_at ?? r.started_at, now, r.pull_since) : null,
  };
}

// -- GET /api/lead-automation/runs (spec 4.3) --------------------------------

/** M2: when an engine run's pull began (lapull writes
 *  cursor_json.since); NULL outside the pulling stage. */
const PULL_SINCE = `(CASE WHEN stage = 'pulling' AND json_valid(cursor_json)
  THEN json_extract(cursor_json, '$.since') END)`;
/** rule_name: a soft-deleted rule keeps its row, so old runs keep the name. */
const RUN_COLS = `id, run_key, origin, reporter, "trigger", rule_id,
  (SELECT name FROM lg_la_rules WHERE lg_la_rules.id = lg_la_runs.rule_id) AS rule_name, campaign_id, campaign_name, brand, source,
  technologies_json, countries_json, status, stage, goal, ${LA_COUNTERS.join(", ")}, filter_json, verify_json,
  load_json, stock_before, stock_after, failure_code, failure_reason, attempts, started_at, heartbeat_at,
  finished_at, alert_state, ${PULL_SINCE} AS pull_since`;
/** Same rule as lacore.displayStatus: last sign of life at or before the
 *  cutoff, or (M2) a pull that began at or before it. Each `?` form binds
 *  the cutoff twice. */
const LAST_SEEN = "COALESCE(heartbeat_at, started_at)";
const STALE = (p: string) => `(${LAST_SEEN} <= ${p} OR ${PULL_SINCE} <= ${p})`;
const FRESH = (p: string) => `((${LAST_SEEN} IS NULL OR ${LAST_SEEN} > ${p}) AND COALESCE(${PULL_SINCE} > ${p}, 1))`;
const STALLED_SQL = `(status = 'running' AND ${STALE("?")})`;

export interface RunFilters {
  status: (typeof LA_RUN_FILTER_STATUSES)[number] | null;
  origin: string | null; brand: string | null; source: string | null; campaign: string | null; rule: number | null;
  days: number;
}

export function parseRunFilters(q: URLSearchParams): RunFilters {
  const campaign = q.get("campaign");
  const rule = q.get("rule");
  return {
    status: oneOf(LA_RUN_FILTER_STATUSES, q.get("status")),
    origin: oneOf(LA_ORIGINS, q.get("origin")),
    brand: oneOf(LA_BRANDS, q.get("brand")),
    source: oneOf(LA_SOURCES, q.get("source")),
    campaign: campaign && CAMPAIGN_RE.test(campaign) ? campaign : null,
    rule: rule && /^[1-9]\d{0,11}$/.test(rule) ? Number(rule) : null,
    days: parseDays(q.get("days")),
  };
}

function parseLimit(v: string | null): number {
  const n = Number(v);
  return v != null && /^\d{1,3}$/.test(v) && n >= 1 && n <= MAX_LIMIT ? n : DEFAULT_LIMIT;
}

/** WHERE clause + binds for the filters (cursor excluded). Running and
 *  stalled are states of now, not of a window: those two filters list every
 *  such run, however long ago it started (same rule as the tiles). */
function runWhere(f: RunFilters, now: Date): { where: string[]; binds: unknown[] } {
  const live = f.status === "running" || f.status === "stalled";
  const where = live ? [] : ["started_at >= ?"];
  const binds: unknown[] = live ? [] : [isoAgo(now, f.days * 86_400_000)];
  const cut = stallCutoff(now);
  if (f.status === "stalled") { where.push(STALLED_SQL); binds.push(cut, cut); }
  else if (f.status === "running") {
    where.push(`status = 'running' AND ${FRESH("?")}`); binds.push(cut, cut);
  } else if (f.status === "problems") { where.push(`(status IN ('failed', 'partial') OR ${STALLED_SQL})`); binds.push(cut, cut); }
  else if (f.status) { where.push("status = ?"); binds.push(f.status); }
  if (f.origin) { where.push("origin = ?"); binds.push(f.origin); }
  if (f.brand) { where.push("brand = ?"); binds.push(f.brand); }
  if (f.source) { where.push("source = ?"); binds.push(f.source); }
  if (f.campaign) { where.push("campaign_id = ?"); binds.push(f.campaign); }
  if (f.rule != null) { where.push("rule_id = ?"); binds.push(f.rule); }
  return { where, binds };
}

const whereSql = (where: string[]) => (where.length ? where.join(" AND ") : "1 = 1");

export async function handleLeadAutomationRuns(env: Env, url: URL, now: Date = new Date()): Promise<Response> {
  const filters = parseRunFilters(url.searchParams);
  const limit = parseLimit(url.searchParams.get("limit"));
  const before = decodeCursor(url.searchParams.get("before"));
  const { where, binds } = runWhere(filters, now);
  if (before) {
    where.push("(started_at < ? OR (started_at = ? AND id < ?))");
    binds.push(before.started_at, before.started_at, before.id);
  }
  // The total ignores the cursor: it is the "<N> runs" line over the filters.
  const total = runWhere(filters, now);
  try {
    const [res, countRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT ${RUN_COLS} FROM lg_la_runs WHERE ${whereSql(where)} ORDER BY started_at DESC, id DESC LIMIT ?`,
      ).bind(...binds, limit + 1),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM lg_la_runs WHERE ${whereSql(total.where)}`).bind(...total.binds),
    ]);
    const rows = (res.results ?? []) as RunRow[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last?.started_at ? encodeCursor(last.started_at, last.id) : null;
    return json({ ok: true, filters, runs: page.map((r) => runListItem(r, now)), next_before: next,
      total: ((countRes.results?.[0] ?? {}) as { n?: number }).n ?? 0 });
  } catch (err) {
    return unavailable("runs", err);
  }
}

// -- GET /api/lead-automation/runs/:id (spec 4.4) ----------------------------

interface EventRow { id: number; kind: string; stage: string | null; detail_json: string | null; at: string }

/** `rawId` is the path segment; anything but a positive integer is 404. */
export async function handleLeadAutomationRun(env: Env, rawId: string, now: Date = new Date()): Promise<Response> {
  if (!/^[1-9]\d{0,11}$/.test(rawId)) return json({ ok: false, error: "not_found" }, 404);
  const id = Number(rawId);
  try {
    const r = await env.DB.prepare(`SELECT ${RUN_COLS} FROM lg_la_runs WHERE id = ?`).bind(id).first<RunRow>();
    if (!r) return json({ ok: false, error: "not_found" }, 404);
    const evs = (await env.DB.prepare(
      "SELECT id, kind, stage, detail_json, at FROM lg_la_run_events WHERE run_id = ? ORDER BY id",
    ).bind(id).all<EventRow>()).results ?? [];
    // "Open campaign" only for a campaign Outbound Deck still syncs (spec 14).
    const known = r.campaign_id
      ? await env.DB.prepare("SELECT 1 AS k FROM sdr_cold_campaigns WHERE campaign_id = ?").bind(r.campaign_id).first()
      : null;
    const load = asObject(parseJson(r.load_json, null));
    const item = runListItem(r, now);
    const run = {
      ...item,
      filter_breakdown: breakdownRows(asObject(parseJson(r.filter_json, null))),
      verify_breakdown: verifyRows(asObject(parseJson(r.verify_json, null))).map((v) => ({ ...v, label: verifyResultLabel(v.result) })),
      load_breakdown: load,
      // Task 7: the detail draws these verbatim.
      load_rows: loadRows(load), load_text: loadText(load),
      counts_text: countsSentence(item.counts),
      origin_text: originText(r.origin, r.reporter),
      countries: strings(parseJson(r.countries_json, [])),
      campaign_known: !!known,
      counts_consistent: countsConsistent(countsOf(r), Number(asObject(parseJson(r.verify_json, null))?.adopted) || 0),
      stock_before: r.stock_before,
      stock_after_text: r.stock_after == null ? null : `≈${numText(r.stock_after)}`,
      failure_reason: r.failure_reason, attempts: r.attempts,
      finished_text: ptDateTimeText(r.finished_at),
      heartbeat_text: ageText(r.heartbeat_at, now),
      // Task 22 (mockup C): the live panel of an engine run.
      started_ago_text: ageText(r.started_at, now),
      started_by: startedBy(r.trigger, evs),
      stage_help: r.origin === "engine" ? stageHelpText(r.status, r.stage, item.counts, r.goal) : null,
    };
    const events = evs.map((e) => ({
      id: e.id, at_text: ptClockText(e.at), kind: e.kind, stage: e.stage, stage_label: stageLabel(e.stage),
      text: eventText(e.kind, asObject(parseJson(e.detail_json, null)) as Record<string, unknown> | null),
    }));
    return json({ ok: true, run, events });
  } catch (err) {
    return unavailable("run", err);
  }
}

/** "Run now \u00b7 <email>" from the run's `created` event; else the trigger label. */
function startedBy(trigger: string, evs: EventRow[]): string | null {
  const created = evs.find((e) => e.kind === "created");
  const d = created ? asObj(parseJson<unknown>(created.detail_json, null)) : null;
  const by = d && typeof d.by === "string" && d.by ? d.by : null;
  return [triggerLabel(trigger), by].filter(Boolean).join(" \u00b7 ") || null;
}
const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

// -- GET /api/lead-automation (spec 4.2) -------------------------------------

const LIVE_SQL = `(status = 'queued' OR (status = 'running' AND ${FRESH("?1")}))`;
/** Running / Stalled count every live run, whatever the window: a run that
 *  started before it and is still going (or stuck) is a state of now. */
const TILES_SQL = `SELECT COUNT(*) AS runs,
  (SELECT COUNT(*) FROM lg_la_runs WHERE status IN ('queued', 'running') AND ${LIVE_SQL}) AS running,
  (SELECT COUNT(*) FROM lg_la_runs WHERE status = 'running' AND ${STALE("?1")}) AS stalled,
  (SELECT MIN(${LAST_SEEN}) FROM lg_la_runs WHERE status = 'running' AND ${STALE("?1")}) AS stalled_since,
  COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
  COALESCE(SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END), 0) AS partial,
  COALESCE(SUM(loaded), 0) AS loaded,
  (SELECT COALESCE(SUM(loaded), 0) FROM lg_la_runs WHERE started_at >= ?3) AS loaded_24h,
  (SELECT MAX(started_at) FROM lg_la_runs) AS last_run_at,
  (SELECT id FROM lg_la_runs ORDER BY started_at DESC, id DESC LIMIT 1) AS last_run_id,
  (SELECT brand FROM lg_la_runs ORDER BY started_at DESC, id DESC LIMIT 1) AS last_run_brand,
  (SELECT MAX(COALESCE(finished_at, started_at)) FROM lg_la_runs WHERE status = 'failed') AS last_failure_at
  FROM lg_la_runs WHERE started_at >= ?2`;
const SETTINGS_SQL = `SELECT key, value, updated_by, updated_at FROM sdr_settings
  WHERE key IN ('lead_automation.engine', 'lead_automation.bw_tech_limit', 'lead_automation.bw_period_day')`;
const CAMPAIGNS_SQL = `SELECT campaign_id, workspace, name, brand, status, bounced, contacted, leads_left,
  leads_left_capped, fetched_at FROM sdr_cold_campaigns
  WHERE family = 'LEGACY' AND brand IN (${COLD_BRANDS.map((b) => `'${b}'`).join(", ")}) ORDER BY brand, name`;
/** New leads contacted per campaign over the last 7 full UTC days (same pace as /api/cold-campaigns). */
const PACE_SQL = "SELECT campaign_id, SUM(new_contacted) AS n FROM sdr_cold_daily WHERE day >= ? AND day <= ? GROUP BY campaign_id";
const TECH_SQL = "SELECT tech, first_used_at, calls, via FROM lg_la_tech_usage WHERE period_start = ? ORDER BY first_used_at, tech";

interface Tiles {
  runs: number; running: number; stalled: number; failed: number; partial: number; loaded: number;
  loaded_24h: number; last_run_at: string | null; last_failure_at: string | null;
  stalled_since: string | null; last_run_id: number | null; last_run_brand: string | null;
}
interface SettingRow { key: string; value: string; updated_by: string | null; updated_at: string | null }
interface CampRow {
  campaign_id: string; workspace: string; name: string; brand: string; status: number | null; bounced: number;
  contacted: number; leads_left: number | null; leads_left_capped: number; fetched_at: string;
}
const BOUNCE_SQL = "SELECT campaign_id, sent_24h, bounced_24h FROM lg_la_bounce_24h";
interface BounceRow { campaign_id: string; sent_24h: number; bounced_24h: number }
interface TechRow { tech: string; first_used_at: string; calls: number; via: string }

const utcDay = (now: Date, back: number) => new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);

export async function handleLeadAutomationSummary(env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  const days = parseDays(url.searchParams.get("days"));
  try {
    const [tilesRes, setRes, campRes, paceRes] = await env.DB.batch([
      env.DB.prepare(TILES_SQL).bind(stallCutoff(now), isoAgo(now, days * 86_400_000), isoAgo(now, 86_400_000)),
      env.DB.prepare(SETTINGS_SQL),
      env.DB.prepare(CAMPAIGNS_SQL),
      env.DB.prepare(PACE_SQL).bind(utcDay(now, 7), utcDay(now, 1)),
    ]);
    const t = (tilesRes.results?.[0] ?? {}) as Partial<Tiles>;
    const settings = new Map(((setRes.results ?? []) as SettingRow[]).map((s) => [s.key, s]));
    const period = techPeriod(now, settings.get("lead_automation.bw_period_day")?.value);
    const techs = (await env.DB.prepare(TECH_SQL).bind(period.period_start).all<TechRow>()).results ?? [];
    const limit = techSlotLimit(settings.get("lead_automation.bw_tech_limit")?.value);
    const pace = new Map(((paceRes.results ?? []) as { campaign_id: string; n: number }[]).map((p) => [p.campaign_id, p.n]));
    const camps = (campRes.results ?? []) as CampRow[];
    // Phase 2 (AD-10): the rules and the 24h bounce figures, only once the
    // engine code is available; Phase 1 answers rules [] and rule null.
    const available = laEngineAvailable(env);
    const rules: LaRuleView[] = available ? await readRuleViews(env, now) : [];
    const ruleOf = new Map(rules.map((r) => [r.campaign_id, r]));
    const bounce = new Map(available
      ? ((await env.DB.prepare(BOUNCE_SQL).all<BounceRow>()).results ?? []).map((b) => [b.campaign_id, b])
      : []);

    const campaigns = camps.map((c) => {
      const perDay = pace.has(c.campaign_id) ? (pace.get(c.campaign_id) ?? 0) / 7 : null;
      const rule = ruleOf.get(c.campaign_id);
      const b24 = bounce.get(c.campaign_id);
      const stock = stockView({
        leads_left: c.leads_left, leads_left_capped: c.leads_left_capped, synced_at: c.fetched_at,
        threshold: rule ? rule.min_unsent : null,
      }, now);
      const brand = laBrandOf(c.brand);
      return {
        campaign_id: c.campaign_id, name: c.name, brand, brand_label: brandLabel(brand), workspace: c.workspace,
        status: c.status, status_text: campaignStatusLabel(c.status), sendable: c.status === 1,
        unsent: c.leads_left, unsent_capped: stock.unsent_capped, unsent_text: stock.unsent_text,
        days_left_text: daysLeftText(c.leads_left, perDay), stock_level: stock.stock_level,
        ...(b24 ? bounce24hView(b24.bounced_24h, b24.sent_24h) : bounceLifetimeView(c.bounced, c.contacted)),
        synced_text: ageText(c.fetched_at, now), stale: stock.stale,
        rule: rule ? { id: rule.id, state: rule.state, threshold: rule.min_unsent, text: ruleStockText(rule.state, rule.min_unsent) } : null,
      };
    });

    const engineRow = settings.get("lead_automation.engine");
    const slotView = techSlotView(techs.length, limit);
    return json({
      ok: true,
      generated_at: now.toISOString(),
      engine: engineBlock(env, engineRow, camps.map((c) => c.workspace), now),
      tiles: {
        window_days: days, window_text: windowText(days),
        runs: t.runs ?? 0, running: t.running ?? 0, stalled: t.stalled ?? 0, failed: t.failed ?? 0,
        partial: t.partial ?? 0, loaded: t.loaded ?? 0, loaded_24h: t.loaded_24h ?? 0,
        last_run_text: ageText(t.last_run_at, now), last_failure_text: ageText(t.last_failure_at, now),
        stalled_text: stalledTileText(t.stalled_since, now),
        last_run_ref: t.last_run_id == null ? null : [`#${t.last_run_id}`, brandLabel(t.last_run_brand)].filter(Boolean).join(" \u00b7 "),
      },
      window_options: windowOptions(),
      tech_slots: {
        used: techs.length, limit, level: slotView.level, used_text: slotView.used_text,
        period_start: period.period_start, period_end: period.period_end,
        period_text: periodText(period.period_start, period.period_end),
        technologies: techs.map((x) => ({ tech: x.tech, first_used_text: ptDayText(x.first_used_at), calls: x.calls, via: x.via })),
      },
      campaigns,
      rules,
      ...(available ? { rule_form: ruleFormBlock() } : {}),
      can: { edit: await can(env, user, PAGE, "edit"), action: await can(env, user, PAGE, "action") },
    });
  } catch (err) {
    return unavailable("summary", err);
  }
}
