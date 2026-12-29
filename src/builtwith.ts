// BuiltWith MCP client for Lead Automation (Phase 2, task 14, spec 6.1, AD-6).
//
// WHY THIS FILE EXISTS. The engine pulls sites from BuiltWith's MCP server.
// The same Bearer key that lists sites can also BUY things: BuiltWith's MCP
// exposes purchase / payment tools (mpp-*, payment-*, x402-*) next to the free
// list-api. A list call costs 0 credits; a purchase call spends real money.
// So "never call a purchase tool" is structural here, not a convention:
//
//   1. ONE TOOL. The tool name is the constant BUILTWITH_TOOL ("list-api").
//      No exported function takes a tool name or a method, and no other MCP
//      method (tools/list, initialize, usage-api ...) is ever sent.
//   2. ONE SEND PATH. Every request body goes through isAllowedMcpBody()
//      immediately before the single fetch() in this file. A body that is not
//      exactly a tools/call of list-api with {tech, country, meta, offset?}
//      is refused (builtwith_tool_blocked) and nothing leaves the Worker.
//      builtwith.test.ts scans this file and records every request to prove it.
//   3. NEVER THROWS. Every failure comes back as a stable code from spec 6.3
//      (+ builtwith_tech_limit / builtwith_unknown_tech, which BuiltWith
//      reports inside a 200 answer). The engine maps codes to retry or fail.
//   4. FAILS CLOSED (R-4). An unset or blank BUILTWITH_API_KEY sends nothing.
//
// Wire shape (verified live 2026-12-03, clarifications.md): POST JSON-RPC 2.0;
// the answer is JSON or one SSE `data:` frame; result.content[0].text is a
// JSON string {NextOffset, Results:[{D, Country, E, S, R, LD, FD, META:{...}}]}
// or {Errors:[{Message}]}. NextOffset "END" = no more pages. Countries go out
// as BuiltWith codes (GB -> UK) and come back through bwRecord/leadCountry
// (UK -> GB). Tests never reach the real host: BUILTWITH_MCP_BASE points at a
// stub (vitest fetch stubs, scripts/builtwith-dev-stub.py).

import { bwRecord, leadCountry, toBuiltWithCountry, type LaBwRecord } from "./lacore";
import {
  BUILTWITH_FETCH_TIMEOUT_MS, BUILTWITH_MCP_BASE_DEFAULT, BUILTWITH_PAGE_MAX_ROWS, type Env,
} from "./types";

/** The ONLY MCP tool this Worker may call. */
export const BUILTWITH_TOOL = "list-api";
/** The only JSON-RPC method sent. */
const MCP_METHOD = "tools/call";
const ARG_KEYS: ReadonlySet<string> = new Set(["tech", "country", "meta", "offset"]);

export type BwErrorCode =
  | "builtwith_unconfigured" | "builtwith_auth" | "builtwith_rate_limited" | "builtwith_unavailable"
  | "builtwith_bad_response" | "builtwith_tech_limit" | "builtwith_unknown_tech" | "builtwith_tool_blocked";

/** One record of a page: lacore's normalised row + the lead country (ISO,
 *  UK -> GB, ccTLD fallback) so callers never see BuiltWith's UK. */
export interface BwRecord extends LaBwRecord { country: string | null }
export interface BwPage {
  records: BwRecord[];
  /** Exact NextOffset to send next time; null when exhausted. */
  next_offset: string | null;
  /** BuiltWith answered NextOffset "END" (or none): no more pages. */
  exhausted: boolean;
}
export type BwResult =
  | { ok: true; page: BwPage }
  | { ok: false; code: BwErrorCode; status: number | null; detail: string };

const TECH_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+&'()\/-]{0,79}$/;
const OFFSET_RE = /^[A-Za-z0-9_\-=+\/.]{1,200}$/;

/** The list-api request for one technology x one country (spec 6.1). The
 *  country is ISO (GB) and goes out as BuiltWith's code (UK). `offset` is
 *  omitted on the first page. Null when an argument is unusable. Pure. */
export function buildListRequest(tech: string, country: string, offset?: string | null): Record<string, unknown> | null {
  const t = typeof tech === "string" ? tech.trim() : "";
  const c = toBuiltWithCountry(country);
  if (!TECH_RE.test(t) || !c) return null;
  const args: Record<string, unknown> = { tech: t, country: c, meta: true };
  if (offset != null && offset !== "") {
    if (typeof offset !== "string" || !OFFSET_RE.test(offset)) return null;
    args.offset = offset;
  }
  return { jsonrpc: "2.0", id: 1, method: MCP_METHOD, params: { name: BUILTWITH_TOOL, arguments: args } };
}

/** THE send guard (rule 2): true only for a tools/call of list-api whose
 *  arguments are a subset of {tech, country, meta, offset} with meta === true.
 *  Anything else (mpp-*, payment-*, x402-*, usage-api, tools/list, a tool name
 *  with different case or padding) is false. */
export function isAllowedMcpBody(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.jsonrpc !== "2.0" || b.method !== MCP_METHOD) return false;
  const p = b.params as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  if (Object.keys(p).some((k) => k !== "name" && k !== "arguments")) return false;
  if (p.name !== BUILTWITH_TOOL) return false;
  const a = p.arguments as Record<string, unknown> | null | undefined;
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  if (Object.keys(a).some((k) => !ARG_KEYS.has(k))) return false;
  return a.meta === true && typeof a.tech === "string" && typeof a.country === "string";
}

const fail = (code: BwErrorCode, status: number | null, detail: string): BwResult =>
  ({ ok: false, code, status, detail: detail.slice(0, 200) });

/** BuiltWith's error sentences -> codes. "Over technology limit of 190" is
 *  its own code: the account's technology allowance is used up, which no
 *  retry fixes (an admin frees slots or waits for the period). */
function messageCode(msg: string): BwErrorCode {
  if (/over technology limit/i.test(msg)) return "builtwith_tech_limit";
  if (/no technology with that name/i.test(msg)) return "builtwith_unknown_tech";
  if (/invalid api key|api key (is )?(invalid|missing|required)|unauthori[sz]ed|forbidden/i.test(msg)) return "builtwith_auth";
  if (/rate limit|too many requests/i.test(msg)) return "builtwith_rate_limited";
  return "builtwith_bad_response";
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const tryJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };

/** The JSON-RPC envelope from a plain JSON answer or from the SSE frames of
 *  a Streamable-HTTP answer (`event: message` / `data: {...}`). */
function envelope(raw: string): Record<string, unknown> | null {
  const direct = tryJson(raw.trim());
  if (isObj(direct)) return direct;
  for (const line of raw.split(/\r?\n/)) {
    const m = /^data:\s?(.*)$/.exec(line);
    const v = m ? tryJson(m[1]) : undefined;
    if (isObj(v) && ("result" in v || "error" in v)) return v;
  }
  return null;
}

function errorsText(errs: unknown): string {
  if (!Array.isArray(errs)) return "";
  return errs.map((e) => (isObj(e) ? String(e.Message ?? e.message ?? "") : String(e ?? ""))).filter(Boolean).join("; ");
}

/** A 2xx answer body -> page or error. Pure, never throws; the fixtures in
 *  src/__tests__/fixtures/builtwith-list-*.json go through here. */
export function parseListAnswer(raw: string): BwResult {
  const env = envelope(String(raw ?? ""));
  if (!env) return fail("builtwith_bad_response", null, "not_json");
  if (isObj(env.error)) {
    const msg = String(env.error.message ?? "");
    return fail(messageCode(msg), null, `rpc_error: ${msg}`);
  }
  const result = env.result;
  if (!isObj(result)) return fail("builtwith_bad_response", null, "no_result");
  const content = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = isObj(content) && typeof content.text === "string" ? content.text : null;
  if (text === null) return fail("builtwith_bad_response", null, "no_content_text");
  const data = tryJson(text);
  if (!isObj(data)) {
    // A tool error is often plain text ("Over technology limit of 190").
    const code = messageCode(text);
    return fail(code, null, code === "builtwith_bad_response" ? `text: ${text}` : text);
  }
  const errs = errorsText(data.Errors);
  if (errs) return fail(messageCode(errs), null, errs);
  if (result.isError === true) return fail("builtwith_bad_response", null, "tool_error");
  if (data.Results !== null && data.Results !== undefined && !Array.isArray(data.Results)) {
    return fail("builtwith_bad_response", null, "results_not_array");
  }
  if (!("Results" in data) && !("NextOffset" in data)) return fail("builtwith_bad_response", null, "no_results");
  const rows = (Array.isArray(data.Results) ? data.Results : []).slice(0, BUILTWITH_PAGE_MAX_ROWS);
  const records: BwRecord[] = rows.map((row) => {
    const rec = bwRecord(row);
    return { ...rec, country: leadCountry(rec) };
  });
  const next = typeof data.NextOffset === "string" ? data.NextOffset.trim() : "";
  const exhausted = !next || next.toUpperCase() === "END";
  return { ok: true, page: { records, next_offset: exhausted ? null : next, exhausted } };
}

const isSet = (k: string | undefined | null): k is string => typeof k === "string" && k.trim().length > 0;

/** Upstream text can echo the key; strip it before any slice (as jethatch.ts). */
function redact(env: Env, text: string): string {
  const key = env.BUILTWITH_API_KEY?.trim();
  const out = key ? text.split(key).join("[redacted]") : text;
  return out.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]");
}

function deadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(BUILTWITH_FETCH_TIMEOUT_MS);
  if (!signal) return timeout;
  const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  return typeof any === "function" ? any.call(AbortSignal, [signal, timeout]) : signal;
}

/** One list-api page: one technology x one country, optionally from a
 *  NextOffset. The only function in this Worker that talks to BuiltWith.
 *  Never throws. Single shot: the engine's stage ladder owns retries
 *  (builtwith_rate_limited / builtwith_unavailable are the retryable codes). */
export async function listTechnology(
  env: Env, tech: string, country: string, offset?: string | null, signal?: AbortSignal,
): Promise<BwResult> {
  if (!isSet(env.BUILTWITH_API_KEY)) return fail("builtwith_unconfigured", null, "BUILTWITH_API_KEY unset");
  const body = buildListRequest(tech, country, offset);
  if (!body) return fail("builtwith_bad_response", null, "invalid_argument");
  // Rule 2: the guard sits right before the only fetch.
  if (!isAllowedMcpBody(body)) return fail("builtwith_tool_blocked", null, "tool_blocked");
  let res: Response;
  try {
    res = await fetch(env.BUILTWITH_MCP_BASE || BUILTWITH_MCP_BASE_DEFAULT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.BUILTWITH_API_KEY.trim()}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
      signal: deadline(signal),
    });
  } catch (err) {
    return fail("builtwith_unavailable", null, `network: ${redact(env, String(err))}`);
  }
  let raw: string;
  try {
    raw = await res.text();
  } catch (err) {
    return fail("builtwith_unavailable", res.status, `read: ${redact(env, String(err))}`);
  }
  if (res.status === 401 || res.status === 403) return fail("builtwith_auth", res.status, `http_${res.status}`);
  if (res.status === 429) return fail("builtwith_rate_limited", res.status, "http_429");
  if (res.status >= 500 || res.status === 408) {
    return fail("builtwith_unavailable", res.status, `http_${res.status}: ${redact(env, raw)}`);
  }
  if (!res.ok) {
    // A 4xx with a BuiltWith sentence (e.g. the tech limit) keeps its code.
    const code = messageCode(raw);
    return fail(code, res.status, `http_${res.status}: ${redact(env, raw)}`);
  }
  const out = parseListAnswer(raw);
  return out.ok ? out : { ...out, status: res.status, detail: redact(env, out.detail).slice(0, 200) };
}
