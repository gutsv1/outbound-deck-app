// A by-origin Pipedrive stub for the note-index and audit suites.
//
// THE REAL PIPEDRIVE API IS NEVER CALLED. `globalThis.fetch` is replaced for
// pipedrive.com hosts only: GET /notes is answered by the handler the test
// passes (keyed on `start` and `day`), GET /users/me (the quota probe) by
// `me`, GET /deals/{id} by `deal`, GET /deals/{id}/activities by
// `activities`, every call is recorded, and ANY write throws unless the test
// opted in with `createActivity` (POST /activities, the audit's one write) --
// a future edit that adds a POST to the indexer cannot quietly reach the
// live CRM. Everything else is handed to the real fetch, so Miniflare's own
// proxy is untouched.

import { vi } from "vitest";

export interface AcCall {
  method: string;
  path: string;
  query: Record<string, string>;
  /** The full URL, for "the token is only ever in the query" assertions. */
  href: string;
  /** The request body exactly as sent (a write), else undefined. */
  body?: string;
}

export interface AcStubOpts {
  /** Answers GET /notes. Default: an empty day. */
  notes?: (start: number, day: string, call: AcCall) => Response;
  /** Answers GET /users/me. Default: an envelope with ok quota headers. */
  me?: () => Response;
  /** Answers GET /deals/{id} (the lane lookup). Default: `data: null`, the
   *  "deal missing" answer, which is terminal -- so a suite that does not
   *  care about lanes sees one lookup per inbound deal and never a retry. */
  deal?: (id: number, call: AcCall) => Response;
  /** Answers GET /deals/{id}/activities (the audit's "exists" check).
   *  Default: an empty deal, so a due row reads would_create in shadow. */
  activities?: (id: number, call: AcCall) => Response;
  /** Answers POST /activities. ABSENT BY DEFAULT: a suite that has not opted
   *  in sees the write throw, exactly as before -- shadow mode's "zero POSTs"
   *  is proven by that throw as much as by the recorded calls. */
  createActivity?: (body: Record<string, unknown>, call: AcCall) => Response;
}

/** A `/deals/{id}/activities` row as v1 serialises the fields the audit reads. */
export function rawActivity(id: number, subject: string, addTime: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, subject, type: "task", due_date: addTime.slice(0, 10), user_id: 10000121, add_time: addTime, done: false, deal_id: 1, ...extra };
}

/** An `activities` handler that honours `start` / `limit` the way v1 does:
 *  the slice, plus `more_items_in_collection` / `next_start` (CR-2). */
export function pagedActivities(rows: Record<string, unknown>[]): (id: number, call: AcCall) => Response {
  return (_id, call) => {
    const start = Number(call.query.start ?? "0");
    const limit = Number(call.query.limit ?? "100");
    const more = start + limit < rows.length;
    return envelope(rows.slice(start, start + limit), paging(more, more ? start + limit : undefined));
  };
}

/** A GET /deals/{id} body as v1 serialises the fields getDealLite reads. */
export function rawDeal(id: number, pipelineId: number, extra: Record<string, unknown> = {}): Response {
  return envelope({ id, pipeline_id: pipelineId, stage_id: 1, status: "open", person_id: { value: 583000 + (id % 500) }, ...extra });
}

/** The headers every real response carries (verified live 2026-10-02: the
 *  token-budget daily pair plus the burst pair; no x-daily-requests-left). */
export const QUOTA_HEADERS = {
  "Content-Type": "application/json",
  "x-daily-ratelimit-token-limit": "4130000",
  "x-daily-ratelimit-token-remaining": "3611000",
  "x-ratelimit-limit": "40",
  "x-ratelimit-remaining": "39",
  "x-ratelimit-reset": "2",
};

export function envelope(data: unknown, extra: Record<string, unknown> = {}, status = 200): Response {
  return new Response(JSON.stringify({ success: true, data, ...extra }), { status, headers: QUOTA_HEADERS });
}

export function paging(more: boolean, nextStart?: number): Record<string, unknown> {
  return {
    additional_data: {
      pagination: { limit: 100, more_items_in_collection: more, ...(nextStart === undefined ? {} : { next_start: nextStart }) },
    },
  };
}

export const AC_USER = 1000107;

/** A `/notes` row as v1 serialises it. The stamp defaults to today (UTC) so
 *  the live cursor's day and the row agree; `content` defaults to a reply
 *  marker, so a page of filler notes tags `reply` and never `inbound`. */
export function rawNote(id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const day = new Date().toISOString().slice(0, 10);
  const stamp = `${day} ${String(10 + Math.floor((id % 500) / 60)).padStart(2, "0")}:${String(id % 60).padStart(2, "0")}:00`;
  return {
    id,
    user_id: AC_USER,
    deal_id: 845000 + (id % 500),
    person_id: 583000 + (id % 500),
    org_id: 561074,
    content: `<p>Reply sent</p><p>note ${id}</p>`,
    add_time: stamp,
    update_time: stamp,
    active_flag: true,
    ...extra,
  };
}

/** `n` rows with ids from `firstId` in one page, with the paging flags. */
export function notesPage(firstId: number, n: number, more: boolean, nextStart?: number): Response {
  return envelope(Array.from({ length: n }, (_, i) => rawNote(firstId + i)), paging(more, nextStart));
}

/** Full pages for ever: ids 1_000_000 + start, `more` always true. */
export function endlessNotes(start: number): Response {
  return notesPage(1_000_000 + start, 100, true, start + 100);
}

export function stubPipedrive(opts: AcStubOpts = {}): AcCall[] {
  const calls: AcCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
    const call: AcCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      href: url.href,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method === "POST" && call.path.endsWith("/activities") && opts.createActivity) {
      return opts.createActivity(JSON.parse(call.body ?? "{}") as Record<string, unknown>, call);
    }
    if (call.method !== "GET") throw new Error(`unexpected Pipedrive write: ${call.method} ${call.path}`);
    const activities = /\/deals\/(\d+)\/activities$/.exec(call.path);
    if (activities) return (opts.activities ?? (() => envelope([])))(Number(activities[1]), call);
    if (call.path.endsWith("/notes")) {
      const handler = opts.notes ?? (() => envelope(null));
      return handler(Number(call.query.start ?? "0"), call.query.start_date ?? "", call);
    }
    if (call.path.endsWith("/users/me")) return (opts.me ?? (() => envelope({ id: AC_USER })))();
    const deal = /\/deals\/(\d+)$/.exec(call.path);
    if (deal) return (opts.deal ?? (() => envelope(null)))(Number(deal[1]), call);
    // The audit slot also runs the call-task sweep, the funnel sync and the
    // duplicate merge, which list these collections: nothing to do for them.
    if (/\/(activities|deals|deals\/timeline|stages|activityTypes|users)$/.test(call.path)) return envelope([], paging(false));
    // A saved filter with no conditions: the funnel sync stops there.
    if (/\/filters\/\d+$/.test(call.path)) return envelope({ id: 1, conditions: null });
    throw new Error(`unexpected Pipedrive path: ${call.path}`);
  });
  return calls;
}

/** The calls the audit itself makes, without the other jobs on its cron slot. */
export const auditCalls = (calls: AcCall[]): AcCall[] =>
  calls.filter((c) => /\/(notes|users\/me|deals\/\d+|deals\/\d+\/activities)$/.test(c.path));
export const notesCalls = (calls: AcCall[]): AcCall[] => calls.filter((c) => c.path.endsWith("/notes"));
/** The deal ids whose activities were listed, in call order. */
export const activitiesCalls = (calls: AcCall[]): number[] =>
  calls.flatMap((c) => {
    const m = /\/deals\/(\d+)\/activities$/.exec(c.path);
    return m && c.method === "GET" ? [Number(m[1])] : [];
  });
/** Every POST /activities, in order: the raw body and its parsed form. */
export const postedActivities = (calls: AcCall[]): { raw: string; body: Record<string, unknown> }[] =>
  calls
    .filter((c) => c.method === "POST" && c.path.endsWith("/activities"))
    .map((c) => ({ raw: c.body ?? "", body: JSON.parse(c.body ?? "{}") as Record<string, unknown> }));
/** The deal ids looked up, in call order. */
export const dealsCalls = (calls: AcCall[]): number[] =>
  calls.flatMap((c) => {
    const m = /\/deals\/(\d+)$/.exec(c.path);
    return m ? [Number(m[1])] : [];
  });
