// CZH-E2E-001 -- Customizer golden path, API-level.
// Admin upload -> simulated host claim / input / 5 stages / result / rows
// (+ re-sent chunk) / complete -> Ready, against real wrangler dev + local D1/R2.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { SESSIONS, signIn } from "./session.mjs";
import * as host from "./czhost.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(resolve(here, "fixtures/cz-bw-50.csv"));
const RESULT = readFileSync(resolve(here, "fixtures/cz-bw-50-result.csv"));
const ROWS = JSON.parse(readFileSync(resolve(here, "fixtures/cz-bw-50-rows.json"), "utf8"));
const STAGES = ["crawling", "verifying", "customizing", "personalizing", "importing"];
const BASE = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
// Per-step evidence goes to the report as annotations, not stdout.
const log = (step: string, v: unknown) => test.info().annotations.push({ type: `CZH-E2E-001 ${step}`, description: JSON.stringify(v) });

test.afterAll(() => {
  // Leave the shared D1 as the other specs expect it.
  d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");
});

test("CZH-E2E-001 golden path: upload -> host claim/stages/rows/complete -> Ready", async ({ page, context }) => {
  const t0 = Date.now();
  expect(d1("SELECT COUNT(*) AS n FROM lg_cz_jobs")[0].n, "fresh D1").toBe(0);

  // 1. Admin upload.
  await signIn(context, "admin");
  const up = await page.request.post("/api/customizer/jobs?profile=plq&filename=cz-bw-50.csv", {
    headers: { "content-type": "text/csv", origin: BASE }, data: FIXTURE,
  });
  const upBody = await up.json();
  log("1 upload", { status: up.status(), body: upBody });
  expect(up.status()).toBe(201);
  expect(upBody.job).toMatchObject({ state: "queued", input_rows: 50, profile: "plq", source: "builtwith", filename: "cz-bw-50.csv" });
  const id: string = upBody.job.id;
  expect(id).toMatch(/^cz_[0-9A-HJKMNP-TV-Z]{26}$/);

  // 2. Bad profile -> 400, still one job.
  const bad = await page.request.post("/api/customizer/jobs?profile=foo&filename=cz-bw-50.csv", {
    headers: { "content-type": "text/csv", origin: BASE }, data: FIXTURE,
  });
  const badBody = await bad.json();
  log("2 bad profile", { status: bad.status(), body: badBody });
  expect(bad.status()).toBe(400);
  expect(badBody.error).toBe("invalid_profile");
  expect(d1("SELECT COUNT(*) AS n FROM lg_cz_jobs")[0].n).toBe(1);

  // 3. Claim, then a second claim finds nothing.
  const c1 = await host.claim();
  log("3 claim", c1);
  expect(c1.status).toBe(200);
  expect(c1.data.job).toMatchObject({ id, profile: "plq", source: "builtwith", input_rows: 50, filename_token: "_clients_builtwith_pelican_plq_" });
  const c2 = await host.claim();
  log("3 second claim", c2.data);
  expect(c2.data).toEqual({ ok: true, job: null, reason: "none_queued" });

  // 4. Input bytes equal the fixture (BOM included).
  const inp = await host.input(id);
  log("4 input", { status: inp.status, type: inp.type, bytes: inp.bytes.length, fixtureBytes: FIXTURE.length, equal: inp.bytes.equals(FIXTURE) });
  expect(inp.status).toBe(200);
  expect(inp.bytes.equals(FIXTURE)).toBe(true);

  // 5. Walk the five stages.
  const p0 = await host.progress(id, "crawling", 10, 50);
  log("5 crawling 10/50", p0.data);
  expect(p0.data).toEqual({ ok: true, cancel: false, stage: "crawling" });
  for (const s of STAGES.slice(1)) {
    const p = await host.progress(id, s, 50, 50);
    log(`5 ${s}`, p.data);
    expect(p.status).toBe(200);
    expect(p.data).toEqual({ ok: true, cancel: false, stage: s });
  }
  const afterStages = d1(`SELECT state, stage, stage_done, stage_total FROM lg_cz_jobs WHERE id = '${id}'`)[0];
  log("5 d1", afterStages);
  expect(afterStages).toMatchObject({ state: "running", stage: "importing" });

  // 6. Result CSV, rows chunk seq 0, then the same chunk again (retry).
  const r = await host.result(id, RESULT);
  log("6 result", r.data);
  expect(r.data).toEqual({ ok: true, bytes: RESULT.length });
  const rw1 = await host.rows(id, 0, ROWS);
  log("6 rows seq0", rw1.data);
  expect(rw1.data).toEqual({ ok: true, inserted: 50 });
  const rw2 = await host.rows(id, 0, ROWS);
  log("6 rows seq0 re-sent", rw2.data);
  expect(rw2.data).toEqual({ ok: true, inserted: 0 });

  // 7. Complete -> ready.
  const done = await host.complete(id, { ok: true, rows: 50, chunks: 1 });
  log("7 complete", { status: done.status, body: done.data });
  expect(done.status).toBe(200);
  expect(done.data).toEqual({ ok: true, state: "ready", rows: 50, loadable: 30 });

  // 8. D1 + R2 end state.
  const job = d1(`SELECT state, result_rows, ready_at, created_by FROM lg_cz_jobs WHERE id = '${id}'`)[0];
  const counts = d1(`SELECT COUNT(*) AS rows, SUM(loadable) AS loadable,
    SUM(exclude_reason = 'elv_catch_all') AS catch_all, SUM(exclude_reason = 'nothing_extracted') AS nothing_extracted,
    SUM(loadable = 0 AND exclude_reason NOT IN ('elv_catch_all','nothing_extracted')) AS other
    FROM lg_cz_rows WHERE job_id = '${id}'`)[0];
  const events = d1(`SELECT kind, actor FROM lg_cz_events WHERE job_id = '${id}' ORDER BY id`);
  log("8 job", job);
  log("8 row counts", counts);
  log("8 events", events);
  expect(job).toMatchObject({ state: "ready", result_rows: 50, created_by: SESSIONS.admin.email });
  expect(counts).toEqual({ rows: 50, loadable: 30, catch_all: 12, nothing_extracted: 8, other: 0 });
  const kinds = events.map((e: { kind: string }) => e.kind);
  expect(events[0]).toEqual({ kind: "uploaded", actor: SESSIONS.admin.email });
  expect(kinds).toContain("claimed");
  expect(kinds[kinds.length - 1]).toBe("ready");
  expect(events.find((e: { kind: string }) => e.kind === "claimed").actor).toBe("host");

  const r2In = host.r2Get(`customizer/${id}/input.csv`);
  const r2Out = host.r2Get(`customizer/${id}/result.csv`);
  log("8 r2", { input: r2In?.length ?? null, inputEqual: !!r2In?.equals(FIXTURE), result: r2Out?.length ?? null, resultEqual: !!r2Out?.equals(RESULT) });
  expect(r2In?.equals(FIXTURE)).toBe(true);
  expect(r2Out?.equals(RESULT)).toBe(true);

  const secs = (Date.now() - t0) / 1000;
  log("total seconds", secs);
  expect(secs).toBeLessThan(60);
});
