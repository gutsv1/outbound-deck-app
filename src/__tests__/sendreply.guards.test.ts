// POST /api/ingest/send-reply with the Mailbox Health guards wired in
// (MH-9/MH-10, spec 6 "send-reply guard behaviour", 10.2).
//
// THE ONLY PATH THAT SENDS REPLIES. What this suite pins:
// - Shadow (default; MH_GUARD_MODE not exactly "active"): status, headers,
//   raw body text AND the raw Instantly POST body are byte-identical to the
//   same request with the guards OFF, on all six post-guard response paths
//   (draft refusal, duplicate, thread_gone 422, send_failed 502 / 422, sent).
//   "Off" = evaluateMailboxGuards throws, which sendreply turns into "no
//   guard result" -- the pre-guard code path. Every run uses a fresh harness.
// - Active: wrong_mailbox (wins, G1) / persona_mismatch refusals, stored with
//   NO error (K1); following the instruction then sends.
// - Guard order: an evaluateDraft refusal wins; guards run before the dupe check.
// - A guard failure / timeout never blocks a send; no body text in guard rows.
// - Instantly: the only non-GET is POST /api/v2/emails/reply (allowReply).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ptToUtcIso, ymd } from "./helpers/ptslots";
import type { Env } from "../types";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { nonGetCalls, stubInstantly, type IxCall, type IxFault } from "./helpers/instantlystub";

const ctl = vi.hoisted(() => ({ guards: "on" as "on" | "off" | "hang" }));
vi.mock("../mailboxguard", async (importOriginal) => {
  const m = await importOriginal<typeof import("../mailboxguard")>();
  return {
    ...m,
    evaluateMailboxGuards: (...a: Parameters<typeof m.evaluateMailboxGuards>) => {
      if (ctl.guards === "off") return Promise.reject(new Error("guards off (test baseline)"));
      if (ctl.guards === "hang") return new Promise(() => {});
      return m.evaluateMailboxGuards(...a);
    },
  };
});

const SLOW = 30_000;
const EMILY = "emily.carter@salescanyonteam.example";
const MARK = "mark.sutton@brytservices.example";
const LEAD = "lead@example.com";
const MARKER = "ZQX7-BODY-MARKER";
type Row = Record<string, unknown>;

/** Calendly + Pipedrive for evaluateDraft (same shapes as sendreply.test.ts). */
function stubDraftDeps(pipeline: number | undefined, pdWrites: string[]): void {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
      if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
      if (url.pathname === "/event_type_available_times") return ok({ collection: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ status: "available", start_time: ptToUtcIso(ymd(new Date(Date.now() + d * 86400_000)), 10) })) });
    }
    // 2026-11-12 existing-customer guard: no person, never the real network.
    if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, status: "open", ...(pipeline ? { pipeline_id: pipeline } : {}) } });
    if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+\/activities$/.test(url.pathname)) return ok({ success: true, data: [], additional_data: { pagination: { more_items_in_collection: false } } });
    // Sequence path (pipeline 12): AC-SEQ task create / delete, recorded.
    if (url.hostname.endsWith("pipedrive.com") && init?.method && init.method !== "GET") {
      pdWrites.push(`${init.method} ${url.pathname}`);
      return ok({ success: true, data: { id: 9000 + pdWrites.length } });
    }
    return previous(input as RequestInfo, init);
  });
}

interface World {
  guards?: "on" | "off" | "hang";
  mode?: string;
  /** Instantly status for POST /emails/reply (200 = sent). */
  replyStatus?: number;
  /** eaccount of the lead's deadline row; undefined = no row (fallback GET). */
  expected?: string | null;
  emails?: Record<string, Row>;
  faults?: (c: IxCall) => IxFault;
  dropGuardTables?: boolean;
  /** salescanyon_ws2 key set; the salescanyon reply POST answers 404 (retry on ws2). */
  ws2?: boolean;
  /** Pipedrive deal pipeline_id (12 = link flow, starts the AC-SEQ sequence). */
  pipeline?: number;
}
interface Out { status: number; headers: [string, string][]; text: string; json: Row; ms: number }
interface Run { outs: Out[]; posts: string[]; postWs: (string | null)[]; pdWrites: string[]; calls: IxCall[]; guardRows: Row[]; feed: Row[]; replies: Row[] }

const REPLY_TO = "em-in-1";
const signed = (name: string): string => `Thanks for the reply! Happy to answer any questions here. ${MARKER}\n\nBest,\n${name}`;
const req = (over: Row = {}): Row => ({
  agent: "saleout", deal_id: 4242, workspace: "salescanyon", reply_to_uuid: REPLY_TO, eaccount: EMILY,
  subject: "Re: hi", inbound: "Sounds interesting", lead_email: LEAD, body_text: signed("Emily"), ...over,
});
let logs: string[] = [];
let allCalls: IxCall[][] = [];

async function rows(h: Harness, sql: string): Promise<Row[]> {
  try { return (await h.env.DB.prepare(sql).all<Row>()).results ?? []; } catch { return []; }
}

async function run(w: World, bodies: Row[]): Promise<Run> {
  ctl.guards = w.guards ?? "on";
  const h = await createHarness(true, true);
  try {
    const env = h.env as unknown as Record<string, unknown>;
    env.INSTANTLY_KEY_SALESCANYON = "k-sc";
    env.CALENDLY_PAT = "pat";
    if (w.mode !== undefined) env.MH_GUARD_MODE = w.mode;
    if (w.ws2) env.INSTANTLY_KEY_SALESCANYON_WS2 = "k-ws2";
    vi.unstubAllGlobals();
    const pdWrites: string[] = [];
    stubDraftDeps(w.pipeline, pdWrites);
    const posts: string[] = [];
    const postWs: (string | null)[] = [];
    const calls = stubInstantly({
      workspaces: { "k-sc": "salescanyon", "k-ws2": "salescanyon_ws2" }, emails: { salescanyon: w.emails ?? {} }, faults: w.faults,
      allowReply: (_b, c) => {
        postWs.push(c.ws);
        if (w.ws2 && c.ws === "salescanyon") {
          return new Response(JSON.stringify({ statusCode: 404, message: "Email account not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
        }
        posts.push(c.body ?? "");
        const s = w.replyStatus ?? 200;
        return new Response(JSON.stringify(s === 200 ? { id: "em-out-1" } : { error: `upstream ${s}` }), { status: s, headers: { "Content-Type": "application/json" } });
      },
    });
    allCalls.push(calls);
    if (w.expected !== undefined) {
      const at = "2026-11-01T10:00:00.000Z";
      await (h.env as Env).DB.prepare(`INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, eaccount, created_at)
        VALUES ('salescanyon', ?1, ?2, ?3, ?3, 'open', ?4, ?3)`).bind(LEAD, REPLY_TO, at, w.expected).run();
    }
    if (w.dropGuardTables) {
      await h.env.DB.prepare("DROP TABLE sdr_mh_guard_events").run();
      await h.env.DB.prepare("DROP TABLE sdr_mh_events").run();
    }
    const outs: Out[] = [];
    for (const b of bodies) {
      const t0 = Date.now();
      const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/send-reply", {
        method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(b),
      }));
      const text = await res.text();
      outs.push({ status: res.status, headers: [...res.headers], text, json: JSON.parse(text) as Row, ms: Date.now() - t0 });
    }
    return {
      outs, posts, postWs, pdWrites, calls,
      guardRows: await rows(h, "SELECT * FROM sdr_mh_guard_events ORDER BY id"),
      feed: await rows(h, "SELECT * FROM sdr_mh_events WHERE kind = 'guard_would_block' ORDER BY id"),
      replies: await rows(h, "SELECT * FROM sdr_sent_replies ORDER BY id"),
    };
  } finally {
    vi.unstubAllGlobals();
    await h.dispose();
  }
}

beforeEach(() => {
  logs = []; allCalls = []; ctl.guards = "on";
  const keep = (...a: unknown[]): void => { logs.push(a.map(String).join(" ")); };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
});
afterEach(() => {
  // R1 + the send path's one write: nothing but POST /api/v2/emails/reply.
  for (const calls of allCalls) {
    expect(nonGetCalls(calls).filter((c) => !(c.method === "POST" && c.path === "/api/v2/emails/reply"))).toEqual([]);
  }
  vi.restoreAllMocks();
});

/** `timings` is wall-clock milliseconds, the one field two identical sends never share. */
const untimed = (text: string): string => text.replace(/"timings":\{[^}]*\}/, '"timings":{}');
/** Status + every header + raw body text per response, and the raw Instantly POST bodies. */
function expectSameBytes(on: Run, off: Run): void {
  expect(on.outs.map((o) => [o.status, o.headers, untimed(o.text)])).toEqual(off.outs.map((o) => [o.status, o.headers, untimed(o.text)]));
  expect(on.posts).toEqual(off.posts);
  expect(on.postWs).toEqual(off.postWs);
  expect(on.pdWrites).toEqual(off.pdWrites);
}
const replyPosts = (r: Run): IxCall[] => r.calls.filter((c) => c.method === "POST");
const emailGets = (r: Run): IxCall[] => r.calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/v2/emails/"));

const LINK = "https://calendly.com/demos-example/pick-a-time-for-a-demo";
const LINK_HTML = `<p>Pick a time <a href="${LINK}">here</a></p>`;
// 2026-11-25: Calendly links are never refused any more; a price violation is
// the evaluateDraft refusal these paths need.
const REFUSE_HTML = `<p>Plans are $1,000 per month.</p>`;
const WRONG = req({ body_text: signed("Benjamin") }); // EMILY signs Benjamin; the lead wrote to MARK
const PATHS: { name: string; world: World; bodies: Row[]; check: (o: Out) => void }[] = [
  { name: "draft refusal", world: {}, bodies: [req({ body_text: undefined, body_html: REFUSE_HTML })],
    check: (o) => expect([o.status, o.json.allow, o.json.action, o.json.sent]).toEqual([200, false, "fix_price", false]) },
  { name: "duplicate", world: {}, bodies: [WRONG, WRONG],
    check: (o) => expect([o.status, o.json.duplicate, o.json.sent]).toEqual([200, true, false]) },
  { name: "thread_gone 422", world: { replyStatus: 404 }, bodies: [WRONG],
    check: (o) => expect([o.status, o.json.error]).toEqual([422, "instantly_thread_gone"]) },
  { name: "send_failed 502", world: { replyStatus: 500 }, bodies: [WRONG],
    check: (o) => expect([o.status, o.json.error, o.json.retryable]).toEqual([502, "instantly_send_failed", true]) },
  { name: "send_failed 422", world: { replyStatus: 400 }, bodies: [WRONG],
    check: (o) => expect([o.status, o.json.error, o.json.retryable]).toEqual([422, "instantly_send_failed", false]) },
  { name: "sent", world: {}, bodies: [WRONG],
    check: (o) => expect([o.status, o.json.allow, o.json.sent, o.json.instantly_email_id]).toEqual([200, true, true, "em-out-1"]) },
  // QA: salescanyon answers 404, the send is retried on salescanyon_ws2 and goes out.
  { name: "ws2 retry then sent", world: { ws2: true }, bodies: [WRONG],
    check: (o) => expect([o.status, o.json.allow, o.json.sent, o.json.instantly_email_id]).toEqual([200, true, true, "em-out-1"]) },
  // QA: link-flow pipeline 12, an unbooked link send starts the AC-SEQ sequence.
  { name: "sent with sequence", world: { pipeline: 12 }, bodies: [req({ body_text: `Great, grab any time that suits you here: ${LINK} ${MARKER}\n\nBest,\nBenjamin` })],
    check: (o) => expect([o.status, o.json.sent, (o.json.sequence as Row | undefined)?.created]).toEqual([200, true, 12]) },
];
const noIds = (rs: Row[]): Row[] => rs.map(({ id: _i, created_at: _c, ...r }) => r);

describe("GUARD-INT-001 / GUARD-INT-002 / GUARD-INT-003: shadow is byte-identical to guards off on every response path", () => {
  it.each(PATHS)("$name: status, headers, raw body, Instantly POST body; guards still recorded", async (p) => {
    const off = await run({ ...p.world, guards: "off", expected: MARK }, p.bodies);
    const on = await run({ ...p.world, expected: MARK }, p.bodies);
    p.check(off.outs[off.outs.length - 1]);
    expectSameBytes(on, off);
    expect(noIds(on.replies)).toEqual(noIds(off.replies));
    expect(off.guardRows).toEqual([]);
    // The guards really ran and would have blocked: 2 rows per request, shadow.
    expect(on.guardRows).toHaveLength(2 * p.bodies.length);
    expect(on.guardRows.every((g) => g.mode === "shadow")).toBe(true);
    expect(on.guardRows.filter((g) => g.guard === "right_mailbox").map((g) => g.decision)).toEqual(p.bodies.map(() => "would_block"));
    const persona = p.name === "draft refusal" ? "no_signoff" : "would_block";
    expect(on.guardRows.filter((g) => g.guard === "persona_name").map((g) => g.decision)).toEqual(p.bodies.map(() => persona));
    expect(on.feed.length).toBe(on.guardRows.filter((g) => g.decision === "would_block").length);
    expect(on.feed.every((f) => f.shadow === 1)).toBe(true);
    // Rows of a request that stored a sdr_sent_replies row point at it.
    const linked = on.guardRows.map((g) => g.sent_reply_id);
    const ids = on.replies.map((r) => r.id);
    expect(linked).toEqual(p.name === "duplicate" ? [ids[0], ids[0], null, null] : [ids[0], ids[0]]);
    expect(replyPosts(on)).toHaveLength(on.postWs.length);
    if (p.world.ws2) expect(on.postWs).toEqual(["salescanyon", "salescanyon_ws2"]);
    if (p.world.pipeline) expect(on.pdWrites.filter((w) => w.startsWith("POST "))).toHaveLength(12);
  }, SLOW);
});

const UNSIGNED = `Thanks for the reply! Happy to answer any questions here. ${MARKER}`;
const k1 = (r: Row): unknown[] => [r.sent, r.error, r.instantly_email_id];

describe("Active mode refusals (MH_GUARD_MODE = \"active\")", () => {
  it("GUARD-INT-004: wrong mailbox is refused, stored with no error (K1); resending from the expected mailbox sends", async () => {
    const r = await run({ mode: "active", expected: MARK }, [req({ body_text: UNSIGNED }), req({ body_text: UNSIGNED, eaccount: MARK })]);
    const [refused, resent] = r.outs;
    expect(refused.status).toBe(200);
    expect(refused.json).toMatchObject({ allow: false, action: "wrong_mailbox", sent: false, expected_eaccount: MARK,
      instruction: `Reply from ${MARK}: the lead wrote to that mailbox. Resend with eaccount=${MARK}.` });
    expect(refused.json).not.toHaveProperty("instantly_email_id");
    expect(resent.json).toMatchObject({ allow: true, sent: true, instantly_email_id: "em-out-1" });
    expect(r.posts).toHaveLength(1);
    expect(JSON.parse(r.posts[0])).toMatchObject({ eaccount: MARK, reply_to_uuid: REPLY_TO });
    expect(r.replies.map((x) => [x.guard_action, ...k1(x)])).toEqual([["wrong_mailbox", 0, null, null], ["send", 1, null, "em-out-1"]]);
    expect(r.guardRows.map((g) => [g.guard, g.mode, g.decision])).toEqual([
      ["right_mailbox", "active", "blocked"], ["persona_name", "active", "no_signoff"],
      ["right_mailbox", "active", "pass"], ["persona_name", "active", "no_signoff"]]);
    expect(r.feed.map((f) => f.shadow)).toEqual([0]);
  }, SLOW);

  it("GUARD-INT-005: persona mismatch is refused with persona_mismatch; re-signing as the persona sends", async () => {
    const r = await run({ mode: "active", expected: EMILY }, [req({ body_text: signed("Benjamin") }), req({ body_text: signed("Emily") })]);
    const [refused, resent] = r.outs;
    expect(refused.json).toMatchObject({ allow: false, action: "persona_mismatch", sent: false,
      instruction: "Sign the reply as Emily (the sending mailbox's persona)." });
    expect(refused.json).not.toHaveProperty("expected_eaccount");
    expect(resent.json).toMatchObject({ allow: true, sent: true });
    expect(r.posts).toHaveLength(1);
    expect(JSON.parse(r.posts[0]).body.text).toContain("Best,\nEmily");
    expect(r.replies.map((x) => [x.guard_action, ...k1(x)])).toEqual([["persona_mismatch", 0, null, null], ["send", 1, null, "em-out-1"]]);
    // QA hardening: the refusal is a 200, the refused request itself posted nothing
    // (the one POST is the re-signed resend), and its persona_name row is blocked + linked.
    expect(refused.status).toBe(200);
    expect(r.postWs).toHaveLength(1);
    expect(JSON.parse(r.posts[0]).body.text).not.toContain("Benjamin");
    const persona = r.guardRows.filter((g) => g.guard === "persona_name");
    expect(persona[0]).toMatchObject({ decision: "blocked", mode: "active", sent_reply_id: r.replies[0].id });
    expect(persona[1]).toMatchObject({ decision: "pass", sent_reply_id: r.replies[1].id });
  }, SLOW);

  it("GUARD-INT-007 / G1: both guards block -> ONE refusal with wrong_mailbox, both rows blocked, nothing sent", async () => {
    const r = await run({ mode: "active", expected: MARK }, [WRONG]);
    expect(r.outs[0].json).toMatchObject({ allow: false, action: "wrong_mailbox", sent: false, expected_eaccount: MARK });
    expect(r.posts).toEqual([]);
    expect(replyPosts(r)).toEqual([]);
    expect(r.replies.map((x) => [x.guard_action, ...k1(x)])).toEqual([["wrong_mailbox", 0, null, null]]);
    expect(r.outs[0].status).toBe(200);
    expect(r.guardRows.map((g) => [g.guard, g.decision])).toEqual([["right_mailbox", "blocked"], ["persona_name", "blocked"]]);
    expect(r.guardRows.map((g) => g.sent_reply_id)).toEqual([r.replies[0].id, r.replies[0].id]);
    expect(r.feed).toHaveLength(2);
  }, SLOW);

  it.each([
    { name: "pass", world: { expected: EMILY } as World, body: req() },
    { name: "unknown (no deadline row, fallback 404)", world: {} as World, body: req() },
    { name: "no_signoff", world: { expected: EMILY } as World, body: req({ body_text: UNSIGNED }) },
  ])("GUARD-INT-006: active with $name sends byte-identically to guards off", async (c) => {
    const off = await run({ ...c.world, guards: "off" }, [c.body]);
    const on = await run({ ...c.world, mode: "active" }, [c.body]);
    expect(off.outs[0].json).toMatchObject({ sent: true });
    expectSameBytes(on, off);
    expect(on.guardRows.every((g) => g.mode === "active" && g.decision !== "blocked")).toBe(true);
  }, SLOW);
});

describe("Guard order", () => {
  it.each(["shadow", "active"])("GUARD-INT-008: an evaluateDraft refusal wins over a blocking guard (%s)", async (mode) => {
    const body = req({ body_text: undefined, body_html: REFUSE_HTML });
    const off = await run({ guards: "off", expected: MARK }, [body]);
    const on = await run({ mode, expected: MARK }, [body]);
    expect(on.outs[0].json).toMatchObject({ allow: false, action: "fix_price", sent: false });
    expectSameBytes(on, off);
    expect(noIds(on.replies)).toEqual(noIds(off.replies));
    expect(on.replies.map((x) => [x.guard_action, ...k1(x)])).toEqual([["fix_price", 0, null, null]]);
    // The guards still ran and recorded (the panel shows them).
    expect(on.guardRows.find((g) => g.guard === "right_mailbox")?.decision).toBe(mode === "active" ? "blocked" : "would_block");
    // QA hardening: nothing posted; the unsigned HTML draft gives persona_name no_signoff, linked.
    expect(on.posts).toEqual([]);
    expect(on.postWs).toEqual([]);
    expect(on.guardRows.find((g) => g.guard === "persona_name")).toMatchObject({ decision: "no_signoff", sent_reply_id: on.replies[0].id });
  }, SLOW);

  it("GUARD-INT-009: guards run before the duplicate check (shadow records the re-post; active refuses it)", async () => {
    const shadow = await run({ expected: MARK }, [WRONG, WRONG]);
    expect(shadow.outs[1].json).toMatchObject({ duplicate: true });
    expect(shadow.guardRows).toHaveLength(4);
    // Same text (same body_sha) re-posted from the wrong mailbox after a good send:
    // active must refuse it with wrong_mailbox, not answer "duplicate".
    const good = req({ body_text: signed("Mark"), eaccount: MARK });
    const active = await run({ mode: "active", expected: MARK }, [good, { ...good, eaccount: EMILY }]);
    expect(active.outs[0].json).toMatchObject({ sent: true });
    expect(active.outs[1].json).toMatchObject({ allow: false, action: "wrong_mailbox", sent: false });
    expect(active.outs[1].json).not.toHaveProperty("duplicate");
    expect(active.posts).toHaveLength(1);
  }, SLOW);
});

describe("A guard problem never blocks a send", () => {
  it("GUARD-INT-010: guard tables dropped -> shadow send unchanged, error logged, no 500", async () => {
    const off = await run({ guards: "off", expected: MARK }, [WRONG]);
    expect(logs.some((l) => l.includes("sdr_mh_guard") && l.includes("guard_threw"))).toBe(true);
    logs = [];
    const on = await run({ expected: MARK, dropGuardTables: true }, [WRONG]);
    expect(on.outs[0].json).toMatchObject({ sent: true });
    expectSameBytes(on, off);
    expect(logs.some((l) => l.includes("sdr_mh_guard") && l.includes("guard_events_write"))).toBe(true);
  }, SLOW);

  it("GUARD-INT-010: dropped tables in active mode with a passing draft still send identically", async () => {
    const off = await run({ guards: "off", expected: EMILY }, [req()]);
    const on = await run({ mode: "active", expected: EMILY, dropGuardTables: true }, [req()]);
    expectSameBytes(on, off);
  }, SLOW);

  it.each(["shadow", "active"])("a hung guard step is cut at ~2.8 s and the send goes out (%s)", async (mode) => {
    const off = await run({ guards: "off", expected: MARK }, [WRONG]);
    const on = await run({ guards: "hang", mode, expected: MARK }, [WRONG]);
    expectSameBytes(on, off);
    expect(on.outs[0].ms).toBeGreaterThanOrEqual(2500);
    expect(on.outs[0].ms).toBeLessThan(4000);
    expect(logs.some((l) => l.includes("sdr_mh_guard") && l.includes("guard_timeout"))).toBe(true);
  }, SLOW);

  it("GUARD-INT-011: a stalled Instantly fallback adds at most ~2.5 s and the send still goes out", async () => {
    const off = await run({ guards: "off" }, [WRONG]);
    const on = await run({ faults: (c) => (c.path.startsWith("/api/v2/emails/") && c.method === "GET" ? "hang" : undefined) }, [WRONG]);
    expectSameBytes(on, off);
    expect(on.outs[0].ms - off.outs[0].ms).toBeLessThan(3200);
    expect(emailGets(on)).toHaveLength(1);
    expect(on.guardRows.find((g) => g.guard === "right_mailbox")?.decision).toBe("unknown");
  }, SLOW);
});

describe("Mode, Instantly calls, stored data", () => {
  it("GUARD-U-011 / G3: mode typos stay shadow -- byte-identical, rows say shadow, the wrong reply still goes out", async () => {
    const off = await run({ guards: "off", expected: MARK }, [WRONG]);
    for (const mode of ["Active", " active ", "ACTIVE", "active\n", "on", "true", "1", "", "shadow"]) {
      const on = await run({ mode, expected: MARK }, [WRONG]);
      expectSameBytes(on, off);
      expect(on.guardRows.map((g) => [g.mode, g.decision])).toEqual([["shadow", "would_block"], ["shadow", "would_block"]]);
    }
  }, 120_000);

  it("GUARD-INT-012 / GUARD-INT-014: a deadline hit makes no extra call; a miss adds ONE GET /emails/{id}; the only write is the reply POST", async () => {
    const hit = await run({ expected: MARK }, [WRONG]);
    // 2026-11-05: send-reply's recipient check (sendguard.ts) makes the ONE
    // GET; the mailbox guard reuses it, so a deadline hit adds no second call.
    expect(emailGets(hit).map((c) => [c.method, c.path])).toEqual([["GET", `/api/v2/emails/${REPLY_TO}`]]);
    const off = await run({ guards: "off" }, [WRONG]);
    const miss = await run({ emails: { [REPLY_TO]: { id: REPLY_TO, ue_type: 2, eaccount: MARK } } }, [WRONG]);
    expectSameBytes(miss, off);
    expect(emailGets(miss).map((c) => [c.method, c.path, c.ws])).toEqual([["GET", `/api/v2/emails/${REPLY_TO}`, "salescanyon"]]);
    expect(miss.guardRows.find((g) => g.guard === "right_mailbox")).toMatchObject({ decision: "would_block", expected: MARK });
    expect(miss.calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.path])).toEqual([["POST", "/api/v2/emails/reply"]]);
  }, SLOW);

  it("GUARD-INT-013 (R16): no body text in guard rows, feed rows or logs", async () => {
    const r = await run({ expected: MARK }, [WRONG, req({ body_text: undefined, body_html: `${LINK_HTML}<p>${MARKER}</p>` })]);
    expect(r.guardRows.length).toBeGreaterThan(0);
    expect(r.feed.length).toBeGreaterThan(0);
    expect(JSON.stringify([r.guardRows, r.feed])).not.toContain(MARKER);
    expect(JSON.stringify([r.guardRows, r.feed])).not.toContain("Happy to answer");
    expect(logs.filter((l) => l.includes(MARKER))).toEqual([]);
  }, SLOW);
});
