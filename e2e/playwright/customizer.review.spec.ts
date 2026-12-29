// Customizer Review table E2E (task 4, mockup B). Run through e2e/playwright/run.sh.
// CZR-E2E-002: inline edit (saved tick, Edited badge, preview), clear ->
//   "Nothing extracted", retype, reject/undo, bulk approve; survives a reload;
//   a <script> company name renders as text.
// CZR-E2E-003: filter tabs, search, pager; the ?filter=&page=&q= URL restores the view.
// Rows come from czhost.mjs; loadable examples start "We recently worked with"
// (plan A14), not mockup B's sample text. E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { czReadyJob, czRow } from "./czhost.mjs";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const clean = () => d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");

test.beforeEach(clean);
test.afterEach(clean);

const XSS = "<script>window.__czxss=1</script>Velvet";

test("CZR-E2E-002 edit, clear, retype, reject/undo, bulk approve; persists; <script> is text", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/customizer");
  const id = await czReadyJob(page, [
    czRow(0), czRow(1), czRow(2), czRow(3), czRow(4, { elv_result: "ok_for_all" }), czRow(5, { company: XSS }),
  ]);
  await page.goto(`/customizer/${id}`);
  const row = (n: number) => page.locator("tr.cz-row", { hasText: `a${n}@shop${n}.com` });
  await expect(page.locator(".cz-tab", { hasText: "Loadable" })).toHaveText("Loadable 5");
  await expect(page.locator(".cz-tile").first()).toContainText("6");

  // Catch-all row: greyed, reason chip, no checkbox.
  await expect(row(4)).toHaveClass(/cz-row-off/);
  await expect(row(4)).toContainText("Catch-all");
  await expect(row(4).locator("input[type=checkbox]")).toHaveCount(0);

  // Edit services, blur: saved tick, Edited badge, preview updated.
  const svc = row(0).locator('textarea[data-field="services"]');
  await svc.fill("hand-poured soy candles");
  await svc.blur();
  await expect(row(0).locator(".cz-saved")).toBeVisible();
  await expect(row(0).locator(".cz-edited")).toBeVisible();
  await expect(row(0).locator(".cz-pv")).toContainText("does hand-poured soy candles");
  await expect(page.locator(".cz-tab", { hasText: "Edited" })).toHaveText("Edited 1");

  // Clear it: the row greys out as Nothing extracted; retype: loadable again.
  await svc.fill("");
  await svc.blur();
  await expect(row(0)).toHaveClass(/cz-row-off/);
  await expect(row(0)).toContainText("Nothing extracted");
  await expect(row(0).locator("input[type=checkbox]")).toHaveCount(0);
  await expect(page.locator(".cz-tab", { hasText: "Loadable" })).toHaveText("Loadable 4");
  await row(0).locator('textarea[data-field="services"]').fill("soy candles");
  await row(0).locator('textarea[data-field="services"]').blur();
  await expect(row(0)).not.toHaveClass(/cz-row-off/);
  await expect(row(0).locator("input[type=checkbox]")).toHaveCount(1);

  // Reject -> Undo on row 1; row 2 stays rejected.
  await row(1).getByRole("button", { name: "Reject" }).click();
  await expect(row(1).locator(".cz-rv")).toContainText("Rejected");
  await row(1).getByRole("button", { name: "Undo" }).click();
  await expect(row(1).locator(".cz-rv")).toContainText("Pending");
  await row(2).getByRole("button", { name: "Reject" }).click();
  await expect(row(2).locator(".cz-rv")).toContainText("Rejected");

  // Approve selected (row 3), then Approve all loadable (rows 0, 1, 5).
  await row(3).locator("input.cz-sel").check();
  await expect(page.locator(".cz-bulk")).toContainText("1 selected · 4 loadable rows in this filter not yet approved");
  await page.getByRole("button", { name: "Approve selected" }).click();
  await expect(page.locator("#cz-rv-note")).toHaveText("Approved 1 row.");
  await expect(row(3).locator(".cz-rv")).toContainText("Approved");
  await page.getByRole("button", { name: "Approve all loadable (3)" }).click();
  await expect(page.locator("#cz-rv-note")).toHaveText("Approved 3 rows.");
  await expect(page.locator(".cz-tab", { hasText: "Approved" })).toHaveText("Approved 4");
  if (shots) await page.screenshot({ path: `${shots}/czr-e2e-002-review.png`, fullPage: true });

  // Everything survives a reload.
  await page.reload();
  await expect(row(0).locator('textarea[data-field="services"]')).toHaveValue("soy candles");
  await expect(row(0).locator(".cz-rv")).toContainText("Approved");
  await expect(row(0).locator(".cz-edited")).toBeVisible();
  await expect(row(2).locator(".cz-rv")).toContainText("Rejected");
  await expect(row(4).locator(".cz-rv")).toContainText("Catch-all");
  await expect(page.locator(".cz-tab", { hasText: "Rejected" })).toHaveText("Rejected 1");
  await expect(page.locator(".cz-events")).toContainText("Approved · 3 rows");

  // The <script> company is plain text and never ran.
  await expect(row(5).locator(".cz-co")).toHaveText(XSS);
  expect(await page.evaluate(() => (window as unknown as { __czxss?: number }).__czxss)).toBeUndefined();
});

test("CZR-E2E-003 tabs, search and pager; the ?filter=&page=&q= URL restores the view", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/customizer");
  // 230 rows: every 10th (idx % 10 == 3) is catch-all -> 207 loadable, 23 excluded.
  const id = await czReadyJob(page, Array.from({ length: 230 }, (_, i) => czRow(i, {
    ...(i % 10 === 3 ? { elv_result: "catch_all" } : {}), ...(i === 42 ? { company: "Zebra Goods" } : {}),
  })));
  const rows = page.locator("tr.cz-row");
  const pager = page.locator(".cz-pager");
  const path = () => new URL(page.url()).pathname + new URL(page.url()).search;

  await page.goto(`/customizer/${id}`);
  await expect(pager).toContainText("Page 1 of 3 · 100 rows per page");
  await expect(rows).toHaveCount(100);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(pager).toContainText("Page 2 of 3");
  await expect(rows.first()).toContainText("a100@shop100.com");
  expect(path()).toBe(`/customizer/${id}?page=2`);

  await page.locator(".cz-tab", { hasText: "Excluded" }).click();
  await expect(page.locator(".cz-tab-on")).toHaveText("Excluded 23");
  await expect(pager).toContainText("Page 1 of 1");
  await expect(rows).toHaveCount(23);
  await expect(page.locator("tr.cz-row:not(.cz-row-off)")).toHaveCount(0);
  expect(path()).toBe(`/customizer/${id}?filter=excluded`);

  await page.locator(".cz-tab", { hasText: "All" }).click();
  await page.locator("#cz-q").fill("zebra");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Zebra Goods");
  await expect(page.locator(".cz-bulk")).toContainText("1 loadable rows in this filter not yet approved");
  await expect.poll(path).toBe(`/customizer/${id}?q=zebra`);
  if (shots) await page.screenshot({ path: `${shots}/czr-e2e-003-search.png`, fullPage: true });

  // A shared link lands on the same view, and a reload keeps it.
  await page.goto(`/customizer/${id}?filter=loadable&page=2`);
  await expect(page.locator(".cz-tab-on")).toHaveText("Loadable 207");
  await expect(pager).toContainText("Page 2 of 3");
  await expect(rows).toHaveCount(100);
  await expect(page.locator("#cz-q")).toHaveValue("");
  await page.goto(`/customizer/${id}?filter=loadable&q=zebra`);
  await expect(page.locator("#cz-q")).toHaveValue("zebra");
  await expect(rows).toHaveCount(1);
  await page.reload();
  await expect(page.locator(".cz-tab-on")).toHaveText("Loadable 207");
  await expect(rows).toHaveCount(1);
  expect(path()).toBe(`/customizer/${id}?filter=loadable&q=zebra`);
  // A stale page number clamps to the last page.
  await page.goto(`/customizer/${id}?page=9`);
  await expect(pager).toContainText("Page 3 of 3");
  await expect(rows).toHaveCount(30);
  await expect.poll(path).toBe(`/customizer/${id}?page=3`);
});
