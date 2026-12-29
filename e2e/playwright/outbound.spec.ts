// Outbound control center E2E (slice 1). Run through e2e/playwright/run.sh.
// OB-E2E-001: the page loads with the 0031 seed (65 phrases), an admin adds
// a phrase inline, and pastes values into the block list. The dev stub does
// not serve campaign analytics, so the board is only checked to paint
// (degraded workspace states, never a broken page). The spec deletes what it
// wrote (shared D1, TASK-004-019 rule). E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const PHRASE = "e2e roof repair";
const shots = process.env.E2E_SHOTS;

test.afterEach(() => {
  d1(`DELETE FROM lg_keyword_log WHERE keyword_id IN (SELECT id FROM lg_keywords WHERE phrase = '${PHRASE}')`);
  d1(`DELETE FROM lg_keywords WHERE phrase = '${PHRASE}'`);
  d1("DELETE FROM lg_blocklist WHERE value IN ('e2e-acme.com', 'e2e-beta.io', 'jo@e2e-gamma.com')");
});

test("OB-E2E-001 admin: keyword bank loads, add a phrase, paste a block list, board paints", async ({ page, context }) => {
  await signIn(context, "admin");
  const kw = await (await context.request.get("/api/outbound/keywords")).json();
  expect(kw.total).toBe(65);

  await page.goto("/outbound");
  await expect(page.locator(".ob-total")).toHaveText("65 phrases in the bank");
  await expect(page.locator(".ob-bucket")).toHaveCount(3);
  await expect(page.locator(".ob-kw-card")).toHaveCount(65);
  if (shots) await page.screenshot({ path: `${shots}/outbound-keywords.png`, fullPage: true });

  // add inline: normalized by the server, lands in its bucket as TEST
  await page.getByLabel("New phrase").fill("  E2E  Roof Repair ");
  await page.locator(".ob-kw-add select[name='bucket']").selectOption("inlume");
  await page.getByRole("button", { name: "Add phrase" }).click();
  await expect(page.locator(".ob-msg-ok")).toContainText("Added");
  const card = page.locator(`.ob-bucket[data-bucket='inlume'] .ob-kw-card[data-phrase='${PHRASE}']`);
  await expect(card).toBeVisible();
  await expect(card.locator(".mh-badge").first()).toHaveText("TEST");
  await expect(page.locator(".ob-total")).toHaveText("66 phrases in the bank");

  // table toggle shows the same row
  await page.getByRole("button", { name: "Table" }).click();
  await expect(page).toHaveURL(/\/outbound\?view=table$/);
  await expect(page.locator(`.ob-table tr[data-phrase='${PHRASE}']`)).toBeVisible();

  // block list: paste many values at once
  await page.getByRole("button", { name: "Block lists" }).click();
  await expect(page).toHaveURL(/\/outbound\?tab=blocklist$/);
  await page.getByLabel("Domains or emails").fill("https://www.E2E-Acme.com/about\ne2e-acme.com, shop.e2e-beta.io\nJo@E2E-Gamma.com\nnot-a-domain");
  await page.getByRole("button", { name: "Add to list" }).click();
  await expect(page.locator(".ob-msg")).toContainText("Added 3");
  await expect(page.locator(".ob-msg")).toContainText("1 not a domain or email");
  for (const v of ["e2e-acme.com", "e2e-beta.io", "jo@e2e-gamma.com"]) await expect(page.locator(`.ob-bl-table tr[data-value='${v}']`)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/outbound-blocklist.png`, fullPage: true });
  const exp = await (await context.request.get("/api/outbound/blocklist/export")).text();
  expect(exp.split("\n")).toEqual(expect.arrayContaining(["e2e-acme.com", "e2e-beta.io", "jo@e2e-gamma.com"]));

  // campaign board paints (read-only)
  await page.getByRole("button", { name: "Campaign board" }).click();
  await expect(page.locator(".ob-camp")).toHaveCount(3);
});

test("OB-E2E-002 member: /outbound is refused and the rail has no Outbound item", async ({ page, context }) => {
  await signIn(context, "member");
  await page.goto("/outbound");
  await expect(page.locator("a.rail-item[data-nav='outbound']")).toHaveCount(0);
  expect((await context.request.get("/api/outbound/keywords")).status()).toBe(403);
});
