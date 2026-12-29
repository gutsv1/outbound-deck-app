// Cold Calling vs Cold Email (2026-11-09). Pure: no D1, no fetch, no imports.
// Source of truth for Cold Calling = Pipedrive pipelines 72 (Westpeak, PLQ too)
// and 75 (Inlume). Any deal ever seen in them is a Cold Calling deal; a Calendly
// ledger row whose deal_id is NOT one is a cold email campaign booking.
// A Cold Calling BOOKING = the deal reached Demo Booked (500/526); booked_at is
// the stage_change_time when first seen there. First seen at a later stage =>
// booked_at stays NULL (unknown, not counted per day) -- never guessed.

export const CALL_PIPELINES = [72, 75] as const;
/** pipeline -> Cold Call Completed stage (the only pre-booking stage). */
export const CALL_CCC_STAGE: Record<number, number> = { 72: 499, 75: 525 };
/** pipeline -> Demo Booked stage. */
export const CALL_BOOKED_STAGE: Record<number, number> = { 72: 500, 75: 526 };
/** The sync runs inside the 10-min audit cron but at most this often. */
export const CALL_SYNC_EVERY_MINUTES = 15;
/** Page cap per pipeline per run (budget). Steady state uses 1. */
export const CALL_MAX_PAGES = 3;

export type BookingSource = "cold_call" | "cold_email";

const iso = (t: string | null): string | null => {
  if (!t) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** CALL-U-001: booked_at for an upserted deal, given what we stored before. */
export function bookedAtFor(
  prev: { stage_id: number; booked_at: string | null } | null,
  deal: { pipeline_id: number; stage_id: number; stage_change_time: string | null },
): string | null {
  if (prev?.booked_at) return prev.booked_at;
  if (deal.stage_id !== CALL_BOOKED_STAGE[deal.pipeline_id]) return null;
  // New to us at Demo Booked, or watched moving CCC -> Demo Booked.
  if (!prev || prev.stage_id === CALL_CCC_STAGE[deal.pipeline_id]) return iso(deal.stage_change_time);
  return null;
}

/** CALL-U-002: the classifier. */
export function sourceOf(dealId: number | null | undefined, ph: ReadonlySet<number>): BookingSource {
  return typeof dealId === "number" && ph.has(dealId) ? "cold_call" : "cold_email";
}
