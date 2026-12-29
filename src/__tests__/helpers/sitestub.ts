// helpers/sitestub.ts — fake homepages for the English-site check (sitelang.ts).
//
// NO REAL NETWORK. `globalThis.fetch` is replaced; EVERY URL is answered from
// the map (keyed by full href), unknown URLs answer 404. Every call is
// recorded with its method, redirect mode and request headers, and a non-GET
// throws, so suites can prove the probe is GET-only with no cookies.
import { vi } from "vitest";

/** A page: html body (+ headers / status), a redirect, or a failure mode.
 *  `stream` = an endless body of `chunk`-byte pieces (counts bytes pulled);
 *  `stall` = one chunk, then a body that never ends; `hang` = no response
 *  until the request's signal aborts; `network` = fetch throws. */
export type SitePage =
  | { html?: string; status?: number; headers?: Record<string, string> }
  | { redirect: string; status?: number }
  | { stream: number; html?: string }
  | "stall" | "hang" | "network";

export interface SiteCall { url: string; method: string; redirect: string | undefined; headers: Record<string, string> }

export function stubSites(pages: Record<string, SitePage>): { calls: SiteCall[]; pulled: () => number } {
  const calls: SiteCall[] = [];
  let pulled = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const call = { url, method: (init?.method ?? "GET").toUpperCase(), redirect: init?.redirect, headers };
    calls.push(call);
    if (call.method !== "GET") throw new Error(`unexpected site write: ${call.method}`);
    const p = Object.prototype.hasOwnProperty.call(pages, url) ? pages[url] : { status: 404, html: "nope" };
    if (p === "network") throw new TypeError("fetch failed");
    if (p === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")));
      });
    }
    if (p === "stall") {
      const body = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode("<html><head><title>")); },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }
    if ("redirect" in p) return new Response(null, { status: p.status ?? 302, headers: { location: p.redirect } });
    if ("stream" in p) {
      const size = p.stream;
      const head = new TextEncoder().encode(p.html ?? "");
      let first = true;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          const chunk = first ? head : new TextEncoder().encode("x".repeat(size));
          first = false;
          pulled += chunk.byteLength;
          c.enqueue(chunk);
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(p.html ?? "", {
      status: p.status ?? 200, headers: { "content-type": "text/html; charset=utf-8", ...(p.headers ?? {}) },
    });
  });
  return { calls, pulled: () => pulled };
}
