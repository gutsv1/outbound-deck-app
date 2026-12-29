// TASK-004-009 -- the sweep's SCORING phase (scoreSweepStep): SCORE-INT-001..007,
// SWEEP-HIST-001/002/004/005/006, ALERT-RED-INT (A2 baseline), H2 DNS outage,
// SWEEP-SL-006 for the 6,200-mailbox scoring ticks, SWEEP-RO-004. Miniflare D1 +
// helpers/instantlystub (GET only); every stub installed is checked with
// nonGetCalls() in afterEach (R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rollupDomain, scoreMailbox, type MhMailboxSignals } from "../mailboxhealth";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { countingD1 } from "./helpers/d1count";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, rawAccount, rawDaily, type IxCall, type IxStubOpts } from "./helpers/instantlystub";
import { KEYED, SLOW, at, share, events, mhEnv, stubFleet, sweeps } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let stubs: IxCall[][] = [];
let logs: string[] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h, ["westpeak", "salescanyon"]);
  stubs = [];
  logs = [];
  const rec = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  vi.spyOn(console, "warn").mockImplementation(rec);
  vi.spyOn(console, "log").mockImplementation(rec);
});
afterEach(async () => {
  for (const c of stubs) expect(nonGetCalls(c)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

interface Acct { a: Record<string, unknown>; d: Record<string, unknown>[] }
/** An account (healthy by default: status 1, warmup 98) with one in-window
 *  day of `sent` / `bounced`. */
const acct = (email: string, extra: Record<string, unknown> = {}, sent = 100, bounced = 0): Acct =>
  ({ a: rawAccount(email, extra), d: [rawDaily(email, "2026-11-01", sent, bounced)] });
const DEAD = { status: -3 };

/** Install the Instantly world for the next sweep(s). */
function world(spec: Record<string, Acct[]>, opts: Partial<IxStubOpts> = {}): void {
  vi.unstubAllGlobals();
  const accounts = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.map((x) => x.a)]));
  const daily = Object.fromEntries(Object.entries(spec).map(([ws, l]) => [ws, l.flatMap((x) => x.d)]));
  stubs.push(stubFleet(accounts, { daily, ...opts }));
}

/** Tick every minute from `from` until a sweep finishes; returns that minute. */
async function sweep(from: number, e: Env = env, max = 15): Promise<number> {
  for (let m = from; m < from + max; m++) {
    if ((await runMailboxHealthSweep(e, at(m))).outcome === "finished") return m;
  }
  throw new Error(`no sweep finished between minute ${from} and ${from + max}`);
}

type Row = Record<string, unknown>;
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const mb = async (email: string): Promise<Row> => (await q("SELECT * FROM sdr_mh_mailboxes WHERE email = ?", email))[0];
const dom = async (d: string): Promise<Row> => (await q("SELECT * FROM sdr_mh_domains WHERE domain = ?", d))[0];
const kinds = async (email: string | null, domain?: string) => (await events(env))
  .filter((e) => (email === null ? e.email === null && e.domain === domain : e.email === email)).map((e) => e.kind);
const json = (v: unknown) => JSON.parse(String(v));

async function setDns(domain: string, dns: { spf?: string; dkim?: string; dmarc?: string }): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_mh_domains (domain, spf, dkim, dmarc, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(domain) DO UPDATE SET spf = excluded.spf, dkim = excluded.dkim, dmarc = excluded.dmarc`)
    .bind(domain, dns.spf ?? "unknown", dns.dkim ?? "unknown", dns.dmarc ?? "unknown", at(0).toISOString()).run();
}

const UNKNOWN_DNS = { spf: "unknown", dkim: "unknown", dmarc: "unknown" } as const;
const signals = (x: Partial<MhMailboxSignals>): MhMailboxSignals => ({
  sent_7d: 100, bounced_7d: 0, spam_14d: 0, sibling_spam: false, threads_gone_7d: 0, status: 1,
  warmup_status: 1, warmup_score: 98, dns: { ...UNKNOWN_DNS }, ...x,
});

const BASE = () => ({
  westpeak: [acct("a@wp-good.test"), acct("b@wp-good.test", {}, 60, 2), acct("c@wp-bad.test", DEAD, 0), acct("d@wp-new.test", {}, 5)],
  salescanyon: [acct("e@sc-x.test")],
});

describe("scores persisted by a completed sweep", () => {
  it("SCORE-INT-001 / SCORE-INT-005 / SCORE-INT-002: stored scores, component levels and domain roll-ups equal the pure model", async () => {
    world(BASE());
    await sweep(0);
    expect((await sweeps(env))[0].status).toBe("complete");
    const want: Record<string, MhMailboxSignals> = {
      "a@wp-good.test": signals({}), "b@wp-good.test": signals({ sent_7d: 60, bounced_7d: 2 }),
      "c@wp-bad.test": signals({ sent_7d: 0, status: -3 }), "d@wp-new.test": signals({ sent_7d: 5 }), "e@sc-x.test": signals({}),
    };
    for (const [email, sig] of Object.entries(want)) {
      const row = await mb(email);
      const s = scoreMailbox(sig);
      expect({ email, score: row.score, level: row.level }).toEqual({ email, score: s.score, level: s.level });
      expect(json(row.components_json)).toEqual(s.components);
      expect(json(row.component_levels_json)).toEqual(s.component_levels);
      expect(row.last_scored_sweep_id).toBe(1);
      expect(row.prev_level).toBeNull();
    }
    // SCORE-INT-002: a dead mailbox with zero sends is red 39 and would-benched on its first sweep.
    expect(await mb("c@wp-bad.test")).toMatchObject({ score: 39, level: "red", bench: "would_bench", red_streak: 1 });
    expect(json((await mb("c@wp-bad.test")).badges_json)).toEqual(["critical", "shadow_bench"]);
    expect(await mb("d@wp-new.test")).toMatchObject({ score: null, level: "unrated", bench: "none" });
    const good = rollupDomain([scoreMailbox(want["a@wp-good.test"]), scoreMailbox(want["b@wp-good.test"])]
      .map((s, i) => ({ sent_7d: [100, 60][i], score: s.score, components: s.components })), { ...UNKNOWN_DNS });
    expect(await dom("wp-good.test")).toMatchObject({ score: good.score, level: good.level, mailboxes: 2, rated: 2, workspace: "westpeak", lane: "westi", prev_level: null });
    expect(json((await dom("wp-good.test")).component_levels_json)).toEqual(good.component_levels);
    expect(await dom("wp-new.test")).toMatchObject({ score: null, level: "unrated", rated: 0 });
    expect(await dom("sc-x.test")).toMatchObject({ workspace: "salescanyon", level: "green" });
    // C3: first sighting = level_red only (mailbox and domain) + the would_bench row; nothing else.
    expect(await kinds("c@wp-bad.test")).toEqual(["level_red", "would_bench"]);
    expect(await kinds(null, "wp-bad.test")).toEqual(["level_red"]);
    expect((await events(env)).map((e) => e.kind).sort()).toEqual(["level_red", "level_red", "would_bench"]);
    const wb = (await events(env)).find((e) => e.kind === "would_bench");
    expect(wb).toMatchObject({ severity: "info", shadow: 1, hp_delta: null, workspace: "westpeak", lane: "westi", sweep_id: 1 });
    // History: one row per mailbox, per domain and the fleet (HIST-001).
    const hist = await q("SELECT scope, COUNT(*) AS n FROM sdr_mh_history WHERE day = '2026-11-01' GROUP BY scope ORDER BY scope");
    expect(hist).toEqual([{ scope: "domain", n: 4 }, { scope: "fleet", n: 1 }, { scope: "mailbox", n: 5 }]);
  }, SLOW);
});

const daysAgo = (d: number) => new Date(at(0).getTime() - d * 86_400_000).toISOString();
async function spamReport(eaccount: string, receivedDaysAgo: number, id: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, eaccount, domain, attribution,
      phrase, received_at, created_at) VALUES ('westpeak', 'lead@x.test', ?1, ?2, ?3, 'mailbox', 'in my spam', ?4, ?4)`)
    .bind(id, eaccount, eaccount.split("@")[1], daysAgo(receivedDaysAgo)).run();
}
async function sentReply(eaccount: string, createdDaysAgo: number, error: string | null): Promise<void> {
  await env.DB.prepare(`INSERT INTO sdr_sent_replies (workspace, reply_to_uuid, eaccount, body_sha, guard_action, sent, error, created_at)
      VALUES ('westpeak', ?1, ?2, 'sha', 'allow', 0, ?3, ?4)`).bind(crypto.randomUUID(), eaccount, error, daysAgo(createdDaysAgo)).run();
}

describe("D1-side components", () => {
  it("SCORE-INT-003: spam reports count 14 days and dead threads 7 days; a sibling's report caps the spam component", async () => {
    await spamReport("a@wp-good.test", 13.9, "s1");
    await spamReport("a@wp-good.test", 14.1, "s2");
    await sentReply("b@wp-good.test", 6.9, "instantly_404_not_found");
    await sentReply("b@wp-good.test", 7.1, "instantly_404_not_found");
    await sentReply("b@wp-good.test", 1, "instantly_500");
    world(BASE());
    await sweep(0);
    const a = await mb("a@wp-good.test");
    const b = await mb("b@wp-good.test");
    expect({ spam: a.spam_14d, gone: a.threads_gone_7d }).toEqual({ spam: 1, gone: 0 });
    expect({ spam: b.spam_14d, gone: b.threads_gone_7d }).toEqual({ spam: 0, gone: 1 });
    expect(a.score).toBe(scoreMailbox(signals({ spam_14d: 1 })).score);
    expect(json(b.components_json)).toMatchObject({ spam: 0.7, dead_threads: 0 });
    expect(b.score).toBe(scoreMailbox(signals({ sent_7d: 60, bounced_7d: 2, sibling_spam: true, threads_gone_7d: 1 })).score);
    // e is in another domain: no sibling cap.
    expect(json((await mb("e@sc-x.test")).components_json)).toMatchObject({ spam: 1 });
  }, SLOW);

  it("SCORE-INT-004: weights from sdr_settings drive the score; an invalid row falls back to defaults, logged once per sweep", async () => {
    const setW = (v: string) => env.DB.prepare("UPDATE sdr_settings SET value = ? WHERE key = 'mailbox_health.weights'").bind(v).run();
    await setW(JSON.stringify({ bounces: 0, spam: 0, warmup: 100, dns: 0, dead_threads: 0 }));
    world(BASE());
    await sweep(0);
    expect((await mb("a@wp-good.test")).score).toBe(98);
    expect(logs.filter((l) => l.includes("weights_invalid"))).toHaveLength(0);
    await setW("{\"bounces\":50}");
    await sweep(15);
    expect((await mb("a@wp-good.test")).score).toBe(scoreMailbox(signals({})).score);
    expect(logs.filter((l) => l.includes("weights_invalid"))).toHaveLength(1);
  }, SLOW);
});

describe("partial sweeps freeze stale workspaces (C5, S1)", () => {
  it("SCORE-C5-001: salescanyon analytics 429 -> its mailboxes keep score, level, bench counters and domain; westpeak advances", async () => {
    // mix.test: one westpeak mailbox, two salescanyon ones (its workspace = salescanyon).
    const mix = (w: Record<string, unknown> = {}) => ({ wp: acct("w@mix.test", w), sc: [acct("s1@mix.test"), acct("s2@mix.test")] });
    world({ westpeak: [acct("a@wp-good.test"), mix().wp], salescanyon: [acct("e@sc-x.test", DEAD, 0), acct("f@sc-x.test"), ...mix().sc] });
    await sweep(0);
    const mix1 = await dom("mix.test");
    expect(mix1).toMatchObject({ workspace: "salescanyon", mailboxes: 3, level: "green" });
    const e1 = await mb("e@sc-x.test");
    const d1 = await dom("sc-x.test");
    expect(e1).toMatchObject({ level: "red", red_streak: 1, bench: "would_bench" });
    // Sweep 2: salescanyon lists its accounts (raw columns refresh) but analytics fails.
    world(
      {
        westpeak: [acct("a@wp-good.test", { warmup_status: -1 }), mix(DEAD).wp],
        salescanyon: [acct("e@sc-x.test", DEAD, 0), acct("f@sc-x.test", DEAD, 0), ...mix().sc],
      },
      { faults: (c) => (c.ws === "salescanyon" && c.path.endsWith("/daily") ? new Response("{}", { status: 429 }) : undefined) },
    );
    await sweep(15);
    const s2 = (await sweeps(env))[1];
    expect(s2.status).toBe("partial");
    expect(s2.cursor.workspaces.salescanyon).toMatchObject({ phase: "stopped", state: "rate_limited" });
    for (const k of ["score", "level", "red_streak", "bench", "bench_event_at", "snapshot_json", "last_scored_sweep_id", "prev_level"]) {
      expect({ k, v: (await mb("e@sc-x.test"))[k] }).toEqual({ k, v: e1[k] });
    }
    // f turned dead in Instantly, but its workspace is stale: not rescored, no event.
    expect(await mb("f@sc-x.test")).toMatchObject({ status: -3, level: "green", last_scored_sweep_id: 1, bench: "none" });
    expect(await kinds("f@sc-x.test")).toEqual([]);
    expect(await dom("sc-x.test")).toMatchObject({ score: d1.score, level: d1.level, updated_at: d1.updated_at });
    // The mixed domain's workspace is stale: frozen although w@mix.test (westpeak) was rescored.
    expect(await mb("w@mix.test")).toMatchObject({ level: "red", last_scored_sweep_id: 2 });
    expect(await dom("mix.test")).toMatchObject({ score: mix1.score, level: "green", updated_at: mix1.updated_at, snapshot_json: mix1.snapshot_json });
    expect(await kinds(null, "mix.test")).toEqual([]);
    // westpeak finished: a advances (warmup ban -> red 39, events, would_bench).
    expect(await mb("a@wp-good.test")).toMatchObject({ score: 39, level: "red", prev_level: "green", last_scored_sweep_id: 2, bench: "would_bench" });
    expect(await kinds("a@wp-good.test")).toEqual(["warmup_drop", "level_red", "would_bench"]);
  }, SLOW);
});

describe("history (one row per key per UTC day)", () => {
  it("SWEEP-HIST-001 / SWEEP-HIST-002: a same-day re-sweep updates the day's row; a new UTC day adds one", async () => {
    world(BASE());
    await sweep(0);
    world({ ...BASE(), westpeak: [acct("a@wp-good.test", { stat_warmup_score: 10 }), ...BASE().westpeak.slice(1)] });
    await sweep(15);
    const day1 = await q("SELECT * FROM sdr_mh_history WHERE scope = 'mailbox' AND key = 'a@wp-good.test'");
    expect(day1).toHaveLength(1);
    expect(day1[0]).toMatchObject({ day: "2026-11-01", score: (await mb("a@wp-good.test")).score });
    expect((await mb("a@wp-good.test")).score).toBe(scoreMailbox(signals({ warmup_score: 10 })).score);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_history"))[0].n).toBe(10);
    await sweep(24 * 60);
    const days = await q("SELECT scope, day, COUNT(*) AS n FROM sdr_mh_history GROUP BY scope, day ORDER BY scope, day");
    expect(days).toEqual([
      { scope: "domain", day: "2026-11-01", n: 4 }, { scope: "domain", day: "2026-11-02", n: 4 },
      { scope: "fleet", day: "2026-11-01", n: 1 }, { scope: "fleet", day: "2026-11-02", n: 1 },
      { scope: "mailbox", day: "2026-11-01", n: 5 }, { scope: "mailbox", day: "2026-11-02", n: 5 },
    ]);
  }, SLOW);
});

describe("removed and moved mailboxes", () => {
  it("SWEEP-HIST-004 / SWEEP-HIST-005: absent from 2 COMPLETE sweeps of its workspace -> removed; a failing workspace never counts", async () => {
    world({ westpeak: [acct("a@wp-good.test"), acct("b@wp-good.test")], salescanyon: [acct("e@sc-x.test"), acct("g@sc-x.test")] });
    await sweep(0);
    // b and g vanish from their lists; salescanyon's key is refused for the next sweeps.
    const later = () => world(
      { westpeak: [acct("a@wp-good.test")], salescanyon: [acct("e@sc-x.test")] },
      { faults: (c) => (c.ws === "salescanyon" ? new Response("{}", { status: 403 }) : undefined) },
    );
    later();
    await sweep(15);
    expect(await mb("b@wp-good.test")).toMatchObject({ missing_sweeps: 1, removed_at: null });
    expect(await kinds("b@wp-good.test")).toEqual([]);
    later();
    await sweep(30);
    expect(await mb("b@wp-good.test")).toMatchObject({ missing_sweeps: 2, removed_at: expect.any(String) });
    expect(await kinds("b@wp-good.test")).toEqual(["removed"]);
    expect(await mb("g@sc-x.test")).toMatchObject({ missing_sweeps: 0, removed_at: null });
    expect(await kinds("g@sc-x.test")).toEqual([]);
    // Hidden from the roll-ups: the domain and the fleet count a only.
    expect(await dom("wp-good.test")).toMatchObject({ mailboxes: 1 });
    // Seen again -> back (missing reset by the upsert), no second removed event.
    world({ westpeak: [acct("a@wp-good.test"), acct("b@wp-good.test")], salescanyon: [acct("e@sc-x.test")] });
    await sweep(45);
    expect(await mb("b@wp-good.test")).toMatchObject({ missing_sweeps: 0, removed_at: null });
    expect(await kinds("b@wp-good.test")).toEqual(["removed"]);
  }, SLOW);

  it("SWEEP-HIST-006: a mailbox seen in another workspace on a later sweep moves there with one moved event", async () => {
    world({ westpeak: [acct("a@wp-good.test")], salescanyon: [acct("x@mv.test")] });
    await sweep(0);
    expect(await kinds("x@mv.test")).toEqual([]);
    world({ westpeak: [acct("a@wp-good.test"), acct("x@mv.test")], salescanyon: [] });
    await sweep(15);
    expect(await mb("x@mv.test")).toMatchObject({ workspace: "westpeak", lane: "westi", prev_workspace: null, missing_sweeps: 0, removed_at: null, last_scored_sweep_id: 2 });
    const ev = (await events(env)).filter((e) => e.kind === "moved");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ email: "x@mv.test", workspace: "westpeak", severity: "info", detail: "Moved from salescanyon to westpeak", sweep_id: 2 });
    await sweep(30);
    expect((await events(env)).filter((e) => e.kind === "moved")).toHaveLength(1);
    expect(await mb("x@mv.test")).toMatchObject({ workspace: "westpeak", missing_sweeps: 0, removed_at: null });
  }, SLOW);
});

describe("shadow bench and damage events across sweeps", () => {
  it("SCORE-INT-006: would_bench on hard damage or 2 reds, cleared by green, at most ONE would_bench event per mailbox per 24 h", async () => {
    await setDns("rd.test", { spf: "fail", dkim: "fail", dmarc: "fail" });
    const r = acct("r@rd.test", { stat_warmup_score: 0 }, 100, 10); // red 35 without hard damage
    const z = (dead: boolean) => world({ westpeak: [acct("z@wp-z.test", dead ? DEAD : {}, dead ? 0 : 100), r] });
    const benchEvents = async (email: string) => (await events(env)).filter((e) => e.kind === "would_bench" && e.email === email);
    z(true); await sweep(0);
    expect(await mb("z@wp-z.test")).toMatchObject({ bench: "would_bench", bench_since: at(0).toISOString() });
    expect(await mb("r@rd.test")).toMatchObject({ level: "red", red_streak: 1, bench: "none" });
    z(false); await sweep(15);
    expect(await mb("z@wp-z.test")).toMatchObject({ bench: "none", bench_since: null, level: "green" });
    expect(await mb("r@rd.test")).toMatchObject({ red_streak: 2, bench: "would_bench" });
    expect((await benchEvents("r@rd.test")).map((e) => e.detail)).toEqual(["Would pause (red 2 sweeps)"]);
    z(true); await sweep(30); // re-entry inside 24 h: state yes, event no
    expect(await mb("z@wp-z.test")).toMatchObject({ bench: "would_bench" });
    expect(await benchEvents("z@wp-z.test")).toHaveLength(1);
    z(false); await sweep(1500);
    z(true); await sweep(1515); // > 24 h after the first event
    expect((await benchEvents("z@wp-z.test")).map((e) => e.detail)).toEqual(["Would pause (hard damage)", "Would pause (hard damage)"]);
    expect(await benchEvents("r@rd.test")).toHaveLength(1);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_mailboxes WHERE bench = 'paused'"))[0].n).toBe(0);
  }, SLOW);

  it("SCORE-INT-007: damage and heal events carry the real score change, on ONE event per sweep (E1)", async () => {
    world({ westpeak: [acct("a@wp-good.test")] });
    await sweep(0);
    const s1 = (await mb("a@wp-good.test")).score as number;
    world({ westpeak: [acct("a@wp-good.test", { warmup_status: -1 })] });
    await sweep(15);
    const s2 = (await mb("a@wp-good.test")).score as number;
    world({ westpeak: [acct("a@wp-good.test")] });
    await sweep(30);
    const ev = (await events(env)).filter((e) => e.email === "a@wp-good.test").map((e) => [e.kind, e.severity, e.hp_delta, e.sweep_id]);
    expect(s2).toBe(39);
    expect(ev).toEqual([
      ["warmup_drop", "damage", null, 2], ["level_red", "damage", s2 - s1, 2], ["would_bench", "info", null, 2],
      ["healed", "heal", s1 - s2, 3],
    ]);
    expect(await dom("wp-good.test")).toMatchObject({ level: "green", prev_level: "red" });
  }, SLOW);

  it("SWEEP-RO-004: MH_BENCH_MODE=active stays shadow: would_bench recorded, nothing paused, bench_mode_unsupported logged, GET only", async () => {
    env = mhEnv(h, ["westpeak"], { MH_BENCH_MODE: "active" });
    world({ westpeak: [acct("c@wp-bad.test", DEAD, 0)] });
    await sweep(0);
    expect(await mb("c@wp-bad.test")).toMatchObject({ bench: "would_bench" });
    expect(logs.some((l) => l.includes("bench_mode_unsupported"))).toBe(true);
    expect(stubs[0].every((c) => c.method === "GET")).toBe(true);
  }, SLOW);
});

const alerts = () => q("SELECT * FROM sdr_mh_alerts ORDER BY id");

describe("domain_red alerts (A2 baseline, K4) and DNS outages (H2)", () => {
  it("ALERT-RED-INT-001 / A2: the first scored sweep is a baseline (level_red feed events, no Slack row); a later turn to red alerts once", async () => {
    const spec = (kDead: boolean) => ({ westpeak: [acct("a@wp-good.test"), acct("c@wp-bad.test", DEAD, 0), acct("k@turn.test", kDead ? DEAD : {}, kDead ? 0 : 100)] });
    world(spec(false));
    await sweep(0);
    expect(await kinds(null, "wp-bad.test")).toEqual(["level_red"]);
    expect(await kinds("c@wp-bad.test")).toContain("level_red");
    expect(await alerts()).toEqual([]);
    await setDns("turn.test", { dmarc: "fail" });
    world(spec(true));
    await sweep(15);
    const d = await dom("turn.test");
    expect(d).toMatchObject({ level: "red", prev_level: "green", level_since: at(15).toISOString() });
    expect(json(d.badges_json)).toEqual(["critical", "shadow_bench", "dmarc_missing"]);
    const rows = await alerts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "domain_red", state: "pending", dedupe_key: `domain_red:turn.test:${d.level_since}` });
    expect(json(rows[0].payload_json)).toEqual({ domain: "turn.test", lane: "westi", workspace: "westpeak", score: 39, reasons: ["1 mailbox cannot send", "DMARC missing"] });
    expect(await kinds(null, "turn.test")).toEqual(["dns_fail", "level_red"]);
    await sweep(30); // still red: same episode, no new row
    expect(await alerts()).toHaveLength(1);
  }, SLOW);

  it("MH-DNS-H2-001: fail -> unknown (DoH outage) -> fail logs ONE dns_fail and the outage keeps the last known state", async () => {
    world({ westpeak: [acct("n@dn.test")] });
    await setDns("dn.test", { spf: "pass", dkim: "pass", dmarc: "pass" });
    await sweep(0);
    await setDns("dn.test", { spf: "pass", dkim: "pass", dmarc: "fail" });
    await sweep(15);
    const failed = (await mb("n@dn.test")).score;
    await setDns("dn.test", {});
    await sweep(30);
    expect(json((await dom("dn.test")).snapshot_json).dns).toEqual({ spf: "pass", dkim: "pass", dmarc: "fail" });
    expect((await mb("n@dn.test")).score).toBe(failed);
    await setDns("dn.test", { spf: "pass", dkim: "pass", dmarc: "fail" });
    await sweep(45);
    expect((await events(env)).filter((e) => e.kind === "dns_fail")).toHaveLength(1);
    expect(await kinds("n@dn.test")).toEqual([]);
  }, SLOW);
});

describe("D1 budget of the scoring ticks", () => {
  it("SWEEP-SL-006 / MH-SW-U-010: a 6,200-mailbox / 2,100-domain fleet scores in ticks of <= 150 counted statements, also when 150 domains alert", async () => {
    const counter = countingD1(h.env.DB);
    const e = { ...mhEnv(h), DB: counter.db } as Env;
    const spec = (red: boolean) => Object.fromEntries(KEYED.map((ws, w) => [ws, Array.from({ length: share(6200, w) }, (_, i) =>
      acct(`m${i}@${ws.replace("_", "")}-d${i % (2100 / KEYED.length)}.test`, red && ws === "westpeak" && i % (2100 / KEYED.length) < 150 ? DEAD : {}))]));
    const run = async (from: number): Promise<number[]> => {
      const per: number[] = [];
      for (let m = from; m < from + 30; m++) {
        counter.reset();
        const r = await runMailboxHealthSweep(e, at(m));
        per.push(counter.count);
        expect(r.statements).toBe(counter.count);
        if (r.outcome === "finished") return per;
      }
      throw new Error(`not finished: ${per.join(",")}`);
    };
    world(spec(false));
    const p1 = await run(0);
    expect(Math.max(...p1)).toBeLessThanOrEqual(150);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_mailboxes WHERE last_scored_sweep_id = 1"))[0].n).toBe(6200);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_domains WHERE snapshot_json IS NOT NULL"))[0].n).toBe(2100);
    const hist = await q("SELECT scope, COUNT(*) AS n FROM sdr_mh_history GROUP BY scope ORDER BY scope");
    expect(hist).toEqual([{ scope: "domain", n: 2100 }, { scope: "fleet", n: 1 }, { scope: "mailbox", n: 6200 }]);
    world(spec(true));
    const p2 = await run(15);
    expect(Math.max(...p2)).toBeLessThanOrEqual(150);
    expect((await sweeps(env)).map((s) => s.status)).toEqual(["complete", "complete"]);
    expect(await alerts()).toHaveLength(150);
    expect((await q("SELECT COUNT(*) AS n FROM sdr_mh_mailboxes WHERE last_scored_sweep_id = 2"))[0].n).toBe(6200);
  }, 240_000);
});

describe("migration 0029 scorer columns (former 0031, folded in TASK-004-020)", () => {
  it("MHSCHEMA-U-007: 0029 carries the scorer's columns and indexes", async () => {
    const cols = async (t: string) => (await q(`SELECT name FROM pragma_table_info('${t}')`)).map((r) => r.name);
    expect(await cols("sdr_mh_mailboxes")).toEqual(expect.arrayContaining(["prev_workspace", "prev_level", "snapshot_json", "badges_json"]));
    expect(await cols("sdr_mh_domains")).toEqual(expect.arrayContaining(["snapshot_json", "badges_json", "prev_level"]));
    const idx = (await q("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sdr_mh_mailboxes'")).map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(["idx_sdr_mh_mailboxes_seen_sweep", "idx_sdr_mh_mailboxes_scored"]));
  });
});
