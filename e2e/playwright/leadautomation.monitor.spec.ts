// Lead Automation Phase 1 monitoring E2E (plan task 9,
// MON-E2E-SMOKE-001 + MON-E2E-001..026). Run through run.sh:
//   npm run test:e2e:ui -- -g "MON-E2E"
// Runs are seeded through the real ingest route (la.mjs); time moves only by
// back-dating D1 rows. Every test starts and ends with no lg_la_* rows and a
// reset stub. E2E_SHOTS=<dir> saves screenshots.

import { expect, test, type Page } from "@playwright/test";
import { reseed, tick } from "./d1.mjs";
import { contrastAudit } from "./contrast.mjs";
import { knob, resetStub } from "./stub.mjs";
import { backdateHeartbeat, backdateRun, campId, cleanLa, laSlack, dropAdminSession, makeAlertDue, reportOk, restoreSessions, runBody, runId, seedCampaigns, signInAs } from "./la.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };

test.beforeEach(async () => { cleanLa(); await resetStub(); });
test.afterEach(async () => { cleanLa(); await resetStub(); });

const rows = (page: Page) => page.locator("#la-list tr.la-run");
const row = (page: Page, id: number) => page.locator(`#la-list tr.la-run[data-run-id="${id}"]`);
const refresh = (page: Page) => page.locator("#la-refresh").click();
const tile = (page: Page, label: string) => page.locator(".la-tile", { has: page.locator(".la-tile-label", { hasText: label }) });
const api = async (page: Page, path: string) => (await page.request.get(path)).json();

async function openPage(page: Page, context: import("@playwright/test").BrowserContext, qs = "") {
  await signIn(context, "admin");
  await page.goto("/lead-automation" + qs);
  await expect(page.locator("#la-list h1.page-title")).toHaveText("Lead Automation");
  await expect(page.locator("#la-list .la-loading")).toHaveCount(0);
}

/** The focused element shows a ring: an outline or a box-shadow (selects use the shadow). */
const ring = (page: Page) => page.evaluate(() => {
  const cs = getComputedStyle(document.activeElement as Element);
  return (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow !== "none" && cs.boxShadow !== "");
});

const DONE_COUNTS = { pulled: 4200, filtered_out: 3100, eligible: 1100, verified: 980, loaded: 950, skipped_existing: 30 };

test("MON-E2E-SMOKE-001 a day of loads: one Done, one Failed, find out why, back to the full log", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/");
  const sdrOps = page.locator(".rail-group", { hasText: "SDR Ops" });
  await sdrOps.getByRole("link", { name: "Lead Automation" }).click();
  await expect(page).toHaveURL(/\/lead-automation$/);
  await expect(page.locator(".la-empty h3")).toHaveText("No runs reported yet");
  await shot(page, "smoke-1-empty");

  const ok = runBody();
  await reportOk({ ...ok, stage: "pulling" });
  await reportOk({ ...ok, status: "done", counts: DONE_COUNTS });
  await refresh(page);
  await expect(rows(page)).toHaveCount(1);
  const okId = runId(ok.run_key);
  const okRow = row(page, okId);
  await expect(okRow.locator(".la-pill")).toHaveText("Done");
  await expect(okRow.locator("td.num").nth(0)).toHaveText("4,200");
  await expect(okRow.locator("td.num").nth(3)).toHaveText("950");
  const okApi = (await api(page, "/api/lead-automation/runs")).runs.find((r: { id: number }) => r.id === okId);
  await expect(okRow.locator("td.num").last()).toHaveText(okApi.duration_text);
  await shot(page, "smoke-2-done");

  const bad = runBody({ campaign_name: "E2E CloudPeak Verify", reporter: "lg_bw_topup.py" });
  await reportOk({ ...bad, status: "failed", stage: "verifying", failure_code: "elv_out_of_credits", counts: { pulled: 800, eligible: 300 } });
  const badId = runId(bad.run_key);
  await refresh(page);
  await expect(tile(page, "Failed").locator(".la-tile-value")).toHaveText("1");
  await expect(rows(page)).toHaveCount(2);

  await page.locator("#la-f-status").selectOption("problems");
  await expect(page).toHaveURL(/status=problems/);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, badId)).toBeVisible();
  await shot(page, "smoke-3-problems");

  await row(page, badId).locator("a.la-run-id").click();
  await expect(page).toHaveURL(new RegExp(`run=${badId}`));
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator("#la-d-title")).toContainText(`Run #${badId}`);
  await expect(det.locator(".la-d-alert.la-d-dead")).toContainText("Failed at Verifying");
  await expect(det.locator(".la-d-alert.la-d-dead")).toContainText("out of credits");
  await shot(page, "smoke-4-detail");

  await page.goBack();
  await expect(page.locator("#la-detail")).toBeHidden();
  await expect(page).toHaveURL(/status=problems/);
  await expect(page).not.toHaveURL(/run=/);
  await expect(rows(page)).toHaveCount(1);
  await page.locator("[data-la-act=clear]").first().click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page).not.toHaveURL(/status=/);

  await expect.poll(async () => (await laSlack()).length).toBe(1);
  const [post] = await laSlack();
  expect(post.body.text).toContain(`/lead-automation?run=${badId}`);
});

test("MON-E2E-001 LA-E2E-001 first visit: rail item, zero tiles, first-run panel; same after reload", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/");
  const sdrOps = page.locator(".rail-group", { hasText: "SDR Ops" });
  // allInnerTexts() does not wait: let the rail finish rendering first.
  await expect(sdrOps.getByRole("link", { name: "Lead Automation" })).toBeVisible();
  const labels = (await sdrOps.locator("a").allInnerTexts()).map((s) => s.trim());
  expect(labels.indexOf("Lead Automation")).toBe(labels.indexOf("Lead Sources") + 1);
  await sdrOps.getByRole("link", { name: "Lead Automation" }).click();
  await expect(page).toHaveURL(/\/lead-automation$/);
  for (const pass of [1, 2]) {
    await expect(page.locator("#la-list h1.page-title")).toHaveText("Lead Automation");
    await expect(sdrOps.getByRole("link", { name: "Lead Automation" })).toHaveClass(/active/);
    await expect(page.locator(".la-tile").first().locator(".la-tile-value")).toHaveText("0");
    await expect(tile(page, "Failed").locator(".la-tile-value")).toHaveText("0");
    await expect(tile(page, "Partial").locator(".la-tile-value")).toHaveText("0");
    await expect(page.locator(".la-empty h3")).toHaveText("No runs reported yet");
    await expect(page.locator(".la-empty-code")).toContainText("POST /api/ingest/lead-load-run");
    await expect(rows(page)).toHaveCount(0);
    if (pass === 1) { await shot(page, "e2e-001-empty"); await page.reload(); }
  }
});

test("MON-E2E-002 LA-E2E-002 start + finish reports: one Done row with the reported numbers", async ({ page, context }) => {
  await openPage(page, context);
  const b = runBody({ reporter: "lg_refill.py" });
  await reportOk({ ...b, stage: "filtering", counts: { pulled: 4200 } });
  await refresh(page);
  const id = runId(b.run_key);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Running");
  await reportOk({ ...b, status: "done", counts: DONE_COUNTS });
  await refresh(page);
  await expect(rows(page)).toHaveCount(1);
  const r = row(page, id);
  const a = (await api(page, "/api/lead-automation/runs")).runs[0];
  expect(a.id).toBe(id);
  await expect(r.locator(".la-pill")).toHaveText("Done");
  await expect(r.locator("td").nth(1)).toContainText("Script · lg_refill.py");
  await expect(r.locator("td").nth(2)).toContainText("E2E CloudPeak Refill");
  const nums = await r.locator("td.num").allInnerTexts();
  expect(nums).toEqual(["4,200", "3,100", "980", "950", a.duration_text]);
  await expect(page.locator(".la-tile").nth(0).locator(".la-tile-value")).toHaveText("1");
  await expect(page.locator(".la-tile").nth(1).locator(".la-tile-value")).toHaveText("950");
});

test("MON-E2E-003 LA-E2E-003 a failure shows its stage + reason and Slack gets exactly one alert", async ({ page, context }) => {
  await openPage(page, context);
  const b = runBody();
  const failed = { ...b, status: "failed", stage: "loading", failure_code: "instantly_rejected", failure_reason: "HTTP 400 from leads/add" };
  const first = await reportOk(failed);
  expect(first.state).toBe("created");
  await refresh(page);
  const id = runId(b.run_key);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Failed");
  await expect(row(page, id).locator(".la-note")).toContainText("Loading:");
  await expect(row(page, id).locator(".la-note")).toContainText("Instantly refused");
  await expect(tile(page, "Failed").locator(".la-tile-value")).toHaveText("1");
  expect((await reportOk(failed)).state).toBe("unchanged");
  await refresh(page);
  await expect(rows(page)).toHaveCount(1);
  await expect.poll(async () => (await laSlack()).length).toBe(1);
  expect((await laSlack())[0].body.text).toContain(`?run=${id}`);
  await shot(page, "e2e-003-failed");
});

test("MON-E2E-004 LA-E2E-004 failed run detail equals the API; Back keeps brand; deep link works", async ({ page, context }) => {
  const ok = runBody();
  await reportOk({ ...ok, status: "done", counts: DONE_COUNTS });
  const bad = runBody({ campaign_name: "E2E CloudPeak Bad" });
  await reportOk({ ...bad, status: "failed", stage: "verifying", failure_code: "elv_out_of_credits", counts: { pulled: 500 } });
  const inv = runBody({ brand: "inlume", campaign_name: "E2E Inlume Refill" });
  await reportOk({ ...inv, status: "done", counts: DONE_COUNTS });
  const id = runId(bad.run_key);
  await openPage(page, context);
  await page.locator("#la-f-brand").selectOption("cloudpeak");
  await expect(page).toHaveURL(/brand=cloudpeak/);
  await expect(rows(page)).toHaveCount(2);
  await row(page, id).locator("a.la-run-id").click();
  await expect(page).toHaveURL(new RegExp(`brand=cloudpeak.*run=${id}|run=${id}.*brand=cloudpeak`));
  const d = await api(page, `/api/lead-automation/runs/${id}`);
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator(".la-d-alert.la-d-dead p").first()).toHaveText(d.run.failure_text);
  await expect(det.locator(".la-funnel .la-f-value").first()).toHaveText("500");
  await expect(det.locator(".la-timeline li")).toHaveCount(d.events.length);
  await expect(det.locator(".la-timeline li .la-tl-text")).toHaveText(d.events.map((e: { text: string }) => e.text));
  await page.goBack();
  await expect(page).toHaveURL(/brand=cloudpeak/);
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator("#la-f-brand")).toHaveValue("cloudpeak");
  await page.goto(`/lead-automation?brand=cloudpeak&run=${id}`);
  await expect(page.locator("#la-detail #la-d-title")).toContainText(`Run #${id}`);
  await page.reload();
  await expect(page.locator("#la-detail #la-d-title")).toContainText(`Run #${id}`);
  await expect(page.locator("#la-detail .la-d-alert.la-d-dead")).toBeVisible();
});

test("MON-E2E-005 LA-E2E-005 Problems + CloudPeak narrow to the API's rows; reload keeps them; Clear restores", async ({ page, context }) => {
  const mk = async (over: Record<string, unknown>, rep: Record<string, unknown>) => { const b = runBody(over); await reportOk({ ...b, ...rep }); };
  await mk({}, { status: "done", counts: DONE_COUNTS });
  await mk({}, { status: "failed", failure_code: "elv_out_of_credits", stage: "verifying" });
  await mk({}, { status: "partial", failure_code: "instantly_rejected", stage: "loading", counts: { loaded: 10 } });
  await mk({ brand: "inlume", campaign_name: "E2E Inlume" }, { status: "failed", failure_code: "elv_out_of_credits" });
  await mk({ brand: "pelicaniq", campaign_name: "E2E PLQ" }, { status: "done", counts: DONE_COUNTS });
  await openPage(page, context);
  await expect(rows(page)).toHaveCount(5);
  await page.locator("#la-f-status").selectOption("problems");
  await expect(rows(page)).toHaveCount((await api(page, "/api/lead-automation/runs?status=problems")).runs.length);
  await page.locator("#la-f-brand").selectOption("cloudpeak");
  const n = (await api(page, "/api/lead-automation/runs?status=problems&brand=cloudpeak")).runs.length;
  expect(n).toBe(2);
  await expect(rows(page)).toHaveCount(n);
  await expect(page).toHaveURL(/status=problems/);
  await expect(page).toHaveURL(/brand=cloudpeak/);
  await page.reload();
  await expect(rows(page)).toHaveCount(n);
  await expect(page.locator("#la-f-status")).toHaveValue("problems");
  await expect(page.locator("#la-f-brand")).toHaveValue("cloudpeak");
  await page.locator("[data-la-act=clear]").first().click();
  await expect(rows(page)).toHaveCount(5);
});

test("MON-E2E-006 LA-E2E-006 120 runs page 50 -> 100 -> 120 with Load more, all ids unique", async ({ page, context }) => {
  test.setTimeout(180_000);
  const t0 = Date.now() - 3_600_000;
  for (let i = 0; i < 120; i += 10) {
    await Promise.all(Array.from({ length: 10 }, (_, j) => reportOk(runBody({ status: "done", counts: DONE_COUNTS,
      started_at: new Date(t0 + (i + j) * 1000).toISOString(), finished_at: new Date(t0 + (i + j) * 1000 + 60_000).toISOString() }))));
  }
  await openPage(page, context);
  await expect(rows(page)).toHaveCount(50);
  await page.locator("#la-more").click();
  await expect(rows(page)).toHaveCount(100);
  await page.locator("#la-more").click();
  await expect(rows(page)).toHaveCount(120);
  await expect(page.locator("#la-more")).toHaveCount(0);
  const ids = await rows(page).evaluateAll((trs) => trs.map((tr) => tr.getAttribute("data-run-id")));
  expect(new Set(ids).size).toBe(120);
});

test("MON-E2E-007 LA-E2E-007 a live run updates by itself and polling stops once Done", async ({ page, context }) => {
  const b = runBody();
  await reportOk({ ...b, stage: "pulling", counts: { pulled: 100 } });
  const id = runId(b.run_key);
  await page.clock.install();
  await openPage(page, context);
  await expect(row(page, id).locator("td.num").first()).toHaveText("100");
  await reportOk({ ...b, stage: "filtering", counts: { pulled: 2500, filtered_out: 900 } });
  await page.clock.runFor(31_000);
  await expect(row(page, id).locator("td.num").first()).toHaveText("2,500");
  await expect(row(page, id).locator(".la-steps [aria-current=step]")).toHaveText("Filter");
  await reportOk({ ...b, status: "done", counts: DONE_COUNTS });
  await page.clock.runFor(31_000);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Done");
  let after = 0;
  page.on("request", (r) => { if (r.url().includes("/api/lead-automation")) after++; });
  await page.clock.runFor(65_000);
  await page.waitForTimeout(500);
  expect(after).toBe(0);
});

test("MON-E2E-008 LA-E2E-008 a silent run turns Stalled (in Problems) and Running again on a new report", async ({ page, context }) => {
  const b = runBody();
  await reportOk({ ...b, stage: "verifying", counts: { pulled: 300 } });
  const id = runId(b.run_key);
  backdateHeartbeat(b.run_key, 31, { started: true });
  await openPage(page, context);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Stalled");
  await expect(row(page, id).locator(".la-note-warn")).toContainText("No report from the loader for");
  await expect(tile(page, "Stalled").locator(".la-tile-value")).toHaveText("1");
  await page.locator("#la-f-status").selectOption("problems");
  await expect(row(page, id)).toBeVisible();
  await shot(page, "e2e-008-stalled");
  await reportOk({ ...b, stage: "loading", counts: { pulled: 300, loaded: 10 } });
  await refresh(page);
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator(".la-nomatch")).toBeVisible();
  await page.locator("[data-la-act=clear]").first().click();
  await expect(row(page, id).locator(".la-pill")).toHaveText("Running");
});

test("MON-E2E-009 LA-E2E-009 a Viewer and a Manager cannot see Lead Automation", async ({ browser }) => {
  for (const role of ["viewer", "manager"] as const) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signInAs(context, role);
    await page.goto("/");
    await expect(page.locator("a.rail-item").first()).toBeVisible();
    await expect(page.locator('a.rail-item[href="/lead-automation"]')).toHaveCount(0);
    await page.goto("/lead-automation");
    await expect(page.locator("h1.page-title")).toHaveText("Not authorized");
    await expect(page.locator(".stub h3")).toHaveText("You don’t have access to Lead Automation");
    const res = await page.request.get("/api/lead-automation");
    expect(res.status()).toBe(403);
    expect((await res.json()).error).toBe("forbidden_page");
    await context.close();
  }
});

test("MON-E2E-010 LA-E2E-010 the stock table flags empty, capped and stale campaigns (Low unreachable in P1)", async ({ page, context }) => {
  seedCampaigns([
    { n: 1, name: "CloudPeak E2E Empty", brand: "CloudPeak", leads_left: 0 },
    { n: 2, name: "CloudPeak E2E Few", brand: "CloudPeak", leads_left: 40 },
    { n: 3, name: "Inlume E2E Capped", brand: "Inlume", leads_left: 1500, capped: true },
    { n: 4, name: "Pelican E2E Stale", brand: "Pelican", workspace: "pelicaniq", leads_left: 600, synced_min_ago: 180 },
  ]);
  await openPage(page, context);
  const stockRow = (name: string) => page.locator(".la-stock tbody tr", { hasText: name });
  const pill = (name: string) => stockRow(name).locator("td").nth(4).locator(".la-pill");
  await expect(page.locator(".la-stock tbody tr")).toHaveCount(4);
  await expect(stockRow("E2E Empty").locator("td").nth(2)).toHaveText("0");
  await expect(pill("E2E Empty")).toHaveText("Empty");
  await expect(pill("E2E Empty")).toHaveClass(/la-dead/);
  // GAP-MON-1: Phase 1 has no rule threshold, so a small stock is OK, never Low.
  await expect(stockRow("E2E Few").locator("td").nth(2)).toHaveText("40");
  await expect(pill("E2E Few")).toHaveText("OK");
  await expect(pill("E2E Few")).toHaveClass(/la-ok/);
  await expect(stockRow("E2E Capped").locator("td").nth(2)).toHaveText("1,500+");
  await expect(pill("E2E Capped")).toHaveText("OK");
  await expect(pill("E2E Stale")).toHaveText("Unknown");
  await expect(pill("E2E Stale")).toHaveClass(/la-muted/);
  await expect(stockRow("E2E Stale").locator(".la-stale")).toHaveText("Sync is late: stock unknown");
  await expect(stockRow("E2E Empty").locator(".la-stale")).toHaveCount(0);
  await shot(page, "e2e-010-stock");
});

test("MON-E2E-011 LA-E2E-017 keyboard only: filters, row, Enter opens, Escape returns focus; pills pass AA", async ({ page, context }) => {
  const ok = runBody();
  await reportOk({ ...ok, status: "done", counts: DONE_COUNTS });
  const bad = runBody({ campaign_name: "E2E Keyboard Failed" });
  await reportOk({ ...bad, status: "failed", stage: "verifying", failure_code: "elv_out_of_credits" });
  const badId = runId(bad.run_key);
  await openPage(page, context);
  await page.locator("#la-refresh").focus();
  const active = () => page.evaluate(() => { const a = document.activeElement; return a ? (a.id || a.className || a.tagName) : ""; });
  for (let i = 0; i < 10 && (await active()) !== "la-f-status"; i++) await page.keyboard.press("Tab");
  expect(await active()).toBe("la-f-status");
  expect(await ring(page)).toBe(true);
  await page.keyboard.press("ArrowDown"); // All -> Problems
  await expect(page).toHaveURL(/status=problems/);
  await expect(rows(page)).toHaveCount(1);
  for (let i = 0; i < 20 && (await active()) !== "la-run-id"; i++) await page.keyboard.press("Tab");
  expect(await active()).toBe("la-run-id");
  expect(await ring(page)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`run=${badId}`));
  await expect(page.locator("#la-d-title")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#la-detail")).toBeHidden();
  await expect(row(page, badId).locator("a.la-run-id")).toBeFocused();
  await page.locator("[data-la-act=clear]").first().click();
  await expect(rows(page)).toHaveCount(2);
  // AC scope: the pills. (The grey .la-tile-label/.la-tile-sub text is 3.75:1 on white, below AA:
  // reported in the handoff, not asserted here.)
  const { counts, failures } = await contrastAudit(page, ".la-runs .la-pill");
  expect(counts.text).toBeGreaterThan(0);
  expect(failures).toEqual([]);
});

test("MON-E2E-012 a partly failed load shows Partial + reason and sends one :warning: to Slack", async ({ page, context }) => {
  await openPage(page, context);
  const b = runBody();
  await reportOk({ ...b, status: "partial", stage: "loading", failure_code: "instantly_rejected",
    failure_reason: "chunk 2 of 3: HTTP 400", counts: { pulled: 1200, eligible: 900, verified: 800, loaded: 500, load_failed: 300 } });
  const id = runId(b.run_key);
  await refresh(page);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Partial");
  await expect(row(page, id).locator(".la-note-warn")).toContainText("Loading:");
  await expect(row(page, id).locator(".la-note-warn")).toContainText("Instantly refused");
  await expect(tile(page, "Partial").locator(".la-tile-value")).toHaveText("1");
  await row(page, id).locator("a.la-run-id").click();
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator(".la-d-alert.la-d-warn")).toContainText("Partly failed at Loading");
  await expect(det.locator(".la-funnel .la-f-value").nth(3)).toHaveText("500");
  await expect(det.locator(".la-funnel")).toContainText("300 failed to load");
  await expect.poll(async () => (await laSlack()).length).toBe(1);
  expect((await laSlack())[0].body.text.startsWith(":warning:")).toBe(true);
});

test("MON-E2E-013 a skipped load is muted, outside Problems, and never alerts", async ({ page, context }) => {
  await openPage(page, context);
  const b = runBody();
  await reportOk({ ...b, status: "skipped", failure_code: "stock_ok" });
  const id = runId(b.run_key);
  await refresh(page);
  const r = row(page, id);
  await expect(r.locator(".la-pill")).toHaveText("Skipped");
  await expect(r.locator(".la-pill")).toHaveClass(/la-muted/);
  await expect(r.locator(".la-note")).toHaveText("The campaign already has enough unsent leads.");
  expect((await r.locator("td.num").allInnerTexts()).slice(0, 4)).toEqual(["—", "—", "—", "—"]);
  await page.locator("#la-f-status").selectOption("problems");
  await expect(page.locator(".la-nomatch")).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await page.waitForTimeout(1500);
  expect(await laSlack({ all: true })).toEqual([]);
});

test("MON-E2E-014 LA-SW-001 a loader silent for 6 h is Failed + alerted; a late done is ignored; a new key starts fresh", async ({ page, context }) => {
  test.setTimeout(120_000);
  await signIn(context, "admin");
  const b = runBody();
  await reportOk({ ...b, stage: "filtering", counts: { pulled: 700 } });
  const id = runId(b.run_key);
  backdateHeartbeat(b.run_key, 361, { started: true });
  try {
    await tick({ request: page.request });
    await expect.poll(async () => (await api(page, `/api/lead-automation/runs/${id}`)).run?.status, { timeout: 30_000 }).toBe("failed");
  } finally { reseed(); }
  await openPage(page, context);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Failed");
  await expect(row(page, id).locator(".la-note-dead")).toContainText("the loader stopped reporting");
  await expect.poll(async () => (await laSlack()).length, { timeout: 30_000 }).toBe(1);
  expect((await laSlack())[0].body.text).toContain("(reporter_silent)");
  expect((await reportOk({ ...b, status: "done", counts: DONE_COUNTS })).state).toBe("ignored_terminal");
  const fresh = { ...b, run_key: b.run_key + "-2" };
  await reportOk({ ...fresh, stage: "pulling" });
  await refresh(page);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Failed");
  await expect(row(page, runId(fresh.run_key)).locator(".la-pill")).toHaveText("Running");
  await expect(rows(page)).toHaveCount(2);
});

test("MON-E2E-015 Slack down when a load fails: the alert still arrives later, exactly once", async ({ page, context }) => {
  test.setTimeout(150_000);
  await knob({ slack: "503" });
  await openPage(page, context);
  const b = runBody();
  const res = await reportOk({ ...b, status: "failed", stage: "pulling", failure_code: "elv_out_of_credits" });
  expect(res.alert).toBe("retry");
  const id = runId(b.run_key);
  await refresh(page);
  await expect(row(page, id).locator(".la-pill")).toHaveText("Failed");
  expect(await laSlack()).toEqual([]);
  expect((await laSlack({ all: true })).length).toBe(1);
  await knob({ slack: "ok" });
  try {
    makeAlertDue(b.run_key);
    await tick({ request: page.request });
    await expect.poll(async () => (await laSlack()).length, { timeout: 30_000 }).toBe(1);
    await tick({ request: page.request });
    await tick({ request: page.request });
    await page.waitForTimeout(2000);
    expect((await laSlack()).length).toBe(1);
    expect((await laSlack())[0].body.text).toContain(`?run=${id}`);
  } finally { reseed(); }
});

test("MON-E2E-016 the network drops: rows stay with an out-of-date notice, then it recovers", async ({ page, context }) => {
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await openPage(page, context);
  await expect(rows(page)).toHaveCount(2);
  await page.route("**/api/lead-automation/runs**", (r) => r.abort("internetdisconnected"));
  await refresh(page);
  await expect(page.locator(".la-stale-note")).toContainText("Data may be out of date.");
  await expect(rows(page)).toHaveCount(2);
  await page.unroute("**/api/lead-automation/runs**");
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await refresh(page);
  await expect(page.locator(".la-stale-note")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(3);
});

test("MON-E2E-017 LA-UI-014 a 503 answer shows an English panel and Refresh recovers", async ({ page, context }) => {
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await signIn(context, "admin");
  const unavailable = (r: import("@playwright/test").Route) =>
    r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: "lead_automation_unavailable" }) });
  await page.route(/\/api\/lead-automation(\?|$)/, unavailable);
  await page.goto("/lead-automation");
  const panel = page.locator("#la-list .la-error");
  await expect(panel).toContainText("Lead Automation data could not be read right now. Try Refresh in a minute.");
  await expect(panel).not.toContainText("lead_automation_unavailable");
  await page.unroute(/\/api\/lead-automation(\?|$)/, unavailable);
  await panel.getByRole("button", { name: "Refresh" }).click();
  await expect(page.locator("#la-list .la-error")).toHaveCount(0);
  await expect(page.locator(".la-tiles")).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
});

test("MON-E2E-018 an expired session goes to sign-in and back to the same filtered page", async ({ page, context }) => {
  await reportOk({ ...runBody(), status: "failed", failure_code: "elv_out_of_credits" });
  await openPage(page, context, "?status=problems&days=30");
  await expect(rows(page)).toHaveCount(1);
  try {
    dropAdminSession();
    await refresh(page);
    await expect(page).toHaveURL(/\/signin\?next=/);
  } finally { restoreSessions(); }
  const next = new URL(page.url()).searchParams.get("next");
  expect(next).toBe("/lead-automation?status=problems&days=30");
  // Google sign-in is out of reach locally: a fresh session row stands in for it, then /signin's next.
  await page.goto(next as string);
  await expect(page.locator("#la-f-status")).toHaveValue("problems");
  await expect(page.locator("#la-f-days")).toHaveValue("30");
  await expect(rows(page)).toHaveCount(1);
});

test("MON-E2E-019 contradictory counts are shown as reported with a notice", async ({ page, context }) => {
  const b = runBody();
  await reportOk({ ...b, status: "done", counts: { pulled: 100, filtered_out: 10, eligible: 50 } });
  const id = runId(b.run_key);
  await openPage(page, context);
  expect((await row(page, id).locator("td.num").allInnerTexts()).slice(0, 2)).toEqual(["100", "10"]);
  await row(page, id).locator("a.la-run-id").click();
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator(".la-d-mismatch")).toContainText("These counts do not add up.");
  await expect(det.locator(".la-funnel .la-f-value").nth(0)).toHaveText("100");
  await expect(det.locator(".la-funnel .la-f-value").nth(1)).toHaveText("10");
  await expect(det.locator(".la-funnel")).toContainText("50 eligible");
});

test("MON-E2E-020 the period changes tiles and log; a bad URL value falls back to 7 days / All", async ({ page, context }) => {
  // Reported now, then back-dated in D1: ingest clamps started_at to the last
  // 24 h, so old timestamps cannot be sent through it.
  for (const d of [0.5, 3, 20]) {
    const b = runBody();
    await reportOk({ ...b, status: "done", counts: DONE_COUNTS });
    backdateRun(b.run_key, d);
  }
  await openPage(page, context);
  for (const [days, n] of [["1", 1], ["30", 3], ["7", 2]] as const) {
    await page.locator("#la-f-days").selectOption(days);
    await expect(page).toHaveURL(new RegExp(`days=${days}`));
    const sum = await api(page, `/api/lead-automation?days=${days}`);
    expect((await api(page, `/api/lead-automation/runs?days=${days}`)).runs.length).toBe(n);
    await expect(rows(page)).toHaveCount(n);
    await expect(page.locator(".la-tile-label").first()).toHaveText(`Runs · ${sum.tiles.window_text}`);
    await expect(page.locator(".la-tile-value").first()).toHaveText(String(sum.tiles.runs));
  }
  await page.goto("/lead-automation?days=99&status=bogus");
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator("#la-f-days")).toHaveValue("7");
  await expect(page.locator("#la-f-days option:checked")).toHaveText("Last 7 days");
  await expect(page.locator("#la-f-status option:checked")).toHaveText("Status: All");
  await expect(page.locator(".la-error, .la-stale-note")).toHaveCount(0);
});

test("MON-E2E-021 LA-UI-003 HTML in loader-sent names is shown as text and never runs", async ({ page, context }) => {
  let dialogs = 0;
  page.on("dialog", (d) => { dialogs++; void d.dismiss(); });
  await openPage(page, context);
  const b = runBody({ campaign_name: "<img src=x onerror=alert(1)>", reporter: "<script>alert(2)</script>" });
  await reportOk({ ...b, status: "failed", failure_code: "loader_exception", failure_reason: "<b>boom</b>" });
  const id = runId(b.run_key);
  await refresh(page);
  await expect(row(page, id)).toContainText("<img src=x onerror=alert(1)>");
  await expect(row(page, id)).toContainText("<script>alert(2)</script>");
  await row(page, id).locator("a.la-run-id").click();
  await expect(page.locator("#la-detail .la-d-sub")).toContainText("<img src=x onerror=alert(1)>");
  await expect(page.locator("#la-detail .la-d-details")).toContainText("<script>alert(2)</script>");
  await expect(page.locator("#la-root img, #la-root script, #la-root b:text('boom')")).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(dialogs).toBe(0);
});

test("MON-E2E-022 reported BuiltWith runs fill the technology meter; storeleads changes nothing", async ({ page, context }) => {
  await reportOk({ ...runBody({ source: "builtwith", technologies: ["Shopify", "WooCommerce-Checkout"] }), status: "done", counts: DONE_COUNTS });
  await reportOk({ ...runBody({ source: "builtwith", technologies: ["Shopify"] }), status: "done", counts: DONE_COUNTS });
  await reportOk({ ...runBody({ source: "storeleads", technologies: ["Magento"] }), status: "done", counts: DONE_COUNTS });
  await openPage(page, context);
  const slots = (await api(page, "/api/lead-automation")).tech_slots;
  expect(slots.used_text).toBe("2 / 190");
  const card = page.locator(".la-slots");
  await expect(card.locator(".la-slots-used")).toHaveText(`${slots.used_text} used`);
  await expect(card.locator(".la-chip")).toHaveText(["Shopify · 2 calls", "WooCommerce-Checkout · 1 call"]);
  await expect(card.locator(".la-pill")).toHaveText("OK");
  await expect(card).not.toContainText("Magento");
  await shot(page, "e2e-022-slots");
});

test("MON-E2E-023 known campaigns link to Cold Emailing Campaigns; unknown ones do not", async ({ page, context }) => {
  seedCampaigns([{ n: 7, name: "CloudPeak E2E Known", brand: "CloudPeak", leads_left: 900 }]);
  const known = runBody({ campaign_id: campId(7), campaign_name: "ignored, the campaign row wins" });
  await reportOk({ ...known, status: "done", counts: DONE_COUNTS });
  const ghost = runBody({ campaign_id: campId(99), campaign_name: "Ghost Campaign" });
  await reportOk({ ...ghost, status: "done", counts: DONE_COUNTS });
  await openPage(page, context);
  await row(page, runId(ghost.run_key)).locator("a.la-run-id").click();
  await expect(page.locator("#la-detail .la-d-sub")).toContainText("Ghost Campaign");
  await expect(page.locator("#la-detail .la-d-open")).toHaveCount(0);
  await page.goBack();
  await row(page, runId(known.run_key)).locator("a.la-run-id").click();
  await expect(page.locator("#la-detail .la-d-sub")).toContainText("CloudPeak E2E Known");
  const open = page.locator("#la-detail a.la-d-open");
  await expect(open).toHaveText("Open campaign in Cold Emailing Campaigns");
  await open.click();
  await expect(page).toHaveURL(/\/cold-campaigns$/);
});

test("MON-E2E-024 nothing running: no periodic request; Refresh picks up a new run", async ({ page, context }) => {
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await reportOk({ ...runBody(), status: "failed", failure_code: "elv_out_of_credits" });
  await page.clock.install();
  await openPage(page, context);
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator("#la-count")).toHaveText("2 runs · updated just now");
  let calls = 0;
  page.on("request", (r) => { if (r.url().includes("/api/")) calls++; });
  await page.clock.runFor(65_000);
  await page.waitForTimeout(500);
  expect(calls).toBe(0);
  const b = runBody();
  await reportOk({ ...b, status: "done", counts: DONE_COUNTS });
  await page.clock.runFor(35_000);
  await expect(rows(page)).toHaveCount(2);
  await refresh(page);
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, runId(b.run_key))).toBeVisible();
  await expect(page.locator("#la-count")).toHaveText("3 runs · updated just now");
});

test("MON-E2E-025 a filter mix with no match says so (not the first-run panel); Clear recovers", async ({ page, context }) => {
  await reportOk({ ...runBody(), status: "done", counts: DONE_COUNTS });
  await reportOk({ ...runBody({ brand: "inlume", campaign_name: "E2E Inlume" }), status: "done", counts: DONE_COUNTS });
  await openPage(page, context);
  await page.locator("#la-f-origin").selectOption("agent");
  await page.locator("#la-f-brand").selectOption("pelicaniq");
  await expect(page).toHaveURL(/origin=agent/);
  await expect(page).toHaveURL(/brand=pelicaniq/);
  await expect(page.locator(".la-nomatch p")).toHaveText("No runs match these filters.");
  await expect(page.locator(".la-empty")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  await page.locator(".la-nomatch [data-la-act=clear]").click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page).not.toHaveURL(/origin=|brand=/);
});

test("MON-E2E-026 LA-UI-005 a finished script run: funnel, breakdowns, details and timeline equal the API", async ({ page, context }) => {
  const b = runBody({ reporter: "lg_bw_topup.py", source: "builtwith", technologies: ["Shopify"], countries: ["US", "CA"] });
  await reportOk({ ...b, stage: "pulling" });
  await reportOk({ ...b, stage: "verifying", counts: { pulled: 4200 } });
  await reportOk({ ...b, status: "done", counts: DONE_COUNTS,
    filter_breakdown: { free_mail: 1200, no_email: 1500, duplicate: 400 },
    verify_breakdown: { ok: 980, invalid: 90, catch_all: 30 },
    load_breakdown: { duplicated_leads: 31, in_blocklist: 9 } });
  const id = runId(b.run_key);
  await openPage(page, context);
  await row(page, id).locator("a.la-run-id").click();
  const { run, events } = await api(page, `/api/lead-automation/runs/${id}`);
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator(".la-funnel .la-f-value")).toHaveText(["4,200", "3,100", "980", "950"]);
  const labels = run.filter_breakdown.map((x: { label: string }) => x.label);
  expect(run.filter_breakdown.map((x: { count: number }) => x.count)).toEqual([1500, 1200, 400]);
  await expect(det.locator(".la-break-filter .la-bars-label")).toHaveText(labels);
  await expect(det.locator(".la-break-filter .la-card-note")).toHaveText("3,100");
  await expect(det.locator(".la-break-verify .la-bars-label")).toHaveText(run.verify_breakdown.map((x: { label: string }) => x.label));
  await expect(det.locator(".la-break-load .la-bars-label")).toHaveText(run.load_rows.map((x: { label: string }) => x.label));
  const dd = async (label: string) => det.locator(".la-d-details dt", { hasText: new RegExp(`^${label}$`) }).locator("xpath=following-sibling::dd[1]");
  await expect(await dd("Origin")).toHaveText(run.origin_text);
  expect(run.origin_text).toContain("lg_bw_topup.py");
  await expect(await dd("Technologies")).toHaveText("Shopify");
  await expect(await dd("Countries")).toHaveText("US, CA");
  await expect(await dd("Started")).toHaveText(run.started_text);
  await expect(await dd("Finished")).toHaveText(`${run.finished_text} · ${run.duration_text}`);
  await expect(await dd("Stock before")).toHaveText("—");
  await expect(await dd("Stock after")).toHaveText("—");
  await expect(det.locator(".la-timeline .la-tl-text")).toHaveText(events.map((e: { text: string }) => e.text));
  expect(events.map((e: { kind: string }) => e.kind)).toEqual(["created", "reported", "finished"]);
  await shot(page, "e2e-026-detail");
  await page.keyboard.press("Escape");
  await expect(page.locator("#la-detail")).toBeHidden();
  await expect(row(page, id)).toBeVisible();
});
