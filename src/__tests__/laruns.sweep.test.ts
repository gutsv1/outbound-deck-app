// LA-SW-001..005 + MON-UNIT-033..038 for Lead Automation Phase 1 task 4:
// the minute-cron sweep (silent runs -> reporter_silent, Slack alert retry,
// 180-day prune), driven through the REAL scheduled() via h.tick() under a
// pinned clock (fake Date only). Slack is stubbed by origin; no test reaches
// Slack.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { captureConsole, stubSlack } from "./helpers/slackstub";
import { displayStatus } from "../lacore";
import { runLeadAutomationSweep } from "../laruns";

const LT = "lg-ingest-s3cr3t-token";
const HOOK = "https://hooks.slack.test/services/LA";
const T0 = new Date("2026-12-03T21:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let h: Harness;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness();
  h.env.LEADGEN_INGEST_TOKEN = LT;
  h.env.SLACK_WEBHOOK_LEAD_AUTOMATION = HOOK;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
const at = (ms: number) => vi.setSystemTime(new Date(T0.getTime() + ms));

async function post(body: Record<string, unknown>) {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/lead-load-run", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${LT}` },
    body: JSON.stringify(body),
  }));
  return (await res.json()) as Record<string, unknown>;
}

interface Seed { origin?: string; status?: string; heartbeat?: number; started?: number; alert_state?: string | null;
  claimed?: number | null; attempts?: number; stage?: string | null }

/** Insert a run directly; times are offsets from T0 (ms, usually negative). */
async function seed(key: string, s: Seed = {}): Promise<number> {
  const started = iso(s.started ?? s.heartbeat ?? 0);
  const row = await h.env.DB.prepare(
    `INSERT INTO lg_la_runs (run_key, origin, "trigger", source, status, stage, campaign_name, pulled,
      started_at, heartbeat_at, alert_state, alert_claimed_until, alert_attempts, created_at)
     VALUES (?, ?, ?, 'other', ?, ?, 'Camp A', 6000, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(key, s.origin ?? "script", s.origin === "engine" ? "manual" : "external", s.status ?? "running",
    s.stage ?? null, started, iso(s.heartbeat ?? 0), s.alert_state ?? null,
    s.claimed == null ? null : iso(s.claimed), s.attempts ?? 0, started).first<{ id: number }>();
  return row!.id;
}

async function run(id: number): Promise<Record<string, unknown>> {
  return (await h.env.DB.prepare("SELECT * FROM lg_la_runs WHERE id = ?").bind(id).first())!;
}
async function kinds(id: number): Promise<string[]> {
  const r = await h.env.DB.prepare("SELECT kind FROM lg_la_run_events WHERE run_id = ? ORDER BY id").bind(id).all<{ kind: string }>();
  return r.results.map((e) => e.kind);
}

const SLOW = 30_000;

describe("silent external runs", () => {
  it("LA-SW-001 silent 6 h -> failed / reporter_silent, one alert; 5 h 59 min untouched (MON-UNIT-033)", async () => {
    const posts = stubSlack();
    const silent = await seed("silent", { heartbeat: -6 * HOUR, stage: "loading" });
    const alive = await seed("alive", { heartbeat: -(6 * HOUR - MIN) });
    await h.tick();
    expect(await run(silent)).toMatchObject({
      status: "failed", failure_code: "reporter_silent", finished_at: T0.toISOString(),
      alert_state: "sent", alert_attempts: 1, stage: "loading",
    });
    expect(await run(alive)).toMatchObject({ status: "running", failure_code: null, finished_at: null, alert_state: null });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(HOOK);
    expect(posts[0].text).toContain("the loader stopped reporting");
    expect(posts[0].text).toContain("(reporter_silent)");
    expect(posts[0].text).toContain(`/lead-automation?run=${silent}`);
    expect(await kinds(silent)).toEqual(["finished", "alert"]);
    await h.tick();
    await h.tick();
    expect(posts).toHaveLength(1);
    expect((await run(alive)).status).toBe("running");
  }, SLOW);

  it("LA-SW-002 the silent sweep never settles an engine run (MON-UNIT-034)", async () => {
    const posts = stubSlack();
    const eng = await seed("eng", { origin: "engine", heartbeat: -7 * HOUR });
    const agent = await seed("agent", { origin: "agent", heartbeat: -7 * HOUR });
    await h.tick();
    expect(await run(eng)).toMatchObject({ status: "running", failure_code: null, alert_state: null });
    expect((await run(agent)).failure_code).toBe("reporter_silent");
    expect(posts).toHaveLength(1);
  }, SLOW);

  it("stalled recovery: a stalled run that reports is live again; a late report after reporter_silent is ignored (MON-UNIT-038)", async () => {
    const posts = stubSlack();
    expect((await post({ run_key: "rk", status: "running", counts: { pulled: 10 } })).state).toBe("created");
    at(45 * MIN);
    const id = (await h.env.DB.prepare("SELECT id FROM lg_la_runs").first<{ id: number }>())!.id;
    expect(displayStatus(await run(id) as { status: string }, new Date())).toBe("stalled");
    expect((await post({ run_key: "rk", status: "running", counts: { pulled: 20 } })).state).toBe("updated");
    expect(displayStatus(await run(id) as { status: string }, new Date())).toBe("running");
    at(45 * MIN + 6 * HOUR - MIN);
    await h.tick();
    expect((await run(id)).status).toBe("running");
    at(45 * MIN + 6 * HOUR);
    await h.tick();
    expect(await run(id)).toMatchObject({ status: "failed", failure_code: "reporter_silent", alert_state: "sent" });
    expect(posts).toHaveLength(1);
    const late = await post({ run_key: "rk", status: "done", counts: { pulled: 20, loaded: 5 } });
    expect(late).toMatchObject({ state: "ignored_terminal", status: "failed", alert: "none" });
    expect(await run(id)).toMatchObject({ status: "failed", loaded: null });
    await h.tick();
    expect(posts).toHaveLength(1);
  }, SLOW);
});

describe("alert retry", () => {
  it("LA-SW-003 Slack 503 forever: attempts on the back-off ladder, dead after 5, no sixth post (MON-UNIT-035)", async () => {
    const posts = stubSlack(() => new Response("x", { status: 503 }));
    expect((await post({ run_key: "f", status: "failed", failure_code: "elv_out_of_credits" })).alert).toBe("retry");
    const id = (await h.env.DB.prepare("SELECT id FROM lg_la_runs").first<{ id: number }>())!.id;
    // Ladder FETCH_BACKOFF_MINUTES 1, 5, 15, 60: due at +1, +6, +21, +81 min.
    const steps: [number, number, string][] = [
      [MIN - 1000, 1, "pending"], [MIN, 2, "pending"], [5 * MIN, 2, "pending"], [6 * MIN, 3, "pending"],
      [21 * MIN - 1000, 3, "pending"], [21 * MIN, 4, "pending"], [81 * MIN, 5, "dead"], [300 * MIN, 5, "dead"],
    ];
    for (const [t, n, state] of steps) {
      at(t);
      await h.tick();
      expect({ t, posts: posts.length, state: (await run(id)).alert_state }).toEqual({ t, posts: n, state });
    }
    expect(await run(id)).toMatchObject({ alert_attempts: 5, alert_claimed_until: null });
    expect((await kinds(id)).filter((k) => k === "alert")).toHaveLength(5);
  }, 60_000);

  it("LA-SW-003 at most 5 alerts per tick; 410 -> dead at once (MON-UNIT-035)", async () => {
    const posts = stubSlack((n) => new Response("x", { status: n === 1 ? 410 : 200 }));
    const ids: number[] = [];
    for (let i = 0; i < 8; i++) ids.push(await seed(`p${i}`, { status: "failed", alert_state: "pending", claimed: -MIN, attempts: 1 }));
    await h.tick();
    expect(posts).toHaveLength(5);
    expect((await run(ids[0])).alert_state).toBe("dead");
    await h.tick();
    expect(posts).toHaveLength(8);
    await h.tick();
    expect(posts).toHaveLength(8);
    const states = await Promise.all(ids.map(async (id) => (await run(id)).alert_state));
    expect(states).toEqual(["dead", "sent", "sent", "sent", "sent", "sent", "sent", "sent"]);
  }, SLOW);

  it("LA-SW-003 a lease still held (alert_claimed_until in the future) is not posted", async () => {
    const posts = stubSlack();
    const id = await seed("held", { status: "failed", alert_state: "pending", claimed: 30_000, attempts: 1 });
    await runLeadAutomationSweep(h.env, new Date());
    expect(posts).toHaveLength(0);
    expect((await run(id)).alert_state).toBe("pending");
  }, SLOW);
});

describe("retention prune", () => {
  it("LA-SW-004 terminal runs > 180 d and their events are deleted; 179 d and running runs are kept (MON-UNIT-036)", async () => {
    stubSlack();
    const old = await seed("old", { status: "done", started: -181 * DAY });
    const keep = await seed("keep", { status: "done", started: -179 * DAY });
    const live = await seed("live", { origin: "engine", status: "running", started: -200 * DAY, heartbeat: -MIN });
    const ev = h.env.DB.prepare("INSERT INTO lg_la_run_events (run_id, kind, at) VALUES (?, 'created', ?)");
    await h.env.DB.batch([old, keep, live].map((id) => ev.bind(id, T0.toISOString())));
    await h.tick();
    const left = await h.env.DB.prepare("SELECT run_key FROM lg_la_runs ORDER BY id").all<{ run_key: string }>();
    expect(left.results.map((r) => r.run_key)).toEqual(["keep", "live"]);
    const evs = await h.env.DB.prepare("SELECT run_id FROM lg_la_run_events ORDER BY run_id").all<{ run_id: number }>();
    expect(evs.results.map((r) => r.run_id)).toEqual([keep, live]);
  }, SLOW);
});

describe("cron isolation", () => {
  it("LA-SW-005 a D1 error inside the sweep is logged and never rejects scheduled(); other minute jobs still run (MON-UNIT-037)", async () => {
    const posts = stubSlack();
    const old = new Date(T0.getTime() - 72 * HOUR).toISOString();
    await h.env.DB.prepare(
      `INSERT INTO sdr_ingest_rejections (hour_bucket, route, code, hits, last_at) VALUES (?, 'conversion', 'ancient', 1, ?)`,
    ).bind(old.slice(0, 13), old).run();
    await h.env.DB.prepare("DROP TABLE lg_la_runs").run();
    const logs = captureConsole();
    await expect(runLeadAutomationSweep(h.env, new Date())).resolves.toMatchObject({ silenced: 0, pruned: 0 });
    await expect(h.tick()).resolves.toBeUndefined();
    for (const pass of ["sweep_silent_failed", "sweep_alerts_failed", "sweep_prune_failed"]) {
      expect(logs.some((l) => l.includes(`sdr_lead_automation ${pass}`))).toBe(true);
    }
    // The rejection prune (another minute job, D1 only) ran in the same tick.
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ingest_rejections").first<{ n: number }>();
    expect(n!.n).toBe(0);
    expect(posts).toHaveLength(0);

    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const pos = (s: string) => src.indexOf(s);
    expect(pos("await runLeadAutomationSweep(env, new Date(controller.scheduledTime))")).toBeGreaterThan(0);
    expect(pos("await runColdCallLoad(env")).toBeLessThan(pos("await runLeadAutomationSweep(env"));
    expect(pos("await runLeadAutomationSweep(env")).toBeLessThan(pos("await runFleetSampling(env)"));
    expect(src).toMatch(/try \{\s*await runLeadAutomationSweep\(env, new Date\(controller\.scheduledTime\)\);\s*\} catch \(err\) \{\s*console\.warn\("lead automation sweep failed:"/);
  }, SLOW);

  it("LA-SW-005 the sweep is registered after every dedicated cron slot returned (minute cron only)", () => {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const sweep = src.indexOf("await runLeadAutomationSweep(env");
    const slots = [...src.matchAll(/if \(controller\.cron === \w+\)/g)].map((m) => m.index ?? 0);
    expect(slots.length).toBeGreaterThan(0);
    for (const at of slots) expect(at).toBeLessThan(sweep);
    expect(src.lastIndexOf("return;", sweep)).toBeGreaterThan(Math.max(...slots));
  });
});
