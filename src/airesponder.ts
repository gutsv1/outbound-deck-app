// AI reply drafts (2026-12-01): the configuration API behind the AI Responder
// page (spec 4.7 to 4.10). The master switch, what qualifies, the daily cap
// and the knowledge base the drafting agent may quote.
//
// INVARIANT: this file decides what the drafting agent is ALLOWED to do and
// never does any of it. It reads and writes D1 and reads `env`; it makes no
// outbound request at all (AID-RT-032), so opening or saving the page can
// never create a card, and `connection` is an answer about configuration,
// not a live probe.
//
// Rules this file holds:
//  - Imports ONLY ./types, ./users and ./aidraftcore. No fetch anywhere.
//  - Admin gate is the first line of every handler (Super Admin and Admin).
//    The router's page gate is a second layer, not the only one.
//  - No secret value leaves: `connection.missing` holds the NAMES of unset
//    settings, the rest are booleans (AID-RT-031).
//  - Turning ON needs `confirm: true`, a configured JetHatch and at least one
//    active entry. Turning OFF needs nothing, so it can never be blocked.
//  - D1 has no transactions, so the guards ride inside the one statement:
//    the switch upsert carries "an active entry exists", the entry insert
//    carries the 200 limit, and delete / deactivate carry "not the last
//    active entry while the switch is on". JS re-reads only to pick the code.
//  - Every change is logged with the actor's email: settings in
//    sdr_settings_log AND sdr_ai_config_log, entries in sdr_ai_config_log.
//    Log writes never throw: a failed history row must not undo a stored
//    change, least of all a switch to OFF.
//  - Never throws on the request path: bad input is 400, D1 failure is 503.

import type { Env, SdrUser } from "./types";
import { AIDRAFT_KB_ENTRY_MAX_CHARS } from "./types";
import { effectiveRole, isAdminRole } from "./users";
import {
  AIDRAFT_DAILY_CAP_MAX, DEFAULT_DRAFT_WORKSPACES, DRAFT_TYPE_OPTIONS, KB_CATEGORIES, KB_SCOPES,
  parseAiSettings,
} from "./aidraftcore";

const TAG = "sdr_airesponder";
const KB_TITLE_MAX = 120;
const KB_LIMIT = 200;
const CAMPAIGNS_MAX = 20;
const CAMPAIGN_FRAGMENT_MAX = 80;
const DETAIL_MAX = 2000;
/** What the page offers: everything but the locked types, and the workspaces
 *  this page can scope to. `options` below is built from these, and the GET
 *  response filters the stored settings through them so both agree. */
const DRAFT_TYPE_KEYS = DRAFT_TYPE_OPTIONS.filter((t) => !t.locked).map((t) => t.key);
const WORKSPACE_KEYS = KB_SCOPES.filter((s) => DEFAULT_DRAFT_WORKSPACES.includes(s.key)).map((s) => s.key);
const USED_WINDOW_DAYS = 7;
/** The settings that must all be set before a card can be created and its
 *  callback accepted. Names only: these are what `missing` may contain. */
const REQUIRED_CONFIG = ["JETHATCH_API_KEY", "AIDRAFT_BOARD_ID", "AIDRAFT_AGENT_ID", "AIDRAFT_INGEST_TOKEN"] as const;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function bad(field: string): Response { return json({ ok: false, error: "bad_input", field }, 400); }
function unavailable(err: unknown): Response {
  console.warn(`${TAG}_unavailable ${String(err).slice(0, 200)}`);
  return json({ ok: false, error: "airesponder_unavailable" }, 503);
}

/** The JSON object of the request, or null when it is anything else. */
async function readObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** NAMES of the unset settings (blank counts as unset). Never a value. */
function missingConfig(env: Env): string[] {
  const values = env as unknown as Record<string, unknown>;
  return REQUIRED_CONFIG.filter((name) => {
    const v = values[name];
    return typeof v !== "string" || v.trim() === "";
  });
}

// Title-grade text: no control characters at all. Content may hold line
// breaks and tabs (it is plain text the admin pastes), nothing else.
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_BREAKS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function clipDeep(v: unknown, n: number): unknown {
  if (typeof v === "string") return v.length > n ? `${v.slice(0, n)}…` : v;
  if (Array.isArray(v)) return v.map((x) => clipDeep(x, n));
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipDeep(x, n)]));
  }
  return v;
}
/** Log detail as JSON of at most DETAIL_MAX chars: long strings (entry
 *  content, a long campaign list) are shortened until it fits. */
function detailJson(detail: unknown): string {
  for (const n of [300, 120, 40, 10]) {
    const s = JSON.stringify(clipDeep(detail, n));
    if (s.length <= DETAIL_MAX) return s;
  }
  return JSON.stringify({ truncated: true });
}

/** NEVER THROWS. One sdr_ai_config_log row. */
async function logConfig(env: Env, actor: string, action: string, target: string, detail: unknown, at: string): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_ai_config_log (actor_email, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(actor, action, target, detailJson(detail), at).run();
  } catch (err) {
    console.warn(`${TAG}_config_log_failed ${String(err).slice(0, 200)}`);
  }
}

/** NEVER THROWS. A setting change in both histories (spec 4.8). */
async function logSetting(env: Env, actor: string, key: string, from: string | null, to: string, at: string): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_settings_log (key, from_value, to_value, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(key, from, to, actor, at).run();
  } catch (err) {
    console.warn(`${TAG}_settings_log_failed ${String(err).slice(0, 200)}`);
  }
  await logConfig(env, actor, "settings_changed", key, { before: from, after: to }, at);
}

interface SettingFull { key: string; value: string | null; updated_by: string | null; updated_at: string | null }
async function readSettingRows(env: Env): Promise<SettingFull[]> {
  const res = await env.DB.prepare(
    "SELECT key, value, updated_by, updated_at FROM sdr_settings WHERE key LIKE 'ai_responder.%'",
  ).all<SettingFull>();
  return res.results ?? [];
}

interface KbRow {
  id: number; title: string; category: string; scope: string; content: string;
  active: number; updated_at: string; updated_by: string | null;
}
const KB_COLUMNS = "id, title, category, scope, content, active, updated_at, updated_by";
function kbView(r: KbRow, used: number) {
  return {
    id: r.id, title: r.title, category: r.category, scope: r.scope, content: r.content,
    active: r.active === 1, used_7d: used, updated_at: r.updated_at, updated_by: r.updated_by,
  };
}
async function readKbRow(env: Env, id: number): Promise<KbRow | null> {
  return env.DB.prepare(`SELECT ${KB_COLUMNS} FROM sdr_ai_kb WHERE id = ? AND deleted_at IS NULL`).bind(id).first<KbRow>();
}

/** Entry id -> drafts of the last 7 days whose kb_used names it (AID-RT-033).
 *  A kb_used that is not JSON counts for nothing instead of failing the page. */
async function usedCounts(env: Env, now: Date, onlyId?: number): Promise<Map<number, number>> {
  const since = new Date(now.getTime() - USED_WINDOW_DAYS * 86_400_000).toISOString();
  const res = await env.DB.prepare(
    "SELECT j.value AS id, COUNT(DISTINCT d.id) AS n FROM sdr_ai_drafts d, " +
      "json_each(CASE WHEN json_valid(d.kb_used) THEN d.kb_used ELSE '[]' END) j " +
      "WHERE d.kb_used IS NOT NULL AND d.created_at >= ? AND (? IS NULL OR j.value = ?) GROUP BY j.value",
  ).bind(since, onlyId ?? null, onlyId ?? null).all<{ id: unknown; n: number }>();
  const out = new Map<number, number>();
  for (const r of res.results ?? []) if (typeof r.id === "number") out.set(r.id, Number(r.n) || 0);
  return out;
}

/** The GET body (spec 4.7). Also the answer to a settings PUT. Throws on a
 *  D1 failure; the handlers turn that into 503. */
async function buildView(env: Env, now: Date): Promise<Record<string, unknown>> {
  const rows = await readSettingRows(env);
  const settings = parseAiSettings(rows);
  const switchRow = rows.find((r) => r.key === "ai_responder.enabled");
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  // The cap counts cards created in the UTC day; the status tiles count the
  // attempts opened in the same day.
  const today = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM sdr_ai_drafts WHERE card_created_at >= ?1) AS cards, " +
      "COALESCE(SUM(status = 'ready'), 0) AS ready, COALESCE(SUM(status IN ('queued', 'drafting')), 0) AS drafting, " +
      "COALESCE(SUM(status = 'refused'), 0) AS refused, COALESCE(SUM(status = 'failed'), 0) AS failed, " +
      "(SELECT MAX(card_created_at) FROM sdr_ai_drafts) AS last_card_at " +
      "FROM sdr_ai_drafts WHERE created_at >= ?1",
  ).bind(dayStart).first<{ cards: number; ready: number; drafting: number; refused: number; failed: number; last_card_at: string | null }>();
  // The newest attempt that got past the queue: its error when it failed,
  // null once a later attempt worked.
  const newest = await env.DB.prepare(
    "SELECT status, error FROM sdr_ai_drafts WHERE status IN ('drafting', 'ready', 'refused', 'failed') ORDER BY id DESC LIMIT 1",
  ).first<{ status: string; error: string | null }>();
  const kbRows = await env.DB.prepare(
    `SELECT ${KB_COLUMNS} FROM sdr_ai_kb WHERE deleted_at IS NULL ORDER BY id ASC`,
  ).all<KbRow>();
  const used = await usedCounts(env, now);
  const missing = missingConfig(env);
  return {
    ok: true,
    settings: {
      enabled: settings.enabled,
      enabled_by: settings.enabled ? switchRow?.updated_by ?? null : null,
      enabled_at: settings.enabled ? switchRow?.updated_at ?? null : null,
      // Report what can actually take effect, not what the row happens to say.
      // A locked type (or a workspace this build does not offer) written into
      // the setting by hand is never used, so showing it ticked would be a
      // lie (finding c).
      types: settings.types.filter((k) => DRAFT_TYPE_KEYS.includes(k)),
      workspaces: settings.workspaces.filter((k) => WORKSPACE_KEYS.includes(k)),
      campaigns: settings.campaigns,
      daily_cap: settings.daily_cap,
    },
    options: {
      types: DRAFT_TYPE_OPTIONS,
      workspaces: KB_SCOPES.filter((s) => WORKSPACE_KEYS.includes(s.key)),
      categories: KB_CATEGORIES,
    },
    connection: {
      configured: missing.length === 0, missing,
      board_id_set: !missing.includes("AIDRAFT_BOARD_ID"), agent_id_set: !missing.includes("AIDRAFT_AGENT_ID"),
      last_card_at: today?.last_card_at ?? null,
      last_error: newest && newest.status === "failed" ? (newest.error ?? "failed").slice(0, 200) : null,
    },
    today: {
      cards: Number(today?.cards) || 0, ready: Number(today?.ready) || 0, drafting: Number(today?.drafting) || 0,
      refused: Number(today?.refused) || 0, failed: Number(today?.failed) || 0, cap: settings.daily_cap,
    },
    kb: (kbRows.results ?? []).map((r) => kbView(r, used.get(r.id) ?? 0)),
  };
}

export async function handleAiResponderGet(env: Env, user: SdrUser, now: Date = new Date()): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return json({ ok: false, error: "admin_required" }, 403);
  try {
    return json(await buildView(env, now));
  } catch (err) {
    return unavailable(err);
  }
}

// ── Settings (spec 4.8) ─────────────────────────────────────────────────────

/** A list of known keys, lower-cased and de-duplicated, or null when the
 *  value is not such a list. An empty list is valid (nothing ticked). */
function keyList(v: unknown, allowed: readonly string[]): string[] | null {
  if (!Array.isArray(v) || v.length > allowed.length * 2) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") return null;
    const key = item.trim().toLowerCase();
    if (!allowed.includes(key)) return null;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

function campaignList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > CAMPAIGNS_MAX) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || item.length > CAMPAIGN_FRAGMENT_MAX || CONTROL_ANY.test(item)) return null;
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

const UPSERT_TAIL =
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at";
const UPSERT_SQL = `INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ${UPSERT_TAIL}`;
/** The switch to ON carries its own precondition: it lands only while an
 *  active entry exists, whatever a concurrent delete did after our read. */
const ENABLE_SQL =
  "INSERT INTO sdr_settings (key, value, updated_by, updated_at) SELECT ?, ?, ?, ? " +
  `WHERE EXISTS (SELECT 1 FROM sdr_ai_kb WHERE deleted_at IS NULL AND active = 1) ${UPSERT_TAIL}`;
const SWITCH_KEY = "ai_responder.enabled";

export async function handleAiResponderSettings(env: Env, user: SdrUser, request: Request, now: Date = new Date()): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return json({ ok: false, error: "admin_required" }, 403);
  const body = await readObject(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);
  // Everything is validated before the first write, so a refused request
  // stores nothing (AID-RT-022).
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return bad("enabled");
  if (body.enabled === true && body.confirm !== true) return json({ ok: false, error: "confirm_required" }, 400);
  const next = new Map<string, string>();
  if (body.types !== undefined) {
    const list = keyList(body.types, DRAFT_TYPE_OPTIONS.filter((o) => !o.locked).map((o) => o.key));
    if (!list) return bad("types");
    next.set("ai_responder.types", JSON.stringify(list));
  }
  if (body.workspaces !== undefined) {
    const list = keyList(body.workspaces, DEFAULT_DRAFT_WORKSPACES);
    if (!list) return bad("workspaces");
    next.set("ai_responder.workspaces", JSON.stringify(list));
  }
  if (body.campaigns !== undefined) {
    const list = campaignList(body.campaigns);
    if (!list) return bad("campaigns");
    next.set("ai_responder.campaigns", JSON.stringify(list));
  }
  if (body.daily_cap !== undefined) {
    const cap = body.daily_cap;
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > AIDRAFT_DAILY_CAP_MAX) return bad("daily_cap");
    next.set("ai_responder.daily_cap", String(cap));
  }
  try {
    const rows = await readSettingRows(env);
    const raw = new Map(rows.map((r) => [r.key, r.value]));
    const current = parseAiSettings(rows);
    const effective = new Map<string, string>([
      ["ai_responder.types", JSON.stringify(current.types)],
      ["ai_responder.workspaces", JSON.stringify(current.workspaces)],
      ["ai_responder.campaigns", JSON.stringify(current.campaigns)],
      ["ai_responder.daily_cap", String(current.daily_cap)],
    ]);
    const turningOn = body.enabled === true && !current.enabled;
    // An unreadable stored value already reads as OFF; an explicit OFF also
    // rewrites it to the literal.
    const turningOff = body.enabled === false && raw.get(SWITCH_KEY) !== "off";
    if (turningOn) {
      const missing = missingConfig(env);
      if (missing.length > 0) return json({ ok: false, error: "jethatch_unconfigured", missing }, 409);
      const active = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM sdr_ai_kb WHERE deleted_at IS NULL AND active = 1",
      ).first<{ n: number }>();
      if (!active || !active.n) return json({ ok: false, error: "kb_empty" }, 422);
    }
    const at = now.toISOString();
    const actor = user.email;
    // OFF lands first and ON lands last, so a failure part-way through can
    // only leave the switch off.
    if (turningOff) {
      await env.DB.prepare(UPSERT_SQL).bind(SWITCH_KEY, "off", actor, at).run();
      await logSetting(env, actor, SWITCH_KEY, raw.get(SWITCH_KEY) ?? null, "off", at);
    }
    for (const [key, value] of next) {
      if (effective.get(key) === value) continue;
      await env.DB.prepare(UPSERT_SQL).bind(key, value, actor, at).run();
      await logSetting(env, actor, key, raw.get(key) ?? null, value, at);
    }
    if (turningOn) {
      const res = await env.DB.prepare(ENABLE_SQL).bind(SWITCH_KEY, "on", actor, at).run();
      if (res.meta.changes !== 1) return json({ ok: false, error: "kb_empty" }, 422);
      await logSetting(env, actor, SWITCH_KEY, raw.get(SWITCH_KEY) ?? null, "on", at);
      console.log(`${TAG} enabled ${JSON.stringify({ by: actor })}`);
    }
    return json(await buildView(env, now));
  } catch (err) {
    return unavailable(err);
  }
}

// ── Knowledge base (spec 4.9) ───────────────────────────────────────────────

interface KbInput { title: string; category: string; scope: string; content: string; active: boolean }

/** A valid entry, or the name of the first bad field. `base` is the stored
 *  entry on update: a field the request leaves out keeps its value. */
function kbInput(body: Record<string, unknown>, base: KbRow | null): KbInput | string {
  const pick = (k: keyof KbInput): unknown => (body[k] !== undefined ? body[k] : base ? (k === "active" ? base.active === 1 : base[k]) : undefined);
  const title = pick("title");
  if (typeof title !== "string" || CONTROL_ANY.test(title)) return "title";
  const t = title.trim();
  if (t.length < 1 || t.length > KB_TITLE_MAX) return "title";
  const category = pick("category");
  if (typeof category !== "string" || !KB_CATEGORIES.some((c) => c.key === category)) return "category";
  const scope = pick("scope");
  if (typeof scope !== "string" || !KB_SCOPES.some((s) => s.key === scope)) return "scope";
  const content = pick("content");
  if (typeof content !== "string" || CONTROL_EXCEPT_BREAKS.test(content)) return "content";
  const c = content.trim();
  if (c.length < 1 || c.length > AIDRAFT_KB_ENTRY_MAX_CHARS) return "content";
  const active = pick("active") ?? true;
  if (typeof active !== "boolean") return "active";
  return { title: t, category, scope, content: c, active };
}

/** True inside SQL when the switch is on and at most one active entry is
 *  left. COALESCE matters: a missing switch row must read as off, not NULL,
 *  or the whole WHERE would go NULL and refuse every write. */
const LAST_ACTIVE_SQL =
  `(COALESCE((SELECT value FROM sdr_settings WHERE key = '${SWITCH_KEY}'), 'off') = 'on' ` +
  "AND (SELECT COUNT(*) FROM sdr_ai_kb WHERE deleted_at IS NULL AND active = 1) <= 1)";

const logView = (r: KbInput | KbRow) => ({
  title: r.title, category: r.category, scope: r.scope, content: r.content,
  active: typeof r.active === "boolean" ? r.active : r.active === 1,
});

export async function handleAiKbCreate(env: Env, user: SdrUser, request: Request, now: Date = new Date()): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return json({ ok: false, error: "admin_required" }, 403);
  const body = await readObject(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);
  const input = kbInput(body, null);
  if (typeof input === "string") return bad(input);
  try {
    const at = now.toISOString();
    const res = await env.DB.prepare(
      "INSERT INTO sdr_ai_kb (title, category, scope, content, active, created_by, updated_by, created_at, updated_at) " +
        "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM sdr_ai_kb WHERE deleted_at IS NULL) < ?",
    ).bind(input.title, input.category, input.scope, input.content, input.active ? 1 : 0, user.email, user.email, at, at, KB_LIMIT).run();
    if (res.meta.changes !== 1) return json({ ok: false, error: "kb_limit" }, 409);
    const id = Number(res.meta.last_row_id);
    await logConfig(env, user.email, "kb_created", `kb:${id}`, { after: logView(input) }, at);
    const row = await readKbRow(env, id);
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    return json({ ok: true, entry: kbView(row, 0) });
  } catch (err) {
    return unavailable(err);
  }
}

export async function handleAiKbUpdate(env: Env, user: SdrUser, request: Request, id: number, now: Date = new Date()): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return json({ ok: false, error: "admin_required" }, 403);
  const body = await readObject(request);
  if (!body) return json({ ok: false, error: "bad_json" }, 400);
  try {
    const before = await readKbRow(env, id);
    if (!before) return json({ ok: false, error: "not_found" }, 404);
    const input = kbInput(body, before);
    if (typeof input === "string") return bad(input);
    const at = now.toISOString();
    const active = input.active ? 1 : 0;
    // The guard reads the stored `active`, not the one we read above: only a
    // real 1 -> 0 on the last active entry is refused.
    const res = await env.DB.prepare(
      "UPDATE sdr_ai_kb SET title = ?, category = ?, scope = ?, content = ?, active = ?, updated_by = ?, updated_at = ? " +
        `WHERE id = ? AND deleted_at IS NULL AND NOT (active = 1 AND ? = 0 AND ${LAST_ACTIVE_SQL})`,
    ).bind(input.title, input.category, input.scope, input.content, active, user.email, at, id, active).run();
    if (res.meta.changes !== 1) {
      const still = await readKbRow(env, id);
      return still ? json({ ok: false, error: "last_active_entry" }, 409) : json({ ok: false, error: "not_found" }, 404);
    }
    await logConfig(env, user.email, "kb_updated", `kb:${id}`, { before: logView(before), after: logView(input) }, at);
    const row = await readKbRow(env, id);
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    return json({ ok: true, entry: kbView(row, (await usedCounts(env, now, id)).get(id) ?? 0) });
  } catch (err) {
    return unavailable(err);
  }
}

export async function handleAiKbDelete(env: Env, user: SdrUser, id: number, now: Date = new Date()): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return json({ ok: false, error: "admin_required" }, 403);
  try {
    const before = await readKbRow(env, id);
    if (!before) return json({ ok: false, error: "not_found" }, 404);
    const at = now.toISOString();
    // Soft delete: old drafts can still name the entry they used.
    const res = await env.DB.prepare(
      "UPDATE sdr_ai_kb SET deleted_at = ?, updated_by = ?, updated_at = ? " +
        `WHERE id = ? AND deleted_at IS NULL AND NOT (active = 1 AND ${LAST_ACTIVE_SQL})`,
    ).bind(at, user.email, at, id).run();
    if (res.meta.changes !== 1) {
      const still = await readKbRow(env, id);
      return still ? json({ ok: false, error: "last_active_entry" }, 409) : json({ ok: false, error: "not_found" }, 404);
    }
    await logConfig(env, user.email, "kb_deleted", `kb:${id}`, { before: logView(before) }, at);
    return json({ ok: true, id });
  } catch (err) {
    return unavailable(err);
  }
}
