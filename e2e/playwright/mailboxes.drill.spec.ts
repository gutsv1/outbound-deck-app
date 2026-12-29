// MH-E2E-007..009 (spec 14): drill-down, Back, Would have acted. Read-only.
// MH-E2E-007 follows D6: westpeakorder.example is seeded per mockup D, so its
// DMARC chip reads "missing" (the spec table's "DMARC pass" is superseded).

import { expect, test } from "@playwright/test";
import { signIn } from "./session.mjs";

const D = "westpeakorder.example";

test.describe("Mailboxes drill-down and Would have acted", () => {
  test("MH-E2E-007 westpeakorder.example: HP, DNS chips (SPF pass, DKIM not verifiable, DMARC missing), sparkline, five bars per mailbox", async ({ page, context }) => {
    await signIn(context, "admin");
    const api = await (await context.request.get(`/api/mailboxes/domains/${D}`)).json();
    expect(api.domain.dns).toMatchObject({ spf: "pass", dkim: "unknown", dmarc: "fail" });
    await page.goto("/mailboxes");
    await page.locator(`a.mh-card[data-domain='${D}']`).click();
    await expect(page).toHaveURL(new RegExp(`/mailboxes/${D.replace(".", "\\.")}$`));
    const head = page.getByRole("region", { name: "Domain health" });
    await expect(head.locator(".md-score")).toHaveText(`${api.domain.score} / 100`);
    await expect(head.getByRole("meter", { name: "Domain HP" })).toHaveAttribute("aria-valuenow", String(api.domain.score));
    await expect(head.locator("[data-dns='spf']")).toHaveText("SPF ✓");
    await expect(head.locator("[data-dns='spf']")).toHaveClass(/md-dns-pass/);
    await expect(head.locator("[data-dns='dkim']")).toHaveText("DKIM not verifiable");
    await expect(head.locator("[data-dns='dmarc']")).toHaveText("DMARC ✗ missing");
    await expect(head.locator("[data-dns='dmarc']")).toHaveClass(/md-dns-fail/);
    const spark = head.locator("svg.md-trend");
    await expect(spark).toBeVisible();
    await expect(spark.locator("polyline.md-trend-line")).toHaveCount(1);
    await expect(spark).toHaveAttribute("aria-label", /^30-day trend: /);
    const boxes = page.locator("article.md-mbx");
    await expect(boxes).toHaveCount(api.mailboxes.length);
    expect(api.mailboxes.length).toBe(4);
    for (let i = 0; i < 4; i++) {
      const comps = boxes.nth(i).locator(".md-comp");
      await expect(comps).toHaveCount(5);
      expect(await comps.evaluateAll((els) => els.map((e) => e.getAttribute("data-comp"))))
        .toEqual(["bounces", "spam", "warmup", "dns", "dead_threads"]);
      await expect(boxes.nth(i).locator(".md-comp .md-bar")).toHaveCount(5);
    }
  });

  test("MH-E2E-008 Browser Back returns to the game view with scroll and filters kept", async ({ page, context }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await signIn(context, "admin");
    await page.goto("/mailboxes?workspace=westpeak");
    await expect(page.locator("#mh-ws")).toHaveValue("westpeak");
    const cards = page.locator("a.mh-card[data-domain]");
    const first = await cards.first().getAttribute("data-domain");
    // The LAST westpeak card is always below the fold (the seed order moves
    // when filler changes, e.g. inlume / bryt domains folded into westpeak).
    const card = cards.last();
    const target = (await card.getAttribute("data-domain"))!;
    await card.scrollIntoViewIfNeeded();
    const y = await page.evaluate(() => window.scrollY);
    expect(y).toBeGreaterThan(0);
    await card.click();
    await expect(page).toHaveURL(new RegExp(`/mailboxes/${target.replace(/\./g, "\\.")}$`));
    await expect(page.locator(".md-score")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/mailboxes\?workspace=westpeak$/);
    await expect(page.locator("#mh-ws")).toHaveValue("westpeak");
    await expect(cards.first()).toHaveAttribute("data-domain", first!);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(y);
  });

  test("MH-E2E-009 Would have acted lists the wrong-mailbox, persona and shadow-bench decisions with what happened", async ({ page, context }) => {
    await signIn(context, "admin");
    await page.goto("/mailboxes");
    await page.locator("button.mh-view[data-view='actions']").click();
    await expect(page).toHaveURL(/tab=actions/);
    const row = (t: string) => page.locator("tr.ma-row", { hasText: t });
    const igor = row("igor.v@westpeak.example");
    await expect(igor).toHaveCount(1);
    await expect(igor).toContainText("mark.sutton@brytservices.example");
    await expect(igor.locator(".ma-what")).toHaveText("Sent anyway (shadow)");
    const emily = row("emily.carter@salescanyonteam.example");
    await expect(emily).toHaveCount(1);
    await expect(emily).toContainText("Benjamin");
    await expect(emily.locator(".ma-what")).toHaveText("Sent anyway (shadow)");
    const bench = page.locator("tr.ma-row", { has: page.locator(".ma-type-bench") });
    expect(await bench.count()).toBeGreaterThanOrEqual(1);
    await expect(bench.first().locator(".ma-what")).toHaveText("Not paused (shadow)");
    await expect(bench.first().locator(".ma-type")).toHaveText("WOULD BENCH");
  });
});
