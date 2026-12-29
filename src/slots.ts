// Open demo slots for a scheduling link, inside AE hours (2026-10-08).
// Shared by book-demo (slots mode) and the reply guard, which now answers a
// draft carrying a Calendly link with real times to offer instead.

import type { Env } from "./types";
import { availableTimes, findEventType, parseSchedulingUrl, tokenFor, type EventTypeInfo } from "./calendly";
import { insideAeHours, localLabel } from "./outboundrules";

export const MIN_NOTICE_MS = 2 * 3600_000;
export const SEARCH_DAYS = 7;
export const SLOTS_RETURNED = 6;
export const SLOTS_RETURNED_WINDOW = 16;

export interface Slot { start_time: string; lead_local: string | null; pt: string }
export type SlotsResult =
  | { ok: true; org: string; eventType: EventTypeInfo; token: string; inHours: number[]; slots: Slot[] }
  | { ok: false; status: number; error: string; detail?: string };

export const ptLabel = (ts: number): string => `${localLabel(ts, "America/Los_Angeles")} PT`;

/** 2026-10-16 (Westi, 801830 "next Friday AM"): an optional window lets the
 *  caller list slots on a specific day instead of the next six. Calendly caps
 *  one availability request at 7 days, so the window is clipped to that. */
export interface SlotWindow { from: Date; to: Date }

/** Up to `perDay` slots from each UTC day, spread across the day (first and
 *  last open time included), in time order, capped at `max`.
 *  2026-10-18 (Westi, 801791): taking each day's earliest slots hid the
 *  afternoon, so a lead free only "after 3 PM" saw nothing that fit. */
export function spreadByDay(times: number[], max: number, perDay: number): number[] {
  const byDay = new Map<string, number[]>();
  for (const ts of [...times].sort((a, b) => a - b)) {
    const day = new Date(ts).toISOString().slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), ts]);
  }
  const out: number[] = [];
  for (const day of [...byDay.keys()].sort()) {
    const list = byDay.get(day)!;
    const pick = list.length <= perDay || perDay < 2
      ? list.slice(0, perDay)
      : [...new Set(Array.from({ length: perDay }, (_, i) => list[Math.round((i * (list.length - 1)) / (perDay - 1))]))];
    for (const ts of pick) {
      out.push(ts);
      if (out.length >= max) return out;
    }
  }
  return out;
}

export async function openSlots(env: Env, schedulingUrl: string, leadTz: string | null, now: Date, window?: SlotWindow): Promise<SlotsResult> {
  const link = parseSchedulingUrl(schedulingUrl);
  if (!link) return { ok: false, status: 400, error: "scheduling_url_invalid" };
  const token = tokenFor(env, link.org);
  if (!token) return { ok: false, status: 503, error: "calendly_not_configured" };
  const et = await findEventType(env, token, link);
  if (!et.ok) return { ok: false, status: 502, error: "calendly_event_type", detail: et.detail };
  const earliest = new Date(now.getTime() + MIN_NOTICE_MS);
  const from = window && window.from > earliest ? window.from : earliest;
  const cap = new Date(from.getTime() + SEARCH_DAYS * 86400_000 - 60_000);
  const to = window && window.to < cap ? window.to : cap;
  if (to <= from) return { ok: true, org: link.org, eventType: et.data, token, inHours: [], slots: [] };
  const open = await availableTimes(env, token, et.data.uri, from, to);
  if (!open.ok) return { ok: false, status: 502, error: "calendly_availability", detail: open.detail };
  const inHours = open.data.map((x) => Date.parse(x)).filter((ts) => insideAeHours(ts, et.data.duration));
  // 2026-10-17 (Westi, 801960): a multi-day window filled all 16 places with
  // its first two days. Spread a window's slots across its days (max 4 a day).
  const picked = window ? spreadByDay(inHours, SLOTS_RETURNED_WINDOW, 4) : inHours.slice(0, SLOTS_RETURNED);
  const slots = picked.map((ts) => ({
    start_time: new Date(ts).toISOString(),
    lead_local: leadTz ? (localLabel(ts, leadTz) ? `${localLabel(ts, leadTz)} (${leadTz})` : null) : null,
    pt: ptLabel(ts),
  }));
  return { ok: true, org: link.org, eventType: et.data, token, inHours, slots };
}
