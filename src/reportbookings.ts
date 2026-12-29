// Reports center (2026-11-03): the daily bookings report, from the Calendly
// booking ledger (sdr_booking_events) and the AE Load rules (src/aecore.ts).
// Pure. A row belongs to the PT day it was RECEIVED on (when it happened).
// - booked: a `created` row that is not the new half of a reschedule.
// - rescheduled: a `created` row carrying old_invitee_uri.
// - no_deal: a booked row the drain could not match to a Pipedrive deal.
// - canceled: a `canceled` row that is not the old half of a reschedule;
//   route and AE come from its created row when we have it.
// Route NULL is "unrouted". AE = ae_email, else the Calendly host (aeOf).
// Cold Calling split (2026-11-09): `sources.cold_email` = ledger rows whose
// deal_id is NOT a Cold Calling deal; `sources.cold_call` = ledger rows whose
// deal_id IS one, plus Pipedrive Demo Booked deals (booked_at on the day,
// route = cold_call_<pipeline>, AE = owner) not already in the ledger that
// day (dedupe by deal_id). Top-level totals/routes/aes stay = all ledger rows.

import { aeOf, isSdrRoute, ptDate, type BookingRow } from "./aecore";
import { sourceOf } from "./callcore";

export interface LedgerRow extends BookingRow { status: string; deal_id?: number | null }
export interface CallBooking { deal_id: number; pipeline_id: number; booked_at: string; owner_email: string | null; title: string | null }
export const CALL_ROUTE: Record<number, string> = { 72: "cold_call_westpeak", 75: "cold_call_inlume", 12: "cold_call_westpeak", 59: "cold_call_plq", 37: "cold_call_inlume" };
interface Counts { booked: number; rescheduled: number; no_deal: number; canceled: number }
const blank = (): Counts => ({ booked: 0, rescheduled: 0, no_deal: 0, canceled: 0 });

export function buildBookings(day: string, rows: readonly LedgerRow[], ph: ReadonlySet<number> = new Set(), callDeals: readonly CallBooking[] = []) {
  const all = tally(day, rows, null);
  const cold = tally(day, rows, (r) => sourceOf(r.deal_id, ph) === "cold_email");
  const power = tally(day, rows, (r) => sourceOf(r.deal_id, ph) === "cold_call", callDeals);
  return { day, ...all, sources: { cold_email: cold, cold_call: power } };
}

function tally(day: string, rows: readonly LedgerRow[], keep: ((r: LedgerRow) => boolean) | null, callDeals: readonly CallBooking[] = []) {
  const created = new Map<string, LedgerRow>();
  for (const r of rows) if (r.kind === "created" && !created.has(r.event_uri)) created.set(r.event_uri, r);
  const routes = new Map<string, Counts>();
  const aes = new Map<string, Counts & { name: string | null }>();
  const total = blank();
  const seenCancel = new Set<string>();
  const ledgerDeals = new Set<number>();
  const bump = (src: LedgerRow, k: keyof Counts) => {
    if (keep && !keep(src)) return;
    if (k === "booked" && typeof src.deal_id === "number") ledgerDeals.add(src.deal_id);
    const route = src.route_key ?? "unrouted";
    routes.set(route, routes.get(route) ?? blank());
    routes.get(route)![k]++;
    total[k]++;
    const ae = aeOf(src) ?? "unknown";
    if (!aes.has(ae)) aes.set(ae, { ...blank(), name: src.host_name ?? null });
    aes.get(ae)![k]++;
  };
  for (const r of rows) {
    if (ptDate(r.received_at) !== day) continue;
    if (r.kind === "created") {
      if (r.old_invitee_uri) { bump(r, "rescheduled"); continue; }
      bump(r, "booked");
      if (r.status === "no_deal") bump(r, "no_deal");
    } else if (r.kind === "canceled" && r.rescheduled !== 1 && !seenCancel.has(r.event_uri)) {
      seenCancel.add(r.event_uri);
      bump(created.get(r.event_uri) ?? r, "canceled");
    }
  }
  for (const d of callDeals) {
    if (ptDate(d.booked_at) !== day || ledgerDeals.has(d.deal_id)) continue;
    ledgerDeals.add(d.deal_id);
    bump({ kind: "created", event_uri: `ph:${d.deal_id}`, invitee_uri: null, old_invitee_uri: null, rescheduled: null,
      route_key: CALL_ROUTE[d.pipeline_id] ?? `cold_call_${d.pipeline_id}`, start_time: d.booked_at, end_time: null,
      ae_email: d.owner_email, host_email: null, host_name: null, received_at: d.booked_at, status: "pipedrive", deal_id: d.deal_id }, "booked");
  }
  const order = (a: [string, Counts], b: [string, Counts]) => b[1].booked - a[1].booked || a[0].localeCompare(b[0]);
  // SDR routes first (the ones this report is for), then other teams / unrouted.
  const routeOrder = (a: [string, Counts], b: [string, Counts]) => Number(isSdrRoute(b[0])) - Number(isSdrRoute(a[0])) || order(a, b);
  return {
    totals: total,
    routes: [...routes.entries()].sort(routeOrder).map(([route, c]) => ({ route, sdr: isSdrRoute(route), ...c })),
    aes: [...aes.entries()].sort(order).map(([email, c]) => ({ email, ...c })),
  };
}
