// Duplicate-deal merge sweep (2026-11-16, branch pedro/dup-deal-merge).
//
// Rue: "every time a lead replies, a new deal is created" -- 183 duplicate
// deals in the week of 11-09..11-16, 182 of them made by the AI SDR lanes on
// the reply-SLA push path (the old dealRule told them to create the deal when
// their own lookup found none; persons/search lags a fresh person by minutes,
// and they ignored AE-owned deals). The lanes no longer create deals
// (replysla.ts dealRule); this sweep cleans up the ones that still appear.
//
// On the orphan-check slot (:00 / :30 of AUDIT_CRON), Adam Stone's OPEN deals
// added in the last DUP_WINDOW_HOURS are read newest first. For each, every
// person with the lead's exact email -> their deals -> the OTHER open deals in
// the SAME pipeline are its twins. The survivor of the group:
//  - any deal NOT owned by Adam (an AE / human) -> the oldest such deal; a
//    non-Adam deal is never merged away;
//  - otherwise the deal furthest along by stage order_nr, tie -> oldest.
// Every other Adam-owned open deal of the group is merged INTO the survivor
// (PUT /deals/:dup/merge, merge_with_id = survivor; notes/activities move
// over), and a note on the survivor says so.
//
// DUP_MERGE: "off" = disabled, "shadow" = log only (no writes), default on.
// Fails closed (a lookup error skips that deal), stands down on a red quota,
// never throws. Log tag `sdr_dup_merge`, one JSON line per merge / skip.

import type { Env } from "./types";
import { SDR_OWNER_ID } from "./types";
import {
  createNote, findDealsForPerson, findPersonIdsByEmail, getDealContact,
  listOpenDealsByOwnerNewest, listStageOrder, mergeDeals, type OwnerOpenDeal,
} from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";
import { orphanSlot } from "./orphancheck";

const TAG = "sdr_dup_merge";
export const DUP_WINDOW_HOURS = 72;
/** Deals looked up per tick (1 search + up to DUP_PERSONS_MAX deal reads each). */
export const DUP_CHECKS_MAX = 40;
/** Merges (or shadow would-merges) per tick. */
export const DUP_MERGES_MAX = 15;
/** The newest this-many deals are checked every tick; the rest of the
 *  window rotates through the remaining DUP_CHECKS_MAX - DUP_FRESH slots. */
export const DUP_FRESH = 20;
export const DUP_PAGE_SIZE = 100;
export const DUP_PAGES_MAX = 5;
export const DUP_PERSONS_MAX = 8;
const STAGE_TTL_MS = 6 * 3600_000;

export type DupMode = "off" | "shadow" | "on";

export function dupMode(env: Env): DupMode {
  const v = (env.DUP_MERGE ?? "").trim().toLowerCase();
  return v === "off" ? "off" : v === "shadow" ? "shadow" : "on";
}

export interface GroupDeal {
  id: number;
  owner_id: number | null;
  pipeline_id: number | null;
  stage_id: number | null;
  add_time: string | null;
}

export interface DupResult {
  ran: boolean;
  mode: DupMode;
  skipped: string | null;
  listed: number;
  checked: number;
  groups: number;
  merged: number;
  would_merge: number;
  errors: number;
}

/** v1 "YYYY-MM-DD HH:MM:SS" (UTC, no zone) or ISO -> epoch ms; NaN if unreadable. */
export function pdTime(s: string | null): number {
  if (!s) return NaN;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  return Date.parse(iso);
}

/** Oldest first; an unreadable stamp sorts last, then by id. */
function byAge(a: GroupDeal, b: GroupDeal): number {
  const ta = pdTime(a.add_time), tb = pdTime(b.add_time);
  const x = Number.isNaN(ta) ? Infinity : ta, y = Number.isNaN(tb) ? Infinity : tb;
  return x !== y ? x - y : a.id - b.id;
}

/** The deal the rest are merged into. `order` (stage id -> order_nr) is only
 *  needed when every deal is Adam's; null then = cannot decide (fail closed). */
export function pickSurvivor(group: GroupDeal[], order: Map<number, { order_nr: number }> | null): GroupDeal | null {
  if (group.length === 0) return null;
  const human = group.filter((d) => d.owner_id !== SDR_OWNER_ID).sort(byAge);
  if (human.length > 0) return human[0]!;
  if (!order) return null;
  const rank = (d: GroupDeal): number => (d.stage_id !== null ? order.get(d.stage_id)?.order_nr : undefined) ?? -1;
  return [...group].sort((a, b) => rank(b) - rank(a) || byAge(a, b))[0]!;
}

let stageCache: { at: number; map: Map<number, { pipeline_id: number | null; order_nr: number }> } | null = null;

/** Tests. */
export function clearStageCache(): void {
  stageCache = null;
}

async function stageOrder(env: Env, now: Date): Promise<Map<number, { pipeline_id: number | null; order_nr: number }> | null> {
  if (stageCache && now.getTime() - stageCache.at < STAGE_TTL_MS) return stageCache.map;
  const r = await listStageOrder(env);
  if (!r.ok) return null;
  stageCache = { at: now.getTime(), map: r.data };
  return r.data;
}

/** Deals whose (email, pipeline) appears more than once in the listed window
 *  -- the lane's repeat-reply twins -- go first, so a pair
 *  is never left waiting for the rotation (2026-11-16: 7 pairs 2-5h old sat
 *  unchecked while the newest 20 + rotation looked elsewhere). No API calls. */
export function prioritize(deals: OwnerOpenDeal[], now: Date): OwnerOpenDeal[] {
  const seen = new Map<string, number>();
  for (const d of deals) {
    if (!d.person_email || d.pipeline_id === null) continue;
    const k = `${d.person_email}|${d.pipeline_id}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const key = (d: OwnerOpenDeal): string | null => (d.person_email && d.pipeline_id !== null ? `${d.person_email}|${d.pipeline_id}` : null);
  const twins = deals.filter((d) => { const k = key(d); return k !== null && (seen.get(k) ?? 0) > 1; });
  const rest = deals.filter((d) => !twins.includes(d));
  return [...twins, ...checkOrder(rest, now)];
}

/** Newest DUP_FRESH always, then a slot-rotated slice of the rest, so a long
 *  window is covered across ticks instead of re-checking the same 40. */
export function checkOrder<T>(deals: T[], now: Date): T[] {
  const fresh = deals.slice(0, DUP_FRESH);
  const rest = deals.slice(DUP_FRESH);
  const span = Math.max(1, DUP_CHECKS_MAX - DUP_FRESH);
  if (rest.length <= span) return [...fresh, ...rest];
  const slot = Math.floor(now.getTime() / (30 * 60_000));
  const off = (slot * span) % rest.length;
  return [...fresh, ...rest.slice(off), ...rest.slice(0, off)];
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function mergeNote(dup: GroupDeal, email: string): string {
  return `Merged duplicate deal #${dup.id} (created ${esc(dup.add_time ?? "unknown")}) into this deal — same lead email ${esc(email)}, repeat reply.`;
}

function log(o: Record<string, unknown>): void {
  console.log(`${TAG} ${JSON.stringify(o)}`);
}

/** Adam's open deals added since `since`, newest first. null = list error. */
async function listWindow(env: Env, since: number): Promise<OwnerOpenDeal[] | null> {
  const out: OwnerOpenDeal[] = [];
  let start = 0;
  for (let page = 0; page < DUP_PAGES_MAX; page++) {
    const r = await listOpenDealsByOwnerNewest(env, SDR_OWNER_ID, start, DUP_PAGE_SIZE);
    if (!r.ok) {
      log({ action: "skip", reason: "list_error", error: r.detail.slice(0, 160) });
      return out.length ? out : null;
    }
    for (const d of r.data.deals) {
      const t = pdTime(d.add_time);
      if (!Number.isNaN(t) && t < since) return out;
      if (d.owner_id === SDR_OWNER_ID) out.push(d);
    }
    if (!r.data.more || r.data.next_start === null) break;
    start = r.data.next_start;
  }
  return out;
}

/** The deal + its open same-pipeline twins across every person with the
 *  email. A string = why it could not be read (fail closed). */
async function groupFor(env: Env, d: OwnerOpenDeal, email: string): Promise<GroupDeal[] | string> {
  const persons = await findPersonIdsByEmail(env, email);
  if (!persons.ok) return `person_lookup: ${persons.detail.slice(0, 120)}`;
  const ids = [...persons.data];
  if (d.person_id !== null && !ids.includes(d.person_id)) ids.unshift(d.person_id);
  const group = new Map<number, GroupDeal>();
  group.set(d.id, { id: d.id, owner_id: d.owner_id, pipeline_id: d.pipeline_id, stage_id: d.stage_id, add_time: d.add_time });
  for (const pid of ids.slice(0, DUP_PERSONS_MAX)) {
    const r = await findDealsForPerson(env, pid);
    if (!r.ok) return `deal_lookup: ${r.detail.slice(0, 120)}`;
    for (const x of r.data) {
      if (x.id === d.id || x.status !== "open" || x.pipeline_id !== d.pipeline_id) continue;
      group.set(x.id, { id: x.id, owner_id: x.owner_id, pipeline_id: x.pipeline_id ?? null, stage_id: x.stage_id ?? null, add_time: x.add_time ?? null });
    }
  }
  return [...group.values()];
}

/** The tick. `force` skips the :00/:30 slot gate (tests, manual runs). */
export async function runDupMerge(env: Env, now: Date = new Date(), force = false): Promise<DupResult> {
  const mode = dupMode(env);
  const res: DupResult = { ran: false, mode, skipped: null, listed: 0, checked: 0, groups: 0, merged: 0, would_merge: 0, errors: 0 };
  try {
    if (mode === "off") { res.skipped = "off"; return res; }
    if (!force && !orphanSlot(now)) return res;
    if (!env.PIPEDRIVE_API_TOKEN?.trim()) { res.skipped = "no_token"; return res; }
    const q = await readQuota(env);
    if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") { res.skipped = "quota_red"; return res; }
    res.ran = true;
    const listed = await listWindow(env, now.getTime() - DUP_WINDOW_HOURS * 3600_000);
    if (listed === null) { res.errors += 1; return res; }
    res.listed = listed.length;
    const handled = new Set<number>();
    for (const d of prioritize(listed, now)) {
      if (res.checked >= DUP_CHECKS_MAX || res.merged + res.would_merge >= DUP_MERGES_MAX) break;
      if (handled.has(d.id) || d.pipeline_id === null) continue;
      res.checked += 1;
      let email = d.person_email;
      if (!email) {
        const c = await getDealContact(env, d.id);
        if (!c.ok) { res.errors += 1; log({ deal: d.id, action: "skip", reason: "contact_error", error: c.detail.slice(0, 120) }); continue; }
        email = c.data?.email.trim().toLowerCase() ?? null;
      }
      if (!email) { log({ deal: d.id, action: "skip", reason: "no_email" }); continue; }
      const group = await groupFor(env, d, email);
      if (typeof group === "string") { res.errors += 1; log({ deal: d.id, email, action: "skip", reason: "lookup_error", error: group }); continue; }
      if (group.length < 2) continue;
      res.groups += 1;
      for (const g of group) handled.add(g.id);
      const allAdam = group.every((g) => g.owner_id === SDR_OWNER_ID);
      const order = allAdam ? await stageOrder(env, now) : null;
      if (allAdam && !order) { res.errors += 1; log({ deal: d.id, email, action: "skip", reason: "stage_lookup_error" }); continue; }
      const survivor = pickSurvivor(group, order);
      if (!survivor) continue;
      const dups = group.filter((g) => g.id !== survivor.id && g.owner_id === SDR_OWNER_ID).sort((a, b) => b.id - a.id);
      for (const dup of dups) {
        if (res.merged + res.would_merge >= DUP_MERGES_MAX) { log({ deal: dup.id, survivor: survivor.id, action: "skip", reason: "merge_cap" }); break; }
        const base = { dup: dup.id, survivor: survivor.id, survivor_owner: survivor.owner_id, pipeline_id: d.pipeline_id, email, dup_added: dup.add_time };
        if (mode === "shadow") { res.would_merge += 1; log({ ...base, action: "would_merge" }); continue; }
        const m = await mergeDeals(env, dup.id, survivor.id);
        if (!m.ok) { res.errors += 1; log({ ...base, action: "merge_failed", error: m.detail.slice(0, 160) }); continue; }
        res.merged += 1;
        const n = await createNote(env, { deal_id: survivor.id, content: mergeNote(dup, email) });
        log({ ...base, action: "merged", note: n.ok ? n.data : `failed: ${n.detail.slice(0, 80)}` });
      }
    }
  } catch (err) {
    res.errors += 1;
    console.warn(`${TAG}: tick failed -- ${String(err).slice(0, 200)}`);
  }
  if (res.ran) console.log(`${TAG}_tick ${JSON.stringify(res)}`);
  return res;
}
