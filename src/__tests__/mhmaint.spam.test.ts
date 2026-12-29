// TASK-004-011 -- spam-report resolution in the sweep tick (src/mhmaint.ts):
//   SWEEP-SL-003  resolve GETs count toward the 25 calls per tick (spendCall,
//                 L3) and the daily budget, <= 10 per tick
//   ALERT-SPAM-INT-003 / MH-SPAM-U-003 (sweep half)  a report without a
//                 mailbox alerts ONCE, before and after the tick resolves it
//                 (K4, N3); the feed event is filled in
//   404 / no eaccount / no key / deadline:<id> => unattributed, no retry loop;
//   transient errors retry, unattributed after MH_SPAM_RESOLVE_ATTEMPTS;
//   a refused spend gives the attempt back.
// Every stub is checked with nonGetCalls() / nonGetDoh() in afterEach (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall, type IxStubOpts } from "./helpers/instantlystub";
import { SLOW, at, dayCalls, fleet, mhEnv, setDayCalls, stubFleet } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let calls: IxCall[];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const MB = "bettina@growthsalescanyonai.example";
type Row = Record<string, unknown>;
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const emailGets = (c: IxCall[]) => c.filter((x) => x.path.startsWith("/api/v2/emails/"));
const report = async (emailId: string) => (await q("SELECT * FROM sdr_mh_spam_reports WHERE email_id = ?", emailId))[0];

/** A report as the reply-sla hop writes it without an eaccount, plus its
 *  feed event (at = created_at, email NULL). */
async function seedReport(ws: string, emailId: string, createdAt = at(-5).toISOString()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, phrase, received_at, resolve_attempts, created_at)
      VALUES (?1, ?2, ?3, 'went to spam', ?4, 0, ?4)`).bind(ws, `lead-${emailId}@example.com`, emailId, createdAt),
    env.DB.prepare(`INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, detail, shadow)
      VALUES (?1, 'spam_report', 'damage', ?2, 'x', 'Lead reports spam folder · mailbox not yet known', 0)`).bind(createdAt, ws),
  ]);
}

/** Instantly world: accounts per workspace + emails by id. */
function world(accounts: Record<string, Record<string, unknown>[]>, opts: Partial<IxStubOpts> = {}): void {
  vi.unstubAllGlobals();
  calls = stubFleet(accounts, opts);
}
const emailRow = (id: string, eaccount: string | null) => ({ id, eaccount, ue_type: 2, lead: "x@example.com" });

describe("SWEEP-SL-003: spam resolve GETs share the tick's 25 calls and the daily budget (L3)", () => {
  it("SWEEP-SL-003: reads first, resolve GETs <= 10 per tick, never more than 25 calls in a tick, all counted in sdr_mh_calls", async () => {
    const ids = Array.from({ length: 15 }, (_, i) => `em-${i}`);
    for (const id of ids) await seedReport("westpeak", id);
    world(fleet({ westpeak: 1000, salescanyon: 1000, pelicaniq: 300 }),
      { emails: { westpeak: Object.fromEntries(ids.map((id) => [id, emailRow(id, MB)])) } });
    const perTick: { all: number; spam: number }[] = [];
    for (let m = 0; m < 12; m++) {
      const before = calls.length, spamBefore = emailGets(calls).length;
      const r = await runMailboxHealthSweep(env, at(m));
      const all = calls.length - before;
      perTick.push({ all, spam: emailGets(calls).length - spamBefore });
      expect(r.calls).toBe(all);
    }
    for (const t of perTick) {
      expect(t.all).toBeLessThanOrEqual(25);
      expect(t.spam).toBeLessThanOrEqual(10);
    }
    // The first read tick spends all 25 on reads: nothing left to resolve.
    expect(perTick[0]).toEqual({ all: 25, spam: 0 });
    expect(perTick.reduce((n, t) => n + t.spam, 0)).toBe(15);
    expect(emailGets(calls).every((c) => c.ws === "westpeak")).toBe(true);
    // Daily budget: reads AND resolve GETs of westpeak, one claim each.
    const wp = calls.filter((c) => c.ws === "westpeak").length;
    expect(await dayCalls(env, "westpeak")).toBe(wp);
    const left = await q("SELECT COUNT(*) AS n FROM sdr_mh_spam_reports WHERE attribution IS NULL");
    expect(left[0].n).toBe(0);
  }, SLOW);

  it("SWEEP-SL-003: an idle tick resolves at most 10; the rest wait for the next tick", async () => {
    const ids = Array.from({ length: 13 }, (_, i) => `id-${i}`);
    for (const id of ids) await seedReport("salescanyon", id);
    world({}, { emails: { salescanyon: Object.fromEntries(ids.map((id) => [id, emailRow(id, MB)])) } });
    await runMailboxHealthSweep(env, at(0));
    const first = emailGets(calls).length;
    expect(first).toBe(10);
    await runMailboxHealthSweep(env, at(1));
    expect(emailGets(calls).length).toBe(13);
    await runMailboxHealthSweep(env, at(2));
    expect(emailGets(calls).length).toBe(13);
  }, SLOW);

  it("SWEEP-SL-003: daily budget spent -> no GET, the attempt is given back", async () => {
    await seedReport("salescanyon", "em-b");
    world({}, { emails: { salescanyon: { "em-b": emailRow("em-b", MB) } } });
    await setDayCalls(env, "salescanyon", 3000);
    await runMailboxHealthSweep(env, at(0));
    expect(emailGets(calls)).toHaveLength(0);
    expect(await report("em-b")).toMatchObject({ eaccount: null, attribution: null, resolve_attempts: 0 });
    expect(await dayCalls(env, "salescanyon")).toBe(3000);
  }, SLOW);
});

const postSla = (body: unknown) => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-sla", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
  body: JSON.stringify(body),
}));
const SPAM_NO_MB = {
  workspace: "salescanyon", lead_email: "Lead@Example.com", email_id: "em-1",
  received_at: "2026-11-01T10:00:00.000Z", subject: "Re: quick question",
  body_text: "Your email went to spam btw. Can you send me the details and a demo link?",
};
const alerts = () => q("SELECT dedupe_key, kind, payload_json FROM sdr_mh_alerts ORDER BY id");
const spamEvents = () => q("SELECT email, domain, detail, workspace FROM sdr_mh_events WHERE kind = 'spam_report'");

describe("ALERT-SPAM-INT-003: a report without a mailbox alerts once, before and after the tick resolves it", () => {
  it("ALERT-SPAM-INT-003 / MH-SPAM-U-003: hop queues one alert; the tick fills eaccount + feed event and queues NO second alert (K4, N3)", async () => {
    world({}, { emails: { salescanyon: { "em-1": emailRow("em-1", "Bettina@GrowthSalesCanyonAI.example") } } });
    expect((await postSla(SPAM_NO_MB)).status).toBe(200);
    const before = await alerts();
    expect(before.map((a) => a.dedupe_key)).toEqual(["spam:lead@example.com:em-1"]);
    expect(await report("em-1")).toMatchObject({ eaccount: null, attribution: null });
    for (let m = 0; m < 3; m++) await runMailboxHealthSweep(env, at(m));
    expect(emailGets(calls)).toHaveLength(1);
    expect(await report("em-1")).toMatchObject({
      eaccount: MB, domain: "growthsalescanyonai.example", attribution: "mailbox", resolve_attempts: 1,
    });
    expect(await spamEvents()).toEqual([{
      email: MB, domain: "growthsalescanyonai.example", workspace: "salescanyon", detail: `Lead reports spam folder · ${MB}`,
    }]);
    expect(await alerts()).toEqual(before);
  }, SLOW);

  it("ALERT-SPAM-INT-003: Instantly 404 -> unattributed at once, no retry, still exactly one alert", async () => {
    world({}, { emails: { salescanyon: {} } });
    await postSla(SPAM_NO_MB);
    for (let m = 0; m < 4; m++) await runMailboxHealthSweep(env, at(m));
    expect(emailGets(calls)).toHaveLength(1);
    expect(await report("em-1")).toMatchObject({ eaccount: null, attribution: "unattributed", resolve_attempts: 1 });
    expect((await spamEvents())[0]).toMatchObject({ email: null, domain: null });
    expect(await alerts()).toHaveLength(1);
  }, SLOW);
});

describe("spam resolve outcomes (spec 7: <= 3 attempts; N2)", () => {
  it("a 503 retries on later ticks and turns unattributed after 3 attempts", async () => {
    await seedReport("salescanyon", "em-t");
    world({}, { faults: (c) => (c.path.startsWith("/api/v2/emails/") ? new Response("{}", { status: 503 }) : undefined) });
    const seen: unknown[] = [];
    for (let m = 0; m < 5; m++) {
      await runMailboxHealthSweep(env, at(m));
      const r = await report("em-t");
      seen.push([r.resolve_attempts, r.attribution]);
    }
    expect(seen).toEqual([[1, null], [2, null], [3, "unattributed"], [3, "unattributed"], [3, "unattributed"]]);
    expect(emailGets(calls)).toHaveLength(3);
  }, SLOW);

  it("no eaccount in the answer, no key (bryt), or a deadline:<id> -> unattributed; only the first makes a call", async () => {
    await seedReport("salescanyon", "em-n");
    await seedReport("bryt", "em-x");
    await seedReport("salescanyon", "deadline:7");
    world({}, { emails: { salescanyon: { "em-n": emailRow("em-n", null) } } });
    await runMailboxHealthSweep(env, at(0));
    expect(emailGets(calls).map((c) => c.path)).toEqual(["/api/v2/emails/em-n"]);
    for (const id of ["em-n", "em-x", "deadline:7"]) {
      expect(await report(id)).toMatchObject({ eaccount: null, attribution: "unattributed" });
    }
    expect(await alerts()).toHaveLength(0);
  }, SLOW);

  it("a salescanyon_ws2 report (not an MH workspace, 2026-11-02) -> unattributed with no call and no MH budget, even keyed", async () => {
    env = mhEnv(h, ["westpeak", "salescanyon", "pelicaniq", "salescanyon_ws2"]);
    await seedReport("salescanyon_ws2", "em-w2");
    world({}, { emails: { salescanyon_ws2: { "em-w2": emailRow("em-w2", MB) } } });
    await runMailboxHealthSweep(env, at(0));
    expect(emailGets(calls)).toEqual([]);
    expect(await report("em-w2")).toMatchObject({ eaccount: null, attribution: "unattributed" });
    expect(await dayCalls(env, "salescanyon_ws2")).toBeNull();
  }, SLOW);
});
