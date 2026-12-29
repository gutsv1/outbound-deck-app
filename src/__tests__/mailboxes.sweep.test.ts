// DRILL-INT-006, DRILL-INT-015, DRILL-INT-017 (test-plan-drilldown.md) and
// UI-INT-001 for TASK-004-014: the read routes over data written by the
// REAL sweep (runMailboxHealthSweep through instantlystub, GET only) and
// the real daily prune. Handlers are called directly with `now` on the
// sweep's clock (helpers/mhsweepfx T0).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rollupDomain, type MhComponents } from "../mailboxhealth";
import { handleMailboxActions, handleMailboxDomain, handleMailboxes } from "../mailboxes";
import { pruneStep } from "../mhmaint";
import { newTick, runMailboxHealthSweep } from "../mhsweep";
import type { Env, SdrUser } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall } from "./helpers/instantlystub";
import { SLOW, at, mhEnv, stubFleet } from "./helpers/mhsweepfx";

const ADMIN: SdrUser = { id: 1, email: "pedro@westpeak.example", name: null, role: "admin", client_id: null } as SdrUser;
const D = "ord.test";
let h: Harness;
let env: Env;
let stubs: IxCall[][] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h, ["westpeak"]);
  stubs = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of stubs) expect(nonGetCalls(c)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Body = Record<string, any>;
type Acct = { email: string; extra?: Record<string, unknown>; sent?: number; bounced?: number };

function world(list: Acct[]): void {
  vi.unstubAllGlobals();
  stubs.push(stubFleet(
    { westpeak: list.map((x) => rawAccount(x.email, x.extra ?? {})) },
    { daily: { westpeak: list.map((x) => rawDaily(x.email, "2026-11-01", x.sent ?? 100, x.bounced ?? 0)) } },
  ));
}

/** Tick from minute `from` until a sweep finishes; returns that minute. */
async function sweep(from: number): Promise<number> {
  for (let m = from; m < from + 15; m++) {
    if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") return m;
  }
  throw new Error(`no sweep finished from minute ${from}`);
}

/** DNS fixed and NOT due, so the tick's DoH step leaves it alone. */
async function setDns(spf: string, dkim: string, dmarc: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_mh_domains (domain, spf, dkim, dmarc, dns_due_at, updated_at) VALUES (?1, ?2, ?3, ?4, '2099-01-01T00:00:00.000Z', ?5)
    ON CONFLICT(domain) DO UPDATE SET spf = ?2, dkim = ?3, dmarc = ?4, dns_due_at = '2099-01-01T00:00:00.000Z'`)
    .bind(D, spf, dkim, dmarc, at(0).toISOString()).run();
}

const call = async (p: Promise<Response>): Promise<Body> => {
  const res = await p;
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
};
const drill = (now: Date) => call(handleMailboxDomain(env, ADMIN, D, now));
const actions = (now: Date, q = "") => call(handleMailboxActions(env, ADMIN, new URL(`https://x.test/api/mailboxes/actions?${q}`), now));

describe("over a real sweep", () => {
  it("DRILL-INT-006 / UI-INT-001: drill-down numbers equal the stored scoring; summary shows the sweep", async () => {
    await setDns("pass", "unknown", "fail");
    await env.DB.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, eaccount, domain, attribution, phrase, received_at, created_at)
      VALUES ('westpeak', 'lead@x.test', 'e1', ?1, ?2, 'mailbox', 'in my spam', ?3, ?3)`).bind(`a@${D}`, D, at(-60).toISOString()).run();
    world([{ email: `a@${D}` }, { email: `b@${D}` }, { email: `c@${D}`, bounced: 3 }, { email: `d@${D}`, sent: 5 }]);
    const m = await sweep(0);
    const now = at(m + 1);
    const b = await drill(now);
    const stored = (await env.DB.prepare("SELECT email, components_json, score, sent_7d FROM sdr_mh_mailboxes WHERE domain = ?").bind(D)
      .all<{ email: string; components_json: string; score: number | null; sent_7d: number }>()).results;
    const byEmail = Object.fromEntries((b.mailboxes as Body[]).map((x) => [x.email, x]));
    for (const s of stored) expect(byEmail[s.email].components, s.email).toEqual(JSON.parse(s.components_json));
    expect(byEmail[`a@${D}`].components.spam).toBe(0.4);
    expect(byEmail[`b@${D}`].components.spam).toBe(0.7);
    expect(byEmail[`c@${D}`].components.spam).toBe(0.7);
    for (const x of b.mailboxes as Body[]) expect(x.components.dns).toBeCloseTo(2 / 3, 2);
    expect(byEmail[`d@${D}`].level).toBe("unrated");
    const rated = stored.filter((s) => s.score !== null);
    const roll = rollupDomain(rated.map((s) => ({ sent_7d: s.sent_7d, score: s.score, components: JSON.parse(s.components_json) as MhComponents })),
      { spf: "pass", dkim: "unknown", dmarc: "fail" });
    expect(b.domain.score).toBe(roll.score);
    expect(b.domain.rated).toBe(3);
    expect(b.domain.history_30d.at(-1)).toEqual({ day: "2026-11-01", score: b.domain.score });
    expect(b.domain.stale).toBe(false);
    expect(b.domain.badges).toContain("dmarc_missing");
    const s = await call(handleMailboxes(env, ADMIN, new URL("https://x.test/api/mailboxes"), now));
    expect(s.fleet.last_sweep).toMatchObject({ status: "complete", ever_completed: true, ago_text: "1 min ago" });
    expect(s.fleet.mailboxes).toBe(4);
    expect((s.domains as Body[]).map((x) => x.domain)).toEqual([D]);
  }, SLOW);
});

describe("bench and prune over real writers", () => {
  it("DRILL-INT-017: red on 2 sweeps -> one bench row in actions + would_bench in drill-down; a 3rd adds none; green clears", async () => {
    await setDns("fail", "fail", "fail");
    const RED: Acct[] = [{ email: `r@${D}`, extra: { stat_warmup_score: 0 }, bounced: 10 }];
    world(RED);
    let m = await sweep(0);
    expect((await drill(at(m + 1))).mailboxes[0]).toMatchObject({ level: "red", bench: "none" });
    expect((await actions(at(m + 1))).rows).toEqual([]);
    m = await sweep(m + 16);
    const d2 = await drill(at(m + 1));
    expect(d2.mailboxes[0]).toMatchObject({ level: "red", bench: "would_bench" });
    expect(d2.domain.badges).toContain("shadow_bench");
    const a2 = await actions(at(m + 1));
    expect(a2.rows).toHaveLength(1);
    expect(a2.rows[0]).toMatchObject({ type: "bench", eaccount: `r@${D}`, reason: "Would pause (red 2 sweeps)", lane: "westi" });
    expect(a2.counts.bench).toBe(1);
    expect(d2.events.filter((e: Body) => e.kind === "would_bench")).toHaveLength(1);
    m = await sweep(m + 16);
    expect((await actions(at(m + 1))).rows).toHaveLength(1);
    await setDns("pass", "pass", "pass");
    world([{ email: `r@${D}` }]);
    m = await sweep(m + 16);
    const d4 = await drill(at(m + 1));
    expect(d4.mailboxes[0]).toMatchObject({ level: "green", bench: "none" });
    expect(d4.domain.badges).not.toContain("shadow_bench");
    expect((await actions(at(m + 1))).rows).toHaveLength(1);
  }, SLOW * 2);

  it("DRILL-INT-015: after the daily prune, > 30-day decisions and history are gone, 29-day rows stay", async () => {
    const now = at(0);
    const iso = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
    await env.DB.prepare(`INSERT INTO sdr_mh_domains (domain, workspace, lane, score, level, updated_at) VALUES (?1, 'westpeak', 'westi', 80, 'green', ?2)`).bind(D, iso(0)).run();
    await env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, score, level, first_seen_at, last_seen_at, updated_at)
      VALUES (?1, 'westpeak', ?2, 'westi', 80, 'green', ?3, ?3, ?3)`).bind(`a@${D}`, D, iso(0)).run();
    for (const d of [29, 31]) {
      await env.DB.prepare(`INSERT INTO sdr_mh_events (at, kind, severity, lane, domain, email, detail, shadow) VALUES (?1, 'would_bench', 'info', 'westi', ?2, ?3, 'x', 1)`)
        .bind(iso(d), D, `a@${D}`).run();
      await env.DB.prepare(`INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision, lane) VALUES (?1, 'right_mailbox', 'shadow', 'would_block', 'westi')`)
        .bind(iso(d)).run();
      await env.DB.prepare(`INSERT INTO sdr_mh_history (scope, key, day, score, level) VALUES ('domain', ?1, ?2, 70, 'green')`).bind(D, iso(d).slice(0, 10)).run();
    }
    expect(await pruneStep(newTick(env, now))).not.toBeNull();
    const a = await actions(now, "days=30");
    expect(a.rows.map((r: Body) => r.at)).toEqual([iso(29), iso(29)]);
    // History window is 30 days ending today either way; the 31-day row is pruned, not just hidden.
    const left = await env.DB.prepare("SELECT day FROM sdr_mh_history WHERE key = ?").bind(D).all<{ day: string }>();
    expect(left.results.map((r) => r.day)).toEqual([iso(29).slice(0, 10)]);
    expect((await drill(now)).domain.history_30d.map((p: Body) => p.day)).toEqual([iso(29).slice(0, 10)]);
  }, SLOW);
});
