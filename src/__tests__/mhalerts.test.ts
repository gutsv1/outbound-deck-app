// TASK-004-007 -- src/mhalerts.ts queue + flush through Miniflare D1 (all
// migrations incl. 0029 claim columns) with Slack stubbed by origin (helpers/slackstub).
// ALERT-AL-U-001, ALERT-FLUSH-INT-001..004, ALERT-CFG-INT-001..003,
// ALERT-SLK-INT-001..004, MH-AL-U-001/004/006/007. No real Slack call.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushAlerts, queueAlert, alertKeys, type MhAlertKind } from "../mhalerts";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { MH_HOOK, SECRET_MARK, captureConsole, slackTimeout, stubSlack } from "./helpers/slackstub";

/** Fresh Miniflare per case (~2 s alone): keep full-suite load from tripping
 *  the 5 s default (cf. BD-W-002). */
const SLOW = 30_000;

let h: Harness;
let env: Env;
const T0 = new Date("2026-11-01T12:00:00.000Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

beforeEach(async () => {
  h = await createHarness();
  env = { ...h.env, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK };
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

async function rows(): Promise<Record<string, unknown>[]> {
  return (await h.env.DB.prepare(
    "SELECT id, dedupe_key, kind, state, attempts, sent_at, last_error, claimed_by, claimed_until FROM sdr_mh_alerts ORDER BY id",
  ).all<Record<string, unknown>>()).results ?? [];
}
const red = (domain: string, now = T0) =>
  queueAlert(env, "domain_red", alertKeys.domainRed(domain, "2026-11-01T11:00:00.000Z"),
    { domain, lane: "westi", workspace: "westpeak", score: 30, reasons: ["DMARC missing"] }, now);
const spike = (ws = "salescanyon", now = T0) =>
  queueAlert(env, "send_spike", alertKeys.spike(ws, now),
    { workspace: ws, attempts: 14, failed: 9, window_min: 60, top_errors: [{ code: "instantly_404", n: 7 }] }, now);

describe("queueAlert", () => {
  it("ALERT-AL-U-001 / MH-AL-U-001: one row per dedupe key however often it is called; a new red episode is a new key", async () => {
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) results.push(await red("westpeakorder.example", at(i)));
    expect(results).toEqual([true, false, false, false, false]);
    const k2 = alertKeys.domainRed("westpeakorder.example", "2026-11-02T09:00:00.000Z");
    expect(await queueAlert(env, "domain_red", k2, { domain: "westpeakorder.example" }, at(60))).toBe(true);
    expect((await rows()).map((r) => [r.kind, r.state, r.attempts])).toEqual([
      ["domain_red", "pending", 0], ["domain_red", "pending", 0],
    ]);
  }, SLOW);

  it("never throws: a failing D1 write returns false (the reply hop must not break)", async () => {
    const logs = captureConsole();
    const broken = { ...env, DB: { prepare: () => { throw new Error("D1_ERROR: no such table"); } } } as unknown as Env;
    await expect(queueAlert(broken, "spam_report" as MhAlertKind, "spam:a@b.com:e1", {})).resolves.toBe(false);
    expect(logs.join("\n")).toContain("queue_failed");
  }, SLOW);
});

describe("flushAlerts -- batching", () => {
  it("ALERT-FLUSH-INT-001 / MH-AL-U-004: alerts wait 15 min from the oldest, then go out as ONE message", async () => {
    const posts = stubSlack();
    await red("a.com", at(0));
    await red("b.com", at(5));
    await red("c.com", at(10));
    expect((await flushAlerts(env, at(10))).outcome).toBe("waiting");
    expect((await flushAlerts(env, at(14.99))).outcome).toBe("waiting");
    expect(posts).toHaveLength(0);
    expect(await flushAlerts(env, at(15))).toEqual({ outcome: "sent", rows: 3, status: 200 });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(MH_HOOK);
    expect(posts[0].method).toBe("POST");
    for (const d of ["a.com", "b.com", "c.com"]) expect(posts[0].text).toContain(`*RED* ${d}`);
    expect((await rows()).map((r) => [r.state, r.attempts, r.sent_at, r.claimed_by, r.claimed_until]))
      .toEqual(Array(3).fill(["sent", 1, at(15).toISOString(), null, null]));
    expect((await flushAlerts(env, at(16))).outcome).toBe("idle");
    expect(posts).toHaveLength(1);
  }, SLOW);

  it("ALERT-FLUSH-INT-002: a spike flushes everything pending at once; folded lines are still marked sent", async () => {
    const posts = stubSlack();
    for (let i = 0; i < 13; i++) await red(`d${i}.com`);
    expect((await flushAlerts(env, at(1))).outcome).toBe("waiting");
    await spike("salescanyon", at(1));
    expect(await flushAlerts(env, at(1))).toEqual({ outcome: "sent", rows: 14, status: 200 });
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("\n…and 4 more\n");
    expect(posts[0].text.startsWith(":rotating_light: *Mailbox health — 13 domains red, 1 send spike*\n")).toBe(true);
    expect((await rows()).every((r) => r.state === "sent")).toBe(true);
  }, SLOW);

  it("ALERT-FLUSH-INT-004: the flush ignores sweep state (running / abandoned sweeps change nothing)", async () => {
    const posts = stubSlack();
    await h.env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, status) VALUES (?, 'running'), (?, 'abandoned')")
      .bind(T0.toISOString(), T0.toISOString()).run();
    await spike();
    expect((await flushAlerts(env, T0)).outcome).toBe("sent");
    expect(posts).toHaveLength(1);
  }, SLOW);
});

/** Holds every flush at its CLAIM statement until `parties` flushes got
 *  there, so both have already passed the due check (the real race). */
function claimBarrier(db: D1Database, parties: number): D1Database {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  return new Proxy(db, {
    get(t, k) {
      if (k !== "prepare") {
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      }
      return (sql: string) => {
        const st = t.prepare(sql);
        if (!sql.includes("SET claimed_by = ?, claimed_until = ?")) return st;
        return { bind: (...a: unknown[]) => {
          const b = st.bind(...a);
          return { all: async () => { if (++arrived >= parties) open(); await gate; return b.all(); } };
        } };
      };
    },
  });
}

describe("flushAlerts -- overlapping flushes (GAP-ALERT-7)", () => {
  it("ALERT-FLUSH-INT-003: two flushes that both pass the due check claim disjointly -> exactly one POST", async () => {
    const posts = stubSlack();
    await spike("salescanyon");
    await spike("westpeak");
    const raced = { ...env, DB: claimBarrier(h.env.DB, 2) };
    const out = await Promise.all([flushAlerts(raced, T0), flushAlerts(raced, T0)]);
    expect(out.map((o) => o.outcome).sort()).toEqual(["busy", "sent"]);
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("2 send spikes");
    expect((await rows()).map((r) => [r.state, r.attempts])).toEqual([["sent", 1], ["sent", 1]]);
  }, SLOW);

  it("ALERT-FLUSH-INT-003: a slow Slack post overlapping the next tick is never re-posted; a dead flush's lease expires", async () => {
    let release!: (r: Response) => void;
    const posts = stubSlack((n) => (n === 1 ? new Promise<Response>((r) => { release = r; }) : new Response("ok")));
    await spike();
    const first = flushAlerts(env, T0);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect((await rows())[0].claimed_by).toEqual(expect.any(String));
    expect((await flushAlerts(env, at(1))).outcome).toBe("idle");
    expect(posts).toHaveLength(1);
    // Queued while the post is in flight: not in that message, so it must NOT settle as sent.
    await red("late.com", at(1));
    release(new Response("ok"));
    expect((await first).outcome).toBe("sent");
    expect(posts).toHaveLength(1);
    expect((await rows()).map((r) => r.state)).toEqual(["sent", "pending"]);
    expect((await flushAlerts(env, at(16))).outcome).toBe("sent");
    expect(posts[1].text).toContain("*RED* late.com");
    expect(posts[1].text).not.toContain("*SPIKE*");

    // A flush that died after claiming: its rows wait for the lease, then go out once.
    await spike("inlume", at(2));
    await h.env.DB.prepare("UPDATE sdr_mh_alerts SET claimed_by = 'dead', claimed_until = ? WHERE state = 'pending'")
      .bind(at(7).toISOString()).run();
    stubSlack();
    expect((await flushAlerts(env, at(6))).outcome).toBe("idle");
    expect((await flushAlerts(env, at(7))).outcome).toBe("sent");
  }, SLOW);
});

describe("flushAlerts -- configuration", () => {
  it.each([["unset", undefined], ["blank", "   "]])(
    "ALERT-CFG-INT-001 / MH-AL-U-006: secret %s -> no Slack fetch, rows unconfigured, logged without a URL",
    async (_l, value) => {
      const posts = stubSlack();
      const logs = captureConsole();
      await spike();
      const e = { ...env, SLACK_WEBHOOK_MAILBOX_HEALTH: value };
      expect(await flushAlerts(e, T0)).toEqual({ outcome: "unconfigured", rows: 1 });
      expect(posts).toHaveLength(0);
      expect((await rows()).map((r) => [r.state, r.attempts, r.claimed_by])).toEqual([["unconfigured", 0, null]]);
      const line = logs.find((l) => l.includes('"delivered":false'));
      expect(line).toBe(`sdr_mh_alert {"delivered":false,"kind":"send_spike","key":"${alertKeys.spike("salescanyon", T0)}"}`);
    }, SLOW);

  it("ALERT-CFG-INT-003: setting the secret later delivers NEW alerts and never replays unconfigured rows", async () => {
    const posts = stubSlack();
    await spike("salescanyon");
    await flushAlerts({ ...env, SLACK_WEBHOOK_MAILBOX_HEALTH: undefined }, T0);
    await spike("westpeak", at(5));
    expect((await flushAlerts(env, at(5))).outcome).toBe("sent");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain("*SPIKE* westpeak");
    expect(posts[0].text).not.toContain("*SPIKE* salescanyon");
    expect((await rows()).map((r) => r.state)).toEqual(["unconfigured", "sent"]);
  }, SLOW);

  it("ALERT-CFG-INT-002 / MH-AL-U-007: alerts go ONLY to SLACK_WEBHOOK_MAILBOX_HEALTH", async () => {
    const posts = stubSlack();
    const e = { ...env,
      SLACK_WEBHOOK_URL: "https://hooks.slack.test/services/OTHER/status",
      SLACK_WEBHOOK_BOOKINGS_OUTBOUND: "https://hooks.slack.test/services/OTHER/bookings",
      SLACK_WEBHOOK_BOOKINGS_NODEAL: "https://hooks.slack.test/services/OTHER/nodeal" };
    await spike();
    await flushAlerts(e, T0);
    await flushAlerts({ ...e, SLACK_WEBHOOK_MAILBOX_HEALTH: undefined }, at(1));
    expect(posts.map((p) => p.url)).toEqual([MH_HOOK]);
    const src = readFileSync(new URL("../mhalerts.ts", import.meta.url), "utf8");
    expect(src.match(/SLACK_WEBHOOK_[A-Z_]+/g)?.filter((s) => s !== "SLACK_WEBHOOK_MAILBOX_HEALTH")).toEqual([]);
  }, SLOW);
});

describe("flushAlerts -- Slack failures", () => {
  it("ALERT-SLK-INT-001 / MH-AL-U-006: 5xx and 429 retry up to 3 attempts with backoff (S5), then failed; a healthy sink gets the next one", async () => {
    const codes = [500, 429, 503];
    const posts = stubSlack((n) => (n <= 3 ? new Response("boom", { status: codes[n - 1] }) : new Response("ok")));
    await spike();
    expect((await flushAlerts(env, at(0))).outcome).toBe("retry");
    expect((await rows()).map((r) => [r.state, r.attempts, r.claimed_by])).toEqual([["pending", 1, null]]);
    // S5 (code review): backoff 5 min, then 10 min; nothing is posted between.
    expect((await rows())[0].claimed_until).toBe(at(5).toISOString());
    expect((await flushAlerts(env, at(1))).outcome).toBe("idle");
    expect((await flushAlerts(env, at(4))).outcome).toBe("idle");
    expect(posts).toHaveLength(1);
    expect((await flushAlerts(env, at(5))).outcome).toBe("retry");
    expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 2, last_error: "slack_429: boom" });
    expect((await rows())[0].claimed_until).toBe(at(15).toISOString());
    expect((await flushAlerts(env, at(14))).outcome).toBe("idle");
    expect((await flushAlerts(env, at(15))).outcome).toBe("retry");
    expect((await rows())[0]).toMatchObject({ state: "failed", attempts: 3, last_error: "slack_503: boom", claimed_until: null });
    expect((await flushAlerts(env, at(16))).outcome).toBe("idle");
    expect(posts).toHaveLength(3);
    await spike("westpeak", at(17));
    expect((await flushAlerts(env, at(17))).outcome).toBe("sent");
    expect(posts[3].text).toContain("*SPIKE* westpeak");
    expect(posts[3].text).not.toContain("*SPIKE* salescanyon");
  }, SLOW);

  it.each([403, 404, 410])("ALERT-SLK-INT-002 (A1): Slack %i is terminal after ONE try", async (status) => {
    const posts = stubSlack(() => new Response("invalid_token", { status }));
    const logs = captureConsole();
    await spike();
    expect(await flushAlerts(env, T0)).toEqual({ outcome: "failed", rows: 1, status });
    expect((await rows())[0]).toMatchObject({ state: "failed", attempts: 1, claimed_by: null,
      last_error: `slack_${status}: invalid_token (terminal)` });
    expect((await flushAlerts(env, at(1))).outcome).toBe("idle");
    expect(posts).toHaveLength(1);
    expect(logs.some((l) => l.startsWith("sdr_mh_alert_dead "))).toBe(true);
  }, SLOW);

  it.each([["timeout", slackTimeout()], ["network", new TypeError("fetch failed")]])(
    "ALERT-SLK-INT-003: a Slack %s counts as one attempt and the flush returns normally",
    async (_l, err) => {
      stubSlack(() => err);
      await spike();
      expect(await flushAlerts(env, T0)).toEqual({ outcome: "retry", rows: 1, status: 0 });
      expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 1, claimed_by: null });
      expect(String((await rows())[0].last_error)).toMatch(/^slack_(timeout|network)/);
    }, SLOW);

  it("ALERT-SLK-INT-004: the webhook URL never appears in logs or D1 (success, 5xx echoing it, terminal, unconfigured)", async () => {
    const logs = captureConsole();
    const replies = [new Response(`no_service ${MH_HOOK}`, { status: 500 }), new Response("ok"),
      new Response(`gone ${MH_HOOK}`, { status: 410 })];
    stubSlack((n) => replies[n - 1]);
    await spike("salescanyon", at(0));
    await flushAlerts(env, at(0));
    await flushAlerts(env, at(5)); // S5: the retry waits 5 min
    await spike("westpeak", at(6));
    await flushAlerts(env, at(6));
    await spike("inlume", at(7));
    await flushAlerts({ ...env, SLACK_WEBHOOK_MAILBOX_HEALTH: undefined }, at(7));
    expect((await rows()).map((r) => r.state)).toEqual(["sent", "failed", "unconfigured"]);
    const dump = JSON.stringify((await h.env.DB.prepare("SELECT * FROM sdr_mh_alerts").all()).results);
    expect(dump).not.toContain(SECRET_MARK);
    expect(dump).not.toContain("hooks.slack");
    expect(logs.length).toBeGreaterThan(3);
    expect(logs.join("\n")).not.toContain(SECRET_MARK);
  }, SLOW);
});
