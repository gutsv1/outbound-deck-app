// LA-ING-001..018 + MON-UNIT-012..032 (ingest part) for Lead Automation
// Phase 1 task 3: POST /api/ingest/lead-load-run through the real router
// (createHarness, migrations 0001..0068), the forward-only upsert, the
// timeline events, the technology meter and the once-only Slack alert.
// Slack is stubbed by origin (helpers/slackstub); no test reaches Slack.
// The "a later tick sends it" half of LA-ING-016 drives the task-4 sweep.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { captureConsole, stubSlack } from "./helpers/slackstub";
import { handleLeadLoadRunIngest } from "../laruns";
import { handleLeadAutomationRun, handleLeadAutomationRuns } from "../laapi";

const LT = "lg-ingest-s3cr3t-token";
const PATH = "https://outbound-deck.test/api/ingest/lead-load-run";
const HOOK_LA = "https://hooks.slack.test/services/LA";
const HOOK_GATE = "https://hooks.slack.test/services/GATE";
const HOOK_URL = "https://hooks.slack.test/services/URL";
const CAMPAIGN = "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424";
const T0 = new Date("2026-12-03T21:00:00.000Z");

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  h.env.LEADGEN_INGEST_TOKEN = LT;
  h.env.SLACK_WEBHOOK_LEAD_AUTOMATION = HOOK_LA;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

interface ReqOpts { token?: string | null; method?: string; raw?: string; cookie?: string }

function request(body: unknown, o: ReqOpts = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = o.token === undefined ? LT : o.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (o.cookie) headers.Cookie = o.cookie;
  const method = o.method ?? "POST";
  const payload = method === "GET" ? undefined : o.raw ?? JSON.stringify(body);
  return new Request(PATH, { method, headers, body: payload });
}

/** Through the real router (no clock), or the handler at `now`. */
async function post(body: unknown, o: ReqOpts & { now?: Date } = {}) {
  const res = o.now
    ? await handleLeadLoadRunIngest(request(body, o), h.env, o.now)
    : await h.fetch(request(body, o));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const run = (key: string, extra: Record<string, unknown> = {}) => ({ run_key: key, status: "running", ...extra });

async function rows(): Promise<Record<string, unknown>[]> {
  return (await h.env.DB.prepare("SELECT * FROM lg_la_runs ORDER BY id").all()).results ?? [];
}
async function events(runId: number): Promise<Record<string, unknown>[]> {
  return (await h.env.DB.prepare("SELECT * FROM lg_la_run_events WHERE run_id = ? ORDER BY id").bind(runId).all()).results ?? [];
}
async function tech(): Promise<Record<string, unknown>[]> {
  return (await h.env.DB.prepare("SELECT * FROM lg_la_tech_usage ORDER BY period_start, tech").all()).results ?? [];
}
async function seedCampaign(id: string, name: string, brand = "CloudPeak", workspace = "westpeak") {
  await h.env.DB.prepare(
    `INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, fetched_at)
     VALUES (?, ?, ?, 'LEGACY', ?, 'BuiltWith', ?)`,
  ).bind(id, workspace, name, brand, T0.toISOString()).run();
}

describe("ingest access", () => {
  it("LA-ING-001 route works without a session, above the session gate (MON-UNIT-013)", async () => {
    const r = await post(run("k1"));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, state: "created", status: "running", alert: "none" });
    expect(await rows()).toHaveLength(1);
  });

  it("LA-ING-002 fails closed: unset secret, missing or wrong bearer -> 403 before the body (MON-UNIT-014)", async () => {
    expect((await post(run("k1"), { token: "wrong", raw: "{" })).body).toEqual({ ok: false, error: "unauthorized" });
    expect((await post(run("k1"), { token: null })).status).toBe(403);
    expect((await post(run("k1"), { token: "wrong", raw: "{" })).status).toBe(403);
    delete h.env.LEADGEN_INGEST_TOKEN;
    expect((await post(run("k1"))).status).toBe(403);
    expect((await post(run("k1"), { token: "" })).status).toBe(403);
    expect(await rows()).toHaveLength(0);
  });

  it("LA-ING-003 other ingest tokens are refused", async () => {
    h.env.AIDRAFT_INGEST_TOKEN = "aidraft-token";
    expect((await post(run("k1"), { token: TOKEN })).status).toBe(403);
    expect((await post(run("k1"), { token: "aidraft-token" })).status).toBe(403);
    expect(await rows()).toHaveLength(0);
  });

  it("LA-ING-004 method, size and JSON (MON-UNIT-015)", async () => {
    expect((await post(null, { method: "GET" })).body).toEqual({ ok: false, error: "method_not_allowed" });
    expect((await post(null, { method: "GET" })).status).toBe(405);
    const pad = (n: number) => {
      const base = JSON.stringify({ ...run("big"), pad: "" });
      return JSON.stringify({ ...run("big"), pad: "x".repeat(n - base.length) });
    };
    expect(Buffer.byteLength(pad(65536))).toBe(65536);
    expect((await post(null, { raw: pad(65536) })).status).toBe(200);
    const big = await post(null, { raw: pad(65537) });
    expect(big).toEqual({ status: 413, body: { ok: false, error: "too_large" } });
    expect(await post(null, { raw: "not json" })).toEqual({ status: 400, body: { ok: false, error: "invalid_json" } });
  });

  it("LA-ING-005 invalid bodies -> 400 invalid_run naming the field, no row (MON-UNIT-016)", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ status: "running" }, "run_key"],
      [run("k".repeat(129)), "run_key"],
      [run("la_x"), "run_key"],
      [run("k1", { status: "finished" }), "status"],
      [run("k1", { origin: "engine" }), "origin"],
      [run("k1", { counts: { pulled: -1 } }), "counts.pulled"],
    ];
    for (const [body, field] of cases) {
      expect(await post(body)).toEqual({ status: 400, body: { ok: false, error: "invalid_run", field } });
    }
    expect((await post([1, 2])).body).toMatchObject({ error: "invalid_run", field: "body" });
    expect(await rows()).toHaveLength(0);
  });
});

describe("ingest upsert", () => {
  it("LA-ING-006 first report creates one row with external defaults (MON-UNIT-017)", async () => {
    const a = await post(run("k1", { stage: "pulling" }), { now: T0 });
    expect(a.body).toMatchObject({ ok: true, state: "created", status: "running" });
    const b = await post({ run_key: "k2", status: "done" }, { now: T0 });
    const [r1, r2] = await rows();
    expect(r1).toMatchObject({
      id: a.body.run_id, origin: "script", trigger: "external", rule_id: null, source: "other",
      started_at: T0.toISOString(), heartbeat_at: T0.toISOString(), finished_at: null, stage: "pulling",
      technologies_json: "[]", countries_json: "[]", alert_state: null,
    });
    expect(r2).toMatchObject({ id: b.body.run_id, status: "done", finished_at: T0.toISOString() });
    expect((await events(r1.id as number)).map((e) => e.kind)).toEqual(["created"]);
    expect((await events(r2.id as number)).map((e) => e.kind)).toEqual(["created", "finished"]);
  });

  it("LA-ING-007 same body twice -> one row, unchanged, heartbeat moved (MON-UNIT-018)", async () => {
    const body = run("k1", { counts: { pulled: 10 } });
    await post(body, { now: T0 });
    const t1 = new Date(T0.getTime() + 60_000);
    const second = await post(body, { now: t1 });
    expect(second.body).toMatchObject({ state: "unchanged", status: "running" });
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0].heartbeat_at).toBe(t1.toISOString());
    expect((await events(all[0].id as number)).map((e) => e.kind)).toEqual(["created"]);
  });

  it("LA-ING-008 progress replaces counts and stage, one reported event each (MON-UNIT-019)", async () => {
    await post(run("k1", { stage: "pulling", counts: { pulled: 100 } }), { now: T0 });
    const r = await post(run("k1", { stage: "filtering", counts: { pulled: 900 } }), { now: new Date(T0.getTime() + 5000) });
    expect(r.body).toMatchObject({ state: "updated", status: "running" });
    const [row] = await rows();
    expect(row).toMatchObject({ pulled: 900, stage: "filtering", heartbeat_at: "2026-12-03T21:00:05.000Z" });
    expect((await events(row.id as number)).map((e) => e.kind)).toEqual(["created", "reported"]);
  });

  it("task 8: verify_breakdown + load_breakdown are stored, compared and shown in the detail", async () => {
    const vb = { ok: 1012, invalid: 30 };
    const lb = { duplicated_leads: 31, in_blocklist: 9 };
    await post(run("kb", { stage: "verifying", verify_breakdown: vb }), { now: T0 });
    const same = await post(run("kb", { stage: "verifying", verify_breakdown: { invalid: 30, ok: 1012 } }), { now: T0 });
    expect(same.body.state).toBe("unchanged");
    const fin = await post({ run_key: "kb", status: "done", verify_breakdown: vb, load_breakdown: lb }, { now: T0 });
    expect(fin.body).toMatchObject({ state: "updated", status: "done" });
    const [row] = await rows();
    expect(JSON.parse(row.verify_json as string)).toEqual(vb);
    expect(JSON.parse(row.load_json as string)).toEqual(lb);
    const again = await post({ run_key: "kb", status: "done", verify_breakdown: vb, load_breakdown: lb }, { now: T0 });
    expect(again.body.state).toBe("unchanged");
    const d = await (await handleLeadAutomationRun(h.env, String(row.id), T0)).json() as {
      run: { verify_breakdown: { result: string; count: number }[]; load_rows: { key: string; count: number }[] } };
    expect(d.run.verify_breakdown.map((v) => [v.result, v.count])).toEqual([["ok", 1012], ["invalid", 30]]);
    expect(d.run.load_rows.map((v) => [v.key, v.count])).toEqual([["duplicated_leads", 31], ["in_blocklist", 9]]);
  });

  it("LA-ING-009 terminal runs never change: ignored_terminal, no event, no Slack (MON-UNIT-020)", async () => {
    const posts = stubSlack();
    for (const status of ["done", "partial", "failed", "skipped"]) {
      const key = `t-${status}`;
      await post({ run_key: key, status, counts: { loaded: 3 } }, { now: T0 });
      const before = (await rows()).find((r) => r.run_key === key)!;
      const nEvents = (await events(before.id as number)).length;
      const nPosts = posts.length;
      const other = status === "failed" ? "done" : "failed";
      for (const body of [run(key), { run_key: key, status: other, failure_code: "x" }]) {
        const r = await post(body, { now: new Date(T0.getTime() + 60_000) });
        expect(r).toEqual({ status: 200, body: { ok: true, run_id: before.id, state: "ignored_terminal", status, alert: "none" } });
      }
      expect((await rows()).find((r) => r.run_key === key)).toEqual(before);
      expect(await events(before.id as number)).toHaveLength(nEvents);
      expect(posts.length).toBe(nPosts);
    }
  });

  it("LA-ING-010 omitted counters are stored null, never 0 (MON-UNIT-021)", async () => {
    await post(run("k1", { counts: { pulled: 5 } }));
    const [row] = await rows();
    expect(row).toMatchObject({
      pulled: 5, filtered_out: null, eligible: null, verified: null, loaded: null, skipped_existing: null, load_failed: null,
    });
    // ...and the read API hands them on as null, not 0 (the page shows the em dash).
    const list = await (await handleLeadAutomationRuns(h.env, new URL("https://outbound-deck.test/api/lead-automation/runs"))).json() as { runs: { counts: unknown }[] };
    expect(list.runs[0].counts).toEqual({
      pulled: 5, filtered_out: null, eligible: null, verified: null, loaded: null, skipped_existing: null, load_failed: null,
    });
  });

  it("LA-ING-011 known campaign snapshot wins over the body; unknown id keeps the body (MON-UNIT-022)", async () => {
    await seedCampaign(CAMPAIGN, "LEGACY · CloudPeak · BuiltWith");
    const unknown = "00000000-0000-4000-8000-000000000000";
    await post(run("k1", { campaign_id: CAMPAIGN, campaign_name: "Wrong", workspace: "other", brand: "inlume" }));
    await post(run("k2", { campaign_id: unknown, campaign_name: "Theirs", workspace: "plq", brand: "pelicaniq" }));
    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET name = 'Renamed' WHERE campaign_id = ?").bind(CAMPAIGN).run();
    await post(run("k1", { campaign_id: CAMPAIGN, counts: { pulled: 1 } }));
    const [a, b] = await rows();
    expect(a).toMatchObject({ campaign_name: "LEGACY · CloudPeak · BuiltWith", workspace: "westpeak", brand: "cloudpeak", pulled: 1 });
    expect(b).toMatchObject({ campaign_id: unknown, campaign_name: "Theirs", workspace: "plq", brand: "pelicaniq" });
  });

  it("LA-ING-012 unknown keys ignored; failure_reason cut to 500 (MON-UNIT-023)", async () => {
    const r = await post({ ...run("k1"), foo: 1, nested: { a: 1 }, failure_reason: "r".repeat(2000) });
    expect(r.status).toBe(200);
    expect(((await rows())[0].failure_reason as string).length).toBe(500);
  });

  it("malformed timestamps fall back to receipt time, never a 4xx (MON-UNIT-032)", async () => {
    expect((await post(run("k1", { started_at: "yesterday" }), { now: T0 })).status).toBe(200);
    const t1 = new Date(T0.getTime() + 3_600_000);
    expect((await post({ run_key: "k1", status: "done", finished_at: "2026-13-40" }, { now: t1 })).status).toBe(200);
    const [row] = await rows();
    expect(row).toMatchObject({ started_at: T0.toISOString(), finished_at: t1.toISOString(), status: "done" });
    await post({ run_key: "k2", status: "done", started_at: "2026-12-03T20:00:00Z", finished_at: "2026-12-03T20:30:00Z" }, { now: t1 });
    expect((await rows())[1]).toMatchObject({ started_at: "2026-12-03T20:00:00.000Z", finished_at: "2026-12-03T20:30:00.000Z" });
  });
});

describe("ingest resilience", () => {
  it("event cap: 100 progress reports keep <= 60 events, created + latest kept (MON-UNIT-012)", { timeout: 60_000 }, async () => {
    for (let i = 1; i <= 100; i++) {
      await post(run("k1", { counts: { pulled: i } }), { now: new Date(T0.getTime() + i * 1000) });
    }
    const [row] = await rows();
    const evs = await events(row.id as number);
    expect(evs.length).toBeLessThanOrEqual(60);
    expect(evs[0].kind).toBe("created");
    expect(JSON.parse(evs[evs.length - 1].detail_json as string).counts.pulled).toBe(100);
    // GET /runs/:id answers the whole capped timeline in one page.
    const res = await handleLeadAutomationRun(h.env, String(row.id), new Date(T0.getTime() + 101_000));
    const d = await res.json() as { events: { kind: string; text: string }[] };
    expect(res.status).toBe(200);
    expect(d.events).toHaveLength(evs.length);
    expect(d.events[0].kind).toBe("created");
    expect(d.events[d.events.length - 1].text).toBe("100 pulled.");
  });

  it("lead_automation_unavailable: missing table -> 503, then 200 created once it exists (MON-UNIT-030)", async () => {
    await h.env.DB.prepare("ALTER TABLE lg_la_runs RENAME TO lg_la_runs_gone").run();
    expect(await post(run("k1"))).toEqual({ status: 503, body: { ok: false, error: "lead_automation_unavailable" } });
    await h.env.DB.prepare("ALTER TABLE lg_la_runs_gone RENAME TO lg_la_runs").run();
    expect((await post(run("k1"))).body).toMatchObject({ state: "created" });
  });

  it("concurrent identical failed reports -> one row, one Slack post (MON-UNIT-031)", async () => {
    const posts = stubSlack();
    const body = { run_key: "k1", status: "failed", failure_code: "elv_auth" };
    const [a, b] = await Promise.all([post(body), post(body)]);
    expect([a.body.state, b.body.state].sort()).toEqual(["created", "unchanged"]);
    expect(await rows()).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });
});

describe("ingest alerts", () => {
  it("LA-ING-013 failed posts exactly one alert, re-sent body posts none (MON-UNIT-024)", async () => {
    const posts = stubSlack();
    const body = { run_key: "k1", status: "failed", stage: "verifying", campaign_name: "LEGACY · X", counts: { pulled: 3900 } };
    expect((await post(body)).body).toMatchObject({ state: "created", alert: "sent" });
    expect((await post(body)).body).toMatchObject({ state: "unchanged", alert: "none" });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(HOOK_LA);
    expect(posts[0].text).toContain(":x: *Lead load failed* — LEGACY · X");
    expect(posts[0].text).toContain("(reported)");
    expect(posts[0].text).toContain(`https://outbound-deck.test/lead-automation?run=${(await rows())[0].id}`);
    expect((await rows())[0]).toMatchObject({ alert_state: "sent", alert_attempts: 1, failure_code: "reported" });
  });

  it("LA-ING-013 a running run that later fails alerts once", async () => {
    const posts = stubSlack();
    await post(run("k1"));
    expect((await post({ run_key: "k1", status: "failed", failure_code: "elv_auth" })).body).toMatchObject({ state: "updated", alert: "sent" });
    expect(posts).toHaveLength(1);
  });

  it("LA-ING-014 partial with a code alerts; partial without, done and skipped do not (MON-UNIT-025)", async () => {
    const posts = stubSlack();
    expect((await post({ run_key: "p1", status: "partial", failure_code: "instantly_rejected" })).body.alert).toBe("sent");
    expect((await post({ run_key: "p2", status: "partial" })).body.alert).toBe("none");
    expect((await post({ run_key: "d1", status: "done" })).body.alert).toBe("none");
    expect((await post({ run_key: "s1", status: "skipped" })).body.alert).toBe("none");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain(":warning: *Lead load partly failed*");
  });

  it("LA-ING-015 webhook precedence; none -> unconfigured, run stored (MON-UNIT-026)", async () => {
    const posts = stubSlack();
    const logs = captureConsole();
    h.env.SLACK_WEBHOOK_LEAD_GATE = HOOK_GATE;
    h.env.SLACK_WEBHOOK_URL = HOOK_URL;
    await post({ run_key: "a", status: "failed" });
    h.env.SLACK_WEBHOOK_LEAD_AUTOMATION = "  ";
    await post({ run_key: "b", status: "failed" });
    delete h.env.SLACK_WEBHOOK_LEAD_GATE;
    await post({ run_key: "c", status: "failed" });
    delete h.env.SLACK_WEBHOOK_URL;
    const d = await post({ run_key: "d", status: "failed" });
    expect(posts.map((p) => p.url)).toEqual([HOOK_LA, HOOK_GATE, HOOK_URL]);
    expect(d.body).toMatchObject({ ok: true, state: "created", alert: "unconfigured" });
    expect((await rows())[3]).toMatchObject({ run_key: "d", alert_state: "unconfigured" });
    expect(logs.some((l) => l.includes("sdr_lead_automation alert_unconfigured"))).toBe(true);
  });

  it("LA-ING-016 Slack 503 -> retry + pending with back-off; 404 -> dead (MON-UNIT-027)", async () => {
    const posts = stubSlack((n) => new Response("x", { status: n === 1 ? 503 : 404 }));
    expect((await post({ run_key: "a", status: "failed" }, { now: T0 })).body.alert).toBe("retry");
    expect((await post({ run_key: "b", status: "failed" }, { now: T0 })).body.alert).toBe("dead");
    const [a, b] = await rows();
    expect(a).toMatchObject({ alert_state: "pending", alert_attempts: 1, alert_claimed_until: "2026-12-03T21:01:00.000Z" });
    expect(b).toMatchObject({ alert_state: "dead", alert_attempts: 1 });
    expect(posts).toHaveLength(2);
    expect((await events(b.id as number)).map((e) => e.kind)).toEqual(["created", "finished", "alert"]);
  });

  it("LA-ING-016 a later tick sends the pending alert; the dead one is never retried (MON-UNIT-027)", async () => {
    let slack = 503;
    const posts = stubSlack((n) => new Response("x", { status: n === 2 ? 404 : slack }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      expect((await post({ run_key: "a", status: "failed" })).body.alert).toBe("retry");
      expect((await post({ run_key: "b", status: "failed" })).body.alert).toBe("dead");
      slack = 200;
      await h.tick(); // still inside the 1-minute back-off: nothing
      expect(posts).toHaveLength(2);
      vi.setSystemTime(new Date(T0.getTime() + 60_000));
      await h.tick();
      await h.tick();
      const [a, b] = await rows();
      expect(a).toMatchObject({ alert_state: "sent", alert_attempts: 2 });
      expect(b).toMatchObject({ alert_state: "dead", alert_attempts: 1 });
      expect(posts.map((p) => p.text.includes(`run=${a.id}`))).toEqual([true, false, true]);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});

describe("ingest technology meter and secrets", () => {
  it("LA-ING-017 builtwith techs meter once per tech per period (MON-UNIT-028)", async () => {
    const bw = (key: string, techs: string[]) => run(key, { source: "builtwith", technologies: techs });
    await post(bw("a", ["Shopify", "WooCommerce-Checkout"]), { now: T0 });
    expect(await tech()).toEqual([
      { period_start: "2026-12-01", tech: "Shopify", first_used_at: T0.toISOString(), calls: 1, via: "reported" },
      { period_start: "2026-12-01", tech: "WooCommerce-Checkout", first_used_at: T0.toISOString(), calls: 1, via: "reported" },
    ]);
    await post(bw("a", ["Shopify", "WooCommerce-Checkout"]), { now: T0 });
    await post(bw("b", ["Shopify"]), { now: T0 });
    await post(run("c", { source: "storeleads", technologies: ["Magento"] }), { now: T0 });
    await post(run("d", { technologies: ["Magento"] }), { now: T0 });
    const t = await tech();
    expect(t).toHaveLength(2);
    expect(t.find((r) => r.tech === "Shopify")!.calls).toBe(2);
    // Renewal on the 5th: Dec 4 is still in the Nov 5 period, Dec 5 opens a new one.
    await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_at) VALUES ('lead_automation.bw_period_day', '5', ?)")
      .bind(T0.toISOString()).run();
    await post(bw("e", ["Shopify"]), { now: new Date("2026-12-04T12:00:00Z") });
    await post(bw("f", ["Shopify"]), { now: new Date("2026-12-05T00:00:00Z") });
    expect((await tech()).map((r) => `${r.period_start} ${r.tech}`)).toEqual([
      "2026-11-05 Shopify", "2026-12-01 Shopify", "2026-12-01 WooCommerce-Checkout", "2026-12-05 Shopify",
    ]);
  });

  it("LA-ING-018 the bearer is never stored or logged; failure_reason stored as sent (MON-UNIT-029)", async () => {
    stubSlack();
    const logs = captureConsole();
    await post({ run_key: "k1", status: "failed", failure_reason: "ELV said no" });
    await post(run("k2"), { token: "wrong-token" });
    await post(run("k3"), { raw: "{" });
    const stored = JSON.stringify([await rows(), await events(1)]);
    expect(stored).toContain("ELV said no");
    for (const hay of [stored, logs.join("\n")]) {
      expect(hay).not.toContain(LT);
      expect(hay).not.toContain("wrong-token");
    }
  });
});
