// AI reply drafts, draft callback: POST /api/ingest/ai-draft
// through the real router. Pinned:
//   - the route has its OWN bearer; neither token opens the other's routes
//   - an unset or blank secret refuses everything (fails closed)
//   - the guard runs on a draft WITHOUT deal_id: it reads, and writes nothing
//   - a draft is stored, never sent
// replyguard.ts is the REAL module; only evaluateDraft is wrapped, so a case
// can read its arguments or make it throw / hang. Every outbound request of
// every case lands in `allCalls` (never reset); AID-U-065 reads them all and
// makes two callbacks of its own, so it also holds under a `-t` filter. No network.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { stubGuardUpstreams, type GuardStub } from "./helpers/guardstub";
import { draftTokenFor, tokenHashFor } from "../aidraft";
import { AIDRAFT_GUARD_CAP_MS } from "../types";

const hook = vi.hoisted(() => ({
  impl: null as null | ((...a: unknown[]) => Promise<unknown>),
  args: [] as Record<string, unknown>[],
}));
vi.mock("../replyguard", async (importOriginal) => {
  const real = await importOriginal<typeof import("../replyguard")>();
  return {
    ...real,
    evaluateDraft: (env: never, b: Record<string, unknown>, inbound: string, outbound: string) => {
      hook.args.push({ ...b });
      return hook.impl ? hook.impl(env, b, inbound, outbound) : real.evaluateDraft(env, b, inbound, outbound);
    },
  };
});

const INGEST = "aidraft-test-ingest-token";
const IX_BASE = "https://instantly.invalid";
const URL_BASE = "https://outbound-deck.test";
const PATH = "/api/ingest/ai-draft";
const MIN = 60_000;
const iso = (msFromNow: number): string => new Date(Date.now() + msFromNow).toISOString();
type Row = Record<string, unknown>;
interface Call { method: string; host: string; path: string }

const GOOD = "Hi Maya,\n\nThanks for the quick reply. Happy to walk you through how it works, which day suits you this week?\n\nBest,\nSam";
// Risk R2: the first candidate (off-hours confirmation, "Tomorrow at 7:00 AM
// works, you are all set") is ALLOWED by the guard when there is no deal.
// The invite promise is the first one that refuses (action no_invite_promise).
const REFUSED = "Hi Maya,\n\nThanks for the reply. I will send you a calendar invite shortly.\n\nBest,\nSam";

const allCalls: Call[] = [];
const open: Harness[] = [];
let guardStub: GuardStub;

afterEach(async () => {
  hook.impl = null;
  hook.args = [];
  vi.unstubAllGlobals();
  for (const h of open.splice(0)) await h.dispose();
});

const guardStubs: GuardStub[] = [];

/** Every credential a send, a booking or a deal write would need IS present,
 *  so "nothing was written" is a property of the code, not of a missing key. */
async function setup(): Promise<Harness> {
  const h = await createHarness(true, true);
  open.push(h);
  Object.assign(h.env, {
    AIDRAFT_INGEST_TOKEN: INGEST, INSTANTLY_API_BASE: IX_BASE, INSTANTLY_KEY_WESTPEAK: "ix_test_key",
    CALENDLY_PAT: "cal_test_pat", CALENDLY_PAT_SALESCANYON_AI: "cal_test_pat_sc",
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    allCalls.push({ method, host: url.hostname, path: url.pathname });
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  guardStub = stubGuardUpstreams({ open: [iso(26 * 60 * MIN)] });
  guardStubs.push(guardStub);
  return h;
}

const KB_SENT = JSON.stringify([{ id: 3, title: "Tone", category: "tone" }, { id: 4, title: "Pricing", category: "pricing" }]);

/** One reply row and its draft attempt (status `drafting`), with the real
 *  per-draft token. `draft` / `reply` override columns. */
async function seed(h: Harness, lead: string, draft: Row = {}, reply: Row = {}): Promise<{ id: number; token: string; deadlineId: number }> {
  const at = iso(-5 * MIN);
  const r: Row = {
    workspace: "westpeak", lead_email: lead, email_id: "em-1", received_at: at, deadline_at: iso(20 * MIN),
    state: "open", preview: "Sounds good, what does it cost?", response_type: "interested", created_at: at, ...reply,
  };
  const rk = Object.keys(r);
  const res = await h.env.DB.prepare(
    `INSERT INTO sdr_reply_deadlines (${rk.join(", ")}) VALUES (${rk.map(() => "?").join(", ")})`,
  ).bind(...rk.map((k) => r[k])).run();
  const deadlineId = Number(res.meta.last_row_id);
  const token = await draftTokenFor(h.env, deadlineId, at);
  const d: Row = {
    deadline_id: deadlineId, attempt: 1, trigger: "auto", status: "drafting", workspace: r.workspace,
    lead_email: lead, qualified_type: "interested", token_hash: await tokenHashFor(token), kb_sent: KB_SENT,
    card_id: "card-1", card_created_at: at, next_attempt_at: at, created_at: at, updated_at: at, ...draft,
  };
  const dk = Object.keys(d);
  const out = await h.env.DB.prepare(
    `INSERT INTO sdr_ai_drafts (${dk.map((k) => `"${k}"`).join(", ")}) VALUES (${dk.map(() => "?").join(", ")})`,
  ).bind(...dk.map((k) => d[k])).run();
  return { id: Number(out.meta.last_row_id), token, deadlineId };
}

const draftRow = async (h: Harness, id: number): Promise<Row> =>
  (await h.env.DB.prepare("SELECT * FROM sdr_ai_drafts WHERE id = ?").bind(id).first<Row>()) ?? {};

function send(h: Harness, path: string, body: unknown, bearer: string | null = INGEST, method = "POST"): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
  return h.fetch(new Request(URL_BASE + path, {
    method, headers, ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }));
}
const post = (h: Harness, body: unknown, bearer: string | null = INGEST) => send(h, PATH, body, bearer);
const drafted = (s: { id: number; token: string }, extra: Row = {}): Row =>
  ({ draft_id: s.id, draft_token: s.token, status: "drafted", subject: "Re: hello", body_text: GOOD, kb_used: [3], ...extra });
const data = async (res: Response): Promise<Row> => (await res.json()) as Row;

/** Row count of every table: the widest "nothing else was written" check. */
async function tableCounts(h: Harness): Promise<Record<string, number>> {
  const t = await h.env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  const out: Record<string, number> = {};
  for (const { name } of t.results ?? []) {
    out[name] = (await h.env.DB.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).first<{ n: number }>())?.n ?? 0;
  }
  return out;
}

describe("AI reply drafts: draft callback POST /api/ingest/ai-draft", () => {
  it("AID-U-050 route sits above the session gate: no cookie and a valid bearer is not 401", async () => {
    const h = await setup();
    const s = await seed(h, "gate@example.com");
    const res = await post(h, drafted(s));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("AID-U-051 auth: unset or blank secret, missing, wrong, near-miss and foreign bearers are all 403, decided before the body is read", async () => {
    const h = await setup();
    const s = await seed(h, "auth@example.com");
    const refused = async (bearer: string | null, body: unknown = drafted(s)) => {
      const res = await post(h, body, bearer);
      expect(res.status, `bearer ${String(bearer).slice(0, 12)}`).toBe(403);
      expect(await data(res)).toEqual({ ok: false, error: "unauthorized" });
    };
    for (const bearer of [null, "wrong", "", INGEST.slice(0, -1), `${INGEST}x`, INGEST.toUpperCase(), TOKEN, s.token, "test-pipedrive-token"]) {
      await refused(bearer);
    }
    // No other token may post a draft, even one that opens every other ingest route.
    expect(TOKEN).toBe(h.env.OUTBOUND_DECK_INGEST_TOKEN);
    await refused("wrong", "{not json");
    for (const blank of [undefined, "", "   "]) {
      if (blank === undefined) delete h.env.AIDRAFT_INGEST_TOKEN;
      else h.env.AIDRAFT_INGEST_TOKEN = blank;
      for (const bearer of [INGEST, "undefined", "", blank ?? "", TOKEN, null]) await refused(bearer);
    }
    expect((await draftRow(h, s.id)).status).toBe("drafting");
    expect((await draftRow(h, s.id)).draft_text).toBeNull();
    const counted = (await h.rejections()).filter((r) => r.route === "ai-draft" && r.code === "unauthorized");
    expect(Number(counted[0]?.hits)).toBeGreaterThan(20);
    expect(hook.args).toHaveLength(0);
  });

  it("AID-U-052 token isolation: AIDRAFT_INGEST_TOKEN is refused on send-reply, reply-guard, reply-sla, sdr-event and every other ingest route", async () => {
    const h = await setup();
    const before = await tableCounts(h);
    const sendBody = { workspace: "westpeak", lead_email: "iso@example.com", deal_id: 1, reply_to_uuid: "em-1", inbound: "ok", outbound: GOOD, body_text: GOOD };
    for (const route of ["send-reply", "reply-guard", "reply-sla", "sdr-event"]) {
      const res = await send(h, `/api/ingest/${route}`, sendBody);
      expect(res.status, route).toBe(403);
    }
    for (const route of ["activity-guard", "book-demo", "leadgen", "leadgen/settings", "mh-dbl", "lead-gate", "lead-sources", "daily-report", "call-stats", "sdr-call-stats", "calendly-subscription", "customizer/x"]) {
      for (const method of ["POST", "GET"]) {
        const res = await send(h, `/api/ingest/${route}`, sendBody, INGEST, method);
        expect(res.status >= 400, `${method} ${route} answered ${res.status}`).toBe(true);
      }
    }
    const after = await tableCounts(h);
    const changedTables = Object.keys(after).filter((t) => after[t] !== before[t]);
    expect(changedTables.filter((t) => t !== "sdr_ingest_rejections")).toEqual([]);
    expect(after.sdr_sent_replies).toBe(0);
    expect(hook.args).toHaveLength(0);
    expect(guardStub.calls).toEqual([]);
  });

  it("AID-U-053 method: GET is 405 and a rejection is counted for route ai-draft", async () => {
    const h = await setup();
    const res = await send(h, PATH, null, INGEST, "GET");
    expect(res.status).toBe(405);
    expect(await data(res)).toEqual({ ok: false, error: "method_not_allowed" });
    const rows = await h.rejections();
    expect(rows.some((r) => r.route === "ai-draft" && r.code === "method_not_allowed" && Number(r.hits) === 1)).toBe(true);
  });

  it("AID-U-054 allowed draft: ready, with text, subject, kb_used, guard_state allowed and drafted_at stored", async () => {
    const h = await setup();
    const s = await seed(h, "allowed@example.com");
    const res = await post(h, drafted(s, { subject: "S".repeat(600), notes: "Did not quote a price." }));
    expect(res.status).toBe(200);
    expect(await data(res)).toEqual({ ok: true, draft_id: s.id, status: "ready", guard: { allow: true, action: "none", instruction: null } });
    const d = await draftRow(h, s.id);
    expect(d).toMatchObject({
      status: "ready", draft_text: GOOD, draft_subject: "S".repeat(500), kb_used: "[3]", guard_state: "allowed",
      guard_action: null, guard_instruction: null, agent_notes: "Did not quote a price.", error: null,
    });
    expect(String(d.drafted_at)).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(d.used_at).toBeNull();
  });

  it("AID-U-055 refused draft (R2 fixture: invite promise, no deal): refused, with guard_action, guard_instruction and the text stored", async () => {
    const h = await setup();
    const s = await seed(h, "refused@example.com");
    const res = await post(h, drafted(s, { body_text: REFUSED }));
    expect(res.status).toBe(200);
    const out = await data(res);
    expect(out).toMatchObject({ ok: true, draft_id: s.id, status: "refused", guard: { allow: false, action: "no_invite_promise" } });
    const d = await draftRow(h, s.id);
    expect(d).toMatchObject({ status: "refused", draft_text: REFUSED, guard_state: "refused", guard_action: "no_invite_promise" });
    expect(String(d.guard_instruction)).toContain("Do not promise an invite");
    expect((out.guard as Row).instruction).toBe(d.guard_instruction);
  });

  it("AID-U-056 unknown draft or wrong token: 202 ignored unknown_draft, counted, no row changed", async () => {
    const h = await setup();
    const s = await seed(h, "unknown@example.com");
    const other = await seed(h, "other@example.com");
    const before = await draftRow(h, s.id);
    for (const body of [drafted({ id: 999_999, token: s.token }), drafted({ id: s.id, token: "not-the-token" }), drafted({ id: s.id, token: other.token })]) {
      const res = await post(h, body);
      expect(res.status).toBe(202);
      expect(await data(res)).toEqual({ ok: true, ignored: "unknown_draft" });
    }
    expect(await draftRow(h, s.id)).toEqual(before);
    const counted = (await h.rejections()).find((r) => r.route === "ai-draft" && r.code === "unknown_draft");
    expect(Number(counted?.hits)).toBe(3);
    // Shape errors are 400 and change nothing either.
    for (const body of [{ draft_token: s.token, status: "drafted" }, { draft_id: s.id, status: "drafted" }, drafted(s, { status: "ready" }), drafted(s, { draft_id: -1 }), []]) {
      const res = await post(h, body);
      expect(res.status).toBe(400);
      expect(await data(res)).toEqual({ ok: false, error: "bad_input" });
    }
    const bad = await post(h, "{not json");
    expect(bad.status).toBe(400);
    expect(await data(bad)).toEqual({ ok: false, error: "invalid_json" });
    expect(await draftRow(h, s.id)).toEqual(before);
  });

  it("AID-U-057 duplicate callback: the second POST is 200 duplicate, draft_text and updated_at unchanged", async () => {
    const h = await setup();
    const s = await seed(h, "dup@example.com");
    expect((await post(h, drafted(s))).status).toBe(200);
    const first = await draftRow(h, s.id);
    for (const body of [drafted(s), drafted(s, { body_text: REFUSED }), drafted(s, { status: "failed", error: "kb_insufficient" })]) {
      const res = await post(h, body);
      expect(res.status).toBe(200);
      expect(await data(res)).toEqual({ ok: true, duplicate: true, status: "ready" });
    }
    expect(await draftRow(h, s.id)).toEqual(first);
    expect(hook.args).toHaveLength(1);
  });

  it("AID-U-058 superseded attempt: a callback for attempt 1 after attempt 2 exists is ignored, attempt 1 unchanged", async () => {
    const h = await setup();
    const s = await seed(h, "super@example.com");
    await h.env.DB.prepare(
      `INSERT INTO sdr_ai_drafts (deadline_id, attempt, "trigger", status, workspace, lead_email, token_hash, created_at, updated_at)
       VALUES (?1, 2, 'redraft', 'queued', 'westpeak', 'super@example.com', ?2, ?3, ?3)`,
    ).bind(s.deadlineId, "1".repeat(64), iso(0)).run();
    const before = await draftRow(h, s.id);
    const res = await post(h, drafted(s));
    expect(res.status).toBe(200);
    expect(await data(res)).toEqual({ ok: true, ignored: "superseded" });
    expect(await draftRow(h, s.id)).toEqual(before);
    expect(hook.args).toHaveLength(0);
  });

  it("AID-U-059 invalid text: empty, 5 chars and 20,001 chars each end as failed / draft_invalid", async () => {
    const h = await setup();
    for (const [i, text] of ["", "   \n  ", "Hello", "x".repeat(20_001), 42].entries()) {
      const s = await seed(h, `invalid${i}@example.com`);
      const res = await post(h, drafted(s, { body_text: text }));
      expect(res.status).toBe(200);
      expect(await data(res)).toEqual({ ok: true, draft_id: s.id, status: "failed" });
      expect(await draftRow(h, s.id)).toMatchObject({ status: "failed", error: "draft_invalid", draft_text: null, guard_state: null, drafted_at: null });
    }
    expect(hook.args).toHaveLength(0);
    const edge = await seed(h, "edge@example.com");
    expect(await data(await post(h, drafted(edge, { body_text: `Thanks Maya, ${"x".repeat(19_987)}` })))).toMatchObject({ status: "ready" });
  });

  it("AID-U-060 agent failure: status failed stores the agent's error code, notes cut to 500 chars", async () => {
    const h = await setup();
    const s = await seed(h, "agentfail@example.com");
    const res = await post(h, { draft_id: s.id, draft_token: s.token, status: "failed", error: "kb_insufficient", notes: "n".repeat(700) });
    expect(res.status).toBe(200);
    expect(await data(res)).toEqual({ ok: true, draft_id: s.id, status: "failed" });
    const d = await draftRow(h, s.id);
    expect(d).toMatchObject({ status: "failed", error: "kb_insufficient", draft_text: null, agent_notes: "n".repeat(500) });
    const long = await seed(h, "longcode@example.com");
    await post(h, { draft_id: long.id, draft_token: long.token, status: "failed", error: "e".repeat(200) });
    expect((await draftRow(h, long.id)).error).toBe("e".repeat(80));
    // The agent cannot write this side's own `timed_out` (it would reopen the row).
    const t = await seed(h, "selftimeout@example.com");
    await post(h, { draft_id: t.id, draft_token: t.token, status: "failed", error: "timed_out" });
    expect((await draftRow(h, t.id)).error).toBe("agent_timed_out");
    expect(await data(await post(h, drafted(t)))).toEqual({ ok: true, duplicate: true, status: "failed" });
    expect(hook.args).toHaveLength(0);
  });

  it("AID-U-061 kb_used filtering: ids not in kb_sent are dropped, non-numeric values ignored", async () => {
    const h = await setup();
    const s = await seed(h, "kb@example.com");
    await post(h, drafted(s, { kb_used: [3, 99, "x", "4", null, 3, 4.5, { id: 4 }, -3] }));
    expect((await draftRow(h, s.id)).kb_used).toBe("[3,4]");
    const none = await seed(h, "kbnone@example.com", { kb_sent: null });
    await post(h, drafted(none, { kb_used: "3" }));
    expect((await draftRow(h, none.id)).kb_used).toBe("[]");
  });

  it("AID-U-062 late callback: a failed / timed_out row that is still the newest attempt becomes ready", async () => {
    const h = await setup();
    const s = await seed(h, "late@example.com", { status: "failed", error: "timed_out" });
    const res = await post(h, drafted(s));
    expect(await data(res)).toMatchObject({ ok: true, status: "ready" });
    expect(await draftRow(h, s.id)).toMatchObject({ status: "ready", error: null, draft_text: GOOD, guard_state: "allowed" });
    // Any other failure, and a row not yet (or no longer) waiting, stays as it is.
    for (const [i, state] of [{ status: "failed", error: "jethatch_card_invalid" }, { status: "queued" }, { status: "cancelled", error: "switch_off" }].entries()) {
      const o = await seed(h, `closed${i}@example.com`, state);
      const before = await draftRow(h, o.id);
      expect(await data(await post(h, drafted(o)))).toEqual({ ok: true, duplicate: true, status: state.status });
      expect(await draftRow(h, o.id)).toEqual(before);
    }
  });

  it("AID-U-063 guard has no side effects for drafts (GAP-5): no deal_id is passed, zero non-GET requests to Pipedrive or Calendly, no row added to any other table", async () => {
    const h = await setup();
    const link = "Hi Maya,\n\nYou can grab a time here: https://calendly.com/demos-example/pick-a-time-for-a-demo\n\nBest,\nSam";
    const times = "Hi Maya,\n\nTuesday at 10:00 AM PT or Wednesday at 2:00 PM PT both work on our side. Which one suits you?\n\nBest,\nSam";
    const all = "Hi Maya,\n\nTuesday at 10:00 AM PT works, you are all set and I will send you a calendar invite. Or pick another time: https://calendly.com/demos-example/pick-a-time-for-a-demo\n\nBest,\nSam";
    // The inbound picks a time: on the send path, with a deal, this is what auto-books.
    const preview = "Tuesday at 10am PT works for me, please send me the invite. My number is 604 555 0100.";
    const seeded: { id: number; token: string; text: string }[] = [];
    for (const workspace of ["westpeak", "salescanyon", "pelicaniq"]) {
      for (const [i, text] of [link, times, REFUSED, all].entries()) {
        seeded.push({ ...(await seed(h, `fx${i}@${workspace}.example.com`, {}, { workspace, preview })), text });
      }
    }
    const before = await tableCounts(h);
    const callsBefore = allCalls.length;
    for (const s of seeded) {
      const res = await post(h, drafted(s, { body_text: s.text }));
      expect(res.status).toBe(200);
      const d = await draftRow(h, s.id);
      expect(["ready", "refused"]).toContain(d.status);
      expect(["allowed", "refused"]).toContain(d.guard_state);
    }
    expect(hook.args).toHaveLength(seeded.length);
    for (const a of hook.args) {
      expect(Object.keys(a).sort()).toEqual(["agent", "lead_email", "reply_to_uuid", "workspace"]);
      expect(a).toMatchObject({ agent: "ai-draft", reply_to_uuid: "em-1" });
    }
    expect(guardStub.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(guardStub.calls.filter((c) => c.host.endsWith("pipedrive.com"))).toEqual([]);
    expect(allCalls.slice(callsBefore).filter((c) => c.method !== "GET")).toEqual([]);
    const after = await tableCounts(h);
    const changedTables = Object.keys(after).filter((t) => after[t] !== before[t]);
    expect(changedTables.filter((t) => t !== "sdr_ai_drafts" && t !== "sdr_ingest_rejections")).toEqual([]);
    expect(after.sdr_calendly_bookings).toBe(before.sdr_calendly_bookings);
    expect(after.sdr_sent_replies).toBe(before.sdr_sent_replies);
    expect(after.sdr_ai_drafts).toBe(before.sdr_ai_drafts);
  });

  it("AID-U-064 guard failure is not fatal: evaluateDraft throwing, or slower than AIDRAFT_GUARD_CAP_MS, gives ready with guard_state unchecked and 200", async () => {
    const h = await setup();
    const unchecked = { ok: true, status: "ready", guard: { allow: true, action: "unchecked", instruction: null } };
    const impls: ((...a: unknown[]) => Promise<unknown>)[] = [
      async () => { throw new Error("guard exploded"); },
      () => { throw new Error("guard exploded synchronously"); },
      async () => ({ ok: false, error: "not a verdict" }),
    ];
    for (const [i, impl] of impls.entries()) {
      hook.impl = impl;
      const s = await seed(h, `throw${i}@example.com`);
      const res = await post(h, drafted(s));
      expect(res.status).toBe(200);
      expect(await data(res)).toMatchObject(unchecked);
      expect(await draftRow(h, s.id)).toMatchObject({ status: "ready", guard_state: "unchecked", draft_text: GOOD, guard_action: null });
    }
    hook.impl = () => new Promise(() => undefined);
    const slow = await seed(h, "slow@example.com");
    const started = Date.now();
    const res = await post(h, drafted(slow));
    expect(Date.now() - started).toBeGreaterThanOrEqual(AIDRAFT_GUARD_CAP_MS - 100);
    expect(res.status).toBe(200);
    expect(await data(res)).toMatchObject(unchecked);
    expect(await draftRow(h, slow.id)).toMatchObject({ status: "ready", guard_state: "unchecked", draft_text: GOOD });
  });

  it("AID-U-065 nothing is sent: zero requests to any Instantly endpoint and zero writes to any upstream, for its own allowed and refused draft and for every case that ran before it", async () => {
    // Its own two callbacks, so the property holds when this case runs alone
    // (`-t AID-U-065`); in the whole file the earlier cases are counted too.
    const h = await setup();
    const ok = await seed(h, "sent-ok@example.com");
    const bad = await seed(h, "sent-bad@example.com");
    expect((await post(h, drafted(ok))).status).toBe(200);
    expect((await post(h, drafted(bad, { body_text: REFUSED }))).status).toBe(200);
    expect(await draftRow(h, ok.id)).toMatchObject({ status: "ready", guard_state: "allowed" });
    expect(await draftRow(h, bad.id)).toMatchObject({ status: "refused" });
    // The guard ran for both, and this case's own stub is one of those read below.
    expect(hook.args).toHaveLength(2);
    expect(guardStubs).toContain(guardStub);
    const every = [...allCalls, ...guardStubs.flatMap((s) => s.calls)];
    expect(every.filter((c) => c.host.includes("instantly"))).toEqual([]);
    expect(every.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
