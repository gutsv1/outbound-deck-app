// Customizer job downloads + 30-day prune E2E (adopted from QA CZR-E2E-005).
// A user click on each of the three download links on /customizer/:id must
// raise a real browser download (the SPA router must not swallow /api/ links)
// with the exact bytes; a job back-dated 31 days is gone after the 03:00
// prune tick while a 29-day control job stays. Run through e2e/playwright/run.sh.
// E2E_SHOTS=<dir> saves screenshots.

import { readFileSync } from "node:fs";
import http from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { bwCsv, czhost, CZ_TOKEN } from "./czhost.mjs";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const BASE = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
const clean = () => d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");
test.beforeEach(clean);
test.afterEach(clean);

const row = (idx: number) => ({
  idx, company: `Shop ${idx}`, website: `shop${idx}.com`, email: `a${idx}@shop${idx}.com`, first_name: "Jane",
  services: "engraved jewelry", examples: "We recently worked with Acme Rings and Bolt Jewelry", elv_result: "ok", dnc: false, raw: {},
});

function parseCsv(text: string): string[][] {
  const out: string[][] = []; let r: string[] = []; let cell = ""; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true; else if (c === ",") { r.push(cell); cell = ""; }
    else if (c === "\r") continue; else if (c === "\n") { r.push(cell); out.push(r); r = []; cell = ""; } else cell += c;
  }
  if (cell || r.length) { r.push(cell); out.push(r); }
  return out;
}

/** Upload (as the page) -> claim -> rows -> PUT result -> complete. */
async function seedJob(page: Page, n: number, filename: string) {
  const input = bwCsv(n);
  const up = await page.request.post(`/api/customizer/jobs?profile=plq&filename=${encodeURIComponent(filename)}`, {
    headers: { "Content-Type": "text/csv", Origin: BASE }, data: input,
  });
  expect(up.status()).toBe(201);
  const { job } = (await czhost("POST", "claim", { host: "e2e", running: 0 })).body;
  const rows = Array.from({ length: n }, (_, i) => row(i));
  expect((await czhost("POST", `jobs/${job.id}/rows`, { seq: 0, rows })).status).toBe(200);
  const result = "idx,company,email,services,examples\r\n" + rows.map((r) => `${r.idx},${r.company},${r.email},${r.services},${r.examples}`).join("\r\n") + "\r\n";
  const put = await fetch(`${BASE}/api/ingest/customizer/jobs/${job.id}/result`, {
    method: "PUT", headers: { Authorization: `Bearer ${CZ_TOKEN}`, "Content-Type": "text/csv" }, body: result,
  });
  expect(put.status).toBe(200);
  const done = await czhost("POST", `jobs/${job.id}/complete`, { ok: true, rows: n, chunks: 1 });
  expect(done.body.state).toBe("ready");
  return { id: job.id as string, input, result };
}

/** Click the link as a user; resolves to the downloaded file's name + text. */
async function clickDownload(page: Page, label: string) {
  const link = page.locator(".cz-dls a.cz-dl", { hasText: label });
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 15_000 }), link.click()]);
  const path = await dl.path();
  if (shots) await dl.saveAs(`${shots}/click-${dl.suggestedFilename()}`);
  return { name: dl.suggestedFilename(), body: readFileSync(path!, "utf8") };
}

function fire03(): Promise<number> {
  return new Promise((res, rej) => {
    http.get(`${BASE}/__scheduled?cron=${encodeURIComponent("0 3 * * *")}`, { agent: false }, (r) => { r.resume(); r.on("end", () => res(r.statusCode ?? 0)); }).on("error", rej);
  });
}

test("CZR-E2E-005 clicking Input CSV, Raw result and Reviewed CSV downloads each file with the right content", async ({ page, context }) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await signIn(context, "admin");
  await page.goto("/customizer");
  const job = await seedJob(page, 50, "bw_e2e005.csv");

  // Approve 5 rows by user action, so the reviewed CSV carries real review state.
  await page.goto(`/customizer/${job.id}`);
  const tr = (n: number) => page.locator("tr.cz-row", { hasText: `a${n}@shop${n}.com` });
  await expect(page.locator(".cz-tab", { hasText: "Loadable" })).toHaveText("Loadable 50");
  for (let i = 0; i < 5; i++) await tr(i).locator("input.cz-sel").check();
  await page.getByRole("button", { name: "Approve selected" }).click();
  await expect(page.locator("#cz-rv-note")).toHaveText("Approved 5 rows.");

  const dls = page.locator(".cz-dls");
  await expect(dls.locator("a.cz-dl")).toHaveCount(3);
  if (shots) await page.screenshot({ path: `${shots}/01-downloads-panel.png` });

  const input = await clickDownload(page, "Input CSV");
  const result = await clickDownload(page, "Raw result");
  const reviewed = await clickDownload(page, "Reviewed CSV");
  // The router left the page alone: still the job, never "No such page".
  await expect(page).toHaveURL(new RegExp(`/customizer/${job.id}$`));
  await expect(page.getByText("No such page")).toHaveCount(0);

  for (const f of [input, result, reviewed]) expect(f.name).toMatch(/^bw_e2e005.*\.csv$/);
  expect(reviewed.name).toMatch(/\.reviewed\.csv$/);
  expect(input.body).toBe(job.input);
  expect(result.body).toBe(job.result);
  const rv = parseCsv(reviewed.body.replace(/^﻿/, ""));
  const head = rv[0];
  for (const c of ["email", "review", "loadable", "load_status"]) expect(head).toContain(c);
  expect(rv.slice(1).length).toBe(50);
  expect(rv.slice(1).map((r) => r[head.indexOf("email")]).sort()).toEqual(Array.from({ length: 50 }, (_, i) => `a${i}@shop${i}.com`).sort());
  const approved = rv.slice(1).filter((r) => r[head.indexOf("review")] === "approved");
  expect(approved.map((r) => r[head.indexOf("email")]).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `a${i}@shop${i}.com`));
  expect(pageErrors).toEqual([]);
});

test("CZR-E2E-005 a 31-day job is pruned by the 03:00 tick; a 29-day control job stays", async ({ page, context }) => {
  test.setTimeout(120_000);
  await signIn(context, "admin");
  await page.goto("/customizer");
  const control = await seedJob(page, 3, "control_29d.csv");
  const job = await seedJob(page, 5, "old_31d.csv");
  d1(`UPDATE lg_cz_jobs SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 days') WHERE id = '${job.id}'`);
  d1(`UPDATE lg_cz_jobs SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-29 days') WHERE id = '${control.id}'`);
  expect(await fire03()).toBe(200);
  await expect.poll(() => d1(`SELECT count(*) AS n FROM lg_cz_jobs WHERE id = '${job.id}'`)[0].n, { timeout: 30_000 }).toBe(0);
  expect(d1(`SELECT count(*) AS n FROM lg_cz_rows WHERE job_id = '${job.id}'`)[0].n).toBe(0);
  expect(d1(`SELECT count(*) AS n FROM lg_cz_jobs WHERE id = '${control.id}'`)[0].n).toBe(1);

  await page.goto("/customizer");
  await expect(page.locator(`.cz-card[data-id="${control.id}"]`)).toBeVisible();
  await expect(page.locator(`.cz-card[data-id="${job.id}"]`)).toHaveCount(0);
  expect((await page.request.get(`/api/customizer/jobs/${job.id}/download?kind=input`)).status()).toBe(404);
  await page.goto(`/customizer/${job.id}`);
  await expect(page.getByRole("heading", { name: "Job not found" })).toBeVisible();
  await page.getByRole("link", { name: "Back to Customizer" }).click();
  await expect(page).toHaveURL(/\/customizer$/);
});
