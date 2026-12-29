// AID-U-070 .. AID-U-074: createBoardCard() / listBoardCards() and the pinned
// write surface of src/jethatch.ts (spec 3.3, 6.1, GAP-3).
//
// Pure: no Miniflare, no D1. fetch is the by-origin stub in helpers/jhcards.ts;
// the real JetHatch API is never called and the key is a fake literal.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBoardCard,
  listAgents,
  listBoardCards,
  CARD_LIST_MAX_PAGES,
  postSessionMessage,
  startBoardCard,
  type JhCardCreate,
} from "../jethatch";
import type { Env } from "../types";
import { JH_AGENT, JH_BASE, JH_BOARD, JH_KEY, stubJhCards, type JhCardsStub } from "./helpers/jhcards";

const env = { JETHATCH_API_KEY: JH_KEY, JETHATCH_API_BASE: JH_BASE } as Env;

const CARD: JhCardCreate = {
  title: "Reply draft · maya.torres@northfieldbakery.example · LR-9141 a1",
  description: "OUTBOUND DECK REPLY DRAFT REQUEST\ndraft_id: 4812",
  owner: "agent",
  assignee_agent_id: JH_AGENT,
  priority: 1,
};

let stub: JhCardsStub | null = null;
function use(opts: Parameters<typeof stubJhCards>[0] = {}): JhCardsStub {
  stub = stubJhCards(opts);
  return stub;
}
afterEach(() => {
  stub?.restore();
  stub = null;
});

describe("createBoardCard request", () => {
  it("AID-U-070 POSTs /boards/<id>/cards with JSON, the bearer key and a User-Agent", async () => {
    const s = use();
    // A wider object than the type allows: the extra fields must not travel.
    const wide = { ...CARD, stages: ["x"], model_id: "m", execution_mode: "auto" } as JhCardCreate;
    const res = await createBoardCard(env, "board/α 1", wide);
    expect(res.ok).toBe(true);
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0];
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${JH_BASE}/boards/${encodeURIComponent("board/α 1")}/cards`);
    expect(call.url).not.toContain(JH_KEY);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.headers.authorization).toBe(`Bearer ${JH_KEY}`);
    expect((call.headers["user-agent"] ?? "").trim().length).toBeGreaterThan(0);
    expect(call.headers["user-agent"]).toMatch(/OutboundDeck/);
    expect(JSON.parse(call.body ?? "")).toEqual({
      title: CARD.title,
      description: CARD.description,
      owner: "agent",
      assignee_agent_id: JH_AGENT,
      priority: 1,
    });
  });

  it("AID-U-070 makes no request without a key or without a board id", async () => {
    const s = use();
    for (const key of [undefined, "", "   "]) {
      const res = await createBoardCard({ ...env, JETHATCH_API_KEY: key } as Env, JH_BOARD, CARD);
      expect(res).toEqual({ ok: false, detail: "jethatch_unconfigured" });
    }
    for (const board of [undefined, null, "", "  "]) {
      expect(await createBoardCard(env, board, CARD)).toEqual({ ok: false, detail: "jethatch_unconfigured" });
      expect(await listBoardCards(env, board)).toEqual({ ok: false, detail: "jethatch_unconfigured" });
    }
    expect(s.calls).toHaveLength(0);
  });

  it("AID-U-070 hands the signal to fetch, so a deadline releases the socket", async () => {
    const s = use();
    const seen: (AbortSignal | null | undefined)[] = [];
    const stubbed = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.signal);
      return stubbed(input, init);
    }) as typeof fetch;
    const signal = new AbortController().signal;
    await createBoardCard(env, JH_BOARD, CARD, signal);
    expect(seen).toEqual([signal]);
    expect(s.calls).toHaveLength(1);
  });
});

describe("createBoardCard result mapping", () => {
  it("AID-U-071 201 is ok with id, org_task_number, chat_session_id and state", async () => {
    use();
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({
      ok: true,
      data: { id: "card-1", org_task_number: 101, chat_session_id: "sess-1", state: "backlog" },
    });
  });

  it("AID-U-071 201 with a non-JSON body is ok with id null", async () => {
    const none = { id: null, org_task_number: null, chat_session_id: null, state: null };
    const s = use({ create: { status: 201, body: "<html>created</html>" } });
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({ ok: true, data: none });
    // JSON, but not a card: still created, still nothing to store.
    s.onCreate({ status: 201, body: "null" });
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({ ok: true, data: none });
    s.onCreate({ status: 200, body: { id: 7, org_task_number: "12", state: "" } });
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({ ok: true, data: none });
  });

  it.each([
    [401, "jethatch_key_rejected"],
    [403, "jethatch_key_rejected"],
    [404, "jethatch_board_not_found"],
    [422, "jethatch_card_invalid"],
    [429, "jethatch_rate_limited"],
  ])("AID-U-071 %i maps to %s", async (status, detail) => {
    const s = use({ create: { status, body: { detail: "nope" } } });
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({ ok: false, detail });
    expect(s.calls).toHaveLength(1);
  });

  it("AID-U-071 500 maps to jethatch_500 with upstream's text, cut at 160", async () => {
    use({ create: { status: 500, body: `boom ${"x".repeat(400)}` } });
    const res = await createBoardCard(env, JH_BOARD, CARD);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.detail.startsWith("jethatch_500: boom xxx")).toBe(true);
    expect(res.detail.length).toBe("jethatch_500: ".length + 160);
  });

  it("AID-U-071 a thrown fetch maps to jethatch_unreachable (the request may have landed)", async () => {
    const s = use({ create: { throwAfterRecord: true } });
    const res = await createBoardCard(env, JH_BOARD, CARD);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.detail).toMatch(/^jethatch_unreachable: /);
    // Recorded: upstream saw it. That is why the caller must look before retrying.
    expect(s.created()).toHaveLength(1);
  });

  it("AID-U-071 listBoardCards is a GET that reads an envelope or a bare array", async () => {
    const rows = [
      { id: "c1", title: "Reply draft · a@b.example · LR-1 a1", org_task_number: 5, chat_session_id: "s1", state: "backlog", extra: 1 },
      { id: "c2", title: "other" },
      { title: "no id" },
      null,
    ];
    const want = [
      { id: "c1", title: "Reply draft · a@b.example · LR-1 a1", org_task_number: 5, chat_session_id: "s1", state: "backlog" },
      { id: "c2", title: "other", org_task_number: null, chat_session_id: null, state: null },
    ];
    const s = use({ list: { body: { data: rows, next_cursor: null } } });
    expect(await listBoardCards(env, JH_BOARD)).toEqual({ ok: true, data: want });
    s.onList({ body: rows });
    expect(await listBoardCards(env, JH_BOARD)).toEqual({ ok: true, data: want });
    s.onList({ status: 404, body: { detail: "no board" } });
    const miss = await listBoardCards(env, JH_BOARD);
    expect(miss.ok).toBe(false);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(Array(3).fill(`GET /api/v1/boards/${JH_BOARD}/cards`));
    expect(s.calls[0].headers.authorization).toBe(`Bearer ${JH_KEY}`);
  });

  it("AID-U-071 listBoardCards follows next_cursor to the end, and stops at the page holding the reference", async () => {
    const board = Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, title: `Reply draft · LR-${i} a1` }));
    const paged = (call: { query: Record<string, string> }) => {
      const from = Number(call.query.cursor ?? 0);
      return { body: { data: board.slice(from, from + 100), next_cursor: from + 100 < 250 ? String(from + 100) : null } };
    };
    const s = use({ list: paged });
    const all = await listBoardCards(env, JH_BOARD);
    expect(all.ok && all.data.length).toBe(250);
    expect(s.calls.map((c) => c.query)).toEqual([
      { limit: "100" }, { limit: "100", cursor: "100" }, { limit: "100", cursor: "200" },
    ]);
    const hit = await listBoardCards(env, JH_BOARD, "LR-150 a1");
    expect(hit.ok && hit.data.some((c) => c.id === "c150")).toBe(true);
    expect(s.calls).toHaveLength(5);
  });

  it("AID-U-071 listBoardCards says jethatch_list_incomplete, never a short list, when the end cannot be reached", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, title: `t${i}` }));
    const incomplete = { ok: false, detail: "jethatch_list_incomplete" };
    // A full page with no cursor: a bare array, or an envelope without the key.
    const s = use({ list: { body: full } });
    expect(await listBoardCards(env, JH_BOARD)).toEqual(incomplete);
    s.onList({ body: { data: full } });
    expect(await listBoardCards(env, JH_BOARD)).toEqual(incomplete);
    // Upstream ignores the cursor and hands the same one out again.
    s.onList({ body: { data: full, next_cursor: "same" } });
    expect(await listBoardCards(env, JH_BOARD)).toEqual(incomplete);
    expect(s.calls).toHaveLength(4);
    // A list that never ends is given up after CARD_LIST_MAX_PAGES pages.
    s.onList((_c, n) => ({ body: { data: full, next_cursor: `c${n}` } }));
    expect(await listBoardCards(env, JH_BOARD)).toEqual(incomplete);
    expect(s.calls).toHaveLength(4 + CARD_LIST_MAX_PAGES);
    // The reference on a page that was read still counts, and a full page that says "end" is the end.
    s.onList({ body: full });
    expect((await listBoardCards(env, JH_BOARD, "t7")).ok).toBe(true);
    s.onList({ body: { data: full, next_cursor: null } });
    expect((await listBoardCards(env, JH_BOARD)).ok).toBe(true);
    // A later page that fails is a failure, not the pages before it.
    s.onList((_c, n) => (n % 2 ? { body: { data: full, next_cursor: "p2" } } : { status: 503, body: "down" }));
    expect((await listBoardCards(env, JH_BOARD)).ok).toBe(false);
  });
});

describe("createBoardCard never throws", () => {
  it("AID-U-072 a response body echoing the key is redacted in detail", async () => {
    const echo = `denied for Authorization: Bearer ${JH_KEY} (key ${JH_KEY})`;
    use({ create: { status: 500, body: echo } });
    const res = await createBoardCard(env, JH_BOARD, CARD);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.detail).not.toContain(JH_KEY);
    expect(res.detail).toContain("[redacted]");
    expect(res.detail.startsWith("jethatch_500: ")).toBe(true);
  });

  it("AID-U-072 a thrown error naming the key is redacted too", async () => {
    use();
    globalThis.fetch = (async () => {
      throw new Error(`connect failed, sent Bearer ${JH_KEY}`);
    }) as typeof fetch;
    const res = await createBoardCard(env, JH_BOARD, CARD);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.detail).toMatch(/^jethatch_unreachable: /);
    expect(res.detail).not.toContain(JH_KEY);
  });

  it("AID-U-072 never throws: every failure is a value", async () => {
    const s = use();
    const replies = [
      { throwAfterRecord: true },
      { status: 500, body: "" },
      { status: 201, body: "not json" },
      { status: 204, body: "" },
      { status: 302, body: "moved" },
      { status: 418, body: { detail: "teapot" } },
    ];
    for (const reply of replies) {
      s.onCreate(reply);
      const res = await createBoardCard(env, JH_BOARD, CARD);
      expect(typeof res.ok).toBe("boolean");
      if (!res.ok) expect(res.detail.length).toBeGreaterThan(0);
    }
    // A body that cannot be read after a non-2xx status.
    globalThis.fetch = (async () =>
      ({ ok: false, status: 502, text: async () => { throw new Error("stream"); } }) as unknown as Response) as typeof fetch;
    expect(await createBoardCard(env, JH_BOARD, CARD)).toEqual({ ok: false, detail: "jethatch_502: " });
    // An aborted signal: fetch rejects, the function does not.
    s.restore();
    const s2 = use({ create: { throwAfterRecord: true } });
    const res = await createBoardCard(env, JH_BOARD, CARD, AbortSignal.abort());
    expect(res.ok).toBe(false);
    expect(s2.calls).toHaveLength(1);
  });
});

// The source with comments removed, cut into its top-level functions.
function sourceFunctions(): { code: string; fns: { name: string; exported: boolean; text: string }[] } {
  const code = readFileSync(new URL("../jethatch.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const starts = [...code.matchAll(/^(export\s+)?(?:async\s+)?function\s+(\w+)/gm)];
  const fns = starts.map((m, i) => ({
    name: m[2],
    exported: Boolean(m[1]),
    text: code.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : code.length),
  }));
  return { code, fns };
}

/** The parameter list of a function: the text inside its first balanced (). */
function paramsOf(text: string): string {
  const open = text.indexOf("(");
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error("unbalanced parameter list");
}

describe("the JetHatch write surface", () => {
  // 2026-12-01 (found live, before launch): a card created into backlog does
  // not start on its own, so the drain now starts it. That adds ONE writer,
  // startBoardCard, with a body that cannot move a card anywhere but `ready`.
  // The count is raised deliberately here: any further writer must fail this.
  it("AID-U-073 exactly three functions issue a non-GET request: postSessionMessage, createBoardCard and startBoardCard", () => {
    const { code, fns } = sourceFunctions();
    expect(fns.length).toBeGreaterThanOrEqual(8);

    const LITERAL = /\bmethod\s*:\s*"([A-Za-z]+)"/g;
    const writers: string[] = [];
    let literals = 0;
    for (const fn of fns) {
      const verbs = [...fn.text.matchAll(LITERAL)].map((m) => m[1].toUpperCase());
      literals += verbs.length;
      if (verbs.some((v) => v !== "GET")) writers.push(fn.name);
      // Every fetch names its verb in the same function: no default, no
      // options object built somewhere else.
      const fetches = (fn.text.match(/\bfetch\s*\(/g) ?? []).length;
      expect(`${fn.name}: ${verbs.length} verbs`).toBe(`${fn.name}: ${fetches} verbs`);
    }
    expect(writers.sort()).toEqual(["createBoardCard", "postSessionMessage", "startBoardCard"]);

    // The word `method` appears ONLY as a string-literal verb: no `method,`
    // shorthand, no variable, no parameter, no computed verb.
    expect((code.match(/\bmethod\b/gi) ?? []).length).toBe(literals);
    expect(literals).toBe(4); // POST cards, POST nudge, PATCH start, plus listAgents' GET
    // And nothing outside a function, or built as a Request, can send.
    expect(code).not.toMatch(/\bnew\s+Request\b|\bRequestInit\b|\bXMLHttpRequest\b|\bsendBeacon\b/);
    const outside = fns.reduce((rest, fn) => rest.replace(fn.text, ""), code);
    expect(outside).not.toMatch(/\bfetch\s*\(/);
  });

  it("AID-U-073 no exported function accepts a method parameter", () => {
    const { fns } = sourceFunctions();
    const exported = fns.filter((f) => f.exported);
    expect(exported.map((f) => f.name)).toEqual(
      expect.arrayContaining(["postSessionMessage", "createBoardCard", "startBoardCard", "listBoardCards", "listAgents"]),
    );
    for (const fn of exported) {
      const params = paramsOf(fn.text);
      expect(`${fn.name}(${params})`).not.toMatch(/\b(method|verb|init|options|opts|request)\b\s*[?:,)]/i);
    }
    // The GET helper is private and takes no verb either.
    const call = fns.find((f) => f.name === "call");
    expect(call?.exported).toBe(false);
    expect(paramsOf(call?.text ?? "()")).not.toMatch(/\bmethod\b/i);
  });

  it("AID-U-074 existing behaviour intact: reads stay GET and postSessionMessage sends what it always sent", async () => {
    // The proof proper is nudge.test.ts and the directives.* suites, run
    // UNCHANGED against this change. This case pins the same thing in small.
    const s = use();
    expect(await listAgents(env)).toEqual({ ok: true, data: [] });
    // The fixture answers no write but the cards POST, so this one is refused
    // after it is recorded: the request is visible, and nothing throws.
    const res = await postSessionMessage(env, "sess 1", "hello");
    expect(res.ok).toBe(false);
    expect(s.calls.map((c) => `${c.method} ${c.path}${c.url.includes("?") ? "?" + c.url.split("?")[1] : ""}`)).toEqual([
      "GET /api/v1/agents?limit=100",
      "POST /api/v1/chat/sessions/sess%201/messages",
    ]);
    expect(s.calls[1].body).toBe(JSON.stringify({ content: "hello" }));
    expect(s.calls[1].headers.authorization).toBe(`Bearer ${JH_KEY}`);
    expect(s.created()).toHaveLength(0);
  });

  // ── startBoardCard (2026-12-01) ─────────────────────────────────────────
  // Found live: a card created into backlog never starts. The fix is one
  // PATCH to the only column that starts anything.
  describe("startBoardCard", () => {
    it("PATCHes /boards/<id>/cards/<card> with one fixed column, the key and a User-Agent", async () => {
      const s = use({ start: { status: 200, body: { id: "card-1", column_key: "ready", state: "working" } } });
      const res = await startBoardCard(env, JH_BOARD, "card-1");
      expect(res.ok).toBe(true);
      const call = s.calls.find((c) => c.method === "PATCH");
      expect(call?.path).toBe(`/api/v1/boards/${JH_BOARD}/cards/card-1`);
      expect(JSON.parse(call!.body!)).toEqual({ column_key: "ready" });
      expect(call?.headers.authorization).toBe(`Bearer ${JH_KEY}`);
      expect(call?.headers["user-agent"]).toBeTruthy();
      // The column is not a parameter: nothing can move a card elsewhere.
      const src = readFileSync(new URL("../jethatch.ts", import.meta.url), "utf8");
      const fn = src.slice(src.indexOf("export async function startBoardCard"));
      const body = fn.slice(0, fn.indexOf("/** How many pages"));
      // The column is a string literal, never a variable or a parameter.
      expect(body).toContain('JSON.stringify({ column_key: "ready" })');
    });

    it("makes no request without a key, without a board id, or without a card id", async () => {
      const s = use();
      const noKey = { ...env, JETHATCH_API_KEY: "" } as Env;
      expect(await startBoardCard(noKey, JH_BOARD, "card-1")).toEqual({ ok: false, detail: "jethatch_unconfigured" });
      expect(await startBoardCard(env, "", "card-1")).toEqual({ ok: false, detail: "jethatch_unconfigured" });
      // A create whose answer carried no id cannot be started.
      expect(await startBoardCard(env, JH_BOARD, null)).toEqual({ ok: false, detail: "jethatch_card_invalid" });
      expect(s.calls).toHaveLength(0);
    });

    it("403 is key_rejected, 404 is card_not_found, 5xx keeps upstream's text, a thrown fetch is unreachable", async () => {
      for (const [status, want] of [[403, "jethatch_key_rejected"], [404, "jethatch_card_not_found"]] as const) {
        use({ start: { status, body: { error: "x" } } });
        expect(await startBoardCard(env, JH_BOARD, "card-1")).toEqual({ ok: false, detail: want });
      }
      use({ start: { status: 500, body: "boom" } });
      const five = await startBoardCard(env, JH_BOARD, "card-1");
      expect(five.ok).toBe(false);
      expect(five.ok === false && five.detail.startsWith("jethatch_500")).toBe(true);
      use({ start: { throwAfterRecord: true } });
      const thrown = await startBoardCard(env, JH_BOARD, "card-1");
      expect(thrown.ok === false && thrown.detail.startsWith("jethatch_unreachable")).toBe(true);
    });
  });
});
