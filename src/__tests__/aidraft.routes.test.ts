// AID-RT-001..017 for AI reply drafts -- the Lead Dashboard
// draft API through the real router with createAuthHarness(): the `draft`
// filter and `ai_draft` on the list, the draft read, the status poll,
// Redraft with every refusal and its one-statement guard, and the reply
// route marking a draft used without changing what it sends or answers.
//
// Every config value is a fake literal. The suite replaces fetch: Miniflare's
// own loopback traffic passes, the Instantly / Pipedrive / Calendly branches
// a send needs are answered here, and ANYTHING else is recorded in
// `outbound` and answered 599, so nothing can reach a real network.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { draftTokenFor, tokenHashFor } from "../aidraft";
import { SESSION_COOKIE } from "../types";

type Json = Record<string, any>;
const SLOW = 60_000;
const ADMIN = "jasper@westpeak.example";
const LEAD = "maya@northfieldbakery.com";
const OURS = "sam@getwestpeakmail.example";
const DRAFT_TEXT = "Hi Maya,\n\nThanks for the reply. Happy to answer any questions here.\n\nBest,\nSam";

let h: AuthHarness;
let admin: string;
let outbound: string[];
let sent: Json[];
let replyStatus: number;
let seq: number;

const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
const all = async (sql: string): Promise<Json[]> => (await h.env.DB.prepare(sql).all<Json>()).results ?? [];
const one = async (sql: string): Promise<Json> => (await all(sql))[0];

async function ins(table: string, row: Json): Promise<number> {
  const keys = Object.keys(row);
  const res = await h.env.DB.prepare(
    `INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  ).bind(...keys.map((k) => row[k])).run();
  return Number(res.meta.last_row_id);
}

/** One Lead Dashboard row. Rows are spaced a minute apart, newest last. */
function reply(over: Json = {}): Promise<number> {
  seq += 1;
  const at = ago(600 - seq);
  return ins("sdr_reply_deadlines", {
    workspace: "westpeak", lead_email: `lead${seq}@example.com`, email_id: `in-${seq}`, received_at: at, deadline_at: at,
    state: "open", preview: "Can you send me your pricing?", eaccount: OURS, response_type: "pricing_inquiry",
    created_at: at, ...over,
  });
}

/** One attempt, ready by default, created ten minutes ago. */
function draft(deadlineId: number, over: Json = {}): Promise<number> {
  const at = ago(10);
  return ins("sdr_ai_drafts", {
    deadline_id: deadlineId, attempt: 1, trigger: "auto", status: "ready", workspace: "westpeak", lead_email: LEAD,
    token_hash: "0".repeat(64), draft_subject: "Re: pricing", draft_text: DRAFT_TEXT, guard_state: "allowed",
    created_at: at, updated_at: at, ...over,
  });
}

const kb = (over: Json = {}): Promise<number> => ins("sdr_ai_kb", {
  title: "Westpeak pricing", category: "pricing", scope: "westpeak", content: "Plans are month-to-month.", active: 1,
  created_at: ago(900), updated_at: ago(900), ...over,
});

async function setting(key: string, value: string): Promise<void> {
  await h.env.DB.prepare(
    "INSERT INTO sdr_settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = ?2",
  ).bind(`ai_responder.${key}`, value, ago(0)).run();
}

function configure(): void {
  const env = h.env as unknown as Record<string, string>;
  env.JETHATCH_API_KEY = "fake-jh-key-AAAA1111";
  env.AIDRAFT_BOARD_ID = "board-fake-1";
  env.AIDRAFT_AGENT_ID = "agent-fake-1";
  env.AIDRAFT_INGEST_TOKEN = "fake-aidraft-token-BBBB2222";
}

/** Switch on, configured, one knowledge base entry: Redraft can succeed. */
async function ready(): Promise<void> {
  configure();
  await kb();
  await setting("enabled", "on");
}

const list = async (query = "", cookie = admin): Promise<Json> =>
  (await h.api("GET", `/api/leaddashboard${query}`, { cookie })).json();
const ids = (body: Json): number[] => body.rows.map((r: Json) => r.id).sort((a: number, b: number) => a - b);
const getDraft = (id: number | string, cookie = admin) => h.api("GET", `/api/leaddashboard/draft?id=${id}`, { cookie });
const redraft = (body: unknown, cookie = admin) => h.api("POST", "/api/leaddashboard/draft/redraft", { cookie, body });
const send = (body: Json, cookie = admin) => h.api("POST", "/api/leaddashboard/reply", { cookie, body });

async function userWith(email: string, appRole: string): Promise<string> {
  const id = await h.seedUser({ email, role: appRole === "admin" ? "admin" : "member" });
  await h.env.DB.prepare("UPDATE sdr_users SET app_role = ? WHERE id = ?").bind(appRole, id).run();
  return h.sessionFor(id);
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: ADMIN, role: "admin" }));
  const env = h.env as unknown as Record<string, string>;
  env.INSTANTLY_KEY_WESTPEAK = "fake-inst-key";
  env.CALENDLY_PAT = "fake-pat";
  env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  env.SDR_RECENT_SEND_MS = "0";
  outbound = []; sent = []; replyStatus = 200; seq = 0;
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) {
      return previous(input as RequestInfo, init);
    }
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    const method = init?.method ?? "GET";
    if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") {
      sent.push(JSON.parse(String(init?.body)));
      return replyStatus === 200 ? ok({ id: "em-out" }) : ok({ error: "upstream" }, replyStatus);
    }
    const em = /^\/api\/v2\/emails\/([^/]+)$/.exec(url.pathname);
    if (url.hostname === "api.instantly.ai" && em && method === "GET") {
      return ok({ id: decodeURIComponent(em[1]), ue_type: 2, eaccount: OURS, from_address_email: LEAD });
    }
    if (url.hostname === "api.calendly.com" && method === "GET") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      return ok({ collection: [], pagination: { next_page: null } });
    }
    if (url.hostname.endsWith("pipedrive.com") && method === "GET") {
      if (url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) {
        return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } });
      }
    }
    outbound.push(`${method} ${url.origin}${url.pathname}`);
    return new Response("unstubbed", { status: 599 });
  });
}, SLOW);

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

describe("Lead Dashboard draft API: the list", () => {
  it("AID-RT-001 a row with a ready draft carries the summary, a row without carries null, and the text is nowhere in the list", async () => {
    const a = await reply();
    const b = await reply();
    const hidden = await reply({ tag: "negative" });
    const d = await draft(a);
    await draft(hidden);
    const res = await h.api("GET", "/api/leaddashboard", { cookie: admin });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw) as Json;
    const row = (id: number): Json => body.rows.find((r: Json) => r.id === id);
    expect(row(a).ai_draft).toEqual({
      id: d, status: "ready", attempt: 1, trigger: "auto", updated_at: expect.any(String),
      used_at: null, used_edited: null, error: null,
    });
    expect("ai_draft_skip" in row(a)).toBe(false);
    expect(row(b).ai_draft).toBeNull();
    expect(row(b).ai_draft_skip).toBe("off");
    // Retagged Negative after the draft was written: the draft is hidden.
    expect(row(hidden).ai_draft).toBeNull();
    expect(raw).not.toContain("Happy to answer");
    expect(raw).not.toContain('"text"');
    expect(raw).not.toContain("draft_text");
    expect(outbound).toEqual([]);
  }, SLOW);

  it("AID-RT-002 draft=ready|working|problem|none each return exactly the seeded rows of that kind; total and KPIs follow", async () => {
    const r = { ready: await reply(), queued: await reply(), drafting: await reply(), failed: await reply(), refused: await reply(), bare: await reply(), cancelled: await reply() };
    await draft(r.ready);
    await draft(r.queued, { status: "queued", draft_text: null });
    await draft(r.drafting, { status: "drafting", draft_text: null });
    await draft(r.failed, { status: "failed", draft_text: null, error: "timed_out" });
    await draft(r.refused, { status: "refused", guard_state: "refused" });
    await draft(r.cancelled, { status: "cancelled", draft_text: null, error: "switch_off" });
    const want: Record<string, number[]> = {
      ready: [r.ready], working: [r.queued, r.drafting], problem: [r.failed, r.refused], none: [r.bare, r.cancelled],
    };
    for (const [value, rows] of Object.entries(want)) {
      const body = await list(`?draft=${value}`);
      expect(ids(body), value).toEqual(rows);
      expect(body.total, value).toBe(rows.length);
      expect(body.kpis.replies, value).toBe(rows.length);
      expect(body.kpis.awaiting, value).toBe(rows.length);
    }
    expect((await list()).total).toBe(7);
  }, SLOW);

  it("AID-RT-003 draft=ready&workspace=pelicaniq&type=demo_request returns only rows matching all three", async () => {
    const hit = await reply({ workspace: "pelicaniq", response_type: "demo_request" });
    const otherWs = await reply({ workspace: "westpeak", response_type: "demo_request" });
    const otherType = await reply({ workspace: "pelicaniq", response_type: "pricing_inquiry" });
    const otherDraft = await reply({ workspace: "pelicaniq", response_type: "demo_request" });
    for (const id of [hit, otherWs, otherType]) await draft(id);
    await draft(otherDraft, { status: "failed", draft_text: null, error: "timed_out" });
    const body = await list("?draft=ready&workspace=pelicaniq&type=demo_request");
    expect(ids(body)).toEqual([hit]);
    expect(body.total).toBe(1);
  }, SLOW);

  it("AID-RT-004 the newest attempt decides: attempt 1 failed and attempt 2 ready is under ready, not problem", async () => {
    const id = await reply();
    await draft(id, { status: "failed", draft_text: null, error: "timed_out" });
    const second = await draft(id, { attempt: 2, trigger: "redraft" });
    expect(ids(await list("?draft=ready"))).toEqual([id]);
    expect(ids(await list("?draft=problem"))).toEqual([]);
    expect((await list()).rows[0].ai_draft).toMatchObject({ id: second, attempt: 2, status: "ready", trigger: "redraft" });
  }, SLOW);

  it("AID-RT-005 a ready draft with used_at is excluded from draft=ready", async () => {
    const used = await reply();
    const fresh = await reply();
    await draft(used, { used_at: ago(1), used_edited: 1 });
    await draft(fresh);
    expect(ids(await list("?draft=ready"))).toEqual([fresh]);
    const row = (await list()).rows.find((r: Json) => r.id === used);
    expect(row.ai_draft).toMatchObject({ status: "ready", used_edited: true });
    expect(row.ai_draft.used_at).not.toBeNull();
  }, SLOW);

  // TASK-004-017 (findings a, b, p): a ready draft on a row nobody is waiting
  // on any more has no reader. It leaves the ready filter, is flagged stale in
  // the list, and the row stops carrying an actionable draft.
  it("AID-RT-005b an answered row, and a row retagged negative, drop out of draft=ready and their draft is flagged stale", async () => {
    const answered = await reply();
    const retagged = await reply();
    const waiting = await reply();
    await draft(answered);
    await draft(retagged);
    await draft(waiting);
    expect(ids(await list("?draft=ready"))).toEqual([answered, retagged, waiting]);
    // Answered by hand: state moves and answered_at is stamped.
    await h.env.DB.prepare("UPDATE sdr_reply_deadlines SET state = 'answered', answered_at = ? WHERE id = ?")
      .bind(ago(5), answered).run();
    // Retagged Negative after the draft was written.
    await h.env.DB.prepare("UPDATE sdr_reply_deadlines SET tag = 'negative' WHERE id = ?").bind(retagged).run();

    expect(ids(await list("?draft=ready"))).toEqual([waiting]);

    const rows = (await list()).rows as Json[];
    const byId = new Map(rows.map((r) => [r.id as number, r]));
    expect((byId.get(answered)!.ai_draft as Json).stale).toBe(true);
    expect((byId.get(waiting)!.ai_draft as Json).stale).toBeUndefined();
    // The detail endpoint agrees with the list.
    const one = (await (await h.api("GET", `/api/leaddashboard/draft?id=${waiting}`, { cookie: admin })).json()) as Json;
    expect(one.draft.stale).toBe(false);

    // refused and failed are gated the same way: a stale problem is not work.
    await h.env.DB.prepare("UPDATE sdr_ai_drafts SET status = 'refused' WHERE deadline_id = ?").bind(answered).run();
    expect(ids(await list("?draft=problem"))).not.toContain(answered);
  }, SLOW);

  it("AID-RT-006 draft=banana behaves as no draft filter", async () => {
    const a = await reply();
    const b = await reply();
    await draft(a);
    const plain = await list();
    const odd = await list("?draft=banana");
    expect(ids(odd)).toEqual([a, b]);
    expect(odd).toEqual(plain);
  }, SLOW);

  it("AID-RT-007 with no drafts and no draft param every pre-existing key and value is unchanged, also when the draft lookup fails", async () => {
    const at = ago(90);
    const id = await reply({ workspace: "inlume", lead_email: LEAD, received_at: at, deadline_at: at, created_at: at, state: "answered", latency_min: 12.5, answered_at: ago(70), tag: "positive" });
    const LEGACY_ROW = {
      id, workspace: "westpeak", lead_email: LEAD, mailbox: OURS, received_at: at, state: "answered", skip_reason: null,
      response_type: "pricing_inquiry", tag: "positive", latency_min: 12.5, answered_at: expect.any(String),
      preview: "Can you send me your pricing?", team_agent: null, team_sent_at: null,
    };
    const NEW_KEYS = ["ai_draft", "ai_draft_skip", "state_eff", "state_manual", "reply_count"];
    const legacy = (body: Json): Json => ({
      ...body,
      rows: body.rows.map((r: Json) => Object.fromEntries(Object.entries(r).filter(([k]) => !NEW_KEYS.includes(k)))),
    });
    const body = await list();
    expect(Object.keys(body).sort()).toEqual(["kpis", "limit", "offset", "rows", "states", "total", "types", "workspaces"]);
    expect(Object.keys(body.rows[0]).filter((k) => !NEW_KEYS.includes(k))).toEqual(Object.keys(LEGACY_ROW));
    expect(legacy(body).rows).toEqual([LEGACY_ROW]);
    expect(body.kpis).toEqual({
      replies: 1, actionable: 1, awaiting: 0, responded: 1, overdue: 0, skipped: 0, hot: 0, avg_latency_min: 12.5,
      positive: 1, neutral: 0, negative: 0, completed: 0,
    });
    expect(body).toMatchObject({ total: 1, offset: 0, limit: 200, workspaces: ["westpeak"] });
    expect(body.types).toHaveLength(18);
    expect(body.rows[0].ai_draft).toBeNull();

    // Migration 0061 not applied: the read still succeeds, byte for byte.
    await h.env.DB.prepare("DROP TABLE sdr_ai_drafts").run();
    const res = await h.api("GET", "/api/leaddashboard", { cookie: admin });
    expect(res.status).toBe(200);
    const degraded = (await res.json()) as Json;
    expect(degraded.rows[0].ai_draft).toBeNull();
    expect(legacy(degraded)).toEqual(legacy(body));
  }, SLOW);
});

describe("Lead Dashboard draft API: read and poll", () => {
  it("AID-RT-008 GET draft returns the text and kb_used with titles; a deleted entry has exists false; refused returns guard_instruction; failed returns error_text", async () => {
    expect((await getDraft("")).status).toBe(400);
    expect(await (await getDraft("")).json()).toMatchObject({ ok: false, error: "missing_id" });
    expect((await getDraft(424242)).status).toBe(404);

    const k1 = await kb();
    const k2 = await kb({ title: "Renamed later", category: "faq" });
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET deleted_at = ?1 WHERE id = ?2").bind(ago(1), k2).run();
    const okRow = await reply();
    const d = await draft(okRow, {
      kb_sent: JSON.stringify([{ id: k1, title: "Westpeak pricing", category: "pricing" }, { id: k2, title: "Refund policy", category: "faq" }]),
      kb_used: JSON.stringify([k1, k2]),
    });
    const body = (await (await getDraft(okRow)).json()) as Json;
    expect(body).toMatchObject({ ok: true, row_id: okRow });
    expect(body.draft).toMatchObject({
      id: d, status: "ready", attempt: 1, max_attempts: 5, trigger: "auto", subject: "Re: pricing", text: DRAFT_TEXT,
      guard_state: "allowed", guard_action: null, guard_instruction: null, error: null, error_text: null,
      used_at: null, can_redraft: false, redraft_blocked: "ai_responder_off", redraft_retry_in_s: 0,
    });
    expect(body.draft.kb_used).toEqual([
      { id: k1, title: "Westpeak pricing", category: "pricing", exists: true },
      { id: k2, title: "Refund policy", category: "faq", exists: false },
    ]);

    const refusedRow = await reply();
    await draft(refusedRow, { status: "refused", guard_state: "refused", guard_action: "no_invite_promise", guard_instruction: "Do not promise an invite." });
    expect(((await (await getDraft(refusedRow)).json()) as Json).draft).toMatchObject({
      status: "refused", text: DRAFT_TEXT, guard_action: "no_invite_promise", guard_instruction: "Do not promise an invite.",
    });

    const failedRow = await reply();
    await draft(failedRow, { status: "failed", draft_text: null, guard_state: null, error: "timed_out" });
    expect(((await (await getDraft(failedRow)).json()) as Json).draft).toMatchObject({
      status: "failed", text: null, error: "timed_out",
      error_text: "The JetHatch agent did not return a draft within 15 minutes.",
    });

    const bare = await reply();
    expect(await (await getDraft(bare)).json()).toEqual({ ok: true, row_id: bare, draft: null, can_draft: false, draft_blocked: "ai_responder_off" });
    await ready();
    expect(await (await getDraft(bare)).json()).toMatchObject({ draft: null, can_draft: true, draft_blocked: null });
    expect(((await (await getDraft(okRow)).json()) as Json).draft).toMatchObject({ can_redraft: true, redraft_blocked: null });
    expect(outbound).toEqual([]);
  }, SLOW);

  it("AID-RT-009 GET drafts returns only the requested ids and makes no outbound request", async () => {
    const a = await reply();
    const b = await reply();
    const c = await reply();
    const bare = await reply();
    const da = await draft(a);
    await draft(b, { status: "queued", draft_text: null, error: "create_ambiguous" });
    await draft(c);
    const res = await h.api("GET", `/api/leaddashboard/drafts?ids=${a},${b},${bare},999999,abc`, { cookie: admin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(Object.keys(body.drafts).sort()).toEqual([String(a), String(b)].sort());
    expect(body.drafts[String(a)]).toMatchObject({ id: da, status: "ready", attempt: 1 });
    // A queued row's internal retry mark is not shown as an error.
    expect(body.drafts[String(b)]).toMatchObject({ status: "queued", error: null });
    expect(JSON.stringify(body)).not.toContain("Happy to answer");
    expect(await (await h.api("GET", "/api/leaddashboard/drafts", { cookie: admin })).json()).toEqual({ ok: true, drafts: {} });
    expect(outbound).toEqual([]);
  }, SLOW);
});

describe("Lead Dashboard draft API: Redraft", () => {
  it("AID-RT-010 Redraft answers 202 with a new queued row attempt + 1 and requested_by, and makes no outbound request", async () => {
    await ready();
    const id = await reply({ lead_email: LEAD });
    await draft(id, { status: "failed", draft_text: null, error: "timed_out" });
    const res = await redraft({ id });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Json;
    expect(body).toEqual({ ok: true, draft: { id: expect.any(Number), status: "queued", attempt: 2, trigger: "redraft" } });
    const row = await one(`SELECT * FROM sdr_ai_drafts WHERE id = ${body.draft.id}`);
    expect(row).toMatchObject({
      deadline_id: id, attempt: 2, trigger: "redraft", status: "queued", requested_by: ADMIN, workspace: "westpeak",
      lead_email: LEAD, qualified_type: "pricing_inquiry", prior_feedback: null, card_id: null, create_attempts: 0,
    });
    expect(row.next_attempt_at).toBe(row.created_at);
    expect(row.token_hash).toBe(await tokenHashFor(await draftTokenFor(h.env, id, row.created_at)));

    // "Draft with AI" on a row that never had a draft is attempt 1.
    const bare = await reply();
    const first = (await (await redraft({ id: bare })).json()) as Json;
    expect(first.draft).toMatchObject({ status: "queued", attempt: 1, trigger: "redraft" });
    expect(outbound).toEqual([]);
  }, SLOW);

  it("AID-RT-011 Redraft refusals: ai_responder_off 409, jethatch_unconfigured 503, not_draftable 422, kb_empty 422, draft_in_progress 409, redraft_cooldown 429 with retry_in_s, attempt_limit 409, daily_cap_reached 409", async () => {
    const expectRefusal = async (id: number, status: number, error: string): Promise<Json> => {
      const res = await redraft({ id });
      const body = (await res.json()) as Json;
      expect([res.status, body.error], error).toEqual([status, error]);
      expect(body.ok).toBe(false);
      return body;
    };
    const plain = await reply();
    await draft(plain, { status: "failed", draft_text: null, error: "timed_out" });

    expect((await redraft("{not json")).status).toBe(400);
    expect(await (await redraft("{not json")).json()).toMatchObject({ error: "invalid_json" });
    expect(await (await redraft({})).json()).toMatchObject({ error: "missing_id" });
    expect((await redraft({ id: 424242 })).status).toBe(404);

    await expectRefusal(plain, 409, "ai_responder_off");
    await setting("enabled", "on");
    await expectRefusal(plain, 503, "jethatch_unconfigured");
    configure();
    const negative = await reply({ response_type: "dnc" });
    await expectRefusal(negative, 422, "not_draftable");
    await expectRefusal(plain, 422, "kb_empty");
    await kb();

    const busy = await reply();
    await draft(busy, { status: "drafting", draft_text: null });
    await expectRefusal(busy, 409, "draft_in_progress");

    const recent = await reply();
    await draft(recent, { status: "failed", draft_text: null, error: "timed_out", created_at: ago(0.5), updated_at: ago(0.5) });
    const cool = await expectRefusal(recent, 429, "redraft_cooldown");
    expect(cool.retry_in_s).toBeGreaterThan(60);
    expect(cool.retry_in_s).toBeLessThanOrEqual(90);

    const maxed = await reply();
    for (let n = 1; n <= 5; n += 1) await draft(maxed, { attempt: n, status: "failed", draft_text: null, error: "timed_out" });
    await expectRefusal(maxed, 409, "attempt_limit");

    await setting("daily_cap", "1");
    await draft(await reply(), { card_created_at: ago(0) });
    await expectRefusal(plain, 409, "daily_cap_reached");

    // Not one refusal wrote a row or left the Worker.
    expect((await one("SELECT COUNT(*) AS n FROM sdr_ai_drafts WHERE \"trigger\" = 'redraft'")).n).toBe(0);
    await setting("daily_cap", "200");
    expect((await redraft({ id: plain })).status).toBe(202);
    expect(outbound).toEqual([]);
  }, SLOW);

  it("AID-RT-012 Redraft is atomic: two simultaneous requests give one 202 and one 409, and exactly one new row", async () => {
    await ready();
    const id = await reply();
    await draft(id, { status: "failed", draft_text: null, error: "timed_out" });
    const answers = await Promise.all([redraft({ id }), redraft({ id })]);
    expect(answers.map((r) => r.status).sort()).toEqual([202, 409]);
    const loser = answers.find((r) => r.status === 409)!;
    expect(await loser.json()).toMatchObject({ ok: false, error: "draft_in_progress" });
    const rows = await all(`SELECT attempt, status, "trigger" AS "trigger" FROM sdr_ai_drafts WHERE deadline_id = ${id} ORDER BY id`);
    expect(rows).toEqual([
      { attempt: 1, status: "failed", trigger: "auto" },
      { attempt: 2, status: "queued", trigger: "redraft" },
    ]);
  }, SLOW);

  it("AID-RT-013 Redraft after a refused attempt copies the guard instruction into prior_feedback (at most 1,000 chars)", async () => {
    await ready();
    const long = "Do not promise an invite. " + "x".repeat(1500);
    const refused = await reply();
    await draft(refused, { status: "refused", guard_state: "refused", guard_action: "no_invite_promise", guard_instruction: long });
    expect((await redraft({ id: refused })).status).toBe(202);
    const next = await one(`SELECT prior_feedback FROM sdr_ai_drafts WHERE deadline_id = ${refused} AND attempt = 2`);
    expect(next.prior_feedback).toBe(long.slice(0, 1000));

    // Only a refusal is feedback: an older refusal behind a failed attempt is not carried.
    const failed = await reply();
    await draft(failed, { status: "refused", guard_state: "refused", guard_instruction: "Old reason." });
    await draft(failed, { attempt: 2, status: "failed", draft_text: null, error: "timed_out", guard_instruction: null });
    expect((await redraft({ id: failed })).status).toBe(202);
    expect((await one(`SELECT prior_feedback FROM sdr_ai_drafts WHERE deadline_id = ${failed} AND attempt = 3`)).prior_feedback).toBeNull();
  }, SLOW);
});

describe("Lead Dashboard draft API: the reply route", () => {
  const sendRow = (over: Json = {}): Promise<number> => reply({ lead_email: LEAD, email_id: "in-send", ...over });
  const used = (id: number): Promise<Json> => one(`SELECT used_at, used_edited, status FROM sdr_ai_drafts WHERE id = ${id}`);

  it("AID-RT-014 a send with draft_id and unchanged text sets used_at and used_edited = 0; with changed text used_edited = 1", async () => {
    const same = await sendRow();
    const d1 = await draft(same);
    // Only whitespace differs from the stored draft: that is not an edit.
    const res = await send({ id: same, body_text: `  ${DRAFT_TEXT.replace(/\n\n/g, "\n\n\n")}  `, subject: "Re: pricing", draft_id: d1 });
    expect(await res.json()).toMatchObject({ sent: true, agent: ADMIN });
    expect(await used(d1)).toMatchObject({ used_edited: 0, status: "ready" });
    expect((await used(d1)).used_at).toEqual(expect.any(String));
    expect((await list()).rows.find((r: Json) => r.id === same).ai_draft).toMatchObject({ used_edited: false });

    const edited = await sendRow({ email_id: "in-send-2", lead_email: "second@example.com" });
    const d2 = await draft(edited);
    // A draft of ANOTHER row is never marked by this send.
    const other = await draft(await reply());
    expect(await (await send({ id: edited, body_text: `${DRAFT_TEXT}\n\nP.S. Tuesday works too.`, draft_id: d2 })).json()).toMatchObject({ sent: true });
    expect(await used(d2)).toMatchObject({ used_edited: 1 });
    const third = await sendRow({ email_id: "in-send-3", lead_email: "third@example.com" });
    expect(await (await send({ id: third, body_text: DRAFT_TEXT, draft_id: other })).json()).toMatchObject({ sent: true });
    expect(await used(other)).toMatchObject({ used_at: null, used_edited: null });
    expect(sent).toHaveLength(3);
    // The only other call per send is the check that the mailbox can still send.
    expect(outbound).toEqual(Array(3).fill(`GET https://api.instantly.ai/api/v2/accounts/${encodeURIComponent(OURS)}`));
  }, SLOW);

  it("AID-RT-015 the same send with and without draft_id: identical response (ignoring timings) and identical Instantly request body", async () => {
    const id = await sendRow();
    const d = await draft(id);
    const payload = { id, body_text: DRAFT_TEXT, subject: "Re: pricing", cc: "boss@example.com" };
    const before = await one(`SELECT * FROM sdr_reply_deadlines WHERE id = ${id}`);
    const run = async (extra: Json): Promise<{ status: number; body: Json }> => {
      const res = await send({ ...payload, ...extra });
      return { status: res.status, body: (await res.json()) as Json };
    };
    const without = await run({});
    expect(without.body.sent).toBe(true);
    expect((await used(d)).used_at).toBeNull();
    // Put the thread back exactly as it was, so the second send is the same send.
    await h.env.DB.prepare("DELETE FROM sdr_sent_replies").run();
    await h.env.DB.prepare("UPDATE sdr_reply_deadlines SET state = ?1, answered_at = ?2, latency_min = ?3 WHERE id = ?4")
      .bind(before.state, before.answered_at, before.latency_min, id).run();
    const withDraft = await run({ draft_id: d });
    expect((await used(d)).used_at).not.toBeNull();

    const TIMINGS = ["sent_at", "timings", "elapsed_ms", "ms"];
    const strip = (b: Json): Json => Object.fromEntries(Object.entries(b).filter(([k]) => !TIMINGS.includes(k)));
    expect(withDraft.status).toBe(without.status);
    expect(Object.keys(withDraft.body)).toEqual(Object.keys(without.body));
    expect(strip(withDraft.body)).toEqual(strip(without.body));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(JSON.stringify(sent[1])).not.toContain("draft_id");
  }, SLOW);

  it("AID-RT-016 a failed or unsent send leaves used_at NULL", async () => {
    const id = await sendRow();
    const d = await draft(id);
    replyStatus = 500;
    const failed = (await (await send({ id, body_text: DRAFT_TEXT, draft_id: d })).json()) as Json;
    expect(failed.sent).not.toBe(true);
    expect(await used(d)).toMatchObject({ used_at: null, used_edited: null });
    replyStatus = 200;
    // Refused by the reply guard (a contract-term claim): nothing is sent.
    const refused = (await (await send({ id, body_text: "Hi Maya, our plans are month-to-month with no contract.", draft_id: d })).json()) as Json;
    expect(refused).toMatchObject({ allow: false, sent: false });
    expect(await used(d)).toMatchObject({ used_at: null, used_edited: null });
    expect(sent).toHaveLength(1);
    const probe = (await (await send({ id, body_text: DRAFT_TEXT, draft_id: d, validate_only: true })).json()) as Json;
    expect(probe.sent).not.toBe(true);
    expect((await send({ id, body_text: "", draft_id: d })).status).toBe(400);
    expect(await used(d)).toMatchObject({ used_at: null, used_edited: null });
  }, SLOW);

  it("AID-RT-017 the draft routes answer exactly as POST /api/leaddashboard/reply does for an admin, a member and a viewer; a cross-origin POST is 403 cross_origin", async () => {
    await ready();
    const sessions: Record<string, string | null> = {
      admin,
      member: await userWith("member@westpeak.example", "member"),
      viewer: await userWith("viewer@westpeak.example", "viewer"),
      anonymous: null,
    };
    const gate = async (res: Response): Promise<string> => {
      const body = (await res.json().catch(() => ({}))) as Json;
      return res.ok || res.status === 202 ? "allowed" : `${res.status} ${body.error}`;
    };
    for (const [who, cookie] of Object.entries(sessions)) {
      // A row each: one caller's accepted redraft is "in progress" for the next.
      const id = await sendRow({ email_id: `in-${who}`, lead_email: `${who}@example.com` });
      await draft(id, { status: "failed", draft_text: null, error: "timed_out" });
      const replyGate = await gate(await h.api("POST", "/api/leaddashboard/reply", { cookie, body: { id, body_text: DRAFT_TEXT, validate_only: true } }));
      // Writes compare with the reply route; the two reads with the list.
      const listGate = await gate(await h.api("GET", "/api/leaddashboard", { cookie }));
      expect(await gate(await h.api("POST", "/api/leaddashboard/draft/redraft", { cookie, body: { id } })), `${who} redraft`).toBe(replyGate);
      expect(await gate(await h.api("GET", `/api/leaddashboard/draft?id=${id}`, { cookie })), `${who} draft`).toBe(listGate);
      expect(await gate(await h.api("GET", `/api/leaddashboard/drafts?ids=${id}`, { cookie })), `${who} drafts`).toBe(listGate);
      expect([replyGate, listGate], who).toEqual({
        admin: ["allowed", "allowed"], member: ["allowed", "allowed"],
        viewer: ["403 forbidden_page", "allowed"], anonymous: ["401 unauthenticated", "401 unauthenticated"],
      }[who]);
    }

    const before = (await one("SELECT COUNT(*) AS n FROM sdr_ai_drafts")).n;
    const cross = await h.fetch(new Request(`${ORIGIN}/api/leaddashboard/draft/redraft`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${admin}`, Origin: "https://evil.example" },
      body: JSON.stringify({ id: await reply() }),
    }));
    expect(cross.status).toBe(403);
    expect(await cross.json()).toMatchObject({ ok: false, error: "cross_origin" });
    expect((await one("SELECT COUNT(*) AS n FROM sdr_ai_drafts")).n).toBe(before);
  }, SLOW);
});
