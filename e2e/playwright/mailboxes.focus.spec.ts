// MH-E2E-015 (spec 14) and Y3 (decisions.md): keyboard focus across the
// repaints. Keyboard only: no mouse clicks, focus is found by pressing Tab.

import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./session.mjs";

/** Press Tab until `selector` holds focus (fails after `max` presses). */
async function tabTo(page: Page, selector: string, max = 80) {
  for (let i = 0; i < max; i++) {
    if (await page.evaluate((s) => !!document.activeElement?.matches(s), selector)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${selector}`);
}
const focused = (page: Page) => page.evaluate(() => {
  const a = document.activeElement as HTMLElement | null;
  return { id: a?.id || "", key: a?.dataset?.focusKey || "", tag: a?.tagName || "", visible: !!a?.matches(":focus-visible") };
});

test.describe("Mailboxes keyboard focus", () => {
  test("MH-E2E-015 keyboard only: toggle + Space = table, header + Enter = sorted; focus visible and kept", async ({ page, context }) => {
    await signIn(context, "admin");
    await page.goto("/mailboxes");
    await expect(page.locator("a.mh-card").first()).toBeVisible();
    await tabTo(page, "button.mh-view[data-view='table']");
    await page.keyboard.press("Space");
    await expect(page).toHaveURL(/\/mailboxes\?view=table$/);
    await expect(page.locator("tr.mh-row")).toHaveCount(100);
    expect(await focused(page)).toMatchObject({ key: "mh-view:table", visible: true });
    await tabTo(page, "button.mh-th");
    expect(await focused(page)).toMatchObject({ key: "mh-th:email", visible: true });
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/[?&]sort=email(&|$)/);
    await expect(page.locator("th", { has: page.locator("button[data-sort='email']") })).toHaveAttribute("aria-sort", "ascending");
    expect(await focused(page)).toMatchObject({ key: "mh-th:email", visible: true });
  });

  for (const [view, start, after] of [
    ["Cards", "/mailboxes?level=green&q=zzzz", /\/mailboxes$/],
    ["Table", "/mailboxes?view=table&sort=email&level=green&q=zzzz", /\/mailboxes\?view=table&sort=email$/],
  ] as const) {
    test(`Y3 ${view}: Clear filters by keyboard keeps focus on the screen (the Level filter)`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.goto(start);
      await expect(page.locator(".mh-empty")).toContainText("match");
      await tabTo(page, ".mh-empty .mh-clear, .mh-empty a");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(after);
      await expect(page.locator(view === "Cards" ? "a.mh-card" : "tr.mh-row").first()).toBeVisible();
      await expect(page.locator("#mh-level")).toHaveValue("");
      await expect(page.locator("#mh-q")).toHaveValue("");
      expect(await focused(page)).toMatchObject({ id: "mh-level", visible: true });
    });
  }
});
