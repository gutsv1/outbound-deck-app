// A by-origin Instantly v2 stub for the Mailbox Health suites (sweep, guards,
// spam resolution, readers).
//
// THE REAL INSTANTLY API IS NEVER CALLED. `globalThis.fetch` is replaced for
// the Instantly origin only (INSTANTLY_API_BASE or api.instantly.ai); the
// Bearer key picks the workspace via `workspaces` (unknown key -> 401). Every
// call is recorded as {method, path, query, ws} -- never the key. ANY non-GET
// is recorded and THROWS unless the case passed `allowReply` and the call is
// POST /api/v2/emails/reply (send-reply's one write). The readers catch fetch
// errors, so a write would only look like a network failure to them: assert
// `nonGetCalls(calls)` is empty, that is the read-only proof (MH-SW-U-003).
// GET /api/v2/api-keys answers {items:[]} so runKeyGuard (minute cron, same
// keys) never issues a DELETE during an h.tick() case. An unknown GET path
// throws too, so a new endpoint cannot slip past the stub.
// Customizer: `allowAddLeads` opens POST /api/v2/leads/add (ixaddleads.ts:
// in-workspace skip, idempotency replay, per-call faults); each such call
// carries `result` (what the stub created/skipped). Absent = it throws.

import { vi } from "vitest";
import { createAddLeadsLedger, type IxAddLeadsOpts, type IxAddResult } from "./ixaddleads";

export { createdLeads, type IxAddFault, type IxAddLeadsOpts, type IxAddResult } from "./ixaddleads";

export interface IxCall {
  method: string;
  path: string;
  query: Record<string, string>;
  /** Workspace of the Bearer key, null for an unknown key. */
  ws: string | null;
  /** The request body (writes only). */
  body?: string;
  /** POST /api/v2/leads/add only: what the stub did with the chunk. */
  result?: IxAddResult;
}

/** A fault answer: a Response, an Error (thrown = network failure), or
 *  "hang" (never answers; rejects when the request's signal aborts). */
export type IxFault = Response | Error | "hang" | undefined;

export interface IxStubOpts {
  /** Key value -> workspace. */
  workspaces: Record<string, string>;
  /** Accounts per workspace, paged 100 (or `limit`) by `starting_after` = last email. */
  accounts?: Record<string, Record<string, unknown>[]>;
  /** Daily rows per workspace ({date, email_account, sent, bounced, ...});
   *  filtered by the request's emails= list and date range. */
  daily?: Record<string, Record<string, unknown>[]>;
  /** Emails per workspace by id (GET /api/v2/emails/{id}); missing -> 404. */
  emails?: Record<string, Record<string, Record<string, unknown>>>;
  /** Consulted first for every GET; return undefined to answer normally. */
  faults?: (call: IxCall) => IxFault;
  /** Answers 414 when the request URL is longer than this. */
  maxUrlLength?: number;
  /** Opt-in for POST /api/v2/emails/reply. ABSENT BY DEFAULT: it throws. */
  allowReply?: (body: Record<string, unknown>, call: IxCall) => Response;
  /** Opt-in for POST /api/v2/leads/add (`true` = no knobs). ABSENT BY DEFAULT: it throws. */
  allowAddLeads?: IxAddLeadsOpts | true;
  /** Defaults to https://api.instantly.ai. */
  origin?: string;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")));
  });
}

function answerGet(opts: IxStubOpts, call: IxCall): Response {
  const ws = call.ws as string;
  if (call.path === "/api/v2/api-keys") return json({ items: [] });
  if (call.path === "/api/v2/accounts") {
    const all = opts.accounts?.[ws] ?? [];
    const limit = Number(call.query.limit ?? "100");
    const after = call.query.starting_after;
    const from = after ? all.findIndex((a) => a.email === after) + 1 : 0;
    const items = all.slice(from, from + limit);
    const more = from + limit < all.length;
    return json({ items, next_starting_after: more ? (items[items.length - 1]?.email ?? null) : null });
  }
  if (call.path === "/api/v2/accounts/analytics/daily") {
    const want = new Set((call.query.emails ?? "").split(",").filter(Boolean).map((e) => e.toLowerCase()));
    const s = call.query.start_date ?? "0000-00-00", e = call.query.end_date ?? "9999-12-31";
    return json((opts.daily?.[ws] ?? []).filter((r) => {
      const d = String(r.date ?? "").slice(0, 10);
      return want.has(String(r.email_account ?? "").toLowerCase()) && d >= s && d <= e;
    }));
  }
  const em = /^\/api\/v2\/emails\/([^/]+)$/.exec(call.path);
  if (em && em[1] !== "reply") {
    const row = opts.emails?.[ws]?.[decodeURIComponent(em[1])];
    return row ? json(row) : json({ error: "not_found" }, 404);
  }
  throw new Error(`unexpected Instantly path: GET ${call.path}`);
}

export function stubInstantly(opts: IxStubOpts): IxCall[] {
  const calls: IxCall[] = [];
  const origin = new URL(opts.origin ?? "https://api.instantly.ai").origin;
  const previous = globalThis.fetch;
  const ledger = opts.allowAddLeads ? createAddLeadsLedger(opts.allowAddLeads === true ? {} : opts.allowAddLeads) : null;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.origin !== origin) return previous(input as RequestInfo, init);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const key = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const call: IxCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      ws: Object.prototype.hasOwnProperty.call(opts.workspaces, key) ? opts.workspaces[key] : null,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method === "POST" && call.path === "/api/v2/emails/reply" && opts.allowReply) {
      return opts.allowReply(JSON.parse(call.body ?? "{}") as Record<string, unknown>, call);
    }
    if (call.method === "POST" && call.path === "/api/v2/leads/add" && ledger) {
      if (call.ws === null) return json({ error: "unauthorized" }, 401);
      let body: Record<string, unknown>;
      try { body = JSON.parse(call.body ?? "") as Record<string, unknown>; } catch { return json({ error: "bad_json" }, 400); }
      return ledger.answer(call.ws, body, init?.signal, (r) => { call.result = r; });
    }
    if (call.method !== "GET") throw new Error(`unexpected Instantly write: ${call.method} ${call.path}`);
    if (call.ws === null) return json({ error: "unauthorized" }, 401);
    const fault = opts.faults?.(call);
    if (fault === "hang") return hang(init?.signal);
    if (fault instanceof Error) throw fault;
    if (fault) return fault;
    if (opts.maxUrlLength !== undefined && url.href.length > opts.maxUrlLength) return json({ error: "uri_too_long" }, 414);
    return answerGet(opts, call);
  });
  return calls;
}

/** Every recorded non-GET call: must be empty for mailbox-health code paths. */
export const nonGetCalls = (calls: IxCall[]): IxCall[] => calls.filter((c) => c.method !== "GET");

/** An account row as /api/v2/accounts serialises it (the fields MH reads). */
export function rawAccount(email: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { email, first_name: "Adam", last_name: "Stone", status: 1, warmup_status: 1, stat_warmup_score: 98, provider_code: 2, daily_limit: 30, timestamp_created: "2026-01-01T00:00:00.000Z", setup_pending: false, ...extra };
}

/** A daily analytics row. */
export function rawDaily(email: string, date: string, sent: number, bounced: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { date, email_account: email, sent, bounced, contacted: sent, replies: 0, opened: 0, ...extra };
}
