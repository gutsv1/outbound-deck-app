// Mailboxes E2E (spec 14, GAP-4). Run through e2e/playwright/run.sh.
// This file is the infrastructure smoke. The scenarios
// MH-E2E-001..016 live beside it, one file per screen area:
// mailboxes.game / .table / .drill / .focus (also Y3) / .states / .guards.
// The states and guards files change D1 and the stub and restore both
// (reseed() + resetStub()) after every test, so file order never matters.
//
// Data: scripts/seed-mailboxes.mjs (mockups A, D, E). Expected numbers are
// read from the Worker's own API in the same session where they are not a
// mockup fixture, so the smoke proves the screen paints what the server
// says, not a copy of the seed.

import { expect, test } from "@playwright/test";
import { signIn } from "./session.mjs";

test.describe("MH-E2E-SMOKE", () => {
  test("MH-E2E-SMOKE admin: fleet HP + cards, drill-down, Would have acted", async ({ page, context }) => {
    await signIn(context, "admin");
    // QA fix batch 2: no same-origin 404 (Chrome asked for /favicon.ico and
    // logged a console error; index.html now declares an inline icon).
    const notFound: string[] = [];
    const origin = new URL(process.env.E2E_BASE_URL || "http://127.0.0.1:8787").origin;
    page.on("response", (r) => {
      if (r.status() === 404 && new URL(r.url()).origin === origin) notFound.push(r.url());
    });
    const summary = await (await context.request.get("/api/mailboxes")).json();
    expect(summary.ok).toBe(true);
    expect(summary.fleet.hp).toEqual(expect.any(Number));

    await page.goto("/mailboxes");
    const meter = page.getByRole("meter", { name: "Fleet HP" });
    await expect(meter).toHaveAttribute("aria-valuenow", String(summary.fleet.hp));
    await expect(page.locator(".mh-fleet-num")).toHaveText(String(summary.fleet.hp));
    await expect(page.locator("a.rail-item[data-nav='mailboxes']")).toHaveAttribute("aria-current", "page");

    // worst first: the seeded red domain leads with Critical + Shadow bench (mockup A)
    const cards = page.locator("a.mh-card[data-domain]");
    await expect(cards.first()).toHaveAttribute("data-domain", "growthsalescanyonai.example");
    await expect(cards.first().locator(".mh-badge")).toContainText(["CRITICAL", "SHADOW BENCH"]);
    expect(await cards.count()).toBe(summary.domains.length);

    // drill-down: westpeakorder.example as mockup D (D6: DMARC missing)
    await page.locator("a.mh-card[data-domain='westpeakorder.example']").click();
    await expect(page).toHaveURL(/\/mailboxes\/westpeakorder\.example$/);
    const head = page.getByRole("region", { name: "Domain health" });
    await expect(head.locator(".md-score")).toHaveText("39 / 100");
    await expect(head).toContainText("DMARC");
    await expect(head).toContainText("missing");
    await expect(head).toContainText("DKIM not verifiable");
    await expect(page.locator(".md-mbx-email")).toHaveText([
      "landon.rhodes@westpeakorder.example", "grace.miller@westpeakorder.example",
      "owen.blake@westpeakorder.example", "ella.ward@westpeakorder.example",
    ]);

    // back to the list, then the Would-have-acted tab (mockup E)
    await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Mailboxes" }).click();
    await expect(page).toHaveURL(/\/mailboxes(\?.*)?$/);
    await page.locator("button.mh-view[data-view='actions']").click();
    await expect(page).toHaveURL(/tab=actions/);
    await expect(page.locator("button.mh-view[data-view='actions']")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-count='bench'] b")).toHaveText("4");
    await expect(page.locator("[data-count='right_mailbox'] b")).toHaveText("2");
    await expect(page.locator("[data-count='persona_name'] b")).toHaveText("1");
    await expect(page.locator("[data-count='passed'] b")).toHaveText("312");
    const rows = page.locator("tr.ma-row, .ma-row");
    await expect(rows).toHaveCount(7);
    await expect(rows.first()).toContainText("landon.rhodes@westpeakorder.example");
    await expect(page.locator(".ma-row", { hasText: "igor.v@westpeak.example" })).toContainText("mark.sutton@brytservices.example");
    await expect(page.locator(".ma-row", { hasText: "emily.carter@salescanyonteam.example" })).toContainText("Benjamin");
    expect(notFound).toEqual([]);
    expect(await page.evaluate(() => document.querySelector("link[rel='icon']")?.getAttribute("href"))).toMatch(/^data:image\/svg/);
  });

  test("MH-E2E-SMOKE lanes: inlu / bry mailboxes live in westpeak and are filterable; no inlume / bryt banners", async ({ page, context }) => {
    await signIn(context, "admin");
    const api = await (await context.request.get("/api/mailboxes")).json();
    const ws = api.fleet.last_sweep.workspaces.map((w: { workspace: string }) => w.workspace);
    expect(ws).not.toContain("inlume");
    expect(ws).not.toContain("bryt");
    expect(api.fleet.lanes).toEqual(expect.arrayContaining(["inlu", "bry", "westi"]));
    for (const [lane, brand] of [["inlu", "inlume"], ["bry", "bryt"]]) {
      const r = await (await context.request.get(`/api/mailboxes?lane=${lane}`)).json();
      expect(r.domains.length).toBeGreaterThan(0);
      for (const d of r.domains) expect(d).toMatchObject({ workspace: "westpeak", lane });
      expect(r.domains.every((d: { domain: string }) => d.domain.includes(brand))).toBe(true);
    }
    await page.goto("/mailboxes");
    const lanes = page.locator("#mh-lane option");
    await expect(lanes.filter({ hasText: /^inlu$/ })).toHaveCount(1);
    await expect(lanes.filter({ hasText: /^bry$/ })).toHaveCount(1);
    await expect(page.locator(".mh-banner[data-workspace='inlume'], .mh-banner[data-workspace='bryt']")).toHaveCount(0);
    await page.locator("#mh-lane").selectOption("bry");
    // The filtered list is drawn after a fetch: until then the unfiltered
    // cards are still on screen, so poll for the filtered state.
    const shown = () => page.locator("a.mh-card[data-domain]").evaluateAll((els) => els.map((e) => e.getAttribute("data-domain") || ""));
    await expect.poll(async () => { const d = await shown(); return d.length > 0 && d.every((x) => x.includes("bryt")); }).toBe(true);
  });

  test("MH-E2E-SMOKE member: no Mailboxes rail item, forbidden panel", async ({ page, context }) => {
    await signIn(context, "member");
    const api = await context.request.get("/api/mailboxes");
    expect(api.status()).toBe(403);

    await page.goto("/mailboxes");
    await expect(page.getByRole("heading", { name: "Not authorized" })).toBeVisible();
    await expect(page.locator("a[href='/mailboxes']")).toHaveCount(0);
    await expect(page.locator("a.mh-card")).toHaveCount(0);
  });
});
