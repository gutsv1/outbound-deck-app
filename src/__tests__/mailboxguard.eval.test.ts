// Mailbox Health send-reply guards against real D1 (Miniflare) and the
// Instantly stub. Pinned: GUARD-U-004 (setting), 005, 006,
// 007, 008, 009 (incl. the ~2.5 s bound), 010, 013, 014, 015; G1 both-block
// rows; R1: every case asserts nonGetCalls() is empty (afterEach).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateMailboxGuards, type GuardInput } from "../mailboxguard";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, stubInstantly, type IxCall, type IxStubOpts } from "./helpers/instantlystub";

const SLOW = 15_000;
const KEYS = { "k-sc": "salescanyon", "k-ws2": "salescanyon_ws2", "k-wp": "westpeak" };
const EMILY = "emily.carter@salescanyonteam.example";
const MARK = "mark.sutton@brytservices.example";
const IGOR = "igor.v@westpeak.example";
const LEAD = "lead@example.com";
const NOW = new Date("2026-11-01T12:00:00.000Z");

let h: Harness;
let env: Env;
let calls: IxCall[];
let warns: string[];

function world(opts: Partial<IxStubOpts> = {}): void {
  vi.unstubAllGlobals();
  calls = stubInstantly({ workspaces: KEYS, ...opts });
}

beforeEach(async () => {
  h = await createHarness();
  env = { ...h.env, INSTANTLY_KEY_SALESCANYON: "k-sc", INSTANTLY_KEY_SALESCANYON_WS2: "k-ws2", INSTANTLY_KEY_WESTPEAK: "k-wp" } as Env;
  world();
  warns = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(" ")); });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Row = Record<string, unknown>;
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> => (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const guardRows = () => q("SELECT * FROM sdr_mh_guard_events ORDER BY id");
const feed = () => q("SELECT * FROM sdr_mh_events WHERE kind = 'guard_would_block' ORDER BY id");
const emailGets = () => calls.filter((c) => c.path.startsWith("/api/v2/emails/"));
const signed = (name: string, marker = "") => `Hi Jane,\n\nTuesday works. ${marker}\n\nBest,\n${name}`;
const draft = (over: Partial<GuardInput> = {}): GuardInput => ({
  workspace: "salescanyon", agent: "saleout", deal_id: 4242, reply_to_uuid: "em-new",
  eaccount: EMILY, body_text: signed("Emily"), lead_email: LEAD, ...over,
});

async function deadline(emailId: string, eaccount: string | null, receivedAt: string, lead = LEAD, ws = "salescanyon"): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, eaccount, created_at)
    VALUES (?1, ?2, ?3, ?4, ?4, 'open', ?5, ?4)`).bind(ws, lead, emailId, receivedAt, eaccount).run();
}
async function mailbox(email: string, firstName: string | null): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, first_name, first_seen_at, last_seen_at, updated_at)
    VALUES (?1, 'salescanyon', ?2, ?3, ?4, ?4, ?4)`).bind(email, email.split("@")[1], firstName, NOW.toISOString()).run();
}
async function setting(value: string): Promise<void> {
  await env.DB.prepare("UPDATE sdr_settings SET value = ?1 WHERE key = 'mailbox_health.name_aliases'").bind(value).run();
}

describe("persona-name guard", () => {
  it("GUARD-U-005: signed Benjamin from emily.carter@ -> would_block (shadow), blocked (active); signed Emily -> pass", async () => {
    await deadline("em-new", EMILY, "2026-11-01T11:00:00.000Z");
    const shadow = await evaluateMailboxGuards(env, draft({ body_text: signed("Benjamin") }), NOW);
    expect(shadow.persona_name).toMatchObject({ decision: "would_block", observed: "benjamin", expected: "emily" });
    expect(shadow.action).toBeNull();
    const active = await evaluateMailboxGuards({ ...env, MH_GUARD_MODE: "active" }, draft({ body_text: signed("Benjamin") }), NOW);
    expect(active.persona_name).toMatchObject({ decision: "blocked", observed: "benjamin", expected: "emily" });
    expect(active.action).toBe("persona_mismatch");
    const pass = await evaluateMailboxGuards(env, draft(), NOW);
    expect(pass.persona_name.decision).toBe("pass");
    expect((await guardRows()).filter((r) => r.guard === "persona_name").map((r) => [r.mode, r.decision, r.observed, r.expected]))
      .toEqual([["shadow", "would_block", "benjamin", "emily"], ["active", "blocked", "benjamin", "emily"], ["shadow", "pass", "emily", "emily"]]);
  });

  it("GUARD-U-003 (D1): sdr_mh_mailboxes.first_name beats the address", async () => {
    await mailbox(EMILY, "Benjamin");
    const r = await evaluateMailboxGuards(env, draft({ body_text: signed("Benjamin") }), NOW);
    expect(r.persona_name).toMatchObject({ decision: "pass", expected: "benjamin" });
  });

  it("GUARD-U-004 (setting): aliases from mailbox_health.name_aliases, both directions; invalid JSON = {}", async () => {
    await mailbox(EMILY, "Benjamin");
    expect((await evaluateMailboxGuards(env, draft({ body_text: signed("Ben") }), NOW)).persona_name.decision).toBe("would_block");
    await setting('{"benjamin":["ben"]}');
    expect((await evaluateMailboxGuards(env, draft({ body_text: signed("Ben") }), NOW)).persona_name.decision).toBe("pass");
    await env.DB.prepare("UPDATE sdr_mh_mailboxes SET first_name = 'Ben' WHERE email = ?1").bind(EMILY).run();
    expect((await evaluateMailboxGuards(env, draft({ body_text: signed("Benjamin") }), NOW)).persona_name.decision).toBe("pass");
    await setting("not json");
    expect((await evaluateMailboxGuards(env, draft({ body_text: signed("Benjamin") }), NOW)).persona_name.decision).toBe("would_block");
  });

  it("GUARD-U-002 (D1): a team sign-off is no_signoff, never a would-block", async () => {
    const r = await evaluateMailboxGuards({ ...env, MH_GUARD_MODE: "active" }, draft({ body_text: signed("The SalesCanyon Team") }), NOW);
    expect(r.persona_name.decision).toBe("no_signoff");
    expect(r.action).toBeNull();
    expect(await feed()).toEqual([]);
  });
});

describe("right-mailbox guard", () => {
  it("GUARD-U-006: wrong sending mailbox -> would_block with expected; same address in other case/spacing passes; no Instantly call", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    const wrong = await evaluateMailboxGuards(env, draft({ eaccount: IGOR, workspace: "westpeak", body_text: signed("Igor") }), NOW);
    expect(wrong.right_mailbox).toMatchObject({ decision: "would_block", expected: MARK, observed: IGOR, reason: "mailbox_mismatch" });
    const same = await evaluateMailboxGuards(env, draft({ eaccount: " Mark.Sutton@BrytServices.example ", body_text: signed("Mark") }), NOW);
    expect(same.right_mailbox).toMatchObject({ decision: "pass", expected: MARK });
    expect((await guardRows()).filter((r) => r.guard === "right_mailbox").map((r) => [r.decision, r.expected, r.lookup_ms]))
      .toEqual([["would_block", MARK, null], ["pass", MARK, null]]);
    expect(calls).toEqual([]); // GUARD-INT-012 (unit half): a deadline hit makes no call
  });

  it("GUARD-U-007: the NEWEST inbound wins; without lead_email the lead resolves from reply_to_uuid", async () => {
    await deadline("em-old", "a@x.com", "2026-11-01T09:00:00.000Z");
    await deadline("em-new", "b@y.com", "2026-11-01T10:00:00.000Z");
    await deadline("em-other", "c@z.com", "2026-11-01T11:00:00.000Z", "someone@else.com");
    expect((await evaluateMailboxGuards(env, draft({ eaccount: "b@y.com" }), NOW)).right_mailbox.decision).toBe("pass");
    const old = await evaluateMailboxGuards(env, draft({ eaccount: "a@x.com" }), NOW);
    expect(old.right_mailbox).toMatchObject({ decision: "would_block", expected: "b@y.com" });
    for (const replyTo of ["em-new", "em-old"]) {
      const r = await evaluateMailboxGuards(env, draft({ eaccount: "a@x.com", lead_email: null, reply_to_uuid: replyTo }), NOW);
      expect(r.right_mailbox.expected, replyTo).toBe("b@y.com");
    }
    expect(calls).toEqual([]);
  });

  it("GUARD-U-008: no deadline row (or eaccount NULL) -> ONE GET /emails/{id}; only ue_type 2 counts", async () => {
    world({ emails: { salescanyon: { "em-new": { id: "em-new", eaccount: "Mark.Sutton@BrytServices.example", ue_type: 2 } } } });
    const a = await evaluateMailboxGuards(env, draft({ eaccount: IGOR }), NOW);
    expect(a.right_mailbox).toMatchObject({ decision: "would_block", expected: MARK, reason: "mailbox_mismatch" });
    expect(emailGets().map((c) => `${c.method} ${c.path} ${c.ws}`)).toEqual(["GET /api/v2/emails/em-new salescanyon"]);
    await deadline("em-new", null, "2026-11-01T11:00:00.000Z");
    const b = await evaluateMailboxGuards(env, draft({ eaccount: IGOR }), NOW);
    expect(b.right_mailbox).toMatchObject({ decision: "would_block", expected: MARK });
    expect(emailGets()).toHaveLength(2);
    expect((await guardRows()).filter((r) => r.guard === "right_mailbox").map((r) => r.expected)).toEqual([MARK, MARK]);
    world({ emails: { salescanyon: { "em-new": { id: "em-new", eaccount: MARK, ue_type: 1 } } } });
    const c = await evaluateMailboxGuards(env, draft({ eaccount: IGOR }), NOW);
    expect(c.right_mailbox).toMatchObject({ decision: "unknown", expected: null, reason: "lookup_not_inbound" });
    expect(emailGets()).toHaveLength(1);
  });
});

const resp = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });

describe("GET /emails/{id} fallback", () => {
  it("GUARD-U-009: 404/401/403/429/5xx/network/bad JSON/no eaccount -> unknown, never would_block", async () => {
    const faults: [string, () => Response | Error][] = [
      ["lookup_not_found", () => resp("{}", 404)], ["lookup_scope_missing", () => resp("{}", 401)],
      ["lookup_scope_missing", () => resp("{}", 403)], ["lookup_rate_limited", () => resp("{}", 429)],
      ["lookup_upstream_error", () => resp("{}", 503)], ["lookup_network", () => new Error("ECONNRESET")],
      ["lookup_bad_json", () => resp("<html>")], ["lookup_no_eaccount", () => resp('{"id":"em-new","ue_type":2}')],
    ];
    for (const [reason, make] of faults) {
      world({ faults: (c) => (c.path.startsWith("/api/v2/emails/") ? make() : undefined) });
      const r = await evaluateMailboxGuards({ ...env, MH_GUARD_MODE: "active" }, draft({ eaccount: IGOR, workspace: "westpeak" }), NOW);
      expect(r.right_mailbox, reason).toMatchObject({ outcome: "unknown", decision: "unknown", expected: null, reason });
      expect(r.action === "wrong_mailbox", reason).toBe(false);
    }
  }, SLOW);

  it("GUARD-U-009 / GUARD-INT-011 (unit half): a hanging lookup is cut at ~2.5 s -> unknown", async () => {
    world({ faults: (c) => (c.path.startsWith("/api/v2/emails/") ? "hang" : undefined) });
    const t0 = Date.now();
    const r = await evaluateMailboxGuards(env, draft({ eaccount: IGOR, workspace: "westpeak" }), NOW);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThanOrEqual(3500);
    expect(elapsed).toBeGreaterThanOrEqual(2400);
    expect(r.right_mailbox).toMatchObject({ decision: "unknown", reason: expect.stringMatching(/^lookup_timeout$/) });
    expect(r.lookup_ms).toBeGreaterThanOrEqual(2400);
    expect((await guardRows())[0].lookup_ms).toBe(r.lookup_ms);
  }, SLOW);

  it("GUARD-U-009: headers then a body that never ends is still cut at ~2.5 s (the race, not the fetch signal)", async () => {
    const stalled = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"id":"em-new",')); } }),
      { status: 200, headers: { "content-type": "application/json" } });
    world({ faults: (c) => (c.path.startsWith("/api/v2/emails/") ? stalled() : undefined) });
    const t0 = Date.now();
    const r = await evaluateMailboxGuards(env, draft({ eaccount: IGOR, workspace: "westpeak" }), NOW);
    expect(Date.now() - t0).toBeLessThanOrEqual(3500);
    expect(r.right_mailbox).toMatchObject({ decision: "unknown", reason: "lookup_timeout" });
  }, SLOW);

  it("GUARD-U-009: salescanyon 404 then a hanging ws2 retry still ends inside ONE ~2.5 s budget", async () => {
    world({ faults: (c) => (c.path.startsWith("/api/v2/emails/") ? (c.ws === "salescanyon" ? resp("{}", 404) : "hang") : undefined) });
    const t0 = Date.now();
    const r = await evaluateMailboxGuards(env, draft({ eaccount: IGOR }), NOW);
    expect(Date.now() - t0).toBeLessThanOrEqual(3500);
    expect(r.right_mailbox.decision).toBe("unknown");
    expect(emailGets().map((c) => c.ws)).toEqual(["salescanyon", "salescanyon_ws2"]);
  }, SLOW);

  it("GUARD-U-010: the send's own workspace key; ws2 only after a salescanyon 404; keys never logged", async () => {
    const em = { "em-new": { id: "em-new", eaccount: MARK, ue_type: 2 } };
    world({ emails: { westpeak: em, salescanyon_ws2: em } });
    expect((await evaluateMailboxGuards(env, draft({ workspace: "westpeak", eaccount: IGOR }), NOW)).right_mailbox.expected).toBe(MARK);
    expect(emailGets().map((c) => c.ws)).toEqual(["westpeak"]);
    world({ emails: { salescanyon_ws2: em } });
    expect((await evaluateMailboxGuards(env, draft({ eaccount: IGOR }), NOW)).right_mailbox.expected).toBe(MARK);
    expect(emailGets().map((c) => c.ws)).toEqual(["salescanyon", "salescanyon_ws2"]);
    world({ emails: {} });
    await evaluateMailboxGuards(env, draft({ workspace: "westpeak", eaccount: IGOR }), NOW);
    expect(emailGets().map((c) => c.ws)).toEqual(["westpeak"]); // no ws2 retry outside salescanyon
    const logged = [...warns, ...vi.mocked(console.log).mock.calls.map((a) => a.map(String).join(" "))].join("\n");
    for (const k of Object.keys(KEYS)) expect(logged).not.toContain(k);
  }, SLOW);

  it("GUARD-U-010: a scoped INSTANTLY_READ_KEY_<WS> is preferred; no key at all -> unknown without a call", async () => {
    world({ workspaces: { "rk-wp": "westpeak" }, emails: { westpeak: { "em-new": { id: "em-new", eaccount: MARK, ue_type: 2 } } } });
    // Only the read key is valid in this world: the sender key would 401.
    const rk = await evaluateMailboxGuards({ ...env, INSTANTLY_READ_KEY_WESTPEAK: "rk-wp" } as Env, draft({ workspace: "westpeak", eaccount: IGOR }), NOW);
    expect(rk.right_mailbox.expected).toBe(MARK);
    expect(emailGets().map((c) => c.ws)).toEqual(["westpeak"]);
    world();
    const r = await evaluateMailboxGuards({ ...env, INSTANTLY_KEY_WESTPEAK: "" } as Env, draft({ workspace: "westpeak", eaccount: IGOR }), NOW);
    expect(r.right_mailbox).toMatchObject({ decision: "unknown", reason: "no_key" });
    expect(calls).toEqual([]);
  });
});

describe("recording", () => {
  it("GUARD-U-013: two rows per evaluation (pass included), all context filled, NO body text", async () => {
    await deadline("em-new", EMILY, "2026-11-01T11:00:00.000Z");
    const MARKER = "ZQX-private-body-marker-7781";
    await evaluateMailboxGuards(env, draft({ body_text: signed("Emily", MARKER) }), NOW);
    await evaluateMailboxGuards(env, draft({ eaccount: IGOR, body_text: signed("Benjamin", MARKER) }), NOW);
    const rows = await guardRows();
    expect(rows.map((r) => [r.guard, r.decision])).toEqual([
      ["right_mailbox", "pass"], ["persona_name", "pass"], ["right_mailbox", "would_block"], ["persona_name", "would_block"]]);
    for (const r of rows) {
      expect(r).toMatchObject({ created_at: NOW.toISOString(), mode: "shadow", workspace: "salescanyon", agent: "saleout", lane: "saleout", deal_id: 4242, reply_to_uuid: "em-new" });
      expect(typeof r.reason).toBe("string");
      expect(r.sent_reply_id).toBeNull();
    }
    expect(rows[2]).toMatchObject({ eaccount: IGOR, expected: EMILY, observed: IGOR });
    expect(rows[3]).toMatchObject({ eaccount: IGOR, expected: "igor", observed: "benjamin" });
    const all = JSON.stringify([...rows, ...(await feed())]);
    for (const piece of [MARKER, "Tuesday works", "Hi Jane"]) expect(all).not.toContain(piece);
  });

  it("GUARD-U-014: each block writes ONE guard_would_block feed event; pass/unknown/no_signoff write none; detail <= 300", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    await evaluateMailboxGuards(env, draft({ eaccount: IGOR, workspace: "westpeak", body_text: signed("Igor") }), NOW);
    expect((await feed()).map((e) => e.detail)).toEqual([`Wrong mailbox: ${IGOR} ≠ ${MARK}`]);
    await evaluateMailboxGuards(env, draft({ eaccount: MARK, body_text: signed("Benjamin") }), NOW);
    await evaluateMailboxGuards(env, draft({ eaccount: MARK, body_text: signed("Mark") }), NOW);
    await evaluateMailboxGuards(env, draft({ eaccount: MARK, body_text: "No sign-off here." }), NOW);
    world();
    await evaluateMailboxGuards(env, draft({ eaccount: MARK, lead_email: "nobody@x.com", reply_to_uuid: "em-none", body_text: signed("Mark") }), NOW);
    const ev = await feed();
    expect(ev).toHaveLength(2);
    for (const e of ev) expect(e).toMatchObject({ kind: "guard_would_block", severity: "info", shadow: 1, at: NOW.toISOString() });
    expect(ev[0]).toMatchObject({ workspace: "westpeak", lane: "westi", email: IGOR, domain: "westpeak.example" });
    expect(ev[1].detail).toBe(`Persona name: signed Benjamin · ${MARK} is Mark`);
    const long = `${"x".repeat(390)}@d.com`;
    await evaluateMailboxGuards(env, draft({ eaccount: long, body_text: signed("Mark") }), NOW);
    const last = (await feed()).at(-1)!;
    expect(String(last.detail).length).toBeLessThanOrEqual(300);
    expect(String((await guardRows()).at(-1)!.eaccount).length).toBeLessThanOrEqual(200);
  });

  it("G1 / GUARD-INT-007 (unit half): active + both blocking -> wrong_mailbox once, both rows blocked, events shadow=0", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    const r = await evaluateMailboxGuards({ ...env, MH_GUARD_MODE: "active" }, draft({ eaccount: EMILY, body_text: signed("Benjamin") }), NOW);
    expect([r.action, r.expected_eaccount]).toEqual(["wrong_mailbox", MARK]);
    expect(r.instruction).toContain(`eaccount=${MARK}`);
    expect(r.event_ids).toHaveLength(2);
    expect((await guardRows()).map((x) => [x.id, x.mode, x.decision])).toEqual([[r.event_ids[0], "active", "blocked"], [r.event_ids[1], "active", "blocked"]]);
    expect((await feed()).map((e) => e.shadow)).toEqual([0, 0]);
  });

  it("G3 (D1): MH_GUARD_MODE \"Active\" / \" active \" behave exactly like shadow", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    for (const m of ["Active", " active ", "ACTIVE"]) {
      const r = await evaluateMailboxGuards({ ...env, MH_GUARD_MODE: m }, draft({ eaccount: EMILY, body_text: signed("Benjamin") }), NOW);
      expect([r.mode, r.action, r.right_mailbox.decision], m).toEqual(["shadow", null, "would_block"]);
    }
  });
});

/** env whose DB.prepare throws for SQL containing `needle`. */
function failingDb(needle: string): Env {
  const db = env.DB;
  const proxy = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => { if (sql.includes(needle)) throw new Error(`boom ${needle}`); return t.prepare(sql); };
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { ...env, DB: proxy } as Env;
}

describe("never throws", () => {
  it("GUARD-U-015: deadline / mailbox / settings read or guard-row write throwing -> resolves, unknown, logged", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    const bad = draft({ eaccount: EMILY, body_text: signed("Benjamin") });
    const dl = await evaluateMailboxGuards({ ...failingDb("FROM sdr_reply_deadlines"), MH_GUARD_MODE: "active" }, bad, NOW);
    expect(dl.right_mailbox).toMatchObject({ decision: "unknown", reason: "lookup_error" });
    expect(emailGets()).toEqual([]); // a D1 failure does not add an Instantly call
    const mb = await evaluateMailboxGuards({ ...failingDb("FROM sdr_mh_mailboxes"), MH_GUARD_MODE: "active" }, bad, NOW);
    expect(mb.persona_name).toMatchObject({ decision: "unknown", reason: "lookup_error" });
    const st = await evaluateMailboxGuards({ ...failingDb("FROM sdr_settings"), MH_GUARD_MODE: "active" }, bad, NOW);
    expect(st.persona_name.decision).toBe("unknown");
    expect(st.action).toBe("wrong_mailbox");
    const wr = await evaluateMailboxGuards(failingDb("INSERT INTO sdr_mh_guard_events"), bad, NOW);
    expect(wr.event_ids).toEqual([]);
    expect(wr.right_mailbox.decision).toBe("would_block");
    for (const tag of ["deadline_lookup", "mailbox_lookup", "aliases_lookup", "guard_events_write"]) {
      expect(warns.some((w) => w.startsWith("sdr_mh_guard ") && w.includes(tag)), tag).toBe(true);
    }
  });

  it("GUARD-U-015 / GUARD-INT-010 (unit half): dropped guard and feed tables -> resolves with the verdict", async () => {
    await deadline("em-new", MARK, "2026-11-01T11:00:00.000Z");
    await env.DB.prepare("DROP TABLE sdr_mh_guard_events").run();
    await env.DB.prepare("DROP TABLE sdr_mh_events").run();
    const r = await evaluateMailboxGuards(env, draft({ eaccount: EMILY, body_text: signed("Benjamin") }), NOW);
    expect([r.right_mailbox.decision, r.persona_name.decision, r.event_ids]).toEqual(["would_block", "would_block", []]);
    expect(warns.some((w) => w.includes("feed_event_write"))).toBe(true);
  });

  it("GUARD-U-015: a DB whose every call throws, and garbage input, still resolve", async () => {
    const dead = { ...env, DB: { prepare: () => { throw new Error("D1 gone"); }, batch: () => { throw new Error("D1 gone"); } } } as unknown as Env;
    const r = await evaluateMailboxGuards(dead, draft(), NOW);
    expect(r.right_mailbox.decision).toBe("unknown");
    const g = await evaluateMailboxGuards(env, { workspace: "", agent: null, deal_id: null, reply_to_uuid: "", eaccount: "", body_text: "" } as GuardInput, NOW);
    expect([g.right_mailbox.decision, g.persona_name.decision]).toEqual(["unknown", "no_signoff"]);
    const n = await evaluateMailboxGuards(env, { body_text: null, eaccount: null } as unknown as GuardInput, NOW);
    expect(n.action).toBeNull();
  });
});
