// BuiltWith list-api answers for the engine suites (task 19). Plugs into
// the recording stub of laengfx.ts through `up.fault`, so every call is
// still recorded in up.calls and anything not BuiltWith keeps its normal
// answer. Pages are keyed "<tech>|<BuiltWith country>|<offset or ''>"; an
// unknown key answers an empty END page. Fictional .example domains only.
import type { Call, Json, Upstream } from "./laengfx";

export const BW = "https://api.builtwith.com";
export const bwCalls = (up: Upstream) => up.calls.filter((c) => c.origin === BW);
export const bwArgs = (c: Call): Json => c.body?.params?.arguments ?? {};

const rpc = (text: string, status = 200) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
  content: [{ type: "text", text }] } }), { status, headers: { "Content-Type": "application/json" } });

/** A good page: Results + NextOffset (null -> "END"). */
export const bwPage = (rows: Json[], next: string | null = null) => rpc(JSON.stringify({ NextOffset: next ?? "END", Results: rows }));
/** BuiltWith's in-band error (HTTP 200), e.g. "Over technology limit of 190". */
export const bwError = (message: string) => rpc(JSON.stringify({ Errors: [{ Message: message }] }));
export const TECH_LIMIT = "Over technology limit of 190";
export const UNKNOWN_TECH = "No technology with that name found";

/** One site row: a named owner on its own domain, US, a mapped CloudPeak
 *  vertical. `o` overrides top-level keys; `o.META` merges into META. */
export function site(domain: string, o: Json = {}): Json {
  const { META, ...top } = o;
  return {
    D: domain, Country: "US", E: 0, S: 100, R: 1000, LD: 1794355200, FD: 1700000000,
    META: { CompanyName: `${domain.split(".")[0]} Co`, Vertical: "Shopping",
      Emails: [{ Email: `jane@${domain}`, Name: "Jane Doe", Title: "Owner" }], ...(META ?? {}) },
    ...top,
  };
}
/** n sites "<prefix>1.example" ... */
export const sites = (prefix: string, n: number, o: Json = {}) =>
  Array.from({ length: n }, (_, i) => site(`${prefix}${i + 1}.example`, o));

export type BwServe = { rows: Json[]; next?: string | null } | ((c: Call) => Response | Error);

/** Serve BuiltWith from `pages` (mutable: tests may swap entries between ticks). */
export function serveBuiltWith(up: Upstream, pages: Record<string, BwServe>): Record<string, BwServe> {
  const prev = up.fault;
  up.fault = (c) => {
    if (c.origin !== BW) return prev?.(c);
    const a = bwArgs(c);
    const p = pages[`${a.tech}|${a.country}|${a.offset ?? ""}`];
    if (!p) return bwPage([], null);
    return typeof p === "function" ? p(c) : bwPage(p.rows, p.next ?? null);
  };
  return pages;
}
