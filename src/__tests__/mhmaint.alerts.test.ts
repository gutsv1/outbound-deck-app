// TASK-004-011 -- alerts through the REAL sweep tick (runMailboxHealthSweep):
//   ALERT-RED-INT-001 (end to end) + ALERT-DNS-INT-003  the tick's own DoH
//     check finds SPF + DMARC gone, the next sweep scores the domain red,
//     ONE domain_red alert is queued and flushed to Slack by a later tick;
//     staying red never alerts again; the dns_fail feed events land once
//   October outage replay  the tick's spike/stall + flush: exactly 3 stall
//     digests over 2.5 days, the first within 6 h (K1, K2)
//   ALERT-SPIKE-INT-003 (tick)  a spike is queued and posted in one tick
// Every stub: nonGetCalls() / nonGetDoh() empty (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { nonGetDoh, stubDoh, type DohAnswer, type DohCall } from "./helpers/dohstub";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall } from "./helpers/instantlystub";
import { at, mhEnv, stubFleet } from "./helpers/mhsweepfx";
import { MH_HOOK, stubSlack, type SlackPost } from "./helpers/slackstub";

let h: Harness;
let env: Env;
let ix: IxCall[] = [];
let doh: DohCall[] = [];
let posts: SlackPost[];

beforeEach(async () => {
  h = await createHarness();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  expect(nonGetDoh(doh)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Row = Record<string, unknown>;
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const alerts = () => q("SELECT kind, dedupe_key, state FROM sdr_mh_alerts ORDER BY id");

const D = "turnred.test";
const MBS = ["a", "b", "c"].map((x) => `${x}@${D}`);
const GOOD: Record<string, DohAnswer> = {
  [D]: ["v=spf1 include:_spf.google.com ~all"],
  [`_dmarc.${D}`]: ["v=DMARC1; p=reject"],
  [`google._domainkey.${D}`]: ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ"],
};
/** SPF and DMARC records deleted (NXDOMAIN); DKIM still there. */
const GONE: Record<string, DohAnswer> = { [`google._domainkey.${D}`]: GOOD[`google._domainkey.${D}`] };

function world(records: Record<string, DohAnswer>): void {
  vi.unstubAllGlobals();
  ix = stubFleet({ westpeak: MBS.map((e) => rawAccount(e)) },
    { daily: { westpeak: MBS.map((e) => rawDaily(e, "2026-11-01", 100, 0)) } });
  doh = stubDoh(records);
  posts = stubSlack();
}
/** Tick each minute from `from` until a sweep finishes. */
async function sweep(from: number): Promise<number> {
  for (let m = from; m < from + 10; m++) {
    if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") return m;
  }
  throw new Error(`no sweep finished from minute ${from}`);
}

describe("ALERT-RED-INT-001 end to end: DoH -> scoring -> one domain_red -> Slack", () => {
  it("ALERT-RED-INT-001 / ALERT-DNS-INT-003: SPF + DMARC vanish -> red on the next sweep, one alert, one digest, no re-alert while red", async () => {
    env = mhEnv(h, ["westpeak"], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
    world(GOOD);
    await sweep(0);
    const dom = async () => (await q("SELECT * FROM sdr_mh_domains WHERE domain = ?", D))[0];
    expect(await dom()).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass", level: "green" });
    await sweep(15);
    expect(await alerts()).toEqual([]);

    world(GONE);
    const day2 = 24 * 60 + 5;
    await sweep(day2);
    // The DNS check runs after that tick's scoring: records stored, level not yet moved.
    expect(await dom()).toMatchObject({ spf: "fail", dmarc: "fail", dkim: "pass", level: "green" });
    const scored = await sweep(day2 + 15);
    const d = await dom();
    expect(d.level).toBe("red");
    expect(await alerts()).toEqual([{ kind: "domain_red", dedupe_key: `domain_red:${D}:${d.level_since}`, state: "pending" }]);
    const dnsFails = (await q("SELECT COUNT(*) AS n FROM sdr_mh_events WHERE kind = 'dns_fail' AND domain = ?", D))[0].n;
    expect(dnsFails).toBeGreaterThan(0);

    // Ordinary alerts wait MH_ALERT_FLUSH_MINUTES (15) on the tick's flush.
    await runMailboxHealthSweep(env, at(scored + 14));
    expect(posts).toHaveLength(0);
    await runMailboxHealthSweep(env, at(scored + 15));
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain(`• *RED* ${D} (westi, westpeak) HP 39 — SPF missing, DMARC missing`);
    expect((await alerts())[0].state).toBe("sent");

    await sweep(day2 + 45);
    expect((await dom()).level).toBe("red");
    expect(await alerts()).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_events WHERE kind = 'dns_fail' AND domain = ?", D))[0].n).toBe(dnsFails);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_events WHERE kind = 'level_red' AND domain = ? AND email IS NULL", D))[0].n).toBe(1);
  }, 60_000);
});

const later = (min: number, from: Date) => new Date(from.getTime() + min * 60_000);
async function send(ws: string, atIso: string, sent: 0 | 1, error: string | null = null): Promise<void> {
  await h.env.DB.prepare(`INSERT INTO sdr_sent_replies (deal_id, agent, workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, error, created_at)
    VALUES (1, 'lane', ?, ?, 'igor@westpeak.example', 'sha', 'send', ?, ?, ?)`).bind(ws, crypto.randomUUID(), sent, error, atIso).run();
}
async function deadline(ws: string, receivedAt: string): Promise<void> {
  await h.env.DB.prepare(`INSERT INTO sdr_reply_deadlines (workspace, lead_email, email_id, received_at, deadline_at, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?)`).bind(ws, `${crypto.randomUUID()}@lead.com`, crypto.randomUUID(), receivedAt, receivedAt, receivedAt).run();
}

describe("spike / stall through the real tick (K1, K2)", () => {
  it("October outage replay through runMailboxHealthSweep: exactly 3 stall digests (one per UTC day), first at +6 h", async () => {
    env = mhEnv(h, [], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
    ix = stubFleet({});
    posts = stubSlack();
    const start = new Date("2026-10-14T09:00:00.000Z");
    const end = new Date("2026-10-16T21:00:00.000Z");
    await send("salescanyon", start.toISOString(), 1);
    for (let i = 0; i < 4; i++) await send("salescanyon", later(10 + i * 10, start).toISOString(), 0, "instantly_404: gone");
    let first: string | null = null;
    for (let t = later(30, start); t <= end; t = later(30, t)) {
      if ((t.getTime() - start.getTime()) % (2 * 3_600_000) === 30 * 60_000) await deadline("salescanyon", t.toISOString());
      const r = await runMailboxHealthSweep(env, t);
      expect(r.statements).toBeLessThanOrEqual(150);
      if (!first && posts.length > 0) first = t.toISOString();
    }
    expect((await alerts()).map((a) => [a.kind, a.dedupe_key, a.state])).toEqual([
      ["send_stall", "stall:salescanyon:2026-10-14", "sent"],
      ["send_stall", "stall:salescanyon:2026-10-15", "sent"],
      ["send_stall", "stall:salescanyon:2026-10-16", "sent"],
    ]);
    expect(posts).toHaveLength(3);
    // Queued and flushed (stalls are urgent) in the same tick.
    expect(first).toBe("2026-10-14T15:00:00.000Z");
  }, 120_000);

  it("ALERT-SPIKE-INT-003 (tick): 10 attempts / 3 failed in 60 min -> queued and posted in the same tick, once per 2 h", async () => {
    env = mhEnv(h, [], { SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK });
    ix = stubFleet({});
    posts = stubSlack();
    const now = at(0);
    for (let i = 0; i < 7; i++) await send("westpeak", later(-5 - i, now).toISOString(), 1);
    for (let i = 0; i < 3; i++) await send("westpeak", later(-3 - i, now).toISOString(), 0, "instantly_500: boom");
    await runMailboxHealthSweep(env, now);
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("• *SPIKE* westpeak — 3 of 10 sends failed in the last hour (instantly_500 ×3)");
    await runMailboxHealthSweep(env, at(1));
    expect(await alerts()).toHaveLength(1);
    expect(posts).toHaveLength(1);
  }, 60_000);
});
