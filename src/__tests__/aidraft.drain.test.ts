// AI reply drafts, card drain: runAiDraftDrain() through the
// real scheduled() export (h.tick()), and called directly with `now` where a
// case has to move time (the retry ladder, the daily prune). Pinned:
//   - one queued row becomes exactly ONE card, claimed in D1 before the POST
//   - retryable, terminal and ambiguous creates settle as spec 7.2 / 8.4
//   - rows no longer wanted are cancelled with no POST
//   - the Instantly read is GET only; the drain never rejects scheduled()
// JetHatch is helpers/jhcards.ts. Every other outbound request is answered by
// the base stub below, which records the Instantly ones. No network.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { JH_AGENT, JH_BASE, JH_BOARD, JH_KEY, stubJhCards, type JhCardsStub } from "./helpers/jhcards";
import { runAiDraftDrain } from "../aidraft";
import { CARD_LIST_MAX_PAGES } from "../jethatch";
import { AIDRAFT_CLAIM_LIMIT } from "../types";

const INGEST_TOKEN = "aidraft-test-ingest-token";
const IX_BASE = "https://instantly.invalid";
const IX_KEY = "ix_test_key_westpeak";
const MIN = 60_000;
const iso = (msFromNow: number): string => new Date(Date.now() + msFromNow).toISOString();

interface IxCall { method: string; path: string; query: Record<string, string>; headers: Record<string, string> }
type Row = Record<string, unknown>;

const open: Harness[] = [];
let jh: JhCardsStub;
let ixCalls: IxCall[] = [];
/** Programs GET /api/v2/emails; default is one inbound message in camp-1. */
let ixThread: (call: IxCall) => Response;

const page = (items: unknown[]): Response =>
  new Response(JSON.stringify({ items }), { status: 200, headers: { "Content-Type": "application/json" } });
const inbound = (lead: string, campaign = "camp-1"): Row => ({
  id: "em-1", ue_type: 2, from_address_email: lead, to_address_email: "sdr@westpeak.test",
  subject: "Re: hello", timestamp_email: iso(-10 * MIN), campaign_id: campaign,
  body: { text: "Sounds good, what does it cost?" },
});

afterEach(async () => {
  jh?.restore();
  vi.unstubAllGlobals();
  ixCalls = [];
  for (const h of open.splice(0)) await h.dispose();
});

/** The base layer: answers every request that is not JetHatch's. */
function stubEverythingElse(): void {
  ixThread = (call) => page([inbound(call.query.lead ?? "")]);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.origin !== IX_BASE) {
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const call: IxCall = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname,
      query: Object.fromEntries(url.searchParams), headers: Object.fromEntries(new Headers(init?.headers).entries()),
    };
    ixCalls.push(call);
    if (call.method !== "GET") throw new Error(`unexpected Instantly write: ${call.method} ${call.path}`);
    return call.path === "/api/v2/emails" ? ixThread(call) : page([]);
  });
}

const setSetting = (h: Harness, key: string, value: string) =>
  h.env.DB.prepare(
    "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, 'test', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(`ai_responder.${key}`, value, iso(0)).run();

/** Configured, switched on, one knowledge base entry, both stubs installed. */
async function setup(): Promise<Harness> {
  const h = await createHarness();
  open.push(h);
  Object.assign(h.env, {
    JETHATCH_API_KEY: JH_KEY, JETHATCH_API_BASE: JH_BASE,
    AIDRAFT_BOARD_ID: JH_BOARD, AIDRAFT_AGENT_ID: JH_AGENT, AIDRAFT_INGEST_TOKEN: INGEST_TOKEN,
    INSTANTLY_API_BASE: IX_BASE, INSTANTLY_KEY_WESTPEAK: IX_KEY,
  });
  await h.env.DB.prepare(
    "INSERT INTO sdr_ai_kb (title, category, scope, content, active, created_at, updated_at) VALUES ('Tone', 'tone', 'all', 'Short and friendly.', 1, ?1, ?1)",
  ).bind(iso(0)).run();
  await setSetting(h, "enabled", "on");
  stubEverythingElse();
  jh = stubJhCards();
  return h;
}

/** One reply row and its draft attempt. `reply` / `draft` override columns. */
async function seed(h: Harness, lead: string, draft: Row = {}, reply: Row = {}): Promise<number> {
  const at = iso(-10 * MIN);
  const r: Row = {
    workspace: "westpeak", lead_email: lead, email_id: "em-1", received_at: at, deadline_at: iso(20 * MIN),
    state: "open", preview: "Sounds good, what does it cost?", response_type: "interested", created_at: at, ...reply,
  };
  const rk = Object.keys(r);
  const res = await h.env.DB.prepare(
    `INSERT INTO sdr_reply_deadlines (${rk.join(", ")}) VALUES (${rk.map(() => "?").join(", ")})`,
  ).bind(...rk.map((k) => r[k])).run();
  const d: Row = {
    deadline_id: res.meta.last_row_id, attempt: 1, trigger: "auto", status: "queued", workspace: r.workspace,
    lead_email: lead, qualified_type: "interested", token_hash: "0".repeat(64), next_attempt_at: at,
    created_at: at, updated_at: at, ...draft,
  };
  const dk = Object.keys(d);
  const out = await h.env.DB.prepare(
    `INSERT INTO sdr_ai_drafts (${dk.map((k) => `"${k}"`).join(", ")}) VALUES (${dk.map(() => "?").join(", ")})`,
  ).bind(...dk.map((k) => d[k])).run();
  return Number(out.meta.last_row_id);
}

const draft = async (h: Harness, id: number): Promise<Row> =>
  (await h.env.DB.prepare("SELECT * FROM sdr_ai_drafts WHERE id = ?").bind(id).first<Row>()) ?? {};
const threadReads = (): IxCall[] => ixCalls.filter((c) => c.path === "/api/v2/emails");
const cardLists = () => jh.calls.filter((c) => c.method === "GET" && /\/boards\/[^/]+\/cards$/.test(c.path));

describe("AI reply drafts: card drain on the minute cron", () => {
  it("AID-U-030 card request shape: one POST to the drafts board with only the five body keys and the bearer key", async () => {
    const h = await setup();
    const id = await seed(h, "shape@example.com", { qualified_type: "demo_request" });
    await h.tick();
    const posts = jh.created();
    expect(posts).toHaveLength(1);
    expect(posts[0].call.url).toBe(`${JH_BASE}/boards/${JH_BOARD}/cards`);
    expect(posts[0].call.headers.authorization).toBe(`Bearer ${JH_KEY}`);
    const body = posts[0].body;
    expect(Object.keys(body).sort()).toEqual(["assignee_agent_id", "description", "owner", "priority", "title"]);
    expect(body).toMatchObject({ owner: "agent", assignee_agent_id: JH_AGENT, priority: 1 });
    const d = await draft(h, id);
    expect(String(body.title)).toContain(`LR-${d.deadline_id} a1`);
    const text = String(body.description);
    expect(text).toContain(`draft_id: ${id}`);
    expect(text).toMatch(/draft_token: [A-Za-z0-9_-]{43}\n/);
    expect(text).toContain("Short and friendly.");
    expect(text).toContain("Sounds good, what does it cost?");
    expect(JSON.stringify(body)).not.toContain(INGEST_TOKEN);
    expect(JSON.stringify(body)).not.toContain(JH_KEY);
    expect(JSON.stringify(body)).not.toContain(IX_KEY);
  });

  it("AID-U-031 success: 201 leaves the row drafting with the card fields and kb_sent", async () => {
    const h = await setup();
    await h.env.DB.prepare(
      "INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, fetched_at) VALUES ('camp-1', 'westpeak', 'NEW CloudPeak Bakery', 'NEW', 'CloudPeak', 'Generic', ?)",
    ).bind(iso(0)).run();
    const id = await seed(h, "ok@example.com");
    await h.tick();
    const d = await draft(h, id);
    expect(d).toMatchObject({
      status: "drafting", board_id: JH_BOARD, card_id: "card-1", card_number: 101, card_session_id: "sess-1",
      error: null, thread_partial: 0, campaign_name: "NEW CloudPeak Bakery", create_attempts: 0,
    });
    expect(Number.isNaN(Date.parse(String(d.card_created_at)))).toBe(false);
    const sent = JSON.parse(String(d.kb_sent)) as Row[];
    expect(sent).toEqual([{ id: sent[0].id, title: "Tone", category: "tone" }]);
    expect(jh.created()[0].body.priority).toBe(0);
  });

  // 2026-12-01: a card created into backlog does not start by itself (found
  // live), so the drain starts it. A start that fails must not lose the card
  // or the draft: the row stays `drafting` and the timeout will report it.
  it("AID-U-031b every created card is started, and a start failure still leaves the row drafting", async () => {
    const h = await setup();
    const id = await seed(h, "start@example.com");
    await h.tick();
    const started = jh.calls.filter((c) => c.method === "PATCH");
    expect(started).toHaveLength(1);
    expect(started[0].path).toBe(`/api/v1/boards/${JH_BOARD}/cards/card-1`);
    expect(JSON.parse(String(started[0].body))).toEqual({ column_key: "ready" });
    expect((await draft(h, id)).status).toBe("drafting");

    // Upstream refuses the start: no second POST, no second PATCH, row intact.
    jh.onStart({ status: 500, body: "nope" });
    const id2 = await seed(h, "start2@example.com");
    await h.tick();
    expect(jh.created()).toHaveLength(2);
    expect(jh.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
    const d2 = await draft(h, id2);
    expect(d2.status).toBe("drafting");
    expect(d2.error).toBeNull();
  });

  it("AID-U-032 exactly one card across ticks: three more ticks create no further POST", async () => {
    const h = await setup();
    const id = await seed(h, "once@example.com");
    for (let i = 0; i < 4; i++) await h.tick();
    expect(jh.created()).toHaveLength(1);
    expect((await draft(h, id)).status).toBe("drafting");
  });

  it("AID-U-033 claim before post: the row is already claimed in D1 when the stub receives the POST", async () => {
    const h = await setup();
    const id = await seed(h, "claim@example.com");
    const inner = globalThis.fetch;
    let seen: Row | null = null;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.method).toUpperCase() === "POST" && String(input).startsWith(JH_BASE)) seen = await draft(h, id);
      return inner(input as RequestInfo, init);
    });
    const before = await draft(h, id);
    await h.tick();
    globalThis.fetch = inner;
    expect(jh.created()).toHaveLength(1);
    expect(seen).not.toBeNull();
    const at = seen as unknown as Row;
    expect(at.status).toBe("queued");
    expect(at.claimed_at).not.toBeNull();
    expect(String(at.next_attempt_at) > String(before.next_attempt_at)).toBe(true);
    expect(Date.parse(String(at.next_attempt_at)) - Date.parse(String(at.claimed_at))).toBe(MIN);
    expect(at.kb_sent).not.toBeNull();
  });

  it("AID-U-034 retry ladder: 503, 503, 503 gives queued (+1 min), queued (+5 min), then failed / jethatch_unavailable with exactly three POSTs", async () => {
    const h = await setup();
    jh.onCreate({ status: 503, body: "upstream down" });
    const id = await seed(h, "ladder@example.com");
    const t0 = new Date();
    await runAiDraftDrain(h.env, t0);
    expect(await draft(h, id)).toMatchObject({
      status: "queued", create_attempts: 1, error: null, next_attempt_at: new Date(t0.getTime() + MIN).toISOString(),
    });
    // Not due yet: nothing is claimed and nothing is posted.
    await runAiDraftDrain(h.env, new Date(t0.getTime() + MIN - 1000));
    expect(jh.created()).toHaveLength(1);
    const t1 = new Date(t0.getTime() + MIN);
    await runAiDraftDrain(h.env, t1);
    expect(await draft(h, id)).toMatchObject({
      status: "queued", create_attempts: 2, next_attempt_at: new Date(t1.getTime() + 5 * MIN).toISOString(),
    });
    await runAiDraftDrain(h.env, new Date(t1.getTime() + 4 * MIN));
    expect(jh.created()).toHaveLength(2);
    await runAiDraftDrain(h.env, new Date(t1.getTime() + 5 * MIN));
    expect(await draft(h, id)).toMatchObject({ status: "failed", error: "jethatch_unavailable", create_attempts: 3 });
    await runAiDraftDrain(h.env, new Date(t1.getTime() + 60 * MIN));
    expect(jh.created()).toHaveLength(3);
  });

  it("AID-U-035 terminal errors: 401, 404 and 422 fail the row with the code after one POST each", async () => {
    const h = await setup();
    const codes = [401, 404, 422];
    jh.onCreate((_call, n) => ({ status: codes[n - 1], body: { detail: "no" } }));
    const ids = [await seed(h, "t401@example.com"), await seed(h, "t404@example.com"), await seed(h, "t422@example.com")];
    await h.tick();
    await h.tick();
    expect(jh.created()).toHaveLength(3);
    const rows = await Promise.all(ids.map((id) => draft(h, id)));
    expect(rows.map((r) => [r.status, r.error, r.create_attempts])).toEqual([
      ["failed", "jethatch_key_rejected", 1], ["failed", "jethatch_board_not_found", 1], ["failed", "jethatch_card_invalid", 1],
    ]);
  });

  it("AID-U-036 ambiguous create is resolved, not repeated: the next due tick finds the title on the board and adopts the card (total POSTs = 1)", async () => {
    const h = await setup();
    jh.onCreate({ throwAfterRecord: true });
    const id = await seed(h, "lost@example.com");
    const t0 = new Date();
    await runAiDraftDrain(h.env, t0);
    expect(await draft(h, id)).toMatchObject({ status: "queued", error: "create_ambiguous", create_attempts: 1, card_id: null });
    expect(cardLists()).toHaveLength(0);
    const title = String(jh.created()[0].body.title);
    jh.onList({ body: { data: [
      { id: "card-other", title: "Reply draft · x@example.com · LR-999 a1", org_task_number: 7, chat_session_id: null },
      { id: "card-lost", title, org_task_number: 555, chat_session_id: "sess-lost", state: "backlog" },
    ] } });
    const t1 = new Date(t0.getTime() + MIN);
    await runAiDraftDrain(h.env, t1);
    expect(await draft(h, id)).toMatchObject({
      status: "drafting", card_id: "card-lost", card_number: 555, card_session_id: "sess-lost",
      card_created_at: t1.toISOString(), error: null,
    });
    expect(cardLists()).toHaveLength(1);
    expect(jh.created()).toHaveLength(1);
  });

  it("AID-U-036 ambiguous create, card not on the board: one more POST; board unreadable: no POST on that try", async () => {
    const h = await setup();
    jh.onCreate({ throwAfterRecord: true });
    const id = await seed(h, "gone@example.com");
    const t0 = new Date();
    await runAiDraftDrain(h.env, t0);
    jh.onCreate({ status: 201, body: { id: "card-2nd", org_task_number: 9, chat_session_id: null } });
    jh.onList({ status: 500, body: "down" });
    await runAiDraftDrain(h.env, new Date(t0.getTime() + MIN));
    expect(jh.created()).toHaveLength(1);
    expect(await draft(h, id)).toMatchObject({ status: "queued", error: "create_ambiguous", create_attempts: 2 });
    jh.onList({ body: { data: [] } });
    await runAiDraftDrain(h.env, new Date(t0.getTime() + 6 * MIN));
    expect(jh.created()).toHaveLength(2);
    expect(await draft(h, id)).toMatchObject({ status: "drafting", card_id: "card-2nd", error: null });
  });

  it("AID-U-036 more than 100 cards on the board: the list is paged until the title is found, whatever the order (total POSTs = 1)", async () => {
    for (const lostAt of [114, 0]) {
      const h = await setup();
      jh.onCreate({ throwAfterRecord: true });
      const id = await seed(h, `big${lostAt}@example.com`);
      const t0 = new Date();
      await runAiDraftDrain(h.env, t0);
      const title = String(jh.created()[0].body.title);
      const board = Array.from({ length: 115 }, (_, i) => (i === lostAt
        ? { id: "card-lost", title, org_task_number: 555, chat_session_id: "sess-lost", state: "backlog" }
        : { id: `card-old-${i}`, title: `Reply draft · x@example.com · LR-${5000 + i} a1` }));
      jh.onList((call) => {
        const from = Number(call.query.cursor ?? 0);
        return { body: { data: board.slice(from, from + 100), next_cursor: from + 100 < board.length ? String(from + 100) : null } };
      });
      await runAiDraftDrain(h.env, new Date(t0.getTime() + MIN));
      expect(await draft(h, id), String(lostAt)).toMatchObject({ status: "drafting", card_id: "card-lost", card_number: 555, error: null });
      expect(cardLists().map((c) => c.query.cursor), String(lostAt)).toEqual(lostAt === 0 ? [undefined] : [undefined, "100"]);
      expect(jh.created(), String(lostAt)).toHaveLength(1);
      jh.restore();
      vi.unstubAllGlobals();
    }
  });

  it("AID-U-036 a board that cannot be read to its end is UNKNOWN: no POST on any try, then failed jethatch_unavailable", async () => {
    const h = await setup();
    jh.onCreate({ throwAfterRecord: true });
    const id = await seed(h, "endless@example.com");
    const t0 = new Date();
    await runAiDraftDrain(h.env, t0);
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `card-old-${i}`, title: `Reply draft · x@example.com · LR-${5000 + i} a1` }));
    // A full page and no cursor to ask for the next one (a bare array).
    jh.onList({ body: full });
    await runAiDraftDrain(h.env, new Date(t0.getTime() + MIN));
    expect(await draft(h, id)).toMatchObject({ status: "queued", error: "create_ambiguous", create_attempts: 2 });
    // A list that never ends: given up after CARD_LIST_MAX_PAGES pages.
    jh.onList((_call, n) => ({ body: { data: full, next_cursor: `c${n}` } }));
    const before = cardLists().length;
    await runAiDraftDrain(h.env, new Date(t0.getTime() + 6 * MIN));
    expect(cardLists().length - before).toBe(CARD_LIST_MAX_PAGES);
    expect(await draft(h, id)).toMatchObject({ status: "failed", error: "jethatch_unavailable", card_id: null });
    expect(jh.created()).toHaveLength(1);
  });

  it("AID-U-037 unconfigured: a missing key, board id or agent id makes no request, leaves the row queued and burns no attempt", async () => {
    for (const missing of ["JETHATCH_API_KEY", "AIDRAFT_BOARD_ID", "AIDRAFT_AGENT_ID"]) {
      const h = await setup();
      (h.env as unknown as Row)[missing] = "  ";
      const id = await seed(h, "unconf@example.com");
      const before = await draft(h, id);
      await h.tick();
      expect(jh.created(), missing).toHaveLength(0);
      expect(cardLists(), missing).toHaveLength(0);
      expect(threadReads(), missing).toHaveLength(0);
      expect(await draft(h, id), missing).toEqual(before);
      jh.restore();
      vi.unstubAllGlobals();
    }
  });

  it("AID-U-038 cancelled when no longer needed: answered, retagged negative, or switch off before the tick, with zero POSTs", async () => {
    const h = await setup();
    const answered = await seed(h, "a@example.com", {}, { state: "answered" });
    const negative = await seed(h, "n@example.com", {}, { tag: "negative" });
    const excluded = await seed(h, "x@example.com", { workspace: "bryt" }, { workspace: "bryt" });
    await h.tick();
    expect(await draft(h, answered)).toMatchObject({ status: "cancelled", error: "answered" });
    expect(await draft(h, negative)).toMatchObject({ status: "cancelled", error: "negative" });
    expect(await draft(h, excluded)).toMatchObject({ status: "cancelled", error: "negative" });
    const off = await seed(h, "o@example.com");
    await setSetting(h, "enabled", "off");
    await h.tick();
    expect(await draft(h, off)).toMatchObject({ status: "cancelled", error: "switch_off", create_attempts: 0 });
    expect(jh.created()).toHaveLength(0);
    expect(threadReads()).toHaveLength(0);
  });

  it("AID-U-039 timeout: a drafting row whose card is 16 minutes old fails as timed_out; 14 minutes is left alone", async () => {
    const h = await setup();
    const old = await seed(h, "old@example.com", { status: "drafting", card_id: "c-old", card_created_at: iso(-16 * MIN) });
    const young = await seed(h, "young@example.com", { status: "drafting", card_id: "c-young", card_created_at: iso(-14 * MIN) });
    const before = await draft(h, young);
    await h.tick();
    expect(await draft(h, old)).toMatchObject({ status: "failed", error: "timed_out", card_id: "c-old" });
    expect(await draft(h, young)).toEqual(before);
    expect(jh.created()).toHaveLength(0);
  });

  it("AID-U-040 daily cap: with cap 2 and two cards created today, a third auto row is cancelled (daily_cap_reached) with zero POSTs", async () => {
    const h = await setup();
    await setSetting(h, "daily_cap", "2");
    const now = new Date();
    const today = now.toISOString();
    await seed(h, "c1@example.com", { status: "ready", card_id: "c1", card_created_at: today });
    await seed(h, "c2@example.com", { status: "ready", card_id: "c2", card_created_at: today });
    const third = await seed(h, "c3@example.com");
    await runAiDraftDrain(h.env, now);
    expect(await draft(h, third)).toMatchObject({ status: "cancelled", error: "daily_cap_reached" });
    expect(jh.created()).toHaveLength(0);
    // Yesterday's cards do not count.
    await h.env.DB.prepare("UPDATE sdr_ai_drafts SET card_created_at = ? WHERE card_id = 'c1'")
      .bind(new Date(now.getTime() - 24 * 60 * MIN).toISOString()).run();
    const fourth = await seed(h, "c4@example.com");
    await runAiDraftDrain(h.env, now);
    expect((await draft(h, fourth)).status).toBe("drafting");
    expect(jh.created()).toHaveLength(1);
  });

  it("AID-U-041 tick limit: eight queued rows give at most AIDRAFT_CLAIM_LIMIT POSTs in one tick", async () => {
    const h = await setup();
    for (let i = 0; i < 8; i++) await seed(h, `bulk${i}@example.com`);
    await h.tick();
    expect(AIDRAFT_CLAIM_LIMIT).toBe(5);
    expect(jh.created()).toHaveLength(AIDRAFT_CLAIM_LIMIT);
    const left = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ai_drafts WHERE status = 'queued'").first<{ n: number }>();
    expect(left?.n).toBe(8 - AIDRAFT_CLAIM_LIMIT);
  });

  it("AID-U-042 thread fallback: Instantly 500 and no campaign filter still creates the card, with thread_partial = 1", async () => {
    const h = await setup();
    ixThread = () => new Response("boom", { status: 500 });
    const id = await seed(h, "partial@example.com", {}, { preview: "Stored preview of the reply." });
    await h.tick();
    expect(await draft(h, id)).toMatchObject({ status: "drafting", thread_partial: 1, campaign_name: null });
    expect(threadReads()).toHaveLength(1);
    const text = String(jh.created()[0].body.description);
    expect(text).toContain("thread_partial: true");
    expect(text).toContain("Stored preview of the reply.");
  });

  it("AID-U-043 campaign filter [\"Bakery\"]: a matching thread campaign gets a card, a non-matching one is cancelled, and Instantly failing three times fails the row as campaign_unknown", async () => {
    const h = await setup();
    await setSetting(h, "campaigns", JSON.stringify(["Bakery"]));
    for (const [cid, name] of [["camp-b", "NEW CloudPeak Bakery owners"], ["camp-g", "NEW CloudPeak Gyms"]]) {
      await h.env.DB.prepare(
        "INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, fetched_at) VALUES (?, 'westpeak', ?, 'NEW', 'CloudPeak', 'Generic', ?)",
      ).bind(cid, name, iso(0)).run();
    }
    ixThread = (call) => {
      if (call.query.lead === "bakery@example.com") return page([inbound("bakery@example.com", "camp-b")]);
      if (call.query.lead === "gym@example.com") return page([inbound("gym@example.com", "camp-g")]);
      return new Response("boom", { status: 500 });
    };
    const match = await seed(h, "bakery@example.com");
    const other = await seed(h, "gym@example.com");
    const unread = await seed(h, "unread@example.com");
    const t0 = new Date();
    await runAiDraftDrain(h.env, t0);
    expect(await draft(h, match)).toMatchObject({ status: "drafting", campaign_name: "NEW CloudPeak Bakery owners" });
    expect(await draft(h, other)).toMatchObject({ status: "cancelled", error: "campaign_not_selected" });
    expect(await draft(h, unread)).toMatchObject({ status: "queued", create_attempts: 1 });
    await runAiDraftDrain(h.env, new Date(t0.getTime() + MIN));
    expect(await draft(h, unread)).toMatchObject({ status: "queued", create_attempts: 2 });
    await runAiDraftDrain(h.env, new Date(t0.getTime() + 6 * MIN));
    expect(await draft(h, unread)).toMatchObject({ status: "failed", error: "campaign_unknown", card_id: null });
    expect(jh.created()).toHaveLength(1);
    expect(threadReads().filter((c) => c.query.lead === "unread@example.com")).toHaveLength(3);
  });

  it("AID-U-044 no knowledge base: zero active entries for the workspace fails the row as kb_empty with zero POSTs", async () => {
    const h = await setup();
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET scope = 'pelicaniq'").run();
    const id = await seed(h, "nokb@example.com");
    await h.tick();
    expect(await draft(h, id)).toMatchObject({ status: "failed", error: "kb_empty", create_attempts: 0 });
    expect(jh.created()).toHaveLength(0);
    expect(threadReads()).toHaveLength(0);
  });

  it("AID-U-045 drain never throws: a throwing D1 statement inside the drain does not reject scheduled(), and the other cron jobs of the tick still run", async () => {
    const h = await setup();
    await seed(h, "broken@example.com");
    await h.tick();
    ixCalls = [];
    jh.calls.length = 0;
    await h.env.DB.prepare("DROP TABLE sdr_ai_drafts").run();
    await expect(runAiDraftDrain(h.env)).resolves.toBeUndefined();
    await expect(h.tick()).resolves.toBeUndefined();
    // A job registered before the drain (the key guard) and the one after it
    // (fleet sampling) both ran in the tick where the drain failed.
    expect(ixCalls.map((c) => c.path)).toContain("/api/v2/api-keys");
    expect(jh.calls.map((c) => c.path)).toContain("/api/v1/agents");
    expect(jh.created()).toHaveLength(0);
  });

  it("AID-U-046 Instantly is read-only here: every Instantly request made by the drain is a GET", async () => {
    const h = await setup();
    await seed(h, "ro1@example.com");
    await seed(h, "ro2@example.com", {}, { workspace: "inlume" });
    await h.tick();
    const reads = threadReads();
    expect(reads.map((c) => c.query.lead).sort()).toEqual(["ro1@example.com", "ro2@example.com"]);
    for (const c of reads) {
      expect(c.query.limit).toBe("100");
      // Inlume reads with the Westpeak key.
      expect(c.headers.authorization).toBe(`Bearer ${IX_KEY}`);
      expect(c.headers["user-agent"]).toMatch(/^OutboundDeck\//);
    }
    expect(ixCalls.length).toBeGreaterThanOrEqual(2);
    expect(ixCalls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(jh.created()).toHaveLength(2);
  });

  it("AID-U-047 daily prune: rows older than 90 days are deleted once a day, newer rows are kept", async () => {
    const h = await setup();
    const now = new Date();
    const DAY = 24 * 60 * MIN;
    const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
    const old = await seed(h, "p91@example.com", { status: "ready", created_at: ago(91) });
    const edge = await seed(h, "p89@example.com", { status: "failed", created_at: ago(89) });
    const fresh = await seed(h, "p0@example.com", { status: "ready", created_at: ago(0) });
    await runAiDraftDrain(h.env, now);
    expect(await draft(h, old)).toEqual({});
    expect((await draft(h, edge)).id).toBe(edge);
    expect((await draft(h, fresh)).id).toBe(fresh);
    // The gate: a second run on the same UTC day prunes nothing.
    const late = await seed(h, "p100@example.com", { status: "ready", created_at: ago(100) });
    await runAiDraftDrain(h.env, now);
    expect((await draft(h, late)).id).toBe(late);
    // The next day it runs again; the 89-day row is now 90 days old and stays.
    await runAiDraftDrain(h.env, new Date(now.getTime() + DAY));
    expect(await draft(h, late)).toEqual({});
    expect((await draft(h, edge)).id).toBe(edge);
    expect((await draft(h, fresh)).id).toBe(fresh);
    expect(jh.created()).toHaveLength(0);
  });
});
