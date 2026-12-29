// Full Funnel Demos Booked from Pipedrive (Pedro 2026-11-25): the PURE rules.
// No D1, no fetch. src/funnelbooked.ts does the I/O.
//
// Invariants:
// - The SDR manager's saved filter per brand is the definition. Only its
//   NON-date parts are read: the Demo Booked stage (entered_stage
//   extra_value) and the Deal Source conditions. Its dates are edited by
//   hand daily and are never used. Any other shape is UNEXPECTED: the caller
//   logs it and keeps that brand's previous rows (never guess).
// - Membership is Pipedrive's own "entered stage" answer (shadow filter);
//   these rules only pick the DAY: the PT day of the entry into the stage.
//   A move that skips the stage (straight to a later stage of the same
//   pipeline, or in from another pipeline) enters it too, and so does a
//   deal created at or past it (add_time).
// - Deal Source 833 = cold email, 834 = cold calling, anything else = other
//   (stored, not shown in either row).

import { ptDate } from "./aecore";

export const DEAL_SOURCE_FIELD_ID = "12661";
export const DEAL_SOURCE_KEY = "0616e11dc049b092423791b9925ed2f05d3ae80d";
export const SOURCE_EMAIL = "833";
export const SOURCE_CALL = "834";

export interface FilterCondition {
  object?: string; field_id: string; operator: string;
  value: unknown; extra_value?: unknown; json_value_flag?: boolean;
}
export interface SourceSpec { stageId: number; others: FilterCondition[] }
export type Extracted = { ok: true; spec: SourceSpec } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** GET /filters/{id} .conditions -> the stage + the Deal Source conditions.
 *  Expected: {glue:and, conditions:[{glue:and, conditions:[entered_stage >=,
 *  entered_stage <=, 12661 (= | !=) ...]}, {glue:or, conditions:[]}]}. */
export function extractSourceConditions(raw: unknown): Extracted {
  const bad = (reason: string): Extracted => ({ ok: false, reason });
  if (!isObj(raw) || raw.glue !== "and" || !Array.isArray(raw.conditions)) return bad("top_not_and_group");
  const groups = raw.conditions;
  if (groups.length < 1 || groups.length > 2) return bad("group_count");
  const [main, alt] = groups;
  if (!isObj(main) || main.glue !== "and" || !Array.isArray(main.conditions)) return bad("main_not_and_group");
  if (alt !== undefined && (!isObj(alt) || !Array.isArray(alt.conditions) || alt.conditions.length > 0)) return bad("or_group_not_empty");
  let stage: string | null = null;
  const ops = new Set<string>();
  const others: FilterCondition[] = [];
  for (const c of main.conditions) {
    if (!isObj(c) || typeof c.field_id !== "string" || typeof c.operator !== "string") return bad("condition_shape");
    if (c.object !== undefined && c.object !== "deal") return bad("condition_object");
    if (c.field_id === "entered_stage") {
      const ev = String(c.extra_value ?? "");
      if (!/^\d+$/.test(ev)) return bad("stage_missing");
      if (stage !== null && stage !== ev) return bad("several_stages");
      if ((c.operator !== ">=" && c.operator !== "<=") || ops.has(c.operator)) return bad("stage_operator");
      if (typeof c.value !== "string" || !DATE_RE.test(c.value)) return bad("stage_date");
      stage = ev; ops.add(c.operator);
    } else if (c.field_id === DEAL_SOURCE_FIELD_ID) {
      if (c.operator !== "=" && c.operator !== "!=") return bad("source_operator");
      if (typeof c.value !== "string" || !/^\d+(,\d+)*$/.test(c.value)) return bad("source_value");
      others.push({ object: "deal", field_id: c.field_id, operator: c.operator, value: c.value, extra_value: null });
    } else return bad(`unexpected_field_${String(c.field_id).slice(0, 20)}`);
  }
  if (stage === null || ops.size !== 2) return bad("stage_range_missing");
  if (!others.some((o) => o.operator === "=")) return bad("source_missing");
  return { ok: true, spec: { stageId: Number(stage), others } };
}

/** The shadow filter's conditions: the source's stage + Deal Source
 *  conditions with the entered_stage range set to [fromDay, toDay]
 *  (the caller widens it by a day each side: Pipedrive reads filter dates
 *  in the API user's timezone, Sao Paulo, not PT). */
export const PINNED_SOURCE = { object: "deal", field_id: "12661", operator: "=", extra_value: null, value: "833,834" };

export function shadowConditions(spec: SourceSpec, fromDay: string, toDay: string) {
  const stage = (operator: string, value: string) =>
    ({ object: "deal", field_id: "entered_stage", operator, extra_value: String(spec.stageId), value });
  return {
    glue: "and",
    conditions: [
      // Source pinned to Cold Emailing + Cold Calling (Pedro 2026-11-25): the
      // page splits by source itself, and Rue toggles her filters' source to
      // count one at a time, so only her stage is followed.
      { glue: "and", conditions: [stage(">=", fromDay), stage("<=", toDay), PINNED_SOURCE] },
      { glue: "or", conditions: [] },
    ],
  };
}

/** Pipedrive v1 "YYYY-MM-DD HH:MM:SS" (UTC) -> ISO Z; ISO passes through. */
export function pdIso(s: unknown): string | null {
  if (typeof s !== "string" || !s) return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? s.replace(" ", "T") + "Z" : s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export type StageMap = ReadonlyMap<number, { pipeline_id: number | null; order_nr: number }>;
/** [iso, old_stage, new_stage], oldest first. */
export type StageChange = [string, number | null, number | null];
export interface StageFlow { add_time: string | null; changes: StageChange[] }

/** Every instant the deal entered `target` (Pipedrive semantics, see the
 *  header): a change into the stage, a change that skips past it from below
 *  or from another pipeline, and the creation when the deal was created at
 *  or past it. `current` = the deal's stage now (used when it never moved). */
export function entryTimes(flow: StageFlow, target: number, stages: StageMap, current: number | null): string[] {
  const t = stages.get(target);
  if (!t) return [];
  const atOrPast = (s: number | null) => {
    if (s === null) return false;
    if (s === target) return true;
    const i = stages.get(s);
    return !!i && i.pipeline_id === t.pipeline_id && i.order_nr > t.order_nr;
  };
  const below = (s: number | null) => !atOrPast(s); // other pipeline, unknown or earlier stage
  const out: string[] = [];
  const changes = [...flow.changes].sort((a, b) => a[0].localeCompare(b[0]));
  const initial = changes.length ? changes[0][1] : current;
  if (flow.add_time && atOrPast(initial)) out.push(flow.add_time);
  for (const [at, from, to] of changes) {
    if (to === target && from !== target) out.push(at);
    else if (to !== target && atOrPast(to) && below(from)) out.push(at);
  }
  return out;
}

/** Demo Booked stage per pipeline (Westpeak 12, PelicanIQ 59, Inlume 37 and
 *  the retired Cold Calling pipelines 72/75). A stage at or past it in the same
 *  pipeline means "already booked". */
export const BOOKED_STAGE_BY_PIPELINE: ReadonlyMap<number, number> = new Map([[12, 54], [59, 372], [37, 184], [72, 500], [75, 526], [78, 540], [79, 552]]);
/** Stages ordered after Demo Booked that are NOT a booking (email drip and
 *  Inlume's legacy forecast stages). Verified against /v1/stages 2026-11-26. */
export const NOT_BOOKED_STAGES: ReadonlySet<number> = new Set([277, 292, 468, 289, 186, 225, 226, 543, 548, 555, 560]);

/** The deal's FIRST-EVER Demo Booked (Pedro 2026-11-13 convention: a deal
 *  counts once, on the day it first entered Demo Booked or later). A move
 *  between pipelines from an already-booked stage is NOT a new booking (that
 *  was double-counting deals moved PLQ -> Westpeak, Westpeak -> Inlume, and
 *  re-counting deals booked weeks earlier). Returns the time + the stage it
 *  entered (its pipeline = the brand that owns the booking). */
export function firstBooking(flow: StageFlow, stages: StageMap, current: number | null,
  bookedBy: ReadonlyMap<number, number> = BOOKED_STAGE_BY_PIPELINE): { at: string; stage: number } | null {
  const booked = (s: number | null) => {
    if (s === null || NOT_BOOKED_STAGES.has(s)) return false;
    const i = stages.get(s);
    if (!i || i.pipeline_id === null) return false;
    const b = bookedBy.get(i.pipeline_id);
    const bi = b === undefined ? undefined : stages.get(b);
    return !!bi && i.order_nr >= bi.order_nr;
  };
  const changes = [...flow.changes].sort((a, b) => a[0].localeCompare(b[0]));
  const initial = changes.length ? changes[0][1] : current;
  if (flow.add_time && booked(initial) && initial !== null) return { at: flow.add_time, stage: initial };
  for (const [at, from, to] of changes) {
    // From a DELETED stage (not in /v1/stages, which lists every live stage of
    // every pipeline): not a booking. 2026-11-24 Toby bulk-moved PelicanIQ
    // deals from deleted stage 398 into Follow Up (579).
    if (from !== null && !stages.has(from)) continue;
    if (booked(to) && !booked(from) && to !== null) return { at, stage: to };
  }
  return null;
}

/** The entry that counts for a window [startMs, endMs): the most recent one
 *  inside it, else null (the shadow filter is wider than the PT window). */
export function pickEntry(entries: readonly string[], startMs: number, endMs: number): string | null {
  let best: string | null = null;
  for (const e of entries) {
    const t = Date.parse(e);
    if (t >= startMs && t < endMs && (best === null || t > Date.parse(best))) best = e;
  }
  return best;
}

export type BookedSource = "email" | "call" | "other";
export function sourceOf(v: unknown): BookedSource {
  const s = v === null || v === undefined ? "" : String(isObj(v) && "id" in v ? v.id : v).trim();
  return s === SOURCE_EMAIL ? "email" : s === SOURCE_CALL ? "call" : "other";
}

export interface CountedDeal { deal_id: number; day: string; source: BookedSource; entered_at: string }
/** One row per deal: PT day of its entry, its source. */
export function countedDeal(deal_id: number, entered_at: string, source: BookedSource): CountedDeal {
  return { deal_id, day: ptDate(entered_at), source, entered_at };
}
