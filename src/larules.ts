// Lead Automation rules + engine switch (2026-12-04, run a629f256, Phase 2 task 17).
//
// WHY this file exists: an admin manages per-campaign top-up rules and the
// engine's master switch from the Lead Automation page. Every change is
// validated on the server, guarded inside one SQL statement (one live rule
// per campaign, one open run per rule, no technology / country change while
// a run is open) and recorded in lg_la_rule_log with who, what and
// before/after.
//
// Rules:
//  - D1 ONLY. This file never calls out to the network (ENG-INT-012 scans
//    it, like laapi.ts).
//  - Dark unless the LA_ENGINE_AVAILABLE secret is "1": every route answers 503
//    engine_unavailable and the summary keeps rules [] (AD-10).
//  - The router already required lead_automation >= edit for each write and
//    refused a cross-origin one. enable / disable / Run now / the engine
//    switch also need `action`, checked first here (403 action_required).
//  - lacore.validateRule decides the body; everything is checked before the
//    first write, so a refused request stores nothing.
//  - Guards ride inside the single statement (NOT EXISTS on open runs, the
//    partial unique index on live rules); meta.changes decides the answer.
//  - One lg_la_rule_log row per change that happened, never for a no-op or
//    a refusal. The row write never throws: the change has already landed.
//  - Workspace and brand are snapshotted from the sdr_cold_campaigns row
//    (AD-11), never from the brand table.
//  - Secrets: engine.configured and not_configured.missing carry names only.

import { instantlyKey } from "./instantly";
import { CATEGORY_TABLE_NOTES, CATEGORY_TABLE_STATUS, hasCategoryTable } from "./lacategories";
import {
  ageText, bounceJudgement, brandLabel, fromBuiltWithCountry, LA_RULE_DAILY_CAP_MAX, LA_RULE_MIN_UNSENT_MAX,
  LA_RULE_NAME_MAX, LA_RULE_TECH_MAX, laBrandOf, laDayKey, numText, ptDayText, ruleBrandNote, ruleCheckText,
  ruleCountriesText, ruleDisabledText, ruleStateLabel, statusLabel, techPeriod, techSlotLimit, validateRule,
  type LaBrand, type LaRuleInput,
} from "./lacore";
import { readBounce24h } from "./labounce";
import { elvRoom } from "./laelvcap";
import { leadAutomationWebhook } from "./laruns";
import { can } from "./users";
import {
  LA_AUTO_PAUSED_STATUSES, LA_BOUNCE_REFRESH_MIN, LA_DEMO_COUNTRIES, laEngineAvailable, LA_ENGLISH_COUNTRIES, type Env, type SdrUser } from "./types";

const LOG = "sdr_lead_automation";
const PAGE = "lead_automation";
/** sdr_settings key of the master switch; only the literal "on" runs it. */
export const LA_ENGINE_KEY = "lead_automation.engine";
const OPEN_SQL = "status IN ('queued', 'running')";
/** Cold-campaign brands a rule may target (spec 4.5, = laapi's list). */
export const LA_RULE_COLD_BRANDS = ["CloudPeak", "Inlume", "Pelican"];
/** Workspaces always shown in engine.configured.instantly (spec 4.2). */
const BASE_WORKSPACES = ["westpeak", "pelicaniq"];
const DETAIL_MAX = 4000;
const DAY_LOOKBACK_MS = 26 * 3_600_000; // a PT day is at most 25 h long

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
const fail = (error: string, status: number, extra: Record<string, unknown> = {}) =>
  json({ ok: false, error, ...extra }, status);

function unavailable(where: string, err: unknown): Response {
  const msg = err instanceof Error ? err.message.slice(0, 160) : "error";
  console.warn(`${LOG} rules_unavailable ${JSON.stringify({ where, error: msg })}`);
  return fail("lead_automation_unavailable", 503);
}

/** The parsed JSON body, or undefined when it is not JSON at all. */
async function readBody(request: Request): Promise<unknown> {
  try { return await request.json(); } catch { return undefined; }
}
const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
/** A secret is "configured" when it holds a non-blank string. Never echoed. */
const isSet = (v: unknown) => typeof v === "string" && v.trim() !== "";

/** Dark engine -> 503; enable / disable / run / switch also need `action`. */
async function gate(env: Env, user: SdrUser, needAction: boolean): Promise<Response | null> {
  if (!laEngineAvailable(env)) return fail("engine_unavailable", 503);
  if (needAction && !(await can(env, user, PAGE, "action"))) return fail("action_required", 403);
  return null;
}

/** One lg_la_rule_log row (rule_id null = the engine switch). Exported for
 *  the engine's auto-disable (actor "system", task 18). */
export function ruleLogStmt(
  env: Env, ruleId: number | null, actor: string, action: string, detail: unknown, at: string,
): D1PreparedStatement {
  let s = JSON.stringify(detail ?? {});
  if (s.length > DETAIL_MAX) s = JSON.stringify({ truncated: true });
  return env.DB.prepare("INSERT INTO lg_la_rule_log (rule_id, actor, action, detail_json, at) VALUES (?, ?, ?, ?, ?)")
    .bind(ruleId, actor, action, s, at);
}
/** NEVER THROWS: the change it records has already landed. */
export async function logRuleChange(
  env: Env, ruleId: number | null, actor: string, action: string, detail: unknown, at: string,
): Promise<void> {
  try {
    await ruleLogStmt(env, ruleId, actor, action, detail, at).run();
  } catch (err) {
    console.warn(`${LOG} rule_log_failed ${JSON.stringify({ ruleId, action, error: String(err).slice(0, 160) })}`);
  }
}

export interface RuleRow {
  id: number; name: string; campaign_id: string; campaign_name: string | null; workspace: string; brand: string;
  technologies_json: string; countries_json: string; min_unsent: number; daily_cap: number;
  require_first_name: number; state: string; disabled_reason: string | null; disabled_detail: string | null;
  consecutive_failures: number; notices_json: string; last_check_at: string | null;
  last_check_result: string | null; last_run_id: number | null; updated_by: string | null; updated_at: string;
}
const RULE_COLS = `id, name, campaign_id, campaign_name, workspace, brand, technologies_json, countries_json,
  min_unsent, daily_cap, require_first_name, state, disabled_reason, disabled_detail, consecutive_failures,
  notices_json, last_check_at, last_check_result, last_run_id, updated_by, updated_at`;
interface RunLite {
  id: number; rule_id: number; status: string; loaded: number | null; started_at: string | null; finished_at: string | null;
}
interface CursorRow { rule_id: number; tech: string; country: string; exhausted_at: string | null }

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null || raw === "") return fallback;
  try { return (JSON.parse(raw) as T) ?? fallback; } catch { return fallback; }
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function noticesOf(raw: string | null | undefined): { code: string; text: string }[] {
  const v = parseJson<unknown>(raw, []);
  if (!Array.isArray(v)) return [];
  return v.flatMap((n) => {
    const o = asObj(n);
    return o && typeof o.code === "string" ? [{ code: o.code, text: typeof o.text === "string" ? o.text : o.code }] : [];
  });
}

/** Leads each rule's engine runs loaded on the current PT day (spec 4.5
 *  loaded_today; the daily cap counts against the same day, laDayKey). */
export async function loadedToday(env: Env, now: Date, ruleId?: number): Promise<Map<number, number>> {
  const one = ruleId != null;
  const rows = (await env.DB.prepare(
    `SELECT rule_id, loaded, started_at FROM lg_la_runs WHERE origin = 'engine' AND rule_id ${one ? "= ?" : "IS NOT NULL"}
     AND started_at >= ? AND loaded > 0`,
  ).bind(...(one ? [ruleId] : []), new Date(now.getTime() - DAY_LOOKBACK_MS).toISOString())
    .all<{ rule_id: number; loaded: number; started_at: string }>()).results ?? [];
  const today = laDayKey(now);
  const out = new Map<number, number>();
  for (const r of rows) {
    if (laDayKey(r.started_at) === today) out.set(r.rule_id, (out.get(r.rule_id) ?? 0) + r.loaded);
  }
  return out;
}

/** The rule object of spec 4.5 (+ notices, open_run, labels). Every text
 *  is computed here; the page draws it verbatim. */
export function ruleView(
  r: RuleRow, x: { loaded_today: number; last_run: RunLite | null; open_run: RunLite | null; cursors: CursorRow[] }, now: Date,
) {
  const techs = strings(parseJson(r.technologies_json, []));
  const countries = strings(parseJson(r.countries_json, []));
  const done = new Set(x.cursors.filter((c) => c.exhausted_at)
    .map((c) => `${c.tech.toLowerCase()}|${fromBuiltWithCountry(c.country) ?? c.country}`));
  const run = x.last_run;
  return {
    id: r.id, name: r.name, campaign_id: r.campaign_id, campaign_name: r.campaign_name,
    brand: r.brand, brand_label: brandLabel(r.brand), workspace: r.workspace,
    technologies: techs, countries, countries_text: ruleCountriesText(countries),
    min_unsent: r.min_unsent, daily_cap: r.daily_cap, require_first_name: r.require_first_name === 1,
    state: r.state, state_label: ruleStateLabel(r.state),
    disabled_reason: r.disabled_reason, disabled_text: ruleDisabledText(r.disabled_reason, r.disabled_detail),
    consecutive_failures: r.consecutive_failures,
    loaded_today: x.loaded_today, cap_left_today: Math.max(0, r.daily_cap - x.loaded_today),
    last_check: r.last_check_result
      ? { result: r.last_check_result, text: ruleCheckText(r.last_check_result), at_text: ageText(r.last_check_at, now) }
      : null,
    last_run: run
      ? { id: run.id, status: run.status, status_label: statusLabel(run.status), loaded: run.loaded,
          at_text: ageText(run.finished_at ?? run.started_at, now) }
      : null,
    open_run: x.open_run ? { id: x.open_run.id, status: x.open_run.status } : null,
    source_left: techs.flatMap((t) => countries.map((c) => ({ tech: t, country: c, exhausted: done.has(`${t.toLowerCase()}|${c}`) }))),
    notices: noticesOf(r.notices_json),
    updated_by: r.updated_by, updated_text: ptDayText(r.updated_at),
  };
}
export type LaRuleView = ReturnType<typeof ruleView>;

/** Live (not deleted) rules as views, oldest first; `onlyId` = that rule
 *  (an empty list when it is missing or deleted). Five reads, one batch. */
export async function readRuleViews(env: Env, now: Date, onlyId?: number): Promise<LaRuleView[]> {
  const where = onlyId == null ? "deleted_at IS NULL" : "id = ? AND deleted_at IS NULL";
  const b = onlyId == null ? [] : [onlyId];
  const live = `rule_id IN (SELECT id FROM lg_la_rules WHERE ${where})`;
  const [rulesRes, lastRes, openRes, curRes] = await env.DB.batch([
    env.DB.prepare(`SELECT ${RULE_COLS} FROM lg_la_rules WHERE ${where} ORDER BY id`).bind(...b),
    env.DB.prepare(`SELECT id, rule_id, status, loaded, started_at, finished_at FROM lg_la_runs
      WHERE id IN (SELECT MAX(id) FROM lg_la_runs WHERE ${live} GROUP BY rule_id)`).bind(...b),
    env.DB.prepare(`SELECT id, rule_id, status, loaded, started_at, finished_at FROM lg_la_runs
      WHERE ${OPEN_SQL} AND ${live} ORDER BY id`).bind(...b),
    env.DB.prepare(`SELECT rule_id, tech, country, exhausted_at FROM lg_la_cursors WHERE ${live}`).bind(...b),
  ]);
  const rules = (rulesRes.results ?? []) as RuleRow[];
  if (!rules.length) return [];
  const loaded = await loadedToday(env, now, onlyId);
  const byRule = <T extends { rule_id: number }>(rows: T[]) => {
    const m = new Map<number, T[]>();
    for (const r of rows) m.set(r.rule_id, [...(m.get(r.rule_id) ?? []), r]);
    return m;
  };
  const last = byRule((lastRes.results ?? []) as RunLite[]);
  const open = byRule((openRes.results ?? []) as RunLite[]);
  const curs = byRule((curRes.results ?? []) as CursorRow[]);
  return rules.map((r) => ruleView(r, {
    loaded_today: loaded.get(r.id) ?? 0,
    last_run: last.get(r.id)?.[0] ?? null,
    open_run: open.get(r.id)?.[0] ?? null,
    cursors: curs.get(r.id) ?? [],
  }, now));
}

/** What the log keeps of a rule as before / after. */
const SNAP_KEYS = [
  "name", "campaign_id", "technologies", "countries", "min_unsent", "daily_cap", "require_first_name",
  "state", "disabled_reason",
] as const;
function snapshot(v: LaRuleView, keys: readonly string[] = SNAP_KEYS): Record<string, unknown> {
  const o = v as unknown as Record<string, unknown>;
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

/** The engine block of the summary and of PUT /engine (spec 4.2). */
export function engineBlock(
  env: Env, row: { value: string | null; updated_by: string | null; updated_at: string | null } | null | undefined,
  workspaces: readonly string[], now: Date,
) {
  const loose = env as unknown as Record<string, unknown>;
  const ws = [...new Set([...BASE_WORKSPACES, ...workspaces.filter(Boolean)])];
  return {
    available: laEngineAvailable(env),
    enabled: laEngineAvailable(env) && row?.value === "on",
    configured: {
      builtwith: isSet(loose.BUILTWITH_API_KEY), elv: isSet(loose.ELV_API_KEY),
      slack: leadAutomationWebhook(env) !== null,
      instantly: Object.fromEntries(ws.map((w) => [w, instantlyKey(env, w) !== null])),
    },
    changed_by: row?.updated_by ?? null,
    changed_text: row ? ageText(row.updated_at, now) : null,
  };
}

/** The rule dialog's reference data (task 22, mockup B): the page holds no
 *  country list, limit or brand rule of its own. Summary key `rule_form`,
 *  sent only while the engine is available. */
export function ruleFormBlock() {
  return {
    demo_countries: [...LA_DEMO_COUNTRIES],
    default_countries: [...LA_ENGLISH_COUNTRIES],
    limits: {
      name_max: LA_RULE_NAME_MAX, tech_max: LA_RULE_TECH_MAX,
      min_unsent_max: LA_RULE_MIN_UNSENT_MAX, daily_cap_max: LA_RULE_DAILY_CAP_MAX,
    },
    texts: {
      technologies_label: `BuiltWith technologies (1 to ${LA_RULE_TECH_MAX})`,
      min_unsent_hint: `Top up when fewer leads than this are waiting. Max ${numText(LA_RULE_MIN_UNSENT_MAX)}.`,
      daily_cap_hint: "Most leads this rule may load per day (Pacific time).",
      check_note: "Checked twice an hour, after the stock sync",
    },
    brand_notes: Object.fromEntries(["cloudpeak", "inlume", "pelicaniq"].map((b) => [b, ruleBrandNote(b)])),
    category_table: {
      status: CATEGORY_TABLE_STATUS,
      text: CATEGORY_TABLE_STATUS === "draft"
        ? "The business-category table these leads are written with is still a draft. Review it before enabling a rule."
        : null,
      notes: [...CATEGORY_TABLE_NOTES],
    },
  };
}

interface CampaignRow { campaign_id: string; name: string; workspace: string; family: string; brand: string; status: number | null }
const readCampaign = (env: Env, id: string) => env.DB.prepare(
  "SELECT campaign_id, name, workspace, family, brand, status FROM sdr_cold_campaigns WHERE campaign_id = ?",
).bind(id).first<CampaignRow>();
/** LEGACY CloudPeak / Inlume / Pelican only (spec 4.5), else null. */
const ruleBrand = (c: CampaignRow): LaBrand | null =>
  c.family === "LEGACY" && LA_RULE_COLD_BRANDS.includes(c.brand) ? laBrandOf(c.brand) : null;

/** AD-7: a rule may not name more new technologies than the period's slot
 *  meter has left. Technologies already counted this period are free.
 *  null = fits; else the 409 to answer. */
async function slotRefusal(env: Env, techs: readonly string[], now: Date): Promise<Response | null> {
  const set = new Map(((await env.DB.prepare(
    "SELECT key, value FROM sdr_settings WHERE key IN ('lead_automation.bw_tech_limit', 'lead_automation.bw_period_day')",
  ).all<{ key: string; value: string }>()).results ?? []).map((s) => [s.key, s.value]));
  const period = techPeriod(now, set.get("lead_automation.bw_period_day"));
  const limit = techSlotLimit(set.get("lead_automation.bw_tech_limit"));
  const used = new Set(((await env.DB.prepare("SELECT tech FROM lg_la_tech_usage WHERE period_start = ?")
    .bind(period.period_start).all<{ tech: string }>()).results ?? []).map((t) => t.tech.toLowerCase()));
  const fresh = techs.filter((t) => !used.has(t.toLowerCase())).length;
  if (fresh === 0 || used.size + fresh <= limit) return null;
  return fail("tech_slots_full", 409, { field: "technologies", used: used.size, limit, new_count: fresh });
}

const INSERT_RULE_SQL = `INSERT INTO lg_la_rules (name, campaign_id, campaign_name, workspace, brand, technologies_json,
  countries_json, min_unsent, daily_cap, require_first_name, state, created_by, updated_by, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'disabled', ?11, ?11, ?12, ?12
  WHERE NOT EXISTS (SELECT 1 FROM lg_la_rules WHERE campaign_id = ?2 AND deleted_at IS NULL) RETURNING id`;
const isUnique = (err: unknown) => /UNIQUE constraint failed/i.test(String(err));

/** POST /api/lead-automation/rules -> 201, created disabled (spec 4.5). */
export async function handleRuleCreate(env: Env, user: SdrUser, request: Request, now: Date = new Date()): Promise<Response> {
  const shut = await gate(env, user, false);
  if (shut) return shut;
  const v = validateRule(await readBody(request));
  if (!v.ok) return fail("invalid_rule", 400, { field: v.field });
  const r = v.rule as LaRuleInput;
  try {
    const camp = await readCampaign(env, r.campaign_id);
    if (!camp) return fail("campaign_not_found", 404);
    const brand = ruleBrand(camp);
    if (!brand) return fail("invalid_rule", 400, { field: "campaign_id" });
    const slots = await slotRefusal(env, r.technologies, now);
    if (slots) return slots;
    const at = now.toISOString();
    const row = await env.DB.prepare(INSERT_RULE_SQL).bind(
      r.name, camp.campaign_id, camp.name, camp.workspace, brand, JSON.stringify(r.technologies),
      JSON.stringify(r.countries), r.min_unsent, r.daily_cap, r.require_first_name ? 1 : 0, user.email, at,
    ).first<{ id: number }>();
    if (!row) return fail("campaign_has_rule", 409);
    const [rule] = await readRuleViews(env, now, row.id);
    await logRuleChange(env, row.id, user.email, "create", { before: null, after: snapshot(rule) }, at);
    return json({ ok: true, rule }, 201);
  } catch (err) {
    if (isUnique(err)) return fail("campaign_has_rule", 409);
    return unavailable("rule_create", err);
  }
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const ruleGone = async (env: Env, id: number) =>
  !(await env.DB.prepare("SELECT 1 AS k FROM lg_la_rules WHERE id = ? AND deleted_at IS NULL").bind(id).first());

/** PUT /api/lead-automation/rules/:id: any subset but campaign_id. A
 *  technology / country change is refused while a run is open (409
 *  run_active, guarded in the UPDATE); the cap and the rest may change. */
export async function handleRuleUpdate(
  env: Env, user: SdrUser, request: Request, id: number, now: Date = new Date(),
): Promise<Response> {
  const shut = await gate(env, user, false);
  if (shut) return shut;
  const v = validateRule(await readBody(request), { partial: true });
  if (!v.ok) return fail("invalid_rule", 400, { field: v.field });
  const p = v.rule;
  if (Object.keys(p).length === 0) return fail("invalid_rule", 400, { field: "body" });
  try {
    const [before] = await readRuleViews(env, now, id);
    if (!before) return fail("not_found", 404);
    const scope = (p.technologies && !sameList(p.technologies, before.technologies))
      || (p.countries && !sameList(p.countries, before.countries));
    if (p.technologies && !sameList(p.technologies, before.technologies)) {
      const slots = await slotRefusal(env, p.technologies, now);
      if (slots) return slots;
    }
    const at = now.toISOString();
    const sets: string[] = [];
    const binds: unknown[] = [];
    const set = (col: string, val: unknown) => { sets.push(`${col} = ?`); binds.push(val); };
    if (p.name !== undefined) set("name", p.name);
    if (p.technologies) set("technologies_json", JSON.stringify(p.technologies));
    if (p.countries) set("countries_json", JSON.stringify(p.countries));
    if (p.min_unsent !== undefined) set("min_unsent", p.min_unsent);
    if (p.daily_cap !== undefined) set("daily_cap", p.daily_cap);
    if (p.require_first_name !== undefined) set("require_first_name", p.require_first_name ? 1 : 0);
    set("updated_by", user.email);
    set("updated_at", at);
    const guard = scope ? ` AND NOT EXISTS (SELECT 1 FROM lg_la_runs WHERE rule_id = ? AND ${OPEN_SQL})` : "";
    const res = await env.DB.prepare(`UPDATE lg_la_rules SET ${sets.join(", ")} WHERE id = ? AND deleted_at IS NULL${guard}`)
      .bind(...binds, id, ...(scope ? [id] : [])).run();
    if (res.meta.changes !== 1) return (await ruleGone(env, id)) ? fail("not_found", 404) : fail("run_active", 409);
    const [rule] = await readRuleViews(env, now, id);
    const a = snapshot(before), b = snapshot(rule);
    const changed = SNAP_KEYS.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    if (changed.length) {
      await logRuleChange(env, id, user.email, "update", { before: snapshot(before, changed), after: snapshot(rule, changed) }, at);
    }
    return json({ ok: true, rule });
  } catch (err) {
    return unavailable("rule_update", err);
  }
}

const readRuleRow = (env: Env, id: number) =>
  env.DB.prepare(`SELECT ${RULE_COLS} FROM lg_la_rules WHERE id = ? AND deleted_at IS NULL`).bind(id).first<RuleRow>();

/** Does the condition that auto-disabled the rule still hold (spec 7.2)?
 *  Bounce: the 24h figure still judges "disable" (AD-2). A stored figure
 *  older than LA_BOUNCE_REFRESH_MIN is re-read first (one bounded GET for
 *  this campaign); a failed re-read keeps the stored figure
 *  (fail closed). No figure at all = nothing holds. Auto-pause:
 *  the campaign row still has an auto-paused status. Three failures leave
 *  nothing to re-check, so re-enabling is allowed (test-plan GAP-2). */
async function causeHolds(env: Env, r: RuleRow, now: Date): Promise<boolean> {
  if (r.disabled_reason === "bounce_rate") {
    const b = await env.DB.prepare(`SELECT b.sent_24h, b.bounced_24h, b.checked_at, c.workspace FROM lg_la_bounce_24h b
      LEFT JOIN sdr_cold_campaigns c ON c.campaign_id = b.campaign_id WHERE b.campaign_id = ?`)
      .bind(r.campaign_id).first<{ sent_24h: number; bounced_24h: number; checked_at: string; workspace: string | null }>();
    if (!b) return false;
    let fig = { sent: b.sent_24h, bounced: b.bounced_24h };
    if (now.getTime() - Date.parse(b.checked_at) >= LA_BOUNCE_REFRESH_MIN * 60_000) {
      const res = await readBounce24h(env, b.workspace || r.workspace, [r.campaign_id], now);
      const g = res.ok ? res.got.find((x) => x.id === r.campaign_id) : undefined;
      if (g) fig = g;
      else console.warn(`${LOG} enable_bounce_read_failed ${JSON.stringify({ rule_id: r.id, error: res.ok ? "missing" : res.why })}`);
    }
    return bounceJudgement(fig.bounced, fig.sent) === "disable";
  }
  if (r.disabled_reason === "campaign_auto_paused") {
    const c = await env.DB.prepare("SELECT status FROM sdr_cold_campaigns WHERE campaign_id = ?")
      .bind(r.campaign_id).first<{ status: number | null }>();
    return !!c && c.status != null && LA_AUTO_PAUSED_STATUSES.includes(c.status);
  }
  return false;
}

/** POST /rules/:id/enable {confirm:true}. Clears the auto-disable reason and
 *  restarts the failure count (GAP-2: re-enabling after three failed runs
 *  resets consecutive_failures to 0). */
export async function handleRuleEnable(
  env: Env, user: SdrUser, request: Request, id: number, now: Date = new Date(),
): Promise<Response> {
  const shut = await gate(env, user, true);
  if (shut) return shut;
  if (asObj(await readBody(request))?.confirm !== true) return fail("confirm_required", 400);
  try {
    const r = await readRuleRow(env, id);
    if (!r) return fail("not_found", 404);
    if (r.state === "enabled") return json({ ok: true, rule: (await readRuleViews(env, now, id))[0] });
    if (!hasCategoryTable(r.brand as LaBrand)) return fail("category_table_missing", 409);
    if (r.disabled_reason && (await causeHolds(env, r, now))) {
      return fail("cause_still_present", 409, { reason: r.disabled_reason });
    }
    const at = now.toISOString();
    const res = await env.DB.prepare(`UPDATE lg_la_rules SET state = 'enabled', disabled_reason = NULL,
      disabled_detail = NULL, consecutive_failures = 0, updated_by = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL AND state = ?`).bind(user.email, at, id, r.state).run();
    if (res.meta.changes !== 1) return fail("rule_changed", 409);
    const [rule] = await readRuleViews(env, now, id);
    await logRuleChange(env, id, user.email, "enable", {
      before: { state: r.state, disabled_reason: r.disabled_reason, consecutive_failures: r.consecutive_failures },
      after: { state: "enabled", disabled_reason: null, consecutive_failures: 0 },
    }, at);
    return json({ ok: true, rule });
  } catch (err) {
    return unavailable("rule_enable", err);
  }
}

/** POST /rules/:id/disable. An auto-disable reason is KEPT, so a later
 *  enable still checks that its cause is gone. An open run is not touched
 *  here: the engine ends it skipped / rule_disabled before its next chunk. */
export async function handleRuleDisable(env: Env, user: SdrUser, id: number, now: Date = new Date()): Promise<Response> {
  const shut = await gate(env, user, true);
  if (shut) return shut;
  try {
    const r = await readRuleRow(env, id);
    if (!r) return fail("not_found", 404);
    if (r.state !== "disabled") {
      const at = now.toISOString();
      const res = await env.DB.prepare(`UPDATE lg_la_rules SET state = 'disabled', updated_by = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL AND state = ?`).bind(user.email, at, id, r.state).run();
      if (res.meta.changes !== 1) return fail("rule_changed", 409);
      await logRuleChange(env, id, user.email, "disable", { before: { state: r.state }, after: { state: "disabled" } }, at);
    }
    return json({ ok: true, rule: (await readRuleViews(env, now, id))[0] });
  } catch (err) {
    return unavailable("rule_disable", err);
  }
}

/** DELETE /rules/:id: soft delete (deleted_at); past runs keep rule_id and
 *  still show the rule's name. Refused while a run is open. */
export async function handleRuleDelete(env: Env, user: SdrUser, id: number, now: Date = new Date()): Promise<Response> {
  const shut = await gate(env, user, false);
  if (shut) return shut;
  try {
    const [before] = await readRuleViews(env, now, id);
    if (!before) return fail("not_found", 404);
    const at = now.toISOString();
    const res = await env.DB.prepare(`UPDATE lg_la_rules SET deleted_at = ?1, state = 'disabled', updated_by = ?2,
      updated_at = ?1 WHERE id = ?3 AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM lg_la_runs WHERE rule_id = ?3 AND ${OPEN_SQL})`).bind(at, user.email, id).run();
    if (res.meta.changes !== 1) return (await ruleGone(env, id)) ? fail("not_found", 404) : fail("run_active", 409);
    await logRuleChange(env, id, user.email, "delete", { before: snapshot(before), after: null }, at);
    return json({ ok: true });
  } catch (err) {
    return unavailable("rule_delete", err);
  }
}

/** `la_<time base36><80 random bits>`: unique and time-ordered, like the
 *  spec's la_<ULID>; matches lacore LA_RUN_KEY_RE. */
export function engineRunKey(now: Date): string {
  const rnd = [...crypto.getRandomValues(new Uint8Array(10))].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `la_${now.getTime().toString(36)}${rnd}`;
}

/** One queued engine run, snapshotting the rule row in the same statement.
 *  The rule must still be live and enabled and have no open run, so two
 *  concurrent requests (or Run now racing evaluateRules) make one row.
 *  started_at is set at INSERT (the run log keyset needs it). */
const QUEUE_RUN_SQL = `INSERT INTO lg_la_runs (run_key, origin, "trigger", rule_id, campaign_id, campaign_name, workspace,
  brand, source, technologies_json, countries_json, status, next_attempt_at, started_at, created_at)
  SELECT ?1, 'engine', 'manual', r.id, r.campaign_id, ?2, r.workspace, r.brand, 'builtwith', r.technologies_json,
  r.countries_json, 'queued', ?3, ?3, ?3 FROM lg_la_rules r
  WHERE r.id = ?4 AND r.deleted_at IS NULL AND r.state = 'enabled'
  AND NOT EXISTS (SELECT 1 FROM lg_la_runs WHERE rule_id = ?4 AND ${OPEN_SQL}) RETURNING id`;

/** POST /rules/:id/run {confirm:true} -> 202 {run_id}: a queued manual run
 *  (it ignores the stock threshold). Refusals in spec order. */
export async function handleRuleRun(
  env: Env, user: SdrUser, request: Request, id: number, now: Date = new Date(),
): Promise<Response> {
  const shut = await gate(env, user, true);
  if (shut) return shut;
  if (asObj(await readBody(request))?.confirm !== true) return fail("confirm_required", 400);
  try {
    const r = await readRuleRow(env, id);
    if (!r) return fail("not_found", 404);
    const sw = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(LA_ENGINE_KEY).first<{ value: string }>();
    if (sw?.value !== "on") return fail("engine_off", 409);
    if (r.state !== "enabled") return fail("rule_disabled", 409);
    const open = await env.DB.prepare(`SELECT id FROM lg_la_runs WHERE rule_id = ? AND ${OPEN_SQL} LIMIT 1`).bind(id).first();
    if (open) return fail("run_active", 409);
    if (((await loadedToday(env, now, id)).get(id) ?? 0) >= r.daily_cap) return fail("daily_cap_reached", 409);
    const camp = await readCampaign(env, r.campaign_id);
    if (!camp || camp.status !== 1) return fail("campaign_not_active", 409);
    // m4: the latest stored 24h bounce is >= 8% of >= 300.
    const b = await env.DB.prepare("SELECT sent_24h, bounced_24h FROM lg_la_bounce_24h WHERE campaign_id = ?")
      .bind(r.campaign_id).first<{ sent_24h: number; bounced_24h: number }>();
    if (b && bounceJudgement(b.bounced_24h, b.sent_24h) === "disable") return fail("bounce_rate", 409);
    // M1: today's EmailListVerify ceiling for the rule.
    if ((await elvRoom(env, id, r.daily_cap, now)).room <= 0) return fail("elv_ceiling_reached", 409);
    const at = now.toISOString();
    const row = await env.DB.prepare(QUEUE_RUN_SQL).bind(engineRunKey(now), camp.name, at, id).first<{ id: number }>();
    if (!row) return fail("run_active", 409);
    // The engine's own "created" wording (lacore eventText, origin engine):
    // "Run queued by <who> (Run now)." -- never "Run reported".
    await env.DB.batch([
      env.DB.prepare("UPDATE lg_la_rules SET last_run_id = ? WHERE id = ?").bind(row.id, id),
      env.DB.prepare("INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) VALUES (?, 'created', NULL, ?, ?)")
        .bind(row.id, JSON.stringify({ origin: "engine", trigger: "manual", by: user.email }), at),
    ]);
    await logRuleChange(env, id, user.email, "run", { before: null, after: { run_id: row.id, trigger: "manual" } }, at);
    return json({ ok: true, run_id: row.id }, 202);
  } catch (err) {
    return unavailable("rule_run", err);
  }
}

const SETTING_UPSERT_SQL = `INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`;
const ENGINE_WS_SQL = `SELECT DISTINCT workspace FROM sdr_cold_campaigns WHERE family = 'LEGACY'
  AND brand IN (${LA_RULE_COLD_BRANDS.map((b) => `'${b}'`).join(", ")})`;

/** Names (never values) of what the engine needs and lacks: BuiltWith, ELV
 *  and the Instantly key of every workspace with a live rule. */
async function missingConfig(env: Env): Promise<string[]> {
  const loose = env as unknown as Record<string, unknown>;
  const missing: string[] = [];
  if (!isSet(loose.BUILTWITH_API_KEY)) missing.push("builtwith");
  if (!isSet(loose.ELV_API_KEY)) missing.push("elv");
  const ws = ((await env.DB.prepare("SELECT DISTINCT workspace FROM lg_la_rules WHERE deleted_at IS NULL ORDER BY workspace")
    .all<{ workspace: string }>()).results ?? []).map((w) => w.workspace);
  for (const w of ws) if (instantlyKey(env, w) === null) missing.push(`instantly_${w}`);
  return missing;
}

/** PUT /api/lead-automation/engine {enabled, confirm}. ON needs confirm and
 *  every upstream key (409 not_configured + missing[]); OFF needs neither.
 *  The setting, its sdr_settings_log row and the rule-log row (rule_id
 *  null) land in one batch, only when the value changes. */
export async function handleEngineSwitch(env: Env, user: SdrUser, request: Request, now: Date = new Date()): Promise<Response> {
  const shut = await gate(env, user, true);
  if (shut) return shut;
  const body = asObj(await readBody(request));
  if (!body || typeof body.enabled !== "boolean") return fail("invalid_body", 400, { field: "enabled" });
  if (body.enabled && body.confirm !== true) return fail("confirm_required", 400);
  try {
    if (body.enabled) {
      const missing = await missingConfig(env);
      if (missing.length) return fail("not_configured", 409, { missing });
    }
    const cur = await env.DB.prepare("SELECT value, updated_by, updated_at FROM sdr_settings WHERE key = ?")
      .bind(LA_ENGINE_KEY).first<{ value: string; updated_by: string | null; updated_at: string | null }>();
    const from = cur?.value ?? null;
    const to = body.enabled ? "on" : "off";
    const at = now.toISOString();
    if (from !== to) {
      await env.DB.batch([
        env.DB.prepare(SETTING_UPSERT_SQL).bind(LA_ENGINE_KEY, to, user.email, at),
        env.DB.prepare("INSERT INTO sdr_settings_log (key, from_value, to_value, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)")
          .bind(LA_ENGINE_KEY, from, to, user.email, at),
        ruleLogStmt(env, null, user.email, body.enabled ? "engine_on" : "engine_off", { before: from, after: to }, at),
      ]);
    }
    const row = from !== to ? { value: to, updated_by: user.email, updated_at: at } : cur;
    const ws = ((await env.DB.prepare(ENGINE_WS_SQL).all<{ workspace: string }>()).results ?? []).map((w) => w.workspace);
    return json({ ok: true, engine: engineBlock(env, row, ws, now) });
  } catch (err) {
    return unavailable("engine_switch", err);
  }
}
