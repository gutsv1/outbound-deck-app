// Full Funnel E2E (2026-11-03). Run through e2e/playwright/run.sh.
// FUNNEL-E2E-001: an admin opens Reports > Full Funnel for the week of
// 2026-10-26; the three brand tables (and only those) show the seeded counts
// and rates, a typed override tints the cell and moves the total and the KPI
// card, clearing it falls back. The spec deletes what it wrote.
// E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const DAYS = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"];

function clean() {
  d1(`DELETE FROM sdr_daily_report WHERE day >= '2026-10-26' AND day <= '2026-10-30'`);
  d1(`DELETE FROM sdr_funnel_pd WHERE day >= '2026-10-26' AND day <= '2026-10-30'`);
  d1(`DELETE FROM sdr_funnel_overrides WHERE day >= '2026-10-26' AND day <= '2026-10-30'`);
  d1(`DELETE FROM sdr_funnel_override_log WHERE day >= '2026-10-26' AND day <= '2026-10-30'`);
  d1(`DELETE FROM sdr_funnel_booked WHERE day >= '2026-10-26' AND day <= '2026-10-30'`);
}

test.beforeEach(() => {
  clean();
  const rows: string[] = [];
  DAYS.forEach((d, i) => {
    rows.push(`('${d}','Westpeak',0,NULL,${10000 + i * 1000},${400 + i},0,${100 + i},'t')`);
    rows.push(`('${d}','PLQ',0,NULL,${20000 + i},${200 + i},0,${40 + i},'t')`);
    rows.push(`('${d}','Inlume',0,NULL,${1300 + i},${26 + i},0,${2 + i},'t')`);
    rows.push(`('${d}','Bryt',0,NULL,6209,90,0,11,'t')`);
  });
  d1(`INSERT INTO sdr_daily_report (day, company, is_sub, parent, contacted, replies, old_pos, new_pos, synced_at) VALUES ${rows.join(",")}`);
  // Demos Booked (2026-11-25): Pipedrive sync rows, 2 cold email + 1 cold calling.
  d1(`INSERT INTO sdr_funnel_booked (day, brand, metric, n, synced_at) VALUES ('2026-10-27','plq','booked_email',2,'t'), ('2026-10-27','plq','booked_call',1,'t')`);
  d1(`INSERT INTO sdr_funnel_pd (day, brand, metric, n, synced_at) VALUES ('2026-10-27','plq','held',2,'t'), ('2026-10-27','plq','won',1,'t')`);
});

test.afterEach(() => clean());

test("FUNNEL-E2E-001 admin: three brand tables, override tints + moves totals, clear falls back", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/reports?tab=funnel&day=2026-10-28");
  const plq = page.locator(".fn-brand[data-brand='plq']");
  await expect(plq).toBeVisible();
  await expect(page.locator(".fn-brand .fn-title")).toHaveText([
    "Full Funnel Performance - All brands (rollup)", "Full Funnel Performance - Westpeak/CloudPeak", "Full Funnel Performance - PelicanIQ", "Full Funnel Performance - Inlume"]);
  await expect(page.locator("#fn-root")).not.toContainText("Bryt");
  await expect(page.locator(".fn-range")).toHaveText("Week of Oct 25 – Oct 31");
  const booked = plq.locator("tr[data-metric='booked_email']");
  const total = plq.locator("tr[data-metric='booked']");
  await expect(booked.locator("input.fn-cell").nth(2)).toHaveValue("2");
  await expect(plq.locator("tr[data-metric='booked_call'] input.fn-cell").nth(2)).toHaveValue("1");
  await expect(total.locator("input")).toHaveCount(0); // derived, not editable
  await expect(total.locator("td").nth(2)).toHaveText("3");
  await expect(total.locator(".fn-tot")).toHaveText("3");
  await expect(plq.locator("tr[data-rate='held'] td").nth(2)).toHaveText("66.7%");
  await expect(plq.locator(".fn-kpi").nth(7)).toContainText("1 / 2");
  // Rate targets (2026-11-05): label on the row, green/red week total + KPI card.
  await expect(plq.locator("tr[data-rate='held'] th")).toContainText("target 55%");
  await expect(plq.locator("tr[data-rate='held'] .fn-tot")).toHaveClass(/fn-met/);
  await expect(plq.locator("tr[data-rate='book_email'] .fn-tot")).toHaveClass(/fn-miss/);
  await expect(plq.locator("tr[data-rate='reply'] .fn-rate-t")).toHaveCount(0);
  // 2026-11-26: email / cold calling / combined sections; calling rows present.
  await expect(plq.locator("tr.fn-sec th")).toHaveText(["Cold Emailing", "Cold Calling (dialer)", "Combined result"]);
  await expect(plq.locator("tr[data-metric='dialed']")).toHaveCount(1);
  // Humanized numbers (2026-11-27): no total shows 4+ digits without a separator.
  for (const t of await page.locator(".fn-tot, .fn-kpi-s").allTextContents()) expect(t).not.toMatch(/\d{4,}/);
  // Rollup (Toby 2026-11-27): first table, read-only, booked total sums the brands.
  const all = page.locator(".fn-brand[data-brand='all']");
  await expect(all.locator("input")).toHaveCount(0);
  // Only the booked total row is bold in the rollup, not every read-only row.
  await expect(all.locator("tr.fn-derived")).toHaveCount(1);
  await expect(all.locator("tr[data-metric='contacted'] td.fn-num").first()).toHaveCSS("font-weight", "400");
  await expect(all.locator("tr[data-metric='booked_call'] td").nth(2)).toHaveText("1");
  await expect(plq.locator("tr[data-rate='dials_per_book']")).toHaveCount(1);
  await expect(plq.locator(".fn-kpi").nth(1)).toContainText("Target 0.8% · below");
  await expect(plq.locator(".fn-kpi").nth(7)).toContainText("Target 18% · met");
  if (shots) await page.screenshot({ path: `${shots}/funnel-e2e-before.png`, fullPage: true });

  const cell = booked.locator("input.fn-cell").nth(2);
  await cell.fill("3");
  await cell.press("Enter");
  await expect(page.locator(".fn-msg")).toHaveText("Override saved.");
  await expect(booked.locator("td.fn-ovr")).toHaveCount(1);
  await expect(booked.locator(".fn-tot")).toHaveText("3");
  await expect(total.locator(".fn-tot")).toHaveText("4");
  await expect(plq.locator("tr[data-rate='held'] td").nth(2)).toHaveText("50%");
  await expect(booked.locator("input.fn-cell").nth(2)).toHaveAttribute("title", /Override by .* \(computed 2\)/);
  if (shots) await page.screenshot({ path: `${shots}/funnel-e2e-override.png`, fullPage: true });

  const again = booked.locator("input.fn-cell").nth(2);
  await again.fill("");
  await again.press("Enter");
  await expect(page.locator(".fn-msg")).toHaveText("Override cleared.");
  await expect(booked.locator("td.fn-ovr")).toHaveCount(0);
  await expect(total.locator(".fn-tot")).toHaveText("3");
  await expect(page.locator(".fn-log summary")).toHaveText("Override history (2)");
});

test("FUNNEL-E2E-002 month + custom ranges: week columns, read-only, charts", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/reports?tab=funnel&day=2026-10-28");
  await expect(page.locator(".fn-charts .fn-chart")).toHaveCount(3);
  await page.screenshot({ path: "/tmp/fn-week.png", fullPage: false });
  await page.locator(".fn-mode[data-mode='month']").click();
  await expect(page.locator(".fn-range")).toHaveText("October 2026");
  const all = page.locator(".fn-brand[data-brand='all']");
  await expect(all.locator("thead th")).toHaveCount(7); // KPIs + 5 Sun..Sat weeks + Total
  await expect(all.locator("thead th").nth(1)).toHaveText(/OCT 1 \u2013 3/);
  await expect(page.locator(".fn-brand[data-brand='plq'] input.fn-cell")).toHaveCount(0);
  await expect(page.locator(".fn-charts .fn-chart")).toHaveCount(3);
  await page.screenshot({ path: "/tmp/fn-month.png", fullPage: false });
  await page.locator(".fn-cb[data-cb='plq']").click();
  await expect(page.locator(".fn-cb[data-cb='plq']")).toHaveAttribute("aria-pressed", "true");
  await page.locator(".fn-mode[data-mode='custom']").click();
  await expect(page.locator(".fn-from")).toHaveValue("2026-10-02");
  await page.locator(".fn-from").fill("2026-10-26");
  await page.locator(".fn-to").fill("2026-10-30");
  await page.locator(".fn-apply").click();
  await expect(page.locator(".fn-range")).toHaveText(/Oct 26 \u2013 Oct 30 \(5 days\)/);
});

