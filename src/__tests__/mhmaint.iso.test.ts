// TASK-004-011 -- step isolation in the sweep tick (R17, ALERT-ISO-INT-001):
// a throw in one maintenance step (dns, spam resolve, spike, flush) never
// stops the others, the read/scoring phase, or the other scheduled() jobs,
// and runMailboxHealthSweep still never throws. Faults are injected by
// wrapping the real module functions (vi.mock + switches); everything else
// is real. Every stub: nonGetCalls() empty (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall } from "./helpers/instantlystub";
import { KEYS, at, mhEnv, stubFleet } from "./helpers/mhsweepfx";
import { MH_HOOK, stubSlack, type SlackPost } from "./helpers/slackstub";

const faults = vi.hoisted(() => ({ dns: false, email: false, spike: false, flush: false }));
const boom = (what: string) => { throw new Error(`injected ${what} fault`); };
vi.mock("../mhdns", async (orig) => {
  const m = await orig<typeof import("../mhdns")>();
  return { ...m, checkDomainDns: (...a: Parameters<typeof m.checkDomainDns>) => (faults.dns ? boom("dns") : m.checkDomainDns(...a)) };
});
vi.mock("../instantly", async (orig) => {
  const m = await orig<typeof import("../instantly")>();
  return { ...m, getEmail: (...a: Parameters<typeof m.getEmail>) => (faults.email ? boom("email") : m.getEmail(...a)) };
});
vi.mock("../mhalerts", async (orig) => {
  const m = await orig<typeof import("../mhalerts")>();
  return {
    ...m,
    checkSendSpike: (...a: Parameters<typeof m.checkSendSpike>) => (faults.spike ? boom("spike") : m.checkSendSpike(...a)),
    flushAlerts: (...a: Parameters<typeof m.flushAlerts>) => (faults.flush ? boom("flush") : m.flushAlerts(...a)),
  };
});

let h: Harness;
let env: Env;
let ix: IxCall[];
let posts: SlackPost[];
let logs: string[];

const MB = "a@iso.test";
beforeEach(async () => {
  h = await createHarness();
  Object.assign(faults, { dns: false, email: false, spike: false, flush: false });
  logs = [];
  const rec = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  vi.spyOn(console, "warn").mockImplementation(rec);
  vi.spyOn(console, "log").mockImplementation(rec);
  ix = stubFleet({ westpeak: [rawAccount(MB)] }, {
    // Volume on the fixed clock's day, and yesterday for the real-clock tick.
    daily: { westpeak: [rawDaily(MB, "2026-11-01", 100, 0), rawDaily(MB, new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), 100, 0)] },
    emails: { westpeak: { "em-1": { id: "em-1", eaccount: MB } } },
  });
  posts = stubSlack();
});
afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const iso = (m: number) => at(m).toISOString();
async function seedWork(e: Env): Promise<void> {
  const db = e.DB;
  const stmts = [
    db.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, phrase, received_at, resolve_attempts, created_at)
      VALUES ('westpeak', 'l@example.com', 'em-1', 'went to spam', ?1, 0, ?1)`).bind(iso(-5)),
    db.prepare("INSERT INTO sdr_mh_history (scope, key, day, score, level) VALUES ('mailbox', 'old', '2026-09-01', 50, 'yellow')"),
  ];
  // Spike: salescanyon 10 attempts, 3 failed. Stall: inlume 3 open, no sends.
  for (let i = 0; i < 10; i++) {
    stmts.push(db.prepare(`INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, error, created_at)
      VALUES (1, 'lane', 'salescanyon', ?1, 'x@sc.test', 'sha', 'send', ?2, ?3, ?4)`).bind(`u${i}`, i < 7 ? 1 : 0, i < 7 ? null : "instantly_500: x", iso(-5)));
  }
  for (let i = 0; i < 3; i++) {
    stmts.push(db.prepare(`INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, created_at)
      VALUES ('inlume', ?1, ?2, ?3, ?3, 'open', ?3)`).bind(`l${i}@lead.com`, `e${i}`, iso(-600)));
  }
  await db.batch(stmts);
}
async function outcome(e: Env) {
  const one = async (sql: string) => (await e.DB.prepare(sql).first<Record<string, unknown>>()) ?? {};
  const kinds = ((await e.DB.prepare("SELECT kind FROM sdr_mh_alerts").all<{ kind: string }>()).results ?? []).map((r) => r.kind);
  return {
    sweep: (await one("SELECT status FROM sdr_mh_sweeps ORDER BY id DESC LIMIT 1")).status,
    dns: (await one("SELECT dns_checked_at FROM sdr_mh_domains WHERE domain = 'iso.test'")).dns_checked_at != null,
    spam: (await one("SELECT eaccount FROM sdr_mh_spam_reports WHERE email_id = 'em-1'")).eaccount === MB,
    spike: kinds.includes("send_spike"),
    stall: kinds.includes("send_stall"),
    posted: posts.length === 1,
    pruned: (await one("SELECT COUNT(*) AS n FROM sdr_mh_history WHERE key = 'old'")).n === 0,
  };
}
const ALL_OK = { sweep: "complete", dns: true, spam: true, spike: true, stall: true, posted: true, pruned: true };
const failedSteps = () => logs.filter((l) => l.includes("maint_failed")).map((l) => JSON.parse(l.slice(l.indexOf("{"))).step);

describe("step isolation (R17): one maintenance step failing never stops the others", () => {
  const cases: [string, Partial<typeof faults>, Partial<typeof ALL_OK>, string[]][] = [
    ["nothing fails", {}, {}, []],
    ["DNS throws", { dns: true }, { dns: false }, ["dns"]],
    ["spam resolve throws", { email: true }, { spam: false }, ["spam"]],
    ["spike check throws", { spike: true }, { spike: false }, ["spike"]],
    ["flush throws", { flush: true }, { posted: false }, ["flush"]],
    ["dns, spam, spike and flush all throw", { dns: true, email: true, spike: true, flush: true },
      { dns: false, spam: false, spike: false, posted: false }, ["dns", "spam", "spike", "flush"]],
  ];
  for (const [name, f, delta, steps] of cases) {
    it(`ALERT-ISO-INT-001: ${name} -> the sweep finishes and every other step still runs`, async () => {
      env = mhEnv(h, ["westpeak"], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
      await seedWork(env);
      Object.assign(faults, f);
      const r = await runMailboxHealthSweep(env, at(0));
      expect(r.outcome).toBe("finished");
      expect(await outcome(env)).toEqual({ ...ALL_OK, ...delta });
      expect(failedSteps()).toEqual(steps);
    }, 30_000);
  }

  it("ALERT-ISO-INT-001 (cron): DNS and flush throwing inside scheduled() leave scoring and the other cron jobs running", async () => {
    for (const [k, v] of Object.entries({ INSTANTLY_KEY_WESTPEAK: KEYS.westpeak, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK })) {
      (h.env as unknown as Record<string, string>)[k] = v;
    }
    Object.assign(faults, { dns: true, flush: true });
    await h.tick();
    const st = await h.env.DB.prepare("SELECT status FROM sdr_mh_sweeps").all<{ status: string }>();
    expect(st.results?.map((s) => s.status)).toEqual(["complete"]);
    expect((await h.env.DB.prepare("SELECT score FROM sdr_mh_mailboxes WHERE email = ?").bind(MB).first<{ score: number }>())?.score).toBeGreaterThan(0);
    expect(failedSteps()).toEqual(["dns", "flush"]);
    // The key guard is its own scheduled() job: it still read api-keys.
    expect(ix.filter((c) => c.path === "/api/v2/api-keys")).toHaveLength(1);
    expect(logs.some((l) => l.startsWith("mailbox health sweep failed:"))).toBe(false);
  }, 30_000);
});
