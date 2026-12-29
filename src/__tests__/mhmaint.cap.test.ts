// TASK-004-011 -- the WHOLE tick (read/scoring + dns + spam + spike/stall +
// flush + prune) stays <= MH_D1_STATEMENTS_PER_TICK (150), counted with
// helpers/d1count (SWEEP-SL-006 / MH-SW-U-010 extended), and mhmaint.ts is
// GET-only by source (SWEEP-RO-001 / MH-IN-U-003, mhmaint part).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSendSpike, checkSendStall, flushAlerts } from "../mhalerts";
import { ALERT_STMTS_MAX, SWEEP_STMTS_CAP } from "../mhmaint";
import { runMailboxHealthSweep } from "../mhsweep";
import { MH_D1_STATEMENTS_PER_TICK, type Env } from "../types";
import { countingD1 } from "./helpers/d1count";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, type IxCall } from "./helpers/instantlystub";
import { KEYED, at, mhEnv, stubFleet } from "./helpers/mhsweepfx";
import { MH_HOOK, stubSlack } from "./helpers/slackstub";

let h: Harness;
let ix: IxCall[] = [];

beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

// The send groups of INSTANTLY_WORKSPACES (salescanyon_ws2 folds into
// salescanyon). bryt is no send workspace and no MH workspace.
const GROUPS = ["westpeak", "salescanyon", "pelicaniq", "inlume"];
/** Worst case for the alert steps: every send group spikes (10 of 10
 *  failed) AND stalls (3 open, no send for 6 h). */
async function worstCaseAlerts(db: D1Database, now: Date): Promise<void> {
  const iso = (m: number) => new Date(now.getTime() + m * 60_000).toISOString();
  const s: D1PreparedStatement[] = [];
  for (const ws of GROUPS) {
    for (let i = 0; i < 10; i++) {
      s.push(db.prepare(`INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, error, created_at)
        VALUES (1, 'lane', ?1, ?2, 'x@y.test', 'sha', 'send', 0, 'instantly_500: x', ?3)`).bind(ws, `${ws}-${i}`, iso(-5)));
    }
    for (let i = 0; i < 3; i++) {
      s.push(db.prepare(`INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, created_at)
        VALUES (?1, ?2, ?3, ?4, ?4, 'open', ?4)`).bind(ws, `${ws}${i}@lead.com`, `${ws}-e${i}`, iso(-600)));
    }
  }
  await db.batch(s);
}

describe("SWEEP-SL-006 / MH-SW-U-010: the whole tick stays <= 150 statements", () => {
  it("the alert steps' worst case fits ALERT_STMTS_MAX, and the sweep cap leaves exactly that room", async () => {
    stubSlack();
    await worstCaseAlerts(h.env.DB, at(0));
    const counter = countingD1(h.env.DB);
    const e = { ...h.env, DB: counter.db, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK } as Env;
    await checkSendSpike(e, at(0));
    await checkSendStall(e, at(0));
    await flushAlerts(e, at(0));
    expect(counter.count).toBeGreaterThan(20);
    expect(counter.count).toBeLessThanOrEqual(ALERT_STMTS_MAX);
    expect(SWEEP_STMTS_CAP + ALERT_STMTS_MAX).toBe(MH_D1_STATEMENTS_PER_TICK);
  }, 30_000);
});

describe("SWEEP-SL-006 (whole tick): saturated scoring ticks + worst-case alerts + DNS + spam resolve", () => {
  it("every tick of a 2,500-mailbox sweep stays <= 150 counted statements and r.statements equals the counter", async () => {
    const counter = countingD1(h.env.DB);
    const env = { ...mhEnv(h), DB: counter.db, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK } as Env;
    ix = stubFleet(Object.fromEntries(KEYED.map((ws) => [ws, Array.from({ length: 500 }, (_, i) =>
      rawAccount(`m${i}@${ws.replace("_", "")}-d${i % 50}.test`))])), {
      emails: { westpeak: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`em-${i}`, { id: `em-${i}`, eaccount: "m1@westpeak-d1.test" }])) },
    });
    stubSlack();
    await worstCaseAlerts(h.env.DB, at(0));
    for (let i = 0; i < 15; i++) {
      await h.env.DB.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, phrase, received_at, resolve_attempts, created_at)
        VALUES ('westpeak', ?1, ?2, 'spam', ?3, 0, ?3)`).bind(`l${i}@x.test`, `em-${i}`, at(-1).toISOString()).run();
    }
    const per: number[] = [];
    let finished = false;
    for (let m = 0; m < 25 && !finished; m++) {
      counter.reset();
      const r = await runMailboxHealthSweep(env, at(m));
      per.push(counter.count);
      expect(r.statements).toBe(counter.count);
      finished = r.outcome === "finished";
    }
    expect(finished).toBe(true);
    expect(Math.max(...per)).toBeLessThanOrEqual(MH_D1_STATEMENTS_PER_TICK);
    // The read/scoring phase really filled its share on some tick.
    expect(Math.max(...per)).toBeGreaterThan(SWEEP_STMTS_CAP);
    for (let m = 25; m < 30; m++) {
      counter.reset();
      await runMailboxHealthSweep(env, at(m));
      expect(counter.count).toBeLessThanOrEqual(MH_D1_STATEMENTS_PER_TICK);
    }
    const left = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_mh_spam_reports WHERE attribution IS NULL").first<{ n: number }>();
    expect(left?.n).toBe(0);
    const checked = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_mh_domains WHERE dns_checked_at IS NOT NULL").first<{ n: number }>();
    expect(checked?.n).toBeGreaterThan(0);
  }, 180_000);
});

describe("SWEEP-RO-001 / MH-IN-U-003 (mhmaint part): GET only by source", () => {
  it("no method:, no fetch(, no sendReply in mhmaint.ts; Instantly imports are getEmail + instantlyReadKey only", () => {
    const src = readFileSync(new URL("../mhmaint.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bmethod\s*:/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/sendReply|postSlackCard|postSessionMessage/);
    const imp = /import \{([^}]*)\} from "\.\/instantly"/.exec(src)?.[1] ?? "";
    expect(imp.split(",").map((s) => s.trim()).filter(Boolean).sort()).toEqual(["getEmail", "instantlyReadKey"]);
  });
});
