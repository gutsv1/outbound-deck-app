// Customizer Jobs screen E2E (task 3, mockup A). Run through e2e/playwright/run.sh.
// CZR-E2E-004: a job silent for 31 min shows "Stalled" with Requeue and
// Cancel; Requeue puts it back in Queued and the host re-claims it; Cancel
// stops a running job (the host gets cancel:true) and a queued one.
// The host is simulated by czhost.mjs. E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { bwCsv, czhost } from "./czhost.mjs";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const clean = () => d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");

test.beforeEach(clean);
test.afterEach(clean);

test("CZR-E2E-004 stalled job: Requeue -> Queued -> re-claimed; Cancel stops running and queued jobs", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/customizer");
  // Rail: Customizer sits in the SDR Ops group; Leadgen was removed 2026-11-13.
  // Rail: Customizer took Leadgen's slot (Leadgen removed 2026-11-13), right after Directives.
  const sdrOps = page.locator(".rail-group", { hasText: "SDR Ops" });
  await expect(sdrOps.locator("a", { hasText: "Customizer" })).toBeVisible();
  await expect(sdrOps.locator("a", { hasText: "Leadgen" })).toHaveCount(0);
  await expect(page.locator("#cz-drop")).toBeVisible();

  // Job A through the UI, job B through the API (the same route).
  await page.locator("#cz-file").setInputFiles({ name: "bw_stall.csv", mimeType: "text/csv", buffer: Buffer.from(bwCsv(50)) });
  await page.getByRole("button", { name: "Start customization" }).click();
  const cardA = page.locator(".cz-card", { hasText: "bw_stall.csv" });
  await expect(cardA.locator(".cz-chip")).toHaveText("Queued");
  await expect(cardA).toContainText("PLQ · BuiltWith · 50 rows");
  const up = await page.request.post("/api/customizer/jobs?profile=westpeak&filename=bw_queued.csv", {
    headers: { "Content-Type": "text/csv", Origin: new URL(page.url()).origin }, data: bwCsv(5),
  });
  expect(up.status()).toBe(201);

  // Host claims A (oldest) and reports Crawling 10 / 50.
  const first = await czhost("POST", "claim", { host: "e2e", running: 0 });
  const idA = first.body.job.id;
  expect((await czhost("POST", `jobs/${idA}/progress`, { stage: "crawling", done: 10, total: 50 })).body.cancel).toBe(false);
  await page.reload();
  await expect(cardA.locator(".cz-chip")).toHaveText("Running");
  await expect(cardA.locator(".cz-step-on")).toContainText("Crawling");
  await expect(cardA).toContainText("Crawling 10 / 50");
  await expect(page.locator("#cz-host")).toContainText("1 of 4 slots busy");

  // 31 minutes of silence -> Stalled with Requeue + Cancel.
  d1(`UPDATE lg_cz_jobs SET heartbeat_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-31 minutes') WHERE id = '${idA}'`);
  await page.reload();
  await expect(cardA.locator(".cz-chip")).toHaveText("Stalled");
  await expect(cardA).toContainText("Host silent for 31 min (last: Crawling 10 / 50)");
  await expect(cardA.getByRole("button", { name: "Cancel" })).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/czr-e2e-004-stalled.png`, fullPage: true });

  await cardA.getByRole("button", { name: "Requeue" }).click();
  await expect(cardA.locator(".cz-chip")).toHaveText("Queued");
  await expect(page.locator("#cz-note")).toHaveText("Job back in the queue.");
  const again = await czhost("POST", "claim", { host: "e2e", running: 0 });
  expect(again.body.job.id).toBe(idA);
  expect(d1(`SELECT attempt FROM lg_cz_jobs WHERE id = '${idA}'`)[0].attempt).toBe(1);

  // Cancel the running job: the host's next progress call answers cancel:true.
  await page.reload();
  await expect(cardA.locator(".cz-chip")).toHaveText("Running");
  await cardA.getByRole("button", { name: "Cancel" }).click();
  await expect(cardA.locator(".cz-chip")).toHaveText("Cancelled");
  const stop = await czhost("POST", `jobs/${idA}/progress`, { stage: "crawling", done: 20, total: 50 });
  expect(stop.body).toMatchObject({ ok: true, cancel: true });

  // Cancel the queued job: nothing is left to claim.
  const cardB = page.locator(".cz-card", { hasText: "bw_queued.csv" });
  await expect(cardB).toContainText("waiting for a free host slot");
  await cardB.getByRole("button", { name: "Cancel" }).click();
  await expect(cardB.locator(".cz-chip")).toHaveText("Cancelled");
  expect((await czhost("POST", "claim", { host: "e2e", running: 0 })).body).toMatchObject({ job: null, reason: "none_queued" });
  await expect(page.locator(".cz-card button")).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/czr-e2e-004-cancelled.png`, fullPage: true });
});
