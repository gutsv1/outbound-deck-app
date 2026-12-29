// TASK-004-024: code-review P1 follow-ups for Lead Automation (LA-FU-*).
// Real router + migrations (0069 included): server-side redaction of
// failure_reason (also in Slack), started_at clamp, unwindowed running /
// stalled, lead411 + recycled sources, tech meter on any report (deduped per
// run+tech+period), the streamed 64 KB cap and the pending-alert index.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubSlack } from "./helpers/slackstub";
import { handleLeadLoadRunIngest } from "../laruns";
import { LA_INGEST_MAX_BYTES } from "../types";

const SLOW = 60_000;
const LT = "lg-ingest-s3cr3t-token";
const T0 = new Date("2026-12-03T21:00:00.000Z");
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();
type Json = Record<string, any>;

let h: AuthHarness; let admin: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = LT;
  h.env.SLACK_WEBHOOK_LEAD_AUTOMATION = "https://hooks.slack.test/services/LA";
  const id = await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null });
  await h.env.DB.prepare("UPDATE sdr_users SET app_role = 'admin' WHERE id = ?").bind(id).run();
  admin = await h.sessionFor(id);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const req = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request("https://outbound-deck.test/api/ingest/lead-load-run", {
    method: "POST", body, headers: { Authorization: `Bearer ${LT}`, "Content-Type": "application/json", ...headers },
    // A ReadableStream body needs duplex in Node.
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);

async function post(body: Json, now: Date = T0): Promise<{ status: number; body: Json }> {
  const res = await handleLeadLoadRunIngest(req(JSON.stringify(body)), h.env, now);
  return { status: res.status, body: (await res.json()) as Json };
}
const runRow = async (key: string) =>
  h.env.DB.prepare("SELECT * FROM lg_la_runs WHERE run_key = ?").bind(key).first<Json>();
const get = async (path: string) => {
  const res = await h.api("GET", path, { cookie: admin });
  return { status: res.status, body: (await res.json()) as Json };
};

describe("LA-FU-001 failure_reason redaction (major)", () => {
  it("LA-FU-001 URLs and key/token/secret/password/Authorization/Bearer values never reach D1 or Slack", async () => {
    const posts = stubSlack();
    const reason = "ConnectionError: Max retries exceeded with url: https://api.builtwith.com/lists11/api.json?KEY=bwk1&TECH=x" +
      " | /v1/verify?api_key=elv2 token=tok3 password: pw4 secret='s5' Authorization: Bearer bear6";
    const r = await post({ run_key: "red-1", status: "failed", failure_code: "loader_exception", failure_reason: reason });
    expect(r.status).toBe(200);
    const row = await runRow("red-1");
    const stored = String(row!.failure_reason);
    const text = posts.map((p) => p.text).join("\n");
    for (const leak of ["bwk1", "elv2", "tok3", "pw4", "s5", "bear6", "api.builtwith.com"]) {
      expect(stored, leak).not.toContain(leak);
      expect(text, leak).not.toContain(leak);
    }
    expect(stored).toContain("<url>");
    expect(stored).toMatch(/^ConnectionError: Max retries exceeded/);
    expect(posts).toHaveLength(1);
  }, SLOW);
});

describe("LA-FU-002 started_at clamp", () => {
  it("LA-FU-002 started_at older than 24 h or more than 5 min ahead becomes the receipt time", async () => {
    const cases: [string, string | undefined, string][] = [
      ["in-range-past", at(-23 * HOUR), at(-23 * HOUR)],
      ["in-range-future", at(4 * MIN), at(4 * MIN)],
      ["too-old", at(-25 * HOUR), T0.toISOString()],
      ["replayed", at(-200 * DAY), T0.toISOString()],
      ["too-new", at(6 * MIN), T0.toISOString()],
      ["far-future", at(365 * DAY), T0.toISOString()],
      ["absent", undefined, T0.toISOString()],
    ];
    for (const [key, sent, want] of cases) {
      expect((await post({ run_key: key, status: "done", ...(sent ? { started_at: sent } : {}) })).status).toBe(200);
      expect((await runRow(key))!.started_at, key).toBe(want);
    }
  }, SLOW);
});

let seq = 0;
async function seedRun(o: Json = {}): Promise<number> {
  const row: Json = { run_key: `fu-${++seq}`, origin: "script", trigger: "external", source: "other", status: "done",
    started_at: at(-HOUR), created_at: at(-HOUR), ...o };
  const cols = Object.keys(row);
  const r = await h.env.DB.prepare(
    `INSERT INTO lg_la_runs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...cols.map((c) => row[c])).first<{ id: number }>();
  return r!.id;
}
const ids = (b: Json): number[] => b.runs.map((r: Json) => r.id).sort((a: number, c: number) => a - c);

describe("LA-FU-003 running / stalled ignore the window", () => {
  it("LA-FU-003 a run started before the window still counts (tiles) and lists (status filter)", async () => {
    const oldLive = await seedRun({ status: "running", started_at: at(-30 * HOUR), heartbeat_at: at(-MIN) });
    const oldStalled = await seedRun({ status: "running", started_at: at(-40 * HOUR), heartbeat_at: at(-3 * HOUR) });
    const newLive = await seedRun({ status: "running", started_at: at(-10 * MIN), heartbeat_at: at(-MIN) });
    await seedRun({ status: "done", started_at: at(-30 * HOUR) });
    const s = await get("/api/lead-automation?days=1");
    expect(s.status).toBe(200);
    expect(s.body.tiles).toMatchObject({ running: 2, stalled: 1, runs: 1, stalled_text: "no report for 3 h" });
    expect(ids((await get("/api/lead-automation/runs?status=running&days=1")).body)).toEqual([oldLive, newLive]);
    const st = await get("/api/lead-automation/runs?status=stalled&days=1");
    expect(ids(st.body)).toEqual([oldStalled]);
    expect(st.body.total).toBe(1);
    // Other filters keep the window.
    expect(ids((await get("/api/lead-automation/runs?days=1")).body)).toEqual([newLive]);
  }, SLOW);
});

describe("LA-FU-004 lead411 and recycled sources", () => {
  it("LA-FU-004 ingest stores them, the API labels them and ?source= filters by them", async () => {
    for (const source of ["lead411", "recycled"]) {
      const r = await post({ run_key: `src-${source}`, status: "done", source });
      expect(r.status, source).toBe(200);
      expect((await runRow(`src-${source}`))!.source).toBe(source);
    }
    expect((await post({ run_key: "src-bad", status: "done", source: "apollo" })).body).toMatchObject({ field: "source" });
    const all = await get("/api/lead-automation/runs");
    const labels = Object.fromEntries(all.body.runs.map((r: Json) => [r.source, r.source_label]));
    expect(labels).toEqual({ lead411: "Lead411", recycled: "Recycled" });
    const f = await get("/api/lead-automation/runs?source=recycled");
    expect(f.body.filters.source).toBe("recycled");
    expect(f.body.runs.map((r: Json) => r.source)).toEqual(["recycled"]);
    expect((await get("/api/lead-automation/runs?source=apollo")).body.filters.source).toBeNull();
  }, SLOW);
});

const usage = async () => (await h.env.DB.prepare(
  "SELECT period_start, tech, calls FROM lg_la_tech_usage ORDER BY period_start, tech").all<Json>()).results ?? [];

describe("LA-FU-005 tech meter on any report", () => {
  it("LA-FU-005 techs first sent on a later report are metered; each run+tech+period counts once", async () => {
    await post({ run_key: "m1", status: "running", source: "builtwith" });
    expect(await usage()).toEqual([]);
    await post({ run_key: "m1", status: "running", source: "builtwith", stage: "pulling", technologies: ["Shopify"] });
    await post({ run_key: "m1", status: "running", stage: "filtering", technologies: ["Shopify", "Klaviyo"] });
    await post({ run_key: "m1", status: "done", technologies: ["Shopify", "Klaviyo"] });
    expect(await usage()).toEqual([
      { period_start: "2026-12-01", tech: "Klaviyo", calls: 1 }, { period_start: "2026-12-01", tech: "Shopify", calls: 1 },
    ]);
    await post({ run_key: "m2", status: "done", source: "builtwith", technologies: ["Shopify"] });
    await post({ run_key: "m3", status: "done", source: "lead411", technologies: ["Shopify"] });
    expect((await usage()).find((u) => u.tech === "Shopify")!.calls).toBe(2);
    // A terminal run ignores later reports: no meter either.
    await post({ run_key: "m2", status: "running", technologies: ["Magento"] });
    expect((await usage()).map((u) => u.tech)).toEqual(["Klaviyo", "Shopify"]);
    // A new period counts the same run again.
    await post({ run_key: "m4", status: "running", source: "builtwith", technologies: ["Shopify"] }, new Date("2026-12-31T23:00:00Z"));
    await post({ run_key: "m4", status: "done", technologies: ["Shopify"] }, new Date("2027-01-01T01:00:00Z"));
    expect((await usage()).filter((u) => u.tech === "Shopify").map((u) => `${u.period_start}:${u.calls}`))
      .toEqual(["2026-12-01:3", "2027-01-01:1"]);
  }, SLOW);
});

describe("LA-FU-006 streamed body cap (nit)", () => {
  it("LA-FU-006 a chunked body with no Content-Length over the cap is 413 without buffering it all", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(chunk); },
    });
    const res = await handleLeadLoadRunIngest(req(stream), h.env, T0);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(Math.ceil(LA_INGEST_MAX_BYTES / chunk.byteLength) + 4);
    const small = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ run_key: "s1", status: "done" }))); c.close(); },
    });
    expect((await handleLeadLoadRunIngest(req(small), h.env, T0)).status).toBe(200);
  }, SLOW);
});

describe("LA-FU-007 0069 schema follow-ups", () => {
  it("LA-FU-007 the pending-alert sweep uses its index; the rebuilt table keeps its indexes and CHECKs", async () => {
    const plan = (await h.env.DB.prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM lg_la_runs WHERE alert_state = 'pending' AND (alert_claimed_until IS NULL OR alert_claimed_until <= ?1) ORDER BY alert_claimed_until, id LIMIT ?2",
    ).bind(T0.toISOString(), 5).all<Json>()).results ?? [];
    expect(plan.map((p) => p.detail).join(" ")).toContain("idx_lg_la_runs_alert_due");
    const idx = ((await h.env.DB.prepare("PRAGMA index_list(lg_la_runs)").all<Json>()).results ?? []).map((i) => i.name);
    for (const n of ["idx_lg_la_runs_started", "idx_lg_la_runs_due", "idx_lg_la_runs_rule", "idx_lg_la_runs_campaign"]) {
      expect(idx).toContain(n);
    }
    expect((await h.env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'lg_la_runs_new'").first())).toBeNull();
    await expect(seedRun({ source: "apollo" })).rejects.toThrow(/CHECK/);
    await expect(seedRun({ run_key: "dup" }).then(() => seedRun({ run_key: "dup" }))).rejects.toThrow(/UNIQUE/);
  }, SLOW);

  it("LA-FU-008 the 0069 copy-rebuild keeps every row and id; new ids continue after them", async () => {
    const a = await seedRun({ source: "storeleads", status: "failed", failure_code: "reported", alert_state: "sent", loaded: 7 });
    const b = await seedRun({ source: "builtwith", technologies_json: '["Shopify"]', status: "running", heartbeat_at: at(-MIN) });
    const c = await seedRun({ origin: "engine", trigger: "stock_low", rule_id: 4 });
    const before = (await h.env.DB.prepare("SELECT * FROM lg_la_runs ORDER BY id").all<Json>()).results;
    const sql = readFileSync(new URL("../../migrations/0069_lead_automation_engine.sql", import.meta.url), "utf8");
    const part = sql.slice(sql.indexOf("CREATE TABLE lg_la_runs_new"), sql.indexOf("-- The minute sweep"));
    for (const stmt of part.split(";").map((x) => x.trim()).filter(Boolean)) await h.env.DB.prepare(stmt).run();
    expect((await h.env.DB.prepare("SELECT * FROM lg_la_runs ORDER BY id").all<Json>()).results).toEqual(before);
    expect([a, b, c]).toEqual(before!.map((r) => r.id));
    expect(await seedRun()).toBe(c + 1);
    const lead = await seedRun({ source: "lead411" });
    expect(lead).toBe(c + 2);
  }, SLOW);
});
