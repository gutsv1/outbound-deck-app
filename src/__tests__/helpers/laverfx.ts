// Verifying-stage stubs for the engine suites (task 20): DoH (MX), homepage
// probes and EmailListVerify, layered on the laengfx recording stub. Every
// call is pushed to up.calls; any other origin falls through to laengfx.
// Fictional hosts only; the real network is never reached.
import { vi } from "vitest";
import type { Call, Upstream } from "./laengfx";

export const DOH = "https://doh.test";
export const SITES = "https://sites.test";
export const ELV = "https://elv.test";
/** Env pointing the three clients at the stubs. */
export const VER_ENV = { DOH_API_BASE: `${DOH}/dns-query`, SITE_PROBE_BASE: SITES, ELV_API_BASE: ELV };

/** MX: hosts (NOERROR, [] = no MX), or a failure. */
export type MxAns = string[] | "servfail" | "nxdomain" | "network";
/** Homepage: its <html lang>, or a failure (number = HTTP status). */
export type LangAns = string | "network" | number;
export type ElvCall = "upload" | "progress" | "download";

export interface VerifyStub {
  mx: Record<string, MxAns>; mxDefault: MxAns;
  lang: Record<string, LangAns>; langDefault: LangAns;
  /** Consulted first: n = 1-based count of that ELV call so far. */
  elvFault?: (call: ElvCall, n: number) => Response | Error | undefined;
  /** Progress reads answering "processing" before "finished". */
  pollsBeforeFinish: number;
  /** ELV result per address: bad* email_disabled, catch* ok_for_all, else ok. */
  result: (email: string) => string;
  uploads: string[][];
  n: Record<ElvCall, number>;
}

export const defaultResult = (email: string) =>
  (email.startsWith("bad") ? "email_disabled" : email.startsWith("catch") ? "ok_for_all" : "ok");

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const html = (lang: string) => `<html lang="${lang}"><head><title>Shop</title></head><body>hello</body></html>`;

export const dohCalls = (up: Upstream) => up.calls.filter((c) => c.origin === DOH);
export const siteCalls = (up: Upstream) => up.calls.filter((c) => c.origin === SITES);
export const elvCalls = (up: Upstream) => up.calls.filter((c) => c.origin === ELV);

/** Install the stubs over the current (laengfx) fetch. */
export function stubVerify(up: Upstream, init: Partial<VerifyStub> = {}): VerifyStub {
  const v: VerifyStub = {
    mx: {}, mxDefault: ["mx1.mailhost.example"], lang: {}, langDefault: "en", pollsBeforeFinish: 0,
    result: defaultResult, uploads: [], n: { upload: 0, progress: 0, download: 0 }, ...init,
  };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, reqInit?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (![DOH, SITES, ELV].includes(url.origin)) return previous(input as RequestInfo, reqInit);
    const call: Call = { method: (reqInit?.method ?? "GET").toUpperCase(), origin: url.origin, path: url.pathname,
      query: url.searchParams, ws: null, body: null };
    up.calls.push(call);
    if (url.origin === DOH) return doh(v, url.searchParams.get("name") ?? "");
    if (url.origin === SITES) return page(v, url.pathname.split("/")[1] ?? "");
    return elv(v, call, reqInit);
  });
  return v;
}

function doh(v: VerifyStub, name: string): Response {
  const a = Object.prototype.hasOwnProperty.call(v.mx, name) ? v.mx[name] : v.mxDefault;
  if (a === "network") throw new TypeError("fetch failed");
  if (a === "servfail") return json({ Status: 2 });
  if (a === "nxdomain") return json({ Status: 3 });
  return json({ Status: 0, Answer: a.map((h, i) => ({ name: `${name}.`, type: 15, TTL: 300, data: `${10 * (i + 1)} ${h}.` })) });
}

function page(v: VerifyStub, domain: string): Response {
  const a = Object.prototype.hasOwnProperty.call(v.lang, domain) ? v.lang[domain] : v.langDefault;
  if (a === "network") throw new TypeError("fetch failed");
  if (typeof a === "number") return new Response("err", { status: a });
  return new Response(html(a), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function elv(v: VerifyStub, c: Call, reqInit?: RequestInit): Promise<Response> {
  const kind: ElvCall = c.path === "/api/verifyApiFile" ? "upload" : c.path.endsWith("/progress") ? "progress" : "download";
  v.n[kind] += 1;
  const f = v.elvFault?.(kind, v.n[kind]);
  if (f instanceof Error) throw f;
  if (f) return f;
  if (kind === "upload") {
    const file = (reqInit?.body as FormData).get("file_contents") as unknown as Blob;
    v.uploads.push((await file.text()).split("\n").slice(1).filter(Boolean));
    return new Response(`"list${v.uploads.length}"`, { status: 200 });
  }
  if (kind === "progress") return json({ status: v.n.progress > v.pollsBeforeFinish ? "finished" : "processing" });
  const emails = v.uploads[Number(/\/api\/maillists\/list(\d+)/.exec(c.path)?.[1] ?? 0) - 1] ?? [];
  return new Response(`email,ELV Result\n${emails.map((e) => `${e},${v.result(e)}`).join("\n")}\n`, { status: 200 });
}
