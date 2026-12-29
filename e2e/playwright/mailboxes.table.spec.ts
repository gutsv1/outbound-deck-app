// MH-E2E-004..006, 016 (spec 14): the table view. Read-only on the seed;
// row order and totals are compared with GET /api/mailboxes/table.

import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session.mjs";

type Row = { email: string; workspace: string; level: string; bounce_rate: number | null };
const BOUNCE = 6; // MAILBOX, WORKSPACE, LANE, HP, LEVEL, SENDS 7D, BOUNCE (mockup B)

/** Mailbox cell text without the STALE badge. */
const emails = (page: Page) => page.locator("tr.mh-row td.mh-td-email")
  .evaluateAll((tds) => tds.map((td) => (td.firstChild?.textContent || "").trim()));
const column = (page: Page, i: number) => page.locator(`tr.mh-row td:nth-child(${i + 1})`).allTextContents();

test.describe("Mailboxes table view", () => {
  test("MH-E2E-004 Table: URL ?view=table, 100 rows and a pager, Cards unpressed", async ({ page, context }) => {
    await signIn(context, "admin");
    const t = await (await context.request.get("/api/mailboxes/table?limit=100")).json();
    expect(t.total).toBeGreaterThan(100);
    await page.goto("/mailboxes");
    await page.locator("button.mh-view[data-view='table']").click();
    await expect(page).toHaveURL(/\/mailboxes\?view=table$/);
    await expect(page.locator("tr.mh-row")).toHaveCount(100);
    await expect(page.locator(".mh-tpager .pager-info")).toHaveText(`1–100 of ${t.total.toLocaleString("en-US")} mailboxes`);
    await expect(page.locator("button.mh-next")).toBeEnabled();
    await expect(page.locator("button.mh-view[data-view='table']")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("button.mh-view[data-view='cards']")).toHaveAttribute("aria-pressed", "false");
  });

  test("MH-E2E-005 Bounce header twice: ascending then descending, aria-sort follows", async ({ page, context }) => {
    await signIn(context, "admin");
    await page.goto("/mailboxes?view=table");
    const th = page.locator("th", { has: page.locator("button.mh-th[data-sort='bounce_rate']") });
    for (const dir of ["asc", "desc"] as const) {
      const api = await (await context.request.get(`/api/mailboxes/table?sort=bounce_rate&dir=${dir}&limit=100`)).json();
      await th.locator("button").click();
      await expect(page).toHaveURL(/[?&]sort=bounce_rate(&|$)/);
      if (dir === "desc") await expect(page).toHaveURL(/[?&]dir=desc(&|$)/);
      else await expect(page).not.toHaveURL(/[?&]dir=desc/); // asc is the default, left out of the URL
      await expect(th).toHaveAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
      await expect.poll(() => emails(page)).toEqual(api.rows.map((r: Row) => r.email));
      const vals = (await column(page, BOUNCE)).filter((v) => v !== "—").map((v) => parseFloat(v));
      expect(vals.length).toBeGreaterThan(1);
      expect(vals).toEqual([...vals].sort((a, b) => (dir === "asc" ? a - b : b - a)));
      expect(vals[0]).not.toBe(vals[vals.length - 1]); // first and last really differ
    }
    await expect(page.locator("th[aria-sort]")).toHaveCount(1);
  });

  test("MH-E2E-006 Level = red, Workspace = westpeak: only those rows; URL carries them; reload keeps them", async ({ page, context }) => {
    await signIn(context, "admin");
    const api = await (await context.request.get("/api/mailboxes/table?level=red&workspace=westpeak&limit=100")).json();
    expect(api.total).toBeGreaterThan(0);
    await page.goto("/mailboxes?view=table");
    await page.locator("#mh-level").selectOption("red");
    await expect(page).toHaveURL(/level=red/);
    await page.locator("#mh-ws").selectOption("westpeak");
    for (const pass of ["filtered", "reloaded"]) {
      if (pass === "reloaded") await page.reload();
      await expect(page).toHaveURL(/[?&]level=red(&|$)/);
      await expect(page).toHaveURL(/[?&]workspace=westpeak(&|$)/);
      await expect(page.locator("#mh-level")).toHaveValue("red");
      await expect(page.locator("#mh-ws")).toHaveValue("westpeak");
      await expect.poll(() => emails(page)).toEqual(api.rows.map((r: Row) => r.email));
      expect(new Set(await column(page, 1))).toEqual(new Set(["westpeak"]));
      expect(new Set(await column(page, 4))).toEqual(new Set(["RED"]));
    }
  });

  test("MH-E2E-016 1024×768: cards wrap to two columns, feed below, table scrolls inside its box", async ({ page, context }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await signIn(context, "admin");
    await page.goto("/mailboxes");
    const cards = page.locator("a.mh-card[data-domain]");
    await expect(cards.first()).toBeVisible();
    const xs = await cards.evaluateAll((els) => els.slice(0, 8).map((e) => Math.round(e.getBoundingClientRect().left)));
    expect(new Set(xs).size).toBe(2);
    const main = (await page.locator(".mh-main").boundingBox())!;
    const feed = (await page.locator("section.mh-feed").boundingBox())!;
    expect(feed.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
    await page.locator("button.mh-view[data-view='table']").click();
    const box = page.locator(".mh-table-scroll");
    await expect(page.locator("tr.mh-row").first()).toBeVisible();
    const m = await box.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, ox: getComputedStyle(el).overflowX }));
    expect(m.sw).toBeGreaterThan(m.cw);
    expect(["auto", "scroll"]).toContain(m.ox);
    const doc = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(doc).toBeLessThanOrEqual(1024);
  });

  test("UX-POLISH-001 only the sorted header is blue: an unsorted header under the mouse is not", async ({ page, context }) => {
    await signIn(context, "admin");
    await page.goto("/mailboxes?view=table");
    const btn = (k: string) => page.locator(`button.mh-th[data-sort='${k}']`);
    await btn("bounce_rate").click();
    await expect(page.locator("th[aria-sort] button.mh-th")).toHaveAttribute("data-sort", "bounce_rate");
    const color = (k: string) => btn(k).evaluate((b) => getComputedStyle(b).color);
    const sorted = await color("bounce_rate");
    await btn("sent_7d").hover();
    expect(await color("sent_7d")).not.toBe(sorted);
    for (const k of ["email", "workspace", "lane", "score", "sent_7d", "spam_14d", "warmup"]) expect(await color(k)).not.toBe(sorted);
  });

  test("UX-POLISH-002 every mailbox address is one line; a cut one ends in an ellipsis and keeps the full address as a title", async ({ page, context }) => {
    await signIn(context, "admin");
    await page.goto("/mailboxes?view=table");
    await expect(page.locator("tr.mh-row")).toHaveCount(100);
    const cells = await page.locator("tr.mh-row .mh-email").evaluateAll((els) => els.map((e) => {
      const cs = getComputedStyle(e);
      return { text: e.textContent, title: e.getAttribute("title"), h: e.getBoundingClientRect().height,
        lh: parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5, ws: cs.whiteSpace, to: cs.textOverflow,
        cut: e.scrollWidth > e.clientWidth };
    }));
    expect(cells).toHaveLength(100);
    for (const c of cells) {
      expect(c.title).toBe(c.text);
      expect(c.h).toBeLessThan(c.lh * 1.5);
      expect(c.ws).toBe("nowrap");
      expect(c.to).toBe("ellipsis");
    }
    const long = "alex.james.longer-address-for-ellipsis@salescanyonappnow-example.example";
    await page.locator("tr.mh-row .mh-email").first().evaluate((e, t) => { e.textContent = t; }, long);
    expect(await page.locator("tr.mh-row .mh-email").first().evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
  });
});
