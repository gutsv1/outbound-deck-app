// Demos over time E2E (2026-11-10). Run through e2e/playwright/run.sh.
// DEMO-E2E-001: an admin opens Reports > Demos over time; the line chart
// draws Total / Cold Emailing / Cold Calling from seeded VIP DEMO rows, the
// grain toggle regroups (day / week / month), Held switches the metric, a
// legend toggle hides a line, hover shows the tooltip, the table view lists
// the periods, and the backfill banner shows while the sync is incomplete.
// The spec deletes what it wrote. E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;

function ptToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function clean() {
  d1("DELETE FROM sdr_demo_activities WHERE activity_id >= 990000000");
  d1("DELETE FROM sdr_demo_sync");
  d1("DELETE FROM sdr_won_deals WHERE deal_id >= 990000000");
  d1("DELETE FROM sdr_won_sync");
}

test.beforeEach(() => {
  clean();
  const t = ptToday();
  const rows: string[] = [];
  let id = 990000000;
  // 3 days back: 4 cold email (2 done), 2 Cold Calling (1 done), 1 other.
  const day = addDays(t, -3);
  for (let i = 0; i < 4; i++) rows.push(`(${id++}, ${id}, 12, 1, 'cold_email', '${day}', '${day}', ${i < 2 ? 1 : 0}, 'e2e')`);
  for (let i = 0; i < 2; i++) rows.push(`(${id++}, ${id}, 72, 1, 'cold_call', '${day}', '${day}', ${i < 1 ? 1 : 0}, 'e2e')`);
  rows.push(`(${id++}, ${id}, 11, 1, 'other', '${day}', '${day}', 0, 'e2e')`);
  // 40 days back: 3 cold email.
  const old = addDays(t, -40);
  for (let i = 0; i < 3; i++) rows.push(`(${id++}, ${id}, 59, 1, 'cold_email', '${old}', '${old}', 1, 'e2e')`);
  d1(`INSERT INTO sdr_demo_activities (activity_id, deal_id, pipeline_id, resolved, source, booked_day, due_day, done, synced_at) VALUES ${rows.join(",")}`);
  // Won, 3 days back: 2 cold email, 1 Cold Calling, 1 other.
  d1(`INSERT INTO sdr_won_deals (deal_id, pipeline_id, source, won_day, won_time, value, currency, synced_at) VALUES
    (990000001, 12, 'cold_email', '${day}', 'x', 500, 'USD', 'e2e'), (990000002, 59, 'cold_email', '${day}', 'x', 500, 'USD', 'e2e'),
    (990000003, 72, 'cold_call', '${day}', 'x', 500, 'USD', 'e2e'), (990000004, 66, 'other', '${day}', 'x', 500, 'USD', 'e2e')`);
  d1("INSERT INTO sdr_won_sync (id, watermark, backfill_done) VALUES (1, '2026-11-10T00:00:00Z', 1)");
  d1("INSERT INTO sdr_demo_sync (id, backfill_month, backfill_start, backfill_done, last_run_at) VALUES (1, '2025-06', 0, 0, '2026-11-10T00:00:00Z')");
});

test.afterEach(() => clean());

test("DEMO-E2E-001 admin: lines, grain toggle, Held, legend, tooltip, table, banner", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/reports?tab=demos");
  const root = page.locator(".dt-root");
  await expect(root).toBeVisible();
  await expect(page.locator(".rp-tab[data-tab='demos']")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".rp-day")).toBeHidden();
  await expect(page.locator(".dt-banner[data-state='backfilling']")).toContainText("Backfilling");
  // Default: week, 6 months, booked.
  await expect(page.locator(".dt-grain-btn[data-grain='week']")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".dt-range-btn[data-range='6m']")).toHaveAttribute("aria-pressed", "true");
  const stats = page.locator(".ae-stats .ae-stat b");
  await expect(stats).toHaveText(["10", "7", "2", "1", "4"]);
  await expect(page.locator(".dt-line")).toHaveCount(4);
  await expect(page.locator(".dt-line-won")).toHaveAttribute("style", /stroke-dasharray/);
  if (shots) await page.screenshot({ path: `${shots}/demotrend-week.png`, fullPage: true });

  // Day grain resets the range to 30 days: the 40-day-old rows drop out.
  await page.locator(".dt-grain-btn[data-grain='day']").click();
  await expect(page.locator(".dt-range-btn[data-range='30d']")).toHaveAttribute("aria-pressed", "true");
  await expect(stats).toHaveText(["7", "4", "2", "1", "4"]);
  await expect(page.locator(".dt-col")).toHaveCount(30);

  // Hover a column: the tooltip lists the three series.
  const day3 = page.locator(".dt-col").nth(26);
  await day3.hover();
  await expect(page.locator(".dt-tip")).toBeVisible();
  await expect(page.locator(".dt-tip")).toContainText("Cold Emailing 4");
  await expect(page.locator(".dt-tip")).toContainText("Cold Calling 2");
  await expect(page.locator(".dt-tip")).toContainText("Won 4");

  // Held = done only.
  await page.locator(".dt-metric-btn[data-metric='held']").click();
  await expect(stats).toHaveText(["3", "2", "1", "0", "4"]); // Won shows with Held too
  await expect(page.locator("figcaption")).toContainText("Demos held per day");

  // Legend toggles hide a line without a reload.
  await page.locator(".dt-leg[data-series='cold_call']").click();
  await expect(page.locator(".dt-line")).toHaveCount(3);
  await expect(page.locator(".dt-leg[data-series='cold_call']")).toHaveAttribute("aria-pressed", "false");
  // Hiding Cold Calling removes its won deal from the Won line.
  await page.locator(".dt-col").nth(26).hover();
  await expect(page.locator(".dt-tip")).toContainText("Won 3");

  // Month grain, All: the table view lists months newest first.
  await page.locator(".dt-metric-btn[data-metric='booked']").click();
  await page.locator(".dt-grain-btn[data-grain='month']").click();
  await expect(page.locator(".dt-range-btn[data-range='all']")).toHaveAttribute("aria-pressed", "true");
  await expect(stats.first()).toHaveText("10");
  await page.locator(".rp-tableview summary").click();
  const first = page.locator(".dt-table tbody tr").first();
  await expect(first).toContainText("partial");
  await expect(page.locator(".dt-table thead")).toContainText("Won total");
  await expect(page.locator(".dt-table tbody tr td.dt-won-total").first()).toHaveText("4");
  if (shots) await page.screenshot({ path: `${shots}/demotrend-month.png`, fullPage: true });
});
