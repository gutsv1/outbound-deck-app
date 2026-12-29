// Lead Automation Phase 1 flows across routes and the minute cron (spec 8.4):
// ingest through the real router, then h.tick() drives the real
// scheduled(), under a pinned clock (fake Date only). Slack is stubbed by
// origin; no test reaches Slack. Task 4 adds MON-INT-003; task 5 adds the
// read-route flows MON-INT-002/004/006 (GETs as an admin session).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubSlack } from "./helpers/slackstub";

const LT = "lg-ingest-s3cr3t-token";
const HOOK = "https://hooks.slack.test/services/LA";
const T0 = new Date("2026-12-03T21:00:00.000Z");

let h: AuthHarness;
let admin: string;
const BASE = "https://outbound-deck.test"; // harness APP_BASE_URL

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = LT;
  h.env.SLACK_WEBHOOK_LEAD_AUTOMATION = HOOK;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/lead-load-run", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${LT}` },
    body: JSON.stringify(body),
  }));
  return (await res.json()) as Record<string, unknown>;
}

describe("Slack down at report time (flow 8.4)", () => {
  it("MON-INT-003 the next due minute tick delivers the alert without the loader re-sending", async () => {
    let status = 503;
    const posts = stubSlack(() => new Response("x", { status }));
    const r = await post({ run_key: "int3", status: "failed", stage: "verifying", campaign_name: "Camp X",
      failure_code: "elv_out_of_credits", counts: { pulled: 100, filtered_out: 20 } });
    expect(r).toMatchObject({ ok: true, state: "created", alert: "retry" });
    status = 200;
    for (const ms of [60_000, 120_000, 180_000]) {
      vi.setSystemTime(new Date(T0.getTime() + ms));
      await h.tick();
    }
    expect(posts).toHaveLength(2);
    expect(posts[1].text).toBe(posts[0].text);
    expect(posts[1].text).toContain("Camp X");
    expect(posts[1].text).toContain(`/lead-automation?run=${r.run_id}`);
    const row = await h.env.DB.prepare("SELECT alert_state, alert_attempts FROM lg_la_runs WHERE id = ?")
      .bind(r.run_id).first();
    expect(row).toEqual({ alert_state: "sent", alert_attempts: 2 });
    const ev = await h.env.DB.prepare(
      "SELECT detail_json FROM lg_la_run_events WHERE run_id = ? AND kind = 'alert' ORDER BY id",
    ).bind(r.run_id).all<{ detail_json: string }>();
    expect(ev.results.map((e) => JSON.parse(e.detail_json).result)).toEqual(["retry", "sent"]);
  }, 30_000);
});

type Json = Record<string, any>;
const MIN = 60_000;
const at = (ms: number) => vi.setSystemTime(new Date(T0.getTime() + ms));
async function get(path: string): Promise<{ status: number; body: Json }> {
  const res = await h.api("GET", path, { cookie: admin });
  return { status: res.status, body: (await res.json()) as Json };
}

describe("read routes over real reports (flows 8.2 / 8.4)", () => {
  it("MON-INT-002 a failed report produces a Slack card with campaign, stage, reason and a run link; the list row is alerted", async () => {
    const posts = stubSlack(() => new Response("ok", { status: 200 }));
    const r = await post({ run_key: "int2", status: "failed", stage: "verifying", campaign_name: "LEGACY · CloudPeak · BuiltWith",
      failure_code: "elv_out_of_credits", counts: { pulled: 3900, filtered_out: 2688, eligible: 1212, loaded: 0 } });
    expect(r).toMatchObject({ ok: true, state: "created", alert: "sent" });
    expect(posts).toHaveLength(1);
    const { body } = await get("/api/lead-automation/runs");
    const row = body.runs.find((x: Json) => x.id === r.run_id);
    const text = posts[0].text;
    for (const part of ["LEGACY · CloudPeak · BuiltWith", "stage: Verifying", row.failure_text, "(elv_out_of_credits)",
      "Pulled 3,900", "Filtered out 2,688", "Loaded 0", `${BASE}/lead-automation?run=${r.run_id}`]) {
      expect(text).toContain(part);
    }
    expect(row).toMatchObject({ status: "failed", level: "dead", stage_label: "Verifying", failure_code: "elv_out_of_credits", alerted: true });
  }, 30_000);

  it("MON-INT-004 a crashed loader shows Stalled after 30 min, settles Failed / reporter_silent at 6 h, one Slack post; a late done is ignored", async () => {
    const posts = stubSlack(() => new Response("ok", { status: 200 }));
    const r = await post({ run_key: "int4", status: "running", stage: "pulling", campaign_name: "Camp Y", counts: { pulled: 10 } });
    expect(r).toMatchObject({ state: "created", status: "running" });
    at(31 * MIN);
    const problems = (await get("/api/lead-automation/runs?status=problems")).body.runs;
    expect(problems.map((x: Json) => [x.id, x.display_status, x.level])).toEqual([[r.run_id, "stalled", "warn"]]);
    expect((await get("/api/lead-automation/runs?status=running")).body.runs).toEqual([]);
    at(6 * 60 * MIN);
    await h.tick();
    const detail = (await get(`/api/lead-automation/runs/${r.run_id}`)).body;
    expect(detail.run).toMatchObject({ status: "failed", display_status: "failed", failure_code: "reporter_silent", alerted: true });
    expect(detail.run.failure_text).toContain("stopped reporting");
    expect(detail.events.map((e: Json) => e.kind)).toEqual(["created", "finished", "alert"]);
    expect(posts).toHaveLength(1);
    const late = await post({ run_key: "int4", status: "done", stage: "loading", counts: { pulled: 10, loaded: 5 } });
    expect(late).toMatchObject({ ok: true, state: "ignored_terminal", status: "failed" });
    expect(posts).toHaveLength(1);
  }, 30_000);

  it("MON-INT-006 a pruned run leaves the log and its detail answers 404; the 30-day tiles do not change", async () => {
    const old = new Date(T0.getTime() - 181 * 24 * 60 * MIN).toISOString();
    const ins = await h.env.DB.prepare(`INSERT INTO lg_la_runs (run_key, origin, "trigger", source, status, loaded,
      started_at, finished_at, created_at) VALUES ('old', 'script', 'external', 'other', 'done', 7, ?1, ?1, ?1) RETURNING id`)
      .bind(old).first<{ id: number }>();
    await h.env.DB.prepare("INSERT INTO lg_la_run_events (run_id, kind, at) VALUES (?, 'created', ?)").bind(ins!.id, old).run();
    stubSlack();
    const recent = await post({ run_key: "int6", status: "done", counts: { loaded: 3 } });
    expect((await get(`/api/lead-automation/runs/${ins!.id}`)).status).toBe(200);
    const before = (await get("/api/lead-automation?days=30")).body.tiles;
    at(MIN);
    await h.tick();
    const list = (await get("/api/lead-automation/runs?days=30")).body.runs.map((x: Json) => x.id);
    expect(list).toEqual([recent.run_id]);
    const gone = await get(`/api/lead-automation/runs/${ins!.id}`);
    expect([gone.status, gone.body.error]).toEqual([404, "not_found"]);
    const after = (await get("/api/lead-automation?days=30")).body.tiles;
    expect({ ...after, last_run_text: null }).toEqual({ ...before, last_run_text: null });
    expect(before).toMatchObject({ runs: 1, loaded: 3 });
  }, 30_000);
});
