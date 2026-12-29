/*
 * Fleet directives read side. This module turns the existing fleet snapshot
 * into safe, admin-visible targets without making an upstream call. Delivery
 * is the later write-side task; this side validates browser input and exposes
 * the exact availability/cooldown state it will use.
 */
import type { Env, SdrUser } from "./types";
import {
  DIRECTIVE_COOLDOWN_MINUTES,
  DIRECTIVE_DAILY_CAP,
  DIRECTIVE_EXCERPT_CHARS,
  DIRECTIVE_HISTORY_CAP,
  DIRECTIVE_MAX_BYTES,
  DIRECTIVE_SEND_GAP_MS,
  SNAPSHOT_STALE_MINUTES,
  type SdrDirective,
  DIRECTIVE_UNCONFIRMED,
  type SdrDirectiveDelivery,
  type SdrDirectiveDeliveryBy,
} from "./types";
import {
  EXCLUDED_AGENT_IDS,
  isOrchestratorSession,
  readFleetRow,
  recordFleetError,
  selectFleet,
  type FleetSnapshot,
} from "./agents";
import { readRunSamples, type RunSample } from "./runstate";
import { isConfigured, postSessionMessage } from "./jethatch";
const TAG = "sdr_directive";
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export type DirectiveValidation =
  | { ok: true; body: string; targets: "all" | string[] }
  | { ok: false; error: string; extra?: Record<string, unknown> };

const bytes = (value: string) => new TextEncoder().encode(value).byteLength;

export function validateDirective(input: {
  body?: unknown;
  targets?: unknown;
  confirmed?: unknown;
}): DirectiveValidation {
  if (input.confirmed !== true) return { ok: false, error: "confirmation_required" };
  if (typeof input.body !== "string") return { ok: false, error: "directive_empty" };
  if (!input.body.trim()) return { ok: false, error: "directive_empty" };
  const size = bytes(input.body);
  if (size > DIRECTIVE_MAX_BYTES) {
    return { ok: false, error: "directive_too_long", extra: { max_bytes: DIRECTIVE_MAX_BYTES, bytes: size } };
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.body)) {
    return { ok: false, error: "directive_bad_chars" };
  }
  if (input.targets === "all") return { ok: true, body: input.body, targets: "all" };
  if (!Array.isArray(input.targets) || input.targets.length === 0) {
    return { ok: false, error: "targets_invalid" };
  }
  if (input.targets.some((x) => typeof x !== "string")) return { ok: false, error: "targets_invalid" };
  const targets = [...new Set((input.targets as string[]).map((x) => x.toLowerCase()))];
  if (targets.some((x) => !/^[a-z0-9_-]{1,40}$/.test(x))) return { ok: false, error: "targets_invalid" };
  return { ok: true, body: input.body, targets };
}

type Lane = { key: string; label: string; sort_order: number };
type Target = {
  lane: string;
  label: string;
  /** All three null when the lane has no agent we can vouch for (missing,
   *  renamed): never a placeholder that reads as a running agent (F63). */
  agent: { id: string | null; name: string | null; status: string | null };
  session: { id: string; updated_at: string } | null;
  available: boolean;
  blocked: string | null;
  cooldown_minutes: number | null;
  /** The agent's newest ledger row of any kind (what happened last). */
  last: SdrDirectiveDeliveryBy | null;
  /** Its newest ok = 1 row: the cooldown's source and sender (F95, F96). */
  last_delivered: SdrDirectiveDeliveryBy | null;
};

async function lanes(env: Env): Promise<Lane[]> {
  const res = await env.DB.prepare(
    "SELECT key, label, sort_order FROM sdr_lanes WHERE active = 1 ORDER BY sort_order",
  ).all<Lane>();
  return res.results ?? [];
}

function ageMinutes(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((now - at) / 60000));
}

/** A stamp IN THE FUTURE (clock skew, a bad row) is stale, never "0 min old"
 *  (F128) -- the rule isFresh() in src/quota.ts already holds for caches. */
function isFuture(iso: string | null, now: number): boolean {
  const at = iso ? Date.parse(iso) : NaN;
  return !Number.isNaN(at) && at > now;
}

/** The fleet cache's last refresh failure meant the KEY, not the network:
 *  every post would be refused the same way (F127). */
const keyRejected = (lastError: string | null | undefined) => !!lastError && lastError.startsWith("jethatch_key_rejected");

function snapshotOf(row: Awaited<ReturnType<typeof readFleetRow>>): FleetSnapshot | null {
  if (!row?.payload) return null;
  try { return JSON.parse(row.payload) as FleetSnapshot; } catch { return null; }
}

function sessionFromSample(sample: { session_id: string | null; session_updated_at: string | null }) {
  return sample.session_id ? { id: sample.session_id, updated_at: sample.session_updated_at ?? "" } : null;
}

/** Lane key -> the agent id whose newest sample carries that name (0016).
 *  How a lane finds its agent when there is no snapshot entry for it: samples
 *  are keyed by JetHatch UUID, never by lane key (F59). */
function agentIdsBySampleName(samples: Map<string, RunSample[]>): Map<string, string> {
  const out = new Map<string, { id: string; at: string }>();
  for (const [agentId, list] of samples) {
    const newest = list[0];
    const name = newest?.agent_name?.toLowerCase();
    if (!name || EXCLUDED_AGENT_IDS.has(agentId)) continue;
    const seen = out.get(name);
    if (!seen || newest.sampled_at > seen.at) out.set(name, { id: agentId, at: newest.sampled_at });
  }
  return new Map([...out].map(([name, x]) => [name, x.id]));
}

/** The ledger's agent_id (NOT NULL): the agent's id, or `lane:<key>` for a
 *  lane with no agent. Internal only -- the API reports such an agent as null
 *  (F63). Also the dedupe key, so two agent-less lanes stay two rows. */
const ledgerKey = (t: Target) => t.agent.id ?? "lane:" + t.lane;

const DELIVERY_COLS = "d.directive_id, d.agent_id, d.agent_name, d.lane, d.session_id, d.ok, d.skipped, d.error, d.message_id, d.sent_at";
/** Ties on sent_at (one clock reading) go to the later directive. */
const NEWEST = "ORDER BY d.sent_at DESC, d.directive_id DESC";

type LedgerRow = SdrDirectiveDelivery & { sender: string | null; rn_any: number; rn_ok: number };
const withBy = ({ sender, rn_any: _a, rn_ok: _o, ...row }: LedgerRow): SdrDirectiveDeliveryBy => ({ ...row, by: sender ?? null });

/** Per ledger key, its newest row of any kind (`last`, what the page shows)
 *  and its newest ok = 1 row (`delivered`, the cooldown). Both carry the
 *  directive's author as `by` (F96). One statement for every target. */
async function ledgerRows(env: Env, keys: string[]): Promise<Map<string, {
  last: SdrDirectiveDeliveryBy | null; delivered: SdrDirectiveDeliveryBy | null;
}>> {
  const out = new Map<string, { last: SdrDirectiveDeliveryBy | null; delivered: SdrDirectiveDeliveryBy | null }>();
  if (keys.length === 0) return out;
  const res = await env.DB.prepare(
    `SELECT * FROM (SELECT ${DELIVERY_COLS}, s.author AS sender, ` +
      `ROW_NUMBER() OVER (PARTITION BY d.agent_id ${NEWEST}) AS rn_any, ` +
      `ROW_NUMBER() OVER (PARTITION BY d.agent_id, d.ok ${NEWEST}) AS rn_ok ` +
      `FROM sdr_directive_deliveries d LEFT JOIN sdr_directives s ON s.id = d.directive_id ` +
      `WHERE d.agent_id IN (${keys.map(() => "?").join(", ")})) WHERE rn_any = 1 OR (ok = 1 AND rn_ok = 1)`,
  ).bind(...keys).all<LedgerRow>();
  for (const row of res.results ?? []) {
    const slot = out.get(row.agent_id) ?? { last: null, delivered: null };
    if (row.rn_any === 1) slot.last = withBy(row);
    if (row.ok === 1 && row.rn_ok === 1) slot.delivered = withBy(row);
    out.set(row.agent_id, slot);
  }
  return out;
}

export async function resolveTargets(env: Env, now = Date.now()): Promise<{
  snapshot: {
    observed_at: string | null; age_minutes: number | null; stale: boolean; configured: boolean;
    /** observed_at is ahead of the clock (F128): stale, and said so. */
    clock_skew: boolean;
    /** The fleet cache's last refresh failure, cleared by the next good
     *  read (F127, F129). A JetHatch detail: no secret, no URL token. */
    last_error: string | null;
  };
  targets: Target[];
}> {
  const [row, laneRows, samples] = await Promise.all([readFleetRow(env), lanes(env), readRunSamples(env)]);
  const snap = snapshotOf(row);
  const age = ageMinutes(row?.observed_at ?? null, now);
  const skew = isFuture(row?.observed_at ?? null, now);
  const stale = snap === null || age === null || skew || age > SNAPSHOT_STALE_MINUTES;
  const lastError = row?.last_error ?? null;
  const entries = snap?.agents ?? [];
  const laneKeys = new Set(laneRows.map((lane) => lane.key.toLowerCase()));
  const byName = new Map<string, (typeof entries)[number]>();
  for (const agent of selectFleet(entries.map((x) => x.agent))) {
    const found = entries.find((x) => x.agent.id === agent.id);
    if (!found) continue;
    const name = agent.name.toLowerCase();
    const kept = byName.get(name);
    if (!kept) { byName.set(name, found); continue; }
    // Two agents answer to one lane: the first in selectFleet order stays the
    // target and the other is never posted to. Say so (spec edge cases, F64).
    if (laneKeys.has(name)) {
      console.warn(TAG + " lane_ambiguous " + JSON.stringify({ lane: name, kept: kept.agent.id, dropped: agent.id }));
    }
  }
  const sampleIds = agentIdsBySampleName(samples);
  const targetRows: Target[] = [];
  for (const lane of laneRows) {
    const key = lane.key.toLowerCase();
    const entry = byName.get(key);
    const agentId = entry?.agent.id ?? sampleIds.get(key) ?? null;
    const fallback = agentId ? samples.get(agentId)?.[0] ?? null : null;
    const sampleAge = fallback ? ageMinutes(fallback.sampled_at, now) : null;
    const sampleFresh = !!fallback && sampleAge !== null && sampleAge <= SNAPSHOT_STALE_MINUTES;
    // On the stale path the fresh SAMPLE speaks for the agent, not the stale
    // snapshot: renamed since (its name is no longer this lane) is not in the
    // snapshot, and its sampled status is the one checked (F63).
    const renamed = stale && !!fallback?.agent_name && fallback.agent_name.toLowerCase() !== key;
    // THE SESSION THAT WOULD BE POSTED TO, and whether IT is an orchestrator.
    // The check runs on that session, never on a different one (F58): a stale
    // snapshot's session says nothing about the sampled one, and a sample
    // whose pickSession() fell back to a plain chat must not be posted into.
    let candidate: { id: string; updated_at: string } | null = null;
    let orchestrator = false;
    if (!stale) {
      candidate = entry?.session ? { id: entry.session.id, updated_at: entry.session.updated_at } : null;
      orchestrator = !!entry?.session && isOrchestratorSession(entry.session);
    } else if (sampleFresh && fallback) {
      candidate = sessionFromSample(fallback);
      // The stale snapshot may only vouch for a sample that does not know
      // (NULL, a pre-0016 row); an explicit 0 is never overridden (F58b).
      orchestrator = !!candidate && (fallback.session_orchestrator === 1 ||
        (fallback.session_orchestrator == null && entry?.session?.id === candidate.id && isOrchestratorSession(entry.session)));
    }
    let agent: Target["agent"] = { id: null, name: null, status: null };
    if (!stale && entry) agent = { id: entry.agent.id, name: entry.agent.name, status: entry.agent.status };
    else if (stale && sampleFresh && fallback && agentId && !renamed) {
      // NULL status (a pre-0017 row) stays null and fails closed below.
      agent = { id: agentId, name: fallback.agent_name ?? entry?.agent.name ?? null, status: fallback.agent_status ?? null };
    }
    let blocked: string | null = null;
    if (!isConfigured(env.JETHATCH_API_KEY)) blocked = "unconfigured";
    // Known-bad key: every post would 401 the same way, so nothing is
    // sendable until a fleet read succeeds again (F127).
    else if (keyRejected(lastError)) blocked = "key_rejected";
    else if (!stale && !entry) blocked = "agent_not_in_snapshot";
    else if (stale && (!sampleFresh || renamed)) blocked = "agent_not_in_snapshot";
    else if (!candidate || !orchestrator) blocked = "no_orchestrator_session";
    else if (agent.status !== "running") blocked = "agent_not_running";
    targetRows.push({
      lane: lane.key, label: lane.label, agent,
      // A blocked target carries no session (spec 8.5, F58): never a plain
      // chat's id, and nothing the ledger could later record as a target.
      session: blocked === null ? candidate : null,
      available: blocked === null, blocked, cooldown_minutes: null, last: null, last_delivered: null,
    });
  }
  const seen = new Map<string, Target>();
  for (const target of targetRows) if (!seen.has(ledgerKey(target))) seen.set(ledgerKey(target), target);
  const ledger = await ledgerRows(env, [...seen.keys()]);
  for (const target of seen.values()) {
    const rows = ledger.get(ledgerKey(target));
    target.last = rows?.last ?? null;
    target.last_delivered = rows?.delivered ?? null;
    // The cooldown is the newest ok = 1 row, never the newest row of any
    // kind: a newer skipped or failed row must not hide it (spec 5.7, F95).
    const delivered = target.last_delivered;
    if (!target.available || !delivered) continue;
    const remaining = DIRECTIVE_COOLDOWN_MINUTES - (ageMinutes(delivered.sent_at, now) ?? DIRECTIVE_COOLDOWN_MINUTES);
    if (remaining > 0) {
      target.cooldown_minutes = remaining; target.available = false; target.blocked = "cooldown"; target.session = null;
    }
  }
  return {
    snapshot: {
      observed_at: row?.observed_at ?? null, age_minutes: age, stale, configured: isConfigured(env.JETHATCH_API_KEY),
      clock_skew: skew, last_error: lastError,
    },
    // Lane order, one row per lane, keeping only the row `seen` kept for that
    // agent. `seen` is keyed by agent id (a JetHatch UUID), so it must NOT be
    // looked up by lane key -- that returned [] for the whole fleet in
    // production (DIR-U-004).
    targets: laneRows
      .map((lane) => targetRows.find((t) => t.lane === lane.key))
      .filter((t): t is Target => !!t && seen.get(ledgerKey(t)) === t),
  };
}

async function history(env: Env): Promise<unknown[]> {
  const rows = await env.DB.prepare(
    "SELECT id, author, created_at, target_mode, targets_json, body, message, delivered, failed, skipped FROM sdr_directives ORDER BY id DESC LIMIT ?",
  ).bind(DIRECTIVE_HISTORY_CAP).all<SdrDirective>();
  const list = rows.results ?? [];
  // One deliveries read for the whole page, not one per directive: the GET is
  // polled every 60 s and D1 caps queries per invocation (F91).
  const byDirective = new Map<number, SdrDirectiveDelivery[]>();
  if (list.length) {
    const deliveries = await env.DB.prepare(
      "SELECT directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at FROM sdr_directive_deliveries " +
        "WHERE directive_id >= ? AND directive_id <= ? ORDER BY agent_name",
    ).bind(list[list.length - 1].id, list[0].id).all<SdrDirectiveDelivery>();
    for (const d of deliveries.results ?? []) {
      const kept = byDirective.get(d.directive_id);
      if (kept) kept.push(d); else byDirective.set(d.directive_id, [d]);
    }
  }
  return list.map((row) => ({
    id: row.id, author: row.author, created_at: row.created_at, target_mode: row.target_mode,
    targets: JSON.parse(row.targets_json), body: row.body, message: row.message,
    excerpt: excerptOf(row.body), bytes: bytes(row.body),
    delivered: row.delivered, failed: row.failed, skipped: row.skipped,
    deliveries: byDirective.get(row.id) ?? [],
  }));
}

/** At most DIRECTIVE_EXCERPT_CHARS UTF-16 units, never ending on half a
 *  surrogate pair (F92): a cut through a pair drops its high half. */
export function excerptOf(body: string): string {
  const cut = body.slice(0, DIRECTIVE_EXCERPT_CHARS);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export async function handleDirectivesList(env: Env, user: SdrUser, now = Date.now()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const resolved = await resolveTargets(env, now);
    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);
    const sent = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sdr_directive_deliveries WHERE ok = 1 AND sent_at >= ?",
    ).bind(midnight.toISOString()).first<{ count: number }>();
    const sentToday = Number(sent?.count ?? 0);
    if (sentToday >= DIRECTIVE_DAILY_CAP) {
      for (const target of resolved.targets) {
        if (target.available) { target.available = false; target.blocked = "daily_cap"; target.session = null; }
      }
    }
    return json({
      ok: true, snapshot: resolved.snapshot,
      limits: { cooldown_minutes: DIRECTIVE_COOLDOWN_MINUTES, daily_cap: DIRECTIVE_DAILY_CAP,
        sent_today: sentToday, max_bytes: DIRECTIVE_MAX_BYTES },
      targets: resolved.targets, history: await history(env),
    });
  } catch (err) {
    console.warn(TAG + "_read_failed -- " + String(err).slice(0, 160));
    return json({ ok: false, error: "directives_unavailable" }, 503);
  }
}
/** The framed message is `head + id + tail`. Split so the header row and its
 *  message are written in one batch, before the id is known (F90e). */
function frameParts(authorEmail: string, iso: string, body: string): [string, string] {
  return ["[Outbound Deck directive #D-", ` · from ${authorEmail} · ${iso}]\n` +
    "Apply the following operating rules to the SDR process from now on. Acknowledge in this session, then continue your current cycle.\n—\n" + body];
}
export function frameDirective(id: number, authorEmail: string, iso: string, body: string): string {
  const [head, tail] = frameParts(authorEmail, iso, body);
  return head + id + tail;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isoAt = (ms: number) => new Date(ms).toISOString();
const utcMidnight = (ms: number) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); return d.toISOString(); };
const COOLDOWN_MS = DIRECTIVE_COOLDOWN_MINUTES * 60_000;

/** CR-6: the delivery is RESERVED before it is posted. One statement, so
 *  the cooldown (newest ok = 1 row) and the daily cap are checked and
 *  claimed together: of two concurrent sends to one agent, or for the last
 *  slot of the day, exactly one gets changes === 1 and posts. The row is
 *  ok = 1 / DIRECTIVE_UNCONFIRMED until the post's outcome is written over
 *  it; a failed post releases the cooldown and the slot (ok = 0). */
const CLAIM_SQL =
  "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) " +
  "SELECT ?, ?, ?, ?, ?, 1, 0, ?, NULL, ? " +
  "WHERE NOT EXISTS (SELECT 1 FROM sdr_directive_deliveries WHERE agent_id = ? AND ok = 1 AND sent_at > ?) " +
  "AND (SELECT COUNT(*) FROM sdr_directive_deliveries WHERE ok = 1 AND sent_at >= ?) < ?";
const SETTLE_SQL =
  "UPDATE sdr_directive_deliveries SET ok = ?, error = ?, message_id = ?, sent_at = ? WHERE directive_id = ? AND agent_id = ?";

/** Why a claim lost: the agent's cooldown, else the cap. */
async function lostClaimReason(env: Env, key: string, at: number): Promise<string> {
  try {
    const row = await env.DB.prepare(
      "SELECT EXISTS (SELECT 1 FROM sdr_directive_deliveries WHERE agent_id = ? AND ok = 1 AND sent_at > ?) AS cooling, " +
        "(SELECT COUNT(*) FROM sdr_directive_deliveries WHERE ok = 1 AND sent_at >= ?) AS sent",
    ).bind(key, isoAt(at - COOLDOWN_MS), utcMidnight(at)).first<{ cooling: number; sent: number }>();
    if (!row?.cooling && Number(row?.sent ?? 0) >= DIRECTIVE_DAILY_CAP) return "daily_cap";
  } catch { /* the skip row is still written; 'cooldown' is the safe word */ }
  return "cooldown";
}

async function recordDelivery(env: Env, row: {
  directiveId: number; agentId: string; agentName: string | null; lane: string;
  sessionId: string | null; ok: boolean; skipped: boolean; error: string | null;
  messageId: string | null; sentAt: string;
}): Promise<boolean> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(row.directiveId, row.agentId, row.agentName, row.lane, row.sessionId,
      row.ok ? 1 : 0, row.skipped ? 1 : 0, row.error, row.messageId, row.sentAt).run();
    return true;
  } catch (err) {
    console.warn(TAG + "_write_failed -- " + String(err).slice(0, 160));
    return false;
  }
}

/** One target's outcome as the POST reports it (F90): what happened
 *  upstream, and whether the ledger holds it. */
type Outcome = {
  lane: string; agent_id: string | null; agent_name: string | null; session_id: string | null;
  ok: boolean; skipped: boolean; error: string | null; message_id: string | null; sent_at: string;
  recorded: boolean;
};

export async function handleDirectiveSend(
  env: Env, user: SdrUser, request: Request, now = Date.now(),
): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  if (!isConfigured(env.JETHATCH_API_KEY)) return json({ ok: false, error: "jethatch_unconfigured" }, 503);
  // Real elapsed time on the injected `now`'s timeline: every ledger stamp
  // is the moment it happened, not request start + a gap (F87).
  const started = Date.now();
  const clock = () => now + (Date.now() - started);
  let input: { body?: unknown; targets?: unknown; confirmed?: unknown };
  try { input = await request.json() as typeof input; }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  // Valid JSON that is not an object (null, an array, a string) is as unusable
  // as invalid JSON -- and `null` used to throw on the field reads (F60).
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const checked = validateDirective(input);
  // Every refusal is 400 with its details top-level (spec 4.5, F51):
  // directive_too_long carries {max_bytes, bytes} beside `error`.
  if (!checked.ok) return json({ ok: false, error: checked.error, ...(checked.extra ?? {}) }, 400);

  let id: number;
  let message: string;
  let targets: Target[];
  try {
    // Every named lane must be an ACTIVE lane (spec 4.5, F48): an unknown or
    // deactivated key is a bad request, refused before any write or send --
    // not a 409 that never names it, nor a silent drop beside a known lane.
    if (checked.targets !== "all") {
      const active = new Set((await lanes(env)).map((lane) => lane.key));
      if (checked.targets.some((key) => !active.has(key))) return json({ ok: false, error: "targets_invalid" }, 400);
    }
    const resolved = await resolveTargets(env, now);
    // A fast refusal only: the cap (and the cooldown) are enforced by the
    // per-delivery claim below, which a concurrent send cannot slip past.
    const sentRow = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sdr_directive_deliveries WHERE ok = 1 AND sent_at >= ?",
    ).bind(utcMidnight(now)).first<{ count: number }>();
    const sentToday = Number(sentRow?.count ?? 0);
    if (sentToday >= DIRECTIVE_DAILY_CAP) return json({ ok: false, error: "directive_daily_cap", sent_today: sentToday }, 429);
    targets = resolved.targets.filter((target) =>
      checked.targets === "all" || checked.targets.includes(target.lane),
    );
    if (targets.length === 0 || !targets.some((target) => target.available || target.blocked === "daily_cap")) {
      return json({ ok: false, error: "no_targets_available", targets: resolved.targets }, 409);
    }
    const iso = isoAt(now);
    const [head, tail] = frameParts(user.email, iso, checked.body);
    // One transaction: the header never exists without its framed message,
    // so a failed write leaves no orphan row with message '' (F90e).
    const [inserted] = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO sdr_directives (author, created_at, target_mode, targets_json, body, message) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(user.email, iso, checked.targets === "all" ? "all" : "selected", JSON.stringify(checked.targets), checked.body, ""),
      env.DB.prepare("UPDATE sdr_directives SET message = ? || id || ? WHERE id = last_insert_rowid()").bind(head, tail),
    ]);
    id = Number(inserted.meta.last_row_id);
    message = head + id + tail;
  } catch (err) {
    // Nothing has been posted yet: "nothing was sent" is the truth.
    console.warn(TAG + "_send_failed -- " + String(err).slice(0, 160));
    return json({ ok: false, error: "directives_unavailable" }, 503);
  }

  // From here on a post may have happened, so nothing below returns 503 once
  // one has, and one agent's ledger failure never stops the others (F90).
  const outcomes: Outcome[] = [];
  const notAttempted: string[] = [];
  let attempted = false;
  let capped = false;
  for (const target of targets) {
    const key = ledgerKey(target);
    const base = { lane: target.lane, agent_id: target.agent.id, agent_name: target.agent.name };
    let skip: string | null = target.blocked ?? (capped ? "daily_cap" : null);
    if (!skip && !target.session) skip = "no_orchestrator_session";
    if (!skip && target.session) {
      if (attempted) await pause(DIRECTIVE_SEND_GAP_MS);
      const at = clock();
      let claimed: boolean;
      try {
        const res = await env.DB.prepare(CLAIM_SQL).bind(
          id, key, target.agent.name, target.lane, target.session.id, DIRECTIVE_UNCONFIRMED, isoAt(at),
          key, isoAt(at - COOLDOWN_MS), utcMidnight(at), DIRECTIVE_DAILY_CAP,
        ).run();
        claimed = res.meta.changes === 1;
      } catch (err) {
        // No claim, no post: an unreserved post could not be held to the
        // cooldown or the cap. Reported, and the next agent still goes.
        console.warn(TAG + "_write_failed -- " + String(err).slice(0, 160));
        outcomes.push({ ...base, session_id: null, ok: false, skipped: true, error: "ledger_unavailable", message_id: null, sent_at: isoAt(at), recorded: false });
        notAttempted.push(target.lane);
        continue;
      }
      if (claimed) {
        attempted = true;
        const result = await postSessionMessage(env, target.session.id, message);
        const done = isoAt(clock());
        const outcome: Outcome = {
          ...base, session_id: target.session.id, ok: result.ok, skipped: false,
          error: result.ok ? null : result.detail, message_id: result.ok ? result.data.id : null, sent_at: done, recorded: true,
        };
        try {
          await env.DB.prepare(SETTLE_SQL).bind(outcome.ok ? 1 : 0, outcome.error, outcome.message_id, done, id, key).run();
        } catch (err) {
          // The claim row stays ok = 1 / unconfirmed: the cooldown and the
          // cap slot still hold, so a resend cannot double-deliver.
          console.warn(TAG + "_write_failed -- " + String(err).slice(0, 160));
          outcome.recorded = false;
        }
        outcomes.push(outcome);
        continue;
      }
      skip = await lostClaimReason(env, key, at);
      if (skip === "daily_cap") capped = true;
    }
    const at = isoAt(clock());
    const recorded = await recordDelivery(env, {
      directiveId: id, agentId: key, agentName: target.agent.name, lane: target.lane,
      sessionId: null, ok: false, skipped: true, error: skip, messageId: null, sentAt: at,
    });
    outcomes.push({ ...base, session_id: null, ok: false, skipped: true, error: skip, message_id: null, sent_at: at, recorded });
  }
  const counts = {
    delivered: outcomes.filter((o) => o.ok).length,
    failed: outcomes.filter((o) => !o.ok && !o.skipped).length,
    skipped: outcomes.filter((o) => o.skipped).length,
  };
  // A refused key is the fleet's problem, not one agent's: put it where the
  // page reads it, so the next GET blocks every target and says why (F127).
  // recordFleetError never throws and keeps the last good snapshot.
  if (outcomes.some((o) => o.error === "jethatch_key_rejected")) {
    await recordFleetError(env, "jethatch_key_rejected", new Date(clock()));
  }
  let recorded = outcomes.every((o) => o.recorded);
  // Nothing went upstream and the ledger is failing: nothing was sent.
  if (!recorded && !attempted) return json({ ok: false, error: "directives_unavailable" }, 503);
  try {
    await env.DB.prepare(
      "UPDATE sdr_directives SET delivered = ?, failed = ?, skipped = ? WHERE id = ?",
    ).bind(counts.delivered, counts.failed, counts.skipped, id).run();
  } catch (err) {
    console.warn(TAG + "_write_failed -- " + String(err).slice(0, 160));
    recorded = false;
  }
  if (recorded) console.log(TAG, JSON.stringify({ id, by: user.email, targets: targets.map((x) => x.lane), ...counts }));
  return json({ ok: true, recorded, directive_id: id, ...counts, message, deliveries: outcomes, not_attempted: notAttempted });
}
