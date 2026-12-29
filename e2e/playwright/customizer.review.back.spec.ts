// CZR-E2E-003 (from QA TASK-005-018, PR #174): tabs, search, pager, URL restore and browser Back.
// Fixture per the QA definition: 250 rows = 150 loadable + 100 excluded
// (40 catch-all, 30 nothing extracted, 20 DNC, 10 bad examples), interleaved.
// Loadable examples start "We recently worked with" (plan A14 / GAP-CZR-2).
// The search term "quokka" appears only in row 137's company (search also
// matches website/services/examples, so the term is unique across all fields).
// E2E_SHOTS=<dir> saves a screenshot at every state transition.
import { expect, test, type Page } from "@playwright/test";
import { czReadyJob, czRow } from "./czhost.mjs";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const shots = process.env.E2E_SHOTS;
const clean = () => d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");
test.beforeEach(clean);
test.afterEach(clean);

const SEARCH_IDX = 137;
const SEARCH_CO = "Quokka Ceramics";
/** Excluded when idx % 5 is 1 or 3 (100 of 250), reason cycles by idx. */
function fixture() {
  return Array.from({ length: 250 }, (_, i) => {
    if (i === SEARCH_IDX) return czRow(i, { company: SEARCH_CO });
    if (i % 5 !== 1 && i % 5 !== 3) return czRow(i);
    const k = Math.floor(i / 5) * 2 + (i % 5 === 3 ? 1 : 0); // 0..99
    if (k < 40) return czRow(i, { elv_result: "catch_all" });
    if (k < 70) return czRow(i, { services: "" });
    if (k < 90) return czRow(i, { dnc: true });
    return czRow(i, { examples: "Great stuff for everyone" });
  });
}
const REASONS = /Catch-all|Nothing extracted|Do not contact|Bad examples/;

async function snap(page: Page, name: string) {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
}
async function api(page: Page, id: string, qs: string) {
  const r = await page.request.get(`/api/customizer/jobs/${id}/rows${qs}`);
  expect(r.status()).toBe(200);
  return r.json();
}
const urlOf = (page: Page) => { const u = new URL(page.url()); return u.pathname + u.search; };

async function setup(page: Page, context: import("@playwright/test").BrowserContext, file: string) {
  await context.clearCookies();
  await signIn(context, "admin");
  await page.goto("/customizer");
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  return czReadyJob(page, fixture(), file);
}

test("CZR-E2E-003 tabs, search, pager by user action; reload and a fresh tab restore ?filter=&page=&q=", async ({ page, context }) => {
  test.setTimeout(180_000);
  const id = await setup(page, context, "qa_czr_e2e003.csv");
  const rows = page.locator("tr.cz-row");
  const pager = page.locator(".cz-pager");
  const tab = (t: string) => page.locator(".cz-tab", { hasText: t });
  const search = page.locator("#cz-q");

  // 1. Open the review page.
  await page.goto(`/customizer/${id}`);
  await expect(rows).toHaveCount(100);
  await expect(pager).toContainText("Page 1 of 3 · 100 rows per page");
  await expect(search).toHaveAttribute("placeholder", "Search company, email…");
  // 2. Counts on the tabs equal the API counts.
  const c = (await api(page, id, "?filter=all")).counts;
  expect(c).toMatchObject({ all: 250, loadable: 150, excluded: 100, approved: 0, rejected: 0, edited: 0 });
  await expect(tab("All")).toHaveText("All"); // mockup B: All carries no count
  await expect(page.locator(".cz-tile", { hasText: "Rows" }).locator("b")).toHaveText("250");
  await expect(tab("Loadable")).toHaveText("Loadable 150");
  await expect(tab("Excluded")).toHaveText("Excluded 100");
  await expect(tab("Approved")).toHaveText("Approved 0");
  await expect(tab("Rejected")).toHaveText("Rejected 0");
  await expect(tab("Edited")).toHaveText("Edited 0");
  expect(urlOf(page)).toBe(`/customizer/${id}`);
  await snap(page, "01-initial-all-page1");

  // Click Excluded -> every visible row greyed with a reason chip, URL filter=excluded.
  await tab("Excluded").click();
  await expect(page.locator(".cz-tab-on")).toHaveText("Excluded 100");
  await expect(rows).toHaveCount(100);
  await expect(page.locator("tr.cz-row:not(.cz-row-off)")).toHaveCount(0);
  await expect(page.locator("tr.cz-row .cz-reason")).toHaveCount(100);
  for (const t of await page.locator("tr.cz-row .cz-reason").allTextContents()) expect(t).toMatch(REASONS);
  await expect(page.locator("tr.cz-row input.cz-sel")).toHaveCount(0);
  await expect(pager).toContainText("Page 1 of 1 · 100 rows per page");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=excluded`);
  await snap(page, "02-excluded-tab");

  // Click Loadable -> only loadable rows.
  await tab("Loadable").click();
  await expect(page.locator(".cz-tab-on")).toHaveText("Loadable 150");
  await expect(rows).toHaveCount(100);
  await expect(page.locator("tr.cz-row.cz-row-off")).toHaveCount(0);
  await expect(pager).toContainText("Page 1 of 2 · 100 rows per page");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=loadable`);
  await snap(page, "03-loadable-tab");

  // 3. All tab, then Next -> Page 2 of 3, URL page=2.
  await tab("All").click();
  await expect(page.locator(".cz-tab-on")).toHaveText("All");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}`);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(pager).toContainText("Page 2 of 3 · 100 rows per page");
  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toContainText("a100@shop100.com");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?page=2`);
  await snap(page, "04-all-page2");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(pager).toContainText("Page 3 of 3");
  await expect(rows).toHaveCount(50);
  await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
  await page.getByRole("button", { name: "Previous" }).click();
  await expect(pager).toContainText("Page 2 of 3");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?page=2`);

  // 4. Type a company name -> only that row, URL q=.
  await search.click();
  await page.keyboard.type("quokka");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(SEARCH_CO);
  await expect(rows.first()).toContainText(`a${SEARCH_IDX}@shop${SEARCH_IDX}.com`);
  await expect(pager).toContainText("Page 1 of 1");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?q=quokka`);
  expect((await api(page, id, "?filter=all&q=quokka")).total).toBe(1);
  await snap(page, "05-search-quokka");
  // Search by email too.
  await search.fill("");
  await search.click();
  await page.keyboard.type("a42@shop42");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("a42@shop42.com");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?q=a42%40shop42`);

  // 5a. Reload restores filter + search.
  await search.fill("");
  await search.click();
  await page.keyboard.type("quokka");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?q=quokka`);
  await page.reload();
  await expect(search).toHaveValue("quokka");
  await expect(page.locator(".cz-tab-on")).toHaveText("All");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(SEARCH_CO);
  expect(urlOf(page)).toBe(`/customizer/${id}?q=quokka`);
  await snap(page, "06-reload-search-restored");

  // 5b. Combined filter + page + search, built by user action, then reload.
  await search.fill("");
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}`);
  await tab("Loadable").click();
  await search.click();
  await page.keyboard.type("shop");               // matches every row
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=loadable&q=shop`);
  await expect(pager).toContainText("Page 1 of 2");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(pager).toContainText("Page 2 of 2 · 100 rows per page");
  await expect(rows).toHaveCount(50);
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=loadable&page=2&q=shop`);
  const before = await rows.locator("td").allInnerTexts();
  const apiP2 = await api(page, id, "?filter=loadable&page=2&q=shop");
  expect(apiP2.rows.length).toBe(50);
  await snap(page, "07-loadable-page2-q-shop");
  await page.reload();
  await expect(page.locator(".cz-tab-on")).toHaveText("Loadable 150");
  await expect(search).toHaveValue("shop");
  await expect(pager).toContainText("Page 2 of 2 · 100 rows per page");
  await expect(rows).toHaveCount(50);
  expect(await rows.locator("td").allInnerTexts()).toEqual(before);
  expect(urlOf(page)).toBe(`/customizer/${id}?filter=loadable&page=2&q=shop`);
  await expect(tab("Loadable")).toHaveText(`Loadable ${c.loadable}`);
  await expect(tab("Excluded")).toHaveText(`Excluded ${c.excluded}`);
  await snap(page, "08-reload-loadable-page2-q-restored");

  // 5c. Same URL opened fresh in a new tab (CSR-004 shape: filter=excluded + q).
  const fresh = await context.newPage();
  await fresh.goto(`/customizer/${id}?filter=excluded&q=shop1`);
  const exp = await api(fresh, id, "?filter=excluded&q=shop1");
  await expect(fresh.locator(".cz-tab-on")).toHaveText("Excluded 100");
  await expect(fresh.locator("#cz-q")).toHaveValue("shop1");
  await expect(fresh.locator("tr.cz-row")).toHaveCount(exp.rows.length);
  expect(exp.rows.length).toBeGreaterThan(0);
  await expect(fresh.locator("tr.cz-row:not(.cz-row-off)")).toHaveCount(0);
  if (shots) await fresh.screenshot({ path: `${shots}/09-fresh-tab-excluded-q-shop1.png`, fullPage: true });
  // A fresh tab on filter=all&page=3 lands on page 3.
  await fresh.goto(`/customizer/${id}?page=3`);
  await expect(fresh.locator(".cz-pager")).toContainText("Page 3 of 3");
  await expect(fresh.locator("tr.cz-row")).toHaveCount(50);
  await expect(fresh.locator("tr.cz-row").first()).toContainText("a200@shop200.com");
  await fresh.close();

  // Viewport shot for mockup B comparison.
  await page.setViewportSize({ width: 1568, height: 992 });
  await page.goto(`/customizer/${id}?filter=excluded`);
  await expect(page.locator(".cz-tab-on")).toHaveText("Excluded 100");
  if (shots) await page.screenshot({ path: `${shots}/10-viewport-excluded-vs-mockup-b.png` });
});

test("CZR-E2E-003 step 5: browser Back returns to the previous filter", async ({ page, context }) => {
  test.setTimeout(120_000);
  const id = await setup(page, context, "qa_czr_e2e003_back.csv");
  const tab = (t: string) => page.locator(".cz-tab", { hasText: t });
  await page.goto(`/customizer/${id}`);
  await expect(page.locator("tr.cz-row")).toHaveCount(100);
  await tab("Excluded").click();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=excluded`);
  await tab("Loadable").click();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=loadable`);
  await snap(page, "11-back-before-loadable");
  await page.goBack();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=excluded`);
  await snap(page, "12-back-after-goBack");
  await expect(page.locator(".cz-tab-on")).toHaveText("Excluded 100");
  await expect(page.locator("tr.cz-row:not(.cz-row-off)")).toHaveCount(0);
  await expect(page.locator("tr.cz-row")).toHaveCount(100);
  // Back again: All, still this job (not /customizer).
  await page.goBack();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}`);
  await expect(page.locator(".cz-tab-on")).toHaveText("All");
  await expect(page.locator(".cz-pager")).toContainText("Page 1 of 3");
  // Forward: Excluded again.
  await page.goForward();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?filter=excluded`);
  await expect(page.locator(".cz-tab-on")).toHaveText("Excluded 100");
  // Pager is history too; search typing replaces (one Back skips the whole term).
  await tab("All").click();
  await page.getByRole("button", { name: "Next" }).click();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?page=2`);
  const search = page.locator("#cz-q");
  await search.click();
  await page.keyboard.type("quokka", { delay: 400 });
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}?q=quokka`);
  await expect(page.locator("tr.cz-row")).toHaveCount(1);
  await page.goBack();
  await expect.poll(() => urlOf(page)).toBe(`/customizer/${id}`);
  await expect(search).toHaveValue("");
  await expect(page.locator(".cz-tab-on")).toHaveText("All");
  await expect(page.locator(".cz-pager")).toContainText("Page 1 of 3");
  await expect(page.locator("tr.cz-row")).toHaveCount(100);
});
