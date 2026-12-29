// Nav / landing E2E after the Conversations archive was removed (2026-11-03).
// NAV-E2E-001: an admin's `/` lands on /deals; the rail has no Conversations
// item; old /conversations links land there too. NAV-E2E-002: a member's `/`
// lands on /status and the rail holds nothing the server refuses. NAV-E2E-003: the retired call ingest answers 410.

import { expect, test } from "@playwright/test";
import { signIn } from "./session.mjs";

test("NAV-E2E-001 admin: / lands on Deals, no Conversations in the rail, old links redirect", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/");
  await expect(page).toHaveURL(/\/deals$/);
  await expect(page.locator("a.rail-item[data-nav='deals']")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("a.rail-item[data-nav='conversations'], a[href='/conversations']")).toHaveCount(0);
  await expect(page.locator("nav.rail")).not.toContainText("Conversations");
  for (const old of ["/conversations", "/conversations/9f1c0000-0000-4000-8000-000000000001"]) {
    await page.goto(old);
    await expect(page).toHaveURL(/\/deals$/);
  }
  for (const path of ["/reports", "/outbound", "/ae-load", "/mailboxes"]) {
    await page.goto(path);
    await expect(page.locator("h1.page-title").first()).toBeVisible();
    await expect(page.locator("nav.rail")).not.toContainText("Conversations");
  }
  expect((await context.request.get("/api/conversations")).status()).toBe(404);
});

test("NAV-E2E-002 member: / lands on Status, rail offers only the two screens a member can open", async ({ page, context }) => {
  await signIn(context, "member");
  await page.goto("/");
  await expect(page).toHaveURL(/\/status$/);
  await expect(page.locator("a.rail-item")).toHaveCount(2);
  await expect(page.locator("a.rail-item[data-nav='leaddashboard']")).toBeVisible();
  await expect(page.locator("a.rail-item[data-nav='status']")).toHaveAttribute("aria-current", "page");
  await page.goto("/deals");
  await expect(page.locator("main")).toContainText("Back to Status");
});

test("NAV-E2E-003 the retired call ingest answers 410 Gone", async ({ request }) => {
  for (const route of ["conversion", "transcript"]) {
    const res = await request.post(`/api/ingest/${route}`, { data: {} });
    expect(res.status()).toBe(410);
    expect(await res.json()).toMatchObject({ ok: false, error: "gone" });
  }
});
