// A by-origin JetHatch stub for the AI reply draft suites (card create + list).
//
// THE REAL JETHATCH API IS NEVER CALLED. `globalThis.fetch` is replaced for
// the origin of JH_BASE only; every other request goes to the fetch that was
// there before, so Miniflare's own proxy and the other by-origin stubs are
// untouched. Every call to the origin is recorded BEFORE it is answered.
//
// THE WRITE RULE OF src/jethatch.ts, ENFORCED BY THE FIXTURE: the only writes
// answered are POST /boards/{id}/cards and PATCH /boards/{id}/cards/{card}
// (the card start, 2026-12-01). Any other write THROWS, so a helper that grew
// a fourth write fails here rather than against a live board.
//
// Point the code under test at it with `JETHATCH_API_BASE: JH_BASE`.

import { vi } from "vitest";

/** A host that does not resolve, so a routing mistake cannot reach anything. */
export const JH_BASE = "https://jethatch.invalid/api/v1";
/** Fake literals. No real key exists on this box, and none belongs in a test. */
export const JH_KEY = "jh_test_key_0123456789abcdef";
export const JH_BOARD = "board-aidraft-1";
export const JH_AGENT = "agent-drafter-1";

export interface JhCall {
  method: string;
  /** The full URL: the key is a header, so the URL must never carry it. */
  url: string;
  path: string;
  query: Record<string, string>;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  /** The request body exactly as sent (a write), else undefined. */
  body?: string;
}

/** One programmed answer. `body`: a string is sent as-is (use it for the
 *  non-JSON case), anything else is JSON. `throwAfterRecord` is THE AMBIGUOUS
 *  CASE: the call is recorded (upstream "got" it) and then fetch rejects, as
 *  when a deadline fires after the request left. */
export interface JhReply {
  status?: number;
  body?: unknown;
  throwAfterRecord?: boolean;
}

/** A fixed reply, or a function of the call and its 1-based count. */
export type JhAnswer = JhReply | ((call: JhCall, n: number) => JhReply);

export interface JhCardsOpts {
  base?: string;
  /** POST /boards/{id}/cards. Default: 201 with a `CardOut` in `backlog`. */
  create?: JhAnswer;
  /** GET /boards/{id}/cards. Default: `{data: []}`. */
  list?: JhAnswer;
  /** PATCH /boards/{id}/cards/{card}. Default: 200 with a `CardOut` in `ready`. */
  start?: JhAnswer;
}

export interface JhCardsStub {
  calls: JhCall[];
  /** Reprogram the card start mid-test. */
  onStart: (answer: JhAnswer) => void;
  /** Every POST /boards/{id}/cards, in order, with the parsed body. */
  created: () => { call: JhCall; board: string; body: Record<string, unknown> }[];
  /** Reprogram mid-test. */
  onCreate: (answer: JhAnswer) => void;
  onList: (answer: JhAnswer) => void;
  /** Puts back the fetch that was there before. Call it in afterEach. */
  restore: () => void;
}

const CARDS_PATH = /\/boards\/([^/]+)\/cards$/;
/** PATCH /boards/{id}/cards/{card}: the card start. */
const CARD_PATH = /\/boards\/([^/]+)\/cards\/[^/]+$/;

function respond(reply: JhReply, fallbackStatus: number): Response {
  if (reply.throwAfterRecord) throw new TypeError("stub: connection lost after the request was sent");
  const status = reply.status ?? fallbackStatus;
  if (typeof reply.body === "string") return new Response(reply.body, { status });
  return new Response(JSON.stringify(reply.body ?? {}), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The default `CardOut`: the fields Outbound Deck stores, numbered per create. */
export function cardOut(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `card-${n}`, org_task_number: 100 + n, chat_session_id: `sess-${n}`, state: "backlog", ...extra };
}

export function stubJhCards(opts: JhCardsOpts = {}): JhCardsStub {
  const origin = new URL(opts.base ?? JH_BASE).origin;
  const calls: JhCall[] = [];
  let create: JhAnswer = opts.create ?? ((call, n) => {
    const sent = JSON.parse(call.body ?? "{}") as Record<string, unknown>;
    return { status: 201, body: cardOut(n, { title: sent.title }) };
  });
  let list: JhAnswer = opts.list ?? { status: 200, body: { data: [], next_cursor: null } };
  let start: JhAnswer = opts.start ?? { status: 200, body: { id: "card-1", column_key: "ready", state: "working" } };
  let creates = 0;
  let lists = 0;
  let starts = 0;
  const pick = (a: JhAnswer, call: JhCall, n: number): JhReply => (typeof a === "function" ? a(call, n) : a);

  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.origin !== origin) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: url.href,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    const cards = CARDS_PATH.test(call.path);
    if (call.method === "POST" && cards) return respond(pick(create, call, ++creates), 201);
    if (call.method === "PATCH" && CARD_PATH.test(call.path)) return respond(pick(start, call, ++starts), 200);
    if (call.method !== "GET") throw new Error(`unexpected JetHatch write: ${call.method} ${call.path}`);
    if (cards) return respond(pick(list, call, ++lists), 200);
    // Any other read (the fleet sampler on a harness tick): an empty page.
    return respond({ body: { data: [], next_cursor: null } }, 200);
  });

  return {
    calls,
    created: () =>
      calls.flatMap((call) => {
        const m = CARDS_PATH.exec(call.path);
        if (!m || call.method !== "POST") return [];
        return [{ call, board: decodeURIComponent(m[1]), body: JSON.parse(call.body ?? "{}") as Record<string, unknown> }];
      }),
    onCreate: (answer) => { create = answer; },
    onList: (answer) => { list = answer; },
    /** Reprogram the card start (the PATCH). */
    onStart: (answer) => { start = answer; },
    restore: () => { globalThis.fetch = previous; },
  };
}
