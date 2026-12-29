// Existing-customer guard (2026-11-12). IKU Unorifur (won 802285, owner Marc
// James Bellamy) answered Marc's post-sale email from an Instantly sending
// account; the listener opened a duplicate Adam deal (802350) and the
// Saleout lane sent 3 replies + booked a Calendly demo on it. Feveg & Ovef
// (won 802272, dup 802363) the same. A contact with a WON deal belongs to
// the AE: send-reply and book-demo refuse to act on any other deal for them,
// and the orphan check never opens a new Adam deal for them.
//
// Lookup: every person with the exact email (persons/search, exact_match,
// PERSONS_BY_EMAIL_MAX) -> each person's deals, status=all_not_deleted.
// Goes through the shared Pipedrive client, so every response feeds the
// quota cache (src/quota.ts). Results are cached per isolate per email for
// CUSTOMER_CACHE_TTL_MS (a send is often followed by a book-demo).
//
// Fail mode: OPEN with a warning, like checkRecipient()'s reply_to lookup
// (reply_to_lookup_timeout) and book-demo's ownership check. Pipedrive's
// daily budget runs out most nights and a timeout here must not stall every
// lane; the warning (existing_customer_lookup_*) lands on the sent row.

import type { Env } from "./types";
import { findDealsForPerson, findPersonIdsByEmail, withPipedriveTimeout } from "./pipedrive";

export const CUSTOMER_CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 500;
/** Whole lookup (search + parallel deal reads), hard-capped. */
export const CUSTOMER_LOOKUP_MS = 3000;

export interface WonDeal { id: number; owner_id: number | null; owner_name: string | null; won_time: string | null }

export type CustomerCheck =
  | { ok: true; won: WonDeal | null; cached: boolean }
  | { ok: false; error: string };

const CACHE = new Map<string, { at: number; won: WonDeal[] }>();
/** Tests only. */
export function clearCustomerCache(): void { CACHE.clear(); }

async function wonDealsFor(env: Env, email: string): Promise<{ ok: true; won: WonDeal[] } | { ok: false; error: string }> {
  const scoped = withPipedriveTimeout(env, CUSTOMER_LOOKUP_MS);
  const persons = await findPersonIdsByEmail(scoped, email);
  if (!persons.ok) return { ok: false, error: errCode(persons.detail) };
  const reads = await Promise.all(persons.data.map((id) => findDealsForPerson(scoped, id)));
  const won: WonDeal[] = [];
  for (const r of reads) {
    if (!r.ok) return { ok: false, error: errCode(r.detail) };
    for (const d of r.data) {
      if (d.status === "won" && !won.some((w) => w.id === d.id)) {
        won.push({ id: d.id, owner_id: d.owner_id, owner_name: d.owner_name, won_time: d.won_time });
      }
    }
  }
  won.sort((a, b) => (b.won_time ?? "").localeCompare(a.won_time ?? ""));
  return { ok: true, won };
}

/** "pipedrive_429: ..." -> "pipedrive_429"; never carries a URL or token. */
function errCode(detail: string): string {
  return (/^[a-z_0-9]+/.exec(detail)?.[0] ?? "error").slice(0, 40);
}

/** The won deal (newest first) on any person with `email`, other than
 *  `dealId`. Never throws; `ok: false` = lookup failed (caller fails open). */
export async function findWonDealElsewhere(env: Env, email: string, dealId: number | null, now: Date = new Date()): Promise<CustomerCheck> {
  const key = email.trim().toLowerCase();
  if (!key) return { ok: true, won: null, cached: false };
  const pick = (won: WonDeal[]): WonDeal | null => won.find((w) => w.id !== dealId) ?? null;
  const hit = CACHE.get(key);
  if (hit && now.getTime() - hit.at >= 0 && now.getTime() - hit.at < CUSTOMER_CACHE_TTL_MS) {
    return { ok: true, won: pick(hit.won), cached: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = wonDealsFor(env, key).catch((e) => ({ ok: false as const, error: `threw:${String(e).slice(0, 20)}` }));
  const cap = new Promise<{ ok: false; error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: "timeout" }), CUSTOMER_LOOKUP_MS + 200);
  });
  try {
    const r = await Promise.race([work, cap]);
    if (!r.ok) {
      console.warn(`sdr_customer_guard ${JSON.stringify({ error: r.error, deal_id: dealId })}`);
      return r;
    }
    if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value as string);
    CACHE.set(key, { at: now.getTime(), won: r.won });
    return { ok: true, won: pick(r.won), cached: false };
  } finally {
    clearTimeout(timer);
  }
}

/** The refusal body both routes answer with. */
export function existingCustomerRefusal(won: WonDeal, dealId: number | null): { action: "existing_customer"; won_deal_id: number; won_deal_owner_id: number | null; won_deal_owner_name: string | null; instruction: string } {
  const owner = won.owner_name ? `${won.owner_name} (Pipedrive user ${won.owner_id ?? "unknown"})` : `Pipedrive user ${won.owner_id ?? "unknown"}`;
  return {
    action: "existing_customer",
    won_deal_id: won.id,
    won_deal_owner_id: won.owner_id,
    won_deal_owner_name: won.owner_name,
    instruction: `This contact is an existing customer: deal ${won.id} is WON (owner ${owner}). Do not reply and do not book a demo; this contact belongs to the AE. Leave deal ${dealId ?? "(this deal)"} alone and move on to the next lead.`,
  };
}

/** Warning tag for a failed lookup (lands on the sdr_sent_replies row). */
export const lookupWarning = (error: string): string => `existing_customer_lookup_${error}`;
