// Reports E2E (2026-11-03). Run through e2e/playwright/run.sh.
// RPT-E2E-001: an admin opens SDR Ops > Reports for 2026-11-02 (rows seeded
// from the fmt.py fixture); the totals banner shows 8,770 / 364 / 96 / 73 (PelicanIQ, Westpeak/CloudPeak
// and Inlume only, Pedro 2026-11-03),
// deltas vs Nov 1, the NEW · sub-rows; "Export as Slack text" equals fmt.py's
// output; Trend draws three charts; Bookings links to AE Load. A member gets
// the forbidden screen. The spec deletes what it wrote. E2E_SHOTS=<dir> saves screenshots.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const FX = join(process.cwd(), "src/__tests__/fixtures"); // run.sh runs from the repo root
const ROWS = JSON.parse(readFileSync(join(FX, "lead-contacted-2026-11-02.rows.json"), "utf8"));
const TEXT = readFileSync(join(FX, "lead-contacted-2026-11-02.txt"), "utf8");
const shots = process.env.E2E_SHOTS;
const q = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

function seed(day: string, k: number) {
  const vals = ROWS.map((r: Record<string, unknown>) => `(${q(day)}, ${q(r.company)}, 0, NULL, ${Math.round(Number(r.contacted) * k)}, ${q(r.replies)}, ${q(r.old_pos)}, ${q(r.new_pos)}, NULL, NULL, 'e2e', '2026-11-03T06:45:00Z')`);
  vals.push(`(${q(day)}, 'NEW · CloudPeak', 1, 'Westpeak', 1677, 1, 0, 0, 1677, NULL, 'e2e', '2026-11-03T06:45:00Z')`);
  d1(`INSERT INTO sdr_daily_report (day, company, is_sub, parent, contacted, replies, old_pos, new_pos, sent, bounced, source, synced_at) VALUES ${vals.join(", ")}`);
}

test.beforeEach(() => {
  d1("DELETE FROM sdr_daily_report WHERE source = 'e2e'");
  seed("2026-11-01", 0.5);
  seed("2026-11-02", 1);
});
test.afterEach(() => d1("DELETE FROM sdr_daily_report WHERE source = 'e2e'"));

test("RPT-E2E-001 admin: daily totals, Slack export = fmt.py, trend, bookings; member refused", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/reports?tab=daily&day=2026-11-02");
  await expect(page.locator("a.rail-item[data-nav='reports']")).toHaveAttribute("aria-current", "page");
  const banner = page.locator(".rp-banner");
  await expect(banner).toContainText("8,770");
  await expect(banner).toContainText("364");
  await expect(banner).toContainText("96");
  await expect(banner).toContainText("73");
  await expect(page.locator(".rp-table").first()).not.toContainText("Bryt");
  await expect(page.locator(".rp-table").first()).toContainText("Westpeak/CloudPeak");
  await expect(page.locator("tr[data-co='PLQ'] .rp-delta").first()).toHaveText("+2,513");
  await expect(page.locator(".rp-subs")).toContainText("NEW · CloudPeak (in Westpeak)");
  if (shots) await page.screenshot({ path: `${shots}/reports-daily.png`, fullPage: true });

  await page.getByRole("button", { name: "Export as Slack text" }).click();
  await expect(page.locator(".rp-slack-text")).toHaveValue(TEXT);

  await page.getByRole("tab", { name: "Trend" }).click();
  await expect(page).toHaveURL(/tab=trend/);
  await expect(page.locator(".rp-chart")).toHaveCount(3);
  if (shots) await page.screenshot({ path: `${shots}/reports-trend.png`, fullPage: true });

  await page.getByRole("tab", { name: "Bookings" }).click();
  await expect(page.locator(".rp-banner")).toContainText("BOOKINGS");
  await expect(page.locator("a[href='/ae-load']").first()).toBeVisible();

  await context.clearCookies();
  await signIn(context, "member");
  await page.goto("/reports");
  await expect(page.locator(".rp-banner")).toHaveCount(0);
  await expect(page.getByText("SDR Ops shows Westpeak")).toBeVisible();
});
