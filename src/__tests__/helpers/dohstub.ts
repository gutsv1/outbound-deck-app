// helpers/dohstub.ts — fake DNS-over-HTTPS JSON resolver for mailbox-health suites.
//
// NO REAL DNS LOOKUP IS EVER MADE. `globalThis.fetch` is replaced for the DoH
// origin only (default the production DOH_API_BASE_DEFAULT; pass `origin` to
// match a DOH_API_BASE override). Other origins fall through to the previous
// fetch, so Miniflare and the Instantly stub keep working beside it.
// A non-GET is RECORDED, then throws: suites assert nonGetDoh(calls) is empty.
import { vi } from "vitest";
import { DOH_API_BASE_DEFAULT } from "../../types";

/** Per query name: TXT strings (NOERROR, may be []), "nxdomain", "servfail"
 *  (DNS Status 2), an HTTP status number, "network" (fetch throws), "hang"
 *  (rejects only when the request's signal aborts), "bad_json". A name not
 *  in the map answers NXDOMAIN, or `fallback` when given. `{ mx: [...] }`
 *  answers NOERROR with MX records (type 15), raw data such as "10 mx.x.example." */
export type DohAnswer = string[] | { mx: string[] } | "nxdomain" | "servfail" | number | "network" | "hang" | "bad_json";

export interface DohCall { method: string; name: string; type: string; accept: string | null; url: string }

const q = (s: string): string => `"${s.replace(/"/g, "\\\"")}"`;

export function stubDoh(records: Record<string, DohAnswer>, opts: { origin?: string; fallback?: DohAnswer } = {}): DohCall[] {
  const calls: DohCall[] = [];
  const origin = new URL(opts.origin ?? DOH_API_BASE_DEFAULT).origin;
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.origin !== origin) return previous(input as RequestInfo, init);
    const name = url.searchParams.get("name") ?? "";
    const call: DohCall = {
      method: (init?.method ?? "GET").toUpperCase(), name, type: url.searchParams.get("type") ?? "",
      accept: new Headers(init?.headers).get("accept"), url: url.href,
    };
    calls.push(call);
    if (call.method !== "GET") throw new Error(`unexpected DoH write: ${call.method}`);
    const a = Object.prototype.hasOwnProperty.call(records, name) ? records[name] : (opts.fallback ?? "nxdomain");
    if (a === "network") throw new TypeError("fetch failed");
    if (a === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")));
      });
    }
    if (a === "bad_json") return new Response("<html>oops</html>", { status: 200 });
    if (typeof a === "number") return new Response("err", { status: a });
    const body = a === "nxdomain" ? { Status: 3 } : a === "servfail" ? { Status: 2 }
      : !Array.isArray(a) ? { Status: 0, Answer: a.mx.map((d) => ({ name: `${name}.`, type: 15, TTL: 300, data: d })) }
      : { Status: 0, Answer: a.map((t) => ({ name: `${name}.`, type: 16, TTL: 300, data: q(t) })) };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/dns-json" } });
  });
  return calls;
}

/** Every recorded non-GET DoH call: must be empty. */
export const nonGetDoh = (calls: DohCall[]): DohCall[] => calls.filter((c) => c.method !== "GET");
