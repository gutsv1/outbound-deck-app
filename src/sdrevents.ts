// POST /api/ingest/sdr-event -- the agents' hop (spec 4.1).
//
// THE INVARIANT: an event is stored EXACTLY ONCE and moves the derived deal
// row AT MOST ONCE, and neither property depends on a read-before-write. The
// agents post with `|| true` at the end of a run, retry on timeout, and never
// look at the answer, so a replay is the common shape rather than a rarity.
// `sdr_deal_events.event_id` is UNIQUE; the deals upsert is guarded in SQL on
// the event having landed in THIS request and being newer than what the row
// already has. Both statements ride in one DB.batch(), so a failure leaves
// neither table half-written.
//
// TOLERANT ON PURPOSE: the vocabulary (ACTIONS) is derived from what the
// orchestrators SAY they do and is unconfirmed against the real skill (GAP-3).
// An action outside it lands as `other` with the original string in `raw`,
// visible on the timeline rather than lost. The only 4xx after auth is a body
// that is not JSON -- there is nothing to store. Unknown lane/kind/deal_id are
// 202 and COUNTED, never 4xx, so a misconfigured agent shows on /api/health.
//
// Imports ./types, ./ingest and ./crypto only. Never ./deals or ./media --
// that closes the ingest -> deals -> media -> ingest cycle JETHATCH.md warns
// about, and it is a TDZ ReferenceError on the first request, not a warning.

import type { DealStatus, Env, EventKind, SdrDeal } from "./types";
import { DEAL_STATUSES, FU_MAX } from "./types";
import { bearerAuthorized, recordRejection, type RejectContext } from "./ingest";
import { sha256Hex } from "./crypto";

const TAG = "sdr_events";

function json(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// ── Vocabulary and caps (spec 5.7, 6.1) ─────────────────────────────────────

export const ACTIONS: readonly string[] = [
  "fu_sent",
  "lost",
  "hold",
  "raise_to_human",
  "demo_booked",
  "won",
  "reply_recovered",
  "noop",
  "failed",
  "budget_guard",
  "other",
];

export const NOTE_MAX_CHARS = 500;
export const SUMMARY_MAX_CHARS = 2000;
export const RAW_MAX_CHARS = 8192;
/** Short enum-ish fields: phase, reasons, ids. */
export const FIELD_MAX_CHARS = 80;
export const EVENT_ID_MAX_CHARS = 120;
/** An `occurred_at` further ahead than this is clock skew and is clamped to
 *  receipt time -- the same stance isFresh() takes in src/quota.ts. */
export const FUTURE_SKEW_MINUTES = 10;
export const EVENT_RETENTION_DAYS = 180;

// ── Normalisation ───────────────────────────────────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t.slice(0, max);
}

function lower(v: unknown, max: number): string | null {
  const t = text(v, max);
  return t === null ? null : t.toLowerCase();
}

/** Accepts `800153` and `"800153"`; anything else is null. */
function int(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Math.trunc(Number(v));
  return null;
}

/** 0..FU_MAX, or null when absent / not numeric. */
export function clampFu(v: unknown): number | null {
  const n = int(v);
  if (n === null) return null;
  return Math.max(0, Math.min(FU_MAX, n));
}

/** The event as the derivation sees it. `hold_reason_present` distinguishes
 *  an explicit `hold_reason: null` (clears the hold) from an absent key. */
export interface DealEventInput {
  agent: string;
  deal_id: number;
  action: string;
  raw_action: string | null;
  occurred_at: string;
  phase: string | null;
  fu_count: number | null;
  status: DealStatus | null;
  hold_reason: string | null;
  hold_reason_present: boolean;
  lost_reason: string | null;
  person_email: string | null;
}

export interface NormalisedEvent {
  event_id: string;
  agent: string;
  kind: EventKind;
  deal: DealEventInput | null;
  occurred_at: string;
  occurred_at_defaulted: boolean;
  instantly_send_id: string | null;
  note: string | null;
  summary: string | null;
  cycle_json: string | null;
  session_id: string | null;
  run_id: string | null;
  raw: string;
}

type Ignored = { ignored: "unknown_kind" | "deal_id_required"; ctx: RejectContext };

/** Receipt time when absent or unparseable; clamped when too far ahead. */
function occurredAt(v: unknown, now: Date): { at: string; defaulted: boolean } {
  const t = text(v, 40);
  if (t === null) return { at: now.toISOString(), defaulted: true };
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return { at: now.toISOString(), defaulted: true };
  if (ms - now.getTime() > FUTURE_SKEW_MINUTES * 60_000) {
    return { at: now.toISOString(), defaulted: false };
  }
  return { at: new Date(ms).toISOString(), defaulted: false };
}

/** Integer-valued counters only; unknown keys kept, non-integers dropped. */
function cycleJson(v: unknown): string {
  if (!isObject(v)) return "{}";
  const out: Record<string, number | boolean> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "boolean") out[k.slice(0, FIELD_MAX_CHARS)] = val;
    else {
      const n = int(val);
      if (n !== null && typeof val !== "string") out[k.slice(0, FIELD_MAX_CHARS)] = n;
    }
  }
  return JSON.stringify(out);
}

/** The tolerant normaliser. Returns an `Ignored` for the two drop cases the
 *  handler answers 202 with; the agent lookup happens in the handler because
 *  it needs D1. */
export async function normaliseEvent(
  body: Record<string, unknown>,
  agent: string,
  now: Date,
): Promise<NormalisedEvent | Ignored> {
  const kindRaw = lower(body.kind, 16);
  if (kindRaw !== "deal" && kindRaw !== "cycle") {
    return { ignored: "unknown_kind", ctx: { detail: `kind=${kindRaw ?? "absent"}` } };
  }
  const kind: EventKind = kindRaw;

  const { at, defaulted } = occurredAt(body.occurred_at, now);
  const rawAction = text(body.action, FIELD_MAX_CHARS);
  const action = rawAction === null ? null : ACTIONS.includes(rawAction.toLowerCase())
    ? rawAction.toLowerCase()
    : "other";

  let deal: DealEventInput | null = null;
  if (kind === "deal") {
    const dealId = int(body.deal_id);
    if (dealId === null || dealId <= 0) {
      return { ignored: "deal_id_required", ctx: { detail: `deal_id=${String(body.deal_id)}` } };
    }
    const statusRaw = lower(body.status, 16);
    deal = {
      agent,
      deal_id: dealId,
      action: action ?? "other",
      raw_action: rawAction,
      occurred_at: at,
      phase: lower(body.phase, FIELD_MAX_CHARS),
      fu_count: clampFu(body.fu_count),
      status: (DEAL_STATUSES as readonly string[]).includes(statusRaw ?? "")
        ? (statusRaw as DealStatus)
        : null,
      hold_reason: lower(body.hold_reason, FIELD_MAX_CHARS),
      hold_reason_present: "hold_reason" in body,
      lost_reason: lower(body.lost_reason, FIELD_MAX_CHARS),
      person_email: lower(body.person_email, FIELD_MAX_CHARS),
    };
  }

  // Derived when absent. Deterministic only when the caller sent
  // `occurred_at`; otherwise receipt time is in the hash and the event is
  // not replay-safe (spec 4.1, SDR-U-020).
  let eventId = text(body.event_id, EVENT_ID_MAX_CHARS);
  if (eventId === null) {
    const key = [agent, kind, deal?.deal_id ?? "", action ?? "", at].join("|");
    eventId = (await sha256Hex(key)).slice(0, 32);
  }

  return {
    event_id: eventId,
    agent,
    kind,
    deal,
    occurred_at: at,
    occurred_at_defaulted: defaulted,
    instantly_send_id: text(body.instantly_send_id, FIELD_MAX_CHARS),
    note: text(body.note, NOTE_MAX_CHARS),
    summary: kind === "cycle" ? text(body.summary, SUMMARY_MAX_CHARS) : null,
    cycle_json: kind === "cycle" ? cycleJson(body.cycle) : null,
    session_id: text(body.session_id, FIELD_MAX_CHARS),
    run_id: text(body.run_id, FIELD_MAX_CHARS),
    raw: JSON.stringify(body).slice(0, RAW_MAX_CHARS),
  };
}

// ── Derivation (spec 7.2) -- pure ───────────────────────────────────────────

/** The columns the upsert writes. Everything the row keeps from before is
 *  expressed here too, so the function is the whole rule and can be replayed
 *  over the event log to rebuild sdr_deals (GAP-7). */
export interface DerivedDeal {
  deal_id: number;
  lane: string;
  phase: string | null;
  fu_count: number;
  status: DealStatus;
  last_action: string;
  hold_reason: string | null;
  raised_at: string | null;
  lost_reason: string | null;
  failed_at: string | null;
  person_email: string | null;
  first_seen_at: string;
  last_event_at: string;
}

type Existing = Pick<
  SdrDeal,
  | "lane" | "phase" | "fu_count" | "status" | "hold_reason" | "raised_at"
  | "lost_reason" | "failed_at" | "person_email" | "first_seen_at"
> | null;

export function deriveDeal(existing: Existing, ev: DealEventInput): DerivedDeal {
  const prev = existing ?? {
    lane: ev.agent,
    phase: null,
    fu_count: 0,
    status: "open" as DealStatus,
    hold_reason: null,
    raised_at: null,
    lost_reason: null,
    failed_at: null,
    person_email: null,
    first_seen_at: null,
  };

  let status: DealStatus = prev.status;
  let fu = prev.fu_count;
  let hold = prev.hold_reason;
  let raised = prev.raised_at;
  let lost = prev.lost_reason;
  // A later applied event with a DIFFERENT action clears the failure flag.
  let failed = ev.action === "failed" ? ev.occurred_at : null;

  switch (ev.action) {
    case "fu_sent":
      status = "open";
      fu = ev.fu_count ?? Math.min(prev.fu_count + 1, FU_MAX);
      hold = null;
      raised = null;
      break;
    case "hold":
      hold = ev.hold_reason ?? "unspecified";
      break;
    case "raise_to_human":
      status = "open";
      raised = prev.raised_at ?? ev.occurred_at;
      break;
    case "lost":
      status = "lost";
      hold = null;
      raised = null;
      lost = ev.lost_reason ?? "unspecified";
      break;
    case "won":
      status = "won";
      hold = null;
      raised = null;
      break;
    case "demo_booked":
      status = "handoff";
      hold = null;
      raised = null;
      break;
    default:
      // reply_recovered, noop, budget_guard, failed, other: no state change.
      break;
  }

  // Explicit fields win over the action-implied ones.
  if (ev.status !== null) status = ev.status;
  if (ev.fu_count !== null) fu = ev.fu_count;
  if (ev.hold_reason_present && ev.hold_reason === null && ev.action !== "hold") hold = null;
  if (ev.hold_reason !== null && ev.action !== "hold") hold = ev.hold_reason;
  if (ev.lost_reason !== null && ev.action !== "lost") lost = ev.lost_reason;

  return {
    deal_id: ev.deal_id,
    lane: ev.agent,
    phase: ev.phase ?? prev.phase,
    fu_count: Math.max(0, Math.min(FU_MAX, fu)),
    status,
    last_action: ev.action,
    hold_reason: hold,
    raised_at: raised,
    lost_reason: lost,
    failed_at: failed,
    person_email: ev.person_email ?? prev.person_email,
    first_seen_at: prev.first_seen_at ?? ev.occurred_at,
    last_event_at: ev.occurred_at,
  };
}

// ── The atomic apply ────────────────────────────────────────────────────────

const EVENT_COLS =
  "event_id, agent, kind, deal_id, action, phase, fu_count, status, hold_reason, " +
  "lost_reason, instantly_send_id, person_email, note, summary, cycle_json, " +
  "session_id, run_id, occurred_at, received_at, applied, raw";

const INSERT_EVENT =
  `INSERT INTO sdr_deal_events (${EVENT_COLS}) ` +
  `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
  "ON CONFLICT(event_id) DO NOTHING";

/** THE GUARDED UPSERT. Fires only when the event row landed in THIS request
 *  (`received_at` matches), and updates only when the event is at least as
 *  new as the row's last one and is not the row's last event already. A
 *  replay and an out-of-order event are both refused here, in SQL, in the
 *  same batch as the INSERT (SDR-U-017/018/027). */
const UPSERT_DEAL =
  "INSERT INTO sdr_deals (deal_id, lane, phase, fu_count, status, last_action, hold_reason, " +
  "raised_at, lost_reason, failed_at, person_email, event_count, first_seen_at, last_event_at, " +
  "last_event_id, updated_at) " +
  "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? " +
  "WHERE EXISTS (SELECT 1 FROM sdr_deal_events WHERE event_id = ? AND received_at = ?) " +
  "ON CONFLICT(deal_id) DO UPDATE SET " +
  "lane_changed_at = CASE WHEN sdr_deals.lane != excluded.lane THEN excluded.last_event_at " +
  "ELSE sdr_deals.lane_changed_at END, " +
  "lane = excluded.lane, phase = excluded.phase, fu_count = excluded.fu_count, " +
  "status = excluded.status, last_action = excluded.last_action, " +
  "hold_reason = excluded.hold_reason, raised_at = excluded.raised_at, " +
  "lost_reason = excluded.lost_reason, failed_at = excluded.failed_at, " +
  "person_email = excluded.person_email, event_count = sdr_deals.event_count + 1, " +
  "first_seen_at = COALESCE(sdr_deals.first_seen_at, excluded.first_seen_at), " +
  "last_event_at = excluded.last_event_at, last_event_id = excluded.last_event_id, " +
  "updated_at = excluded.updated_at " +
  "WHERE excluded.last_event_at >= COALESCE(sdr_deals.last_event_at, '') " +
  "AND sdr_deals.last_event_id IS NOT excluded.last_event_id";

const MARK_APPLIED =
  "UPDATE sdr_deal_events SET applied = 1 WHERE event_id = ? " +
  "AND EXISTS (SELECT 1 FROM sdr_deals WHERE deal_id = ? AND last_event_id = ?)";

const EXISTING_COLS =
  "lane, phase, fu_count, status, hold_reason, raised_at, lost_reason, failed_at, " +
  "person_email, first_seen_at";

export interface ApplyResult {
  deduped: boolean;
  applied: boolean;
  deal: DerivedDeal | null;
}

/** Runs the batch. Throws on a D1 failure -- index.ts turns it into the 500
 *  the caller's `|| true` swallows, and nothing is half-applied. */
export async function applyEvent(env: Env, ev: NormalisedEvent, now: string): Promise<ApplyResult> {
  const d = ev.deal;
  const eventRow = env.DB.prepare(INSERT_EVENT).bind(
    ev.event_id,
    ev.agent,
    ev.kind,
    d?.deal_id ?? null,
    d?.action ?? null,
    d?.phase ?? null,
    d?.fu_count ?? null,
    d?.status ?? null,
    d?.hold_reason ?? null,
    d?.lost_reason ?? null,
    ev.instantly_send_id,
    d?.person_email ?? null,
    ev.note,
    ev.summary,
    ev.cycle_json,
    ev.session_id,
    ev.run_id,
    ev.occurred_at,
    now,
    // A cycle has nothing to apply and is `applied` on arrival.
    d === null ? 1 : 0,
    ev.raw,
  );

  if (d === null) {
    const res = await env.DB.batch([eventRow]);
    return { deduped: res[0].meta.changes === 0, applied: res[0].meta.changes === 1, deal: null };
  }

  const existing = await env.DB.prepare(`SELECT ${EXISTING_COLS} FROM sdr_deals WHERE deal_id = ?`)
    .bind(d.deal_id)
    .first<NonNullable<Existing>>();
  const derived = deriveDeal(existing, d);

  const res = await env.DB.batch([
    eventRow,
    env.DB.prepare(UPSERT_DEAL).bind(
      derived.deal_id,
      derived.lane,
      derived.phase,
      derived.fu_count,
      derived.status,
      derived.last_action,
      derived.hold_reason,
      derived.raised_at,
      derived.lost_reason,
      derived.failed_at,
      derived.person_email,
      derived.first_seen_at,
      derived.last_event_at,
      ev.event_id,
      now,
      ev.event_id,
      now,
    ),
    env.DB.prepare(MARK_APPLIED).bind(ev.event_id, d.deal_id, ev.event_id),
  ]);

  const deduped = res[0].meta.changes === 0;
  const applied = !deduped && res[1].meta.changes === 1;
  return { deduped, applied, deal: applied ? derived : null };
}

// ── The handler ─────────────────────────────────────────────────────────────

export async function handleSdrEventIngest(request: Request, env: Env): Promise<Response> {
  const route = "sdr-event";
  const reject = async (code: string, status: number, ctx: RejectContext = {}) => {
    await recordRejection(env, route, code, ctx, false);
    return json({ ok: false, error: code }, status);
  };

  // Matched on PATH ALONE in index.ts, so a non-POST gets this 405 rather
  // than the session gate's 401 (SDR-U-002).
  if (request.method !== "POST") return reject("method_not_allowed", 405, { detail: request.method });

  if (!bearerAuthorized(request, env)) {
    // Peeked for log context only; the status is already decided (SDR-U-007).
    let ctx: RejectContext = {};
    try {
      const peek: unknown = await request.json();
      if (isObject(peek)) ctx = { detail: `agent=${String(peek.agent)} deal_id=${String(peek.deal_id)}` };
    } catch {
      ctx = {};
    }
    const auth: RejectContext["auth"] = !env.OUTBOUND_DECK_INGEST_TOKEN
      ? "secret_unset"
      : !request.headers.get("Authorization")
        ? "absent"
        : !request.headers.get("Authorization")!.startsWith("Bearer ")
          ? "not_bearer"
          : "mismatch";
    return reject("unauthorized", 403, { ...ctx, auth });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return reject("invalid_json", 400);
  }
  if (!isObject(body)) return reject("invalid_json", 400, { detail: "body is not a JSON object" });

  const now = new Date();
  const agentKey = lower(body.agent, FIELD_MAX_CHARS);
  const lane = agentKey === null
    ? null
    : await env.DB.prepare("SELECT key FROM sdr_lanes WHERE key = ? AND active = 1")
        .bind(agentKey)
        .first<{ key: string }>();
  if (!lane) {
    // 202 and COUNTED, never 4xx: onboarding a lane is one row in sdr_lanes,
    // and the symptom of a misconfigured agent has to reach /api/health.
    await recordRejection(env, route, "unknown_agent", {
      detail: `agent=${agentKey ?? "absent"} deal_id=${String(body.deal_id ?? "")}`,
    }, false);
    return json({ ok: true, ignored: "unknown_agent" }, 202);
  }

  const ev = await normaliseEvent(body, lane.key.toLowerCase(), now);
  if ("ignored" in ev) {
    await recordRejection(env, route, ev.ignored, ev.ctx, false);
    return json({ ok: true, ignored: ev.ignored }, 202);
  }

  const result = await applyEvent(env, ev, now.toISOString());
  if (result.deduped) return json({ ok: true, deduped: true, event_id: ev.event_id }, 200);

  console.log(`${TAG} ${JSON.stringify({ event_id: ev.event_id, agent: ev.agent, kind: ev.kind, deal_id: ev.deal?.deal_id ?? null, applied: result.applied })}`);

  return json(
    {
      ok: true,
      event_id: ev.event_id,
      kind: ev.kind,
      ...(ev.deal ? { deal_id: ev.deal.deal_id } : {}),
      applied: result.applied,
      ...(ev.deal && !result.applied ? { reason: "out_of_order" } : {}),
      ...(ev.occurred_at_defaulted ? { occurred_at_defaulted: true } : {}),
      ...(result.deal
        ? {
            deal: {
              lane: result.deal.lane,
              status: result.deal.status,
              phase: result.deal.phase,
              fu_count: result.deal.fu_count,
              hold_reason: result.deal.hold_reason,
              raised_at: result.deal.raised_at,
            },
          }
        : {}),
    },
    200,
  );
}

/** Rows older than EVENT_RETENTION_DAYS go; sdr_deals is never pruned. Run
 *  by the nightly reconcile, the pruneRejections() discipline. */
export async function pruneEvents(env: Env, now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  await env.DB.prepare("DELETE FROM sdr_deal_events WHERE received_at < ?").bind(cutoff).run();
}
