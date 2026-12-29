// CZH-I-004 (QA): host progress is forward-only in the real
// pipeline order (crawling -> verifying -> customizing -> personalizing ->
// importing), an older stage is a heartbeat only, a cancelled job answers
// 200 {ok:true,cancel:true,state:'cancelled'}, a non-running job answers 409.
// Real router, Miniflare D1 + R2, real migrations incl. 0048.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { bwCsv, CZ_TOKEN, host, hostRow, json, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;
const OLD_HB = "2000-01-01T00:00:00.000Z";

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const rewindHb = (id: string) => h.env.DB.prepare("UPDATE lg_cz_jobs SET heartbeat_at = ? WHERE id = ?").bind(OLD_HB, id).run();
async function queued(rows: number): Promise<string> {
  const res = await upload(h, admin, bwCsv(rows));
  expect(res.status).toBe(201);
  return (await json<{ job: { id: string } }>(res)).job.id;
}
async function claimed(rows: number): Promise<string> {
  const id = await queued(rows);
  const c = await json<{ job: { id: string } | null }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
  expect(c.job?.id).toBe(id);
  return id;
}
const prog = (id: string, stage: string, done: number, total = 50) => host(h, "POST", `jobs/${id}/progress`, { stage, done, total });

/** Post progress with heartbeat_at rewound first; returns status, body, and the row after. */
async function step(id: string, stage: string, done: number) {
  await rewindHb(id);
  const t0 = Date.now();
  const res = await prog(id, stage, done);
  const body = await json(res);
  const row = await job(id);
  const hb = Date.parse(String(row?.heartbeat_at));
  return { status: res.status, body, row, hbAdvanced: row?.heartbeat_at !== OLD_HB && hb >= t0 - 5_000 };
}

describe("CZH-I-004 progress", () => {
  it("CZ-U-009 CZH-I-004 AC1-4 forward-only in real order; older stage = heartbeat; unknown stage 400", async () => {
    const id = await claimed(50);

    // AC1: crawling 10/50
    const a1 = await step(id, "crawling", 10);
    expect(a1.status).toBe(200);
    expect(a1.body).toEqual({ ok: true, cancel: false, stage: "crawling" });
    expect(a1.row).toMatchObject({ state: "running", stage: "crawling", stage_done: 10, stage_total: 50 });
    expect(a1.hbAdvanced).toBe(true);

    // AC2: verifying -> customizing -> personalizing each accepted in order
    let done = 20;
    for (const s of ["verifying", "customizing", "personalizing"]) {
      const r = await step(id, s, done);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, cancel: false, stage: s });
      expect(r.row).toMatchObject({ stage: s, stage_done: done });
      expect(r.hbAdvanced).toBe(true);
      done += 10;
    }

    // AC3: older stage after personalizing -> 200, stage stays, heartbeat advances, done not rewound
    const back = await step(id, "crawling", 3);
    expect(back.status).toBe(200);
    expect(back.body).toEqual({ ok: true, cancel: false, stage: "personalizing" });
    expect(back.row).toMatchObject({ stage: "personalizing", stage_done: 40 });
    expect(back.hbAdvanced).toBe(true);
    const back2 = await step(id, "verifying", 1);
    expect(back2.body).toMatchObject({ stage: "personalizing" });
    expect(back2.hbAdvanced).toBe(true);

    // AC4: unknown stage -> 400 invalid_stage, nothing changes (heartbeat not stamped either)
    await rewindHb(id);
    const bad = await prog(id, "foo", 1);
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ ok: false, error: "invalid_stage" });
    expect(await job(id)).toMatchObject({ stage: "personalizing", stage_done: 40, heartbeat_at: OLD_HB });
    // the spec's original order put "customizing" before "verifying"; it must not rewind now either
    expect((await json(await prog(id, "customizing", 5))).stage).toBe("personalizing");

    // AC2 tail: importing (last stage) accepted, same-stage update moves done forward
    const imp = await step(id, "importing", 45);
    expect(imp.body).toEqual({ ok: true, cancel: false, stage: "importing" });
    expect(imp.row).toMatchObject({ stage: "importing", stage_done: 45 });
    const imp2 = await step(id, "importing", 50);
    expect(imp2.row).toMatchObject({ stage: "importing", stage_done: 50 });

    // stage events are only written on forward moves, in real order
    const ev = await h.env.DB.prepare("SELECT detail_json FROM lg_cz_events WHERE job_id = ? AND kind = 'stage' ORDER BY id").bind(id).all<{ detail_json: string }>();
    const evStages = ev.results.map((r) => JSON.parse(r.detail_json).stage);
    expect(evStages).toEqual(["crawling", "verifying", "customizing", "personalizing", "importing"]);
  }, 60_000);

  it("CZ-U-009 CZH-I-004 AC5 cancelled job -> 200 {ok:true,cancel:true,state:'cancelled'} on progress (and other job calls); no write", async () => {
    const id = await claimed(5);
    expect(await json(await prog(id, "verifying", 2, 5))).toEqual({ ok: true, cancel: false, stage: "verifying" });
    // Admin cancel endpoint ships in Task 3 -> set state directly, as the test plan directs.
    await h.env.DB.prepare("UPDATE lg_cz_jobs SET state = 'cancelled' WHERE id = ?").bind(id).run();
    await rewindHb(id);
    const res = await prog(id, "customizing", 3, 5);
    const body = await json(res);
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, cancel: true, state: "cancelled" });
    expect(await job(id)).toMatchObject({ state: "cancelled", stage: "verifying", stage_done: 2, heartbeat_at: OLD_HB });
    // contract: rows / complete also tell the host to cancel
    expect(await json(await host(h, "POST", `jobs/${id}/rows`, { seq: 0, rows: [hostRow(0)] }))).toEqual({ ok: true, cancel: true, state: "cancelled" });
    expect(await json(await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: 0, chunks: 0 }))).toEqual({ ok: true, cancel: true, state: "cancelled" });
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ?").bind(id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  }, 60_000);

  it("CZ-U-009 CZH-I-004 AC6 progress on queued and on ready jobs -> 409 not_running; unknown id -> 404", async () => {
    const q = await queued(5);
    const rq = await prog(q, "crawling", 1, 5);
    const bq = await json(rq);
    expect(rq.status).toBe(409);
    expect(bq).toEqual({ ok: false, error: "not_running", state: "queued" });
    expect(await job(q)).toMatchObject({ state: "queued", stage: null });

    // reach ready through the real host path: claim -> rows -> complete
    const c = await json<{ job: { id: string } | null }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
    expect(c.job?.id).toBe(q);
    expect(await json(await prog(q, "importing", 5, 5))).toMatchObject({ ok: true, stage: "importing" });
    expect((await host(h, "POST", `jobs/${q}/rows`, { seq: 0, rows: [0, 1, 2, 3, 4].map((i) => hostRow(i)) })).status).toBe(200);
    expect(await json(await host(h, "POST", `jobs/${q}/complete`, { ok: true, rows: 5, chunks: 1 }))).toMatchObject({ ok: true, state: "ready" });
    const before = await job(q);
    const rr = await prog(q, "personalizing", 1, 5);
    const br = await json(rr);
    expect(rr.status).toBe(409);
    expect(br).toEqual({ ok: false, error: "not_running", state: "ready" });
    expect(await job(q)).toMatchObject({ state: "ready", stage: "importing", stage_done: 5, heartbeat_at: before?.heartbeat_at });

    expect((await prog("cz_00000000000000000000000000", "crawling", 1)).status).toBe(404);
  }, 60_000);
});
