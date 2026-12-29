// MH-E2E-001..003, 013 (spec 14): the game view. Read-only on the seed.
// Numbers that are not a mockup fixture come from the Worker's own API in
// the same session, so these prove the screen paints what the server says.

import { expect, test } from "@playwright/test";
import { signIn } from "./session.mjs";

test.describe("Mailboxes game view", () => {
  test("MH-E2E-001 rail shows SDR Ops > Mailboxes active; fleet HP, level counts, SHADOW mode chip", async ({ page, context }) => {
    await signIn(context, "admin");
    const s = await (await context.request.get("/api/mailboxes")).json();
    await page.goto("/mailboxes");
    const item = page.locator("a.rail-item[data-nav='mailboxes']");
    await expect(item).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".rail-group", { has: item }).locator(".rail-label")).toHaveText("SDR Ops");
    const fleet = page.locator("section.mh-fleet");
    await expect(fleet.getByRole("meter", { name: "Fleet HP" })).toHaveAttribute("aria-valuenow", String(s.fleet.hp));
    await expect(fleet.locator(".mh-fleet-num")).toHaveText(String(s.fleet.hp));
    for (const [k, label] of [["green", "GREEN"], ["yellow", "YELLOW"], ["red", "RED"], ["unrated", "UNRATED"]]) {
      await expect(fleet.locator(".mh-tile", { hasText: label }).locator("b")).toHaveText(s.fleet[k].toLocaleString("en-US"));
    }
    expect(s.modes).toEqual({ guards: "shadow", bench: "shadow" });
    await expect(fleet.locator(".mh-chip")).toHaveText(["GUARDS SHADOW", "BENCH SHADOW"]);
  });

  test("MH-E2E-DBL-001 DBL LISTED tile = fleet.dbl_listed; the listed card and drill-down show SPAMHAUS DBL with the code", async ({ page, context }) => {
    await signIn(context, "admin");
    const s = await (await context.request.get("/api/mailboxes")).json();
    expect(s.fleet.dbl_listed).toBeGreaterThan(0);
    await page.goto("/mailboxes");
    await expect(page.locator("section.mh-fleet .mh-tile[data-tile='dbl'] b")).toHaveText(s.fleet.dbl_listed.toLocaleString("en-US"));
    await expect(page.locator("section.mh-fleet .mh-tile[data-tile='dbl'] span")).toHaveText("DBL LISTED");
    const card = page.locator("a.mh-card[data-domain='growthsalescanyonai.example']");
    await expect(card.locator(".mh-badge.mh-b-dbl")).toHaveText("SPAMHAUS DBL 127.0.1.2");
    await page.goto("/mailboxes/growthsalescanyonai.example");
    await expect(page.locator(".md-dns[data-dns='dbl']")).toHaveText(/Spamhaus DBL .*listed/);
    await expect(page.locator(".md-dbl-note")).toContainText("spam (127.0.1.2)");
  });

  test("MH-E2E-002 cards worst first; growthsalescanyonai.example first with Critical; Unrated card has no HP number", async ({ page, context }) => {
    await signIn(context, "admin");
    const s = await (await context.request.get("/api/mailboxes")).json();
    await page.goto("/mailboxes");
    const cards = page.locator("a.mh-card[data-domain]");
    await expect(cards).toHaveCount(s.domains.length);
    expect(await cards.evaluateAll((els) => els.map((e) => e.getAttribute("data-domain"))))
      .toEqual(s.domains.map((d: { domain: string }) => d.domain));
    await expect(cards.first()).toHaveAttribute("data-domain", "growthsalescanyonai.example");
    await expect(cards.first().locator(".mh-badge.mh-b-crit")).toHaveText("CRITICAL");
    // worst first: the scores of rated cards never go down along the page
    const rated = s.domains.filter((d: { level: string }) => d.level !== "unrated").map((d: { score: number }) => d.score);
    expect(rated).toEqual([...rated].sort((a, b) => a - b));
    // Unrated sorts last (U3), so it is on the next page of cards
    await page.locator("button.mh-more").click();
    const unrated = page.locator("a.mh-card[data-domain='canyonai-mail.example']");
    await expect(unrated.locator(".mh-badge.mh-b-unrated")).toHaveText("UNRATED");
    await expect(unrated.locator(".mh-card-hp b")).toHaveText("—");
    await expect(unrated.getByRole("meter")).toHaveAttribute("aria-valuetext", "Unrated");
    await expect(unrated.getByRole("meter")).not.toHaveAttribute("aria-valuenow", /.*/);
  });

  test("MH-E2E-003 the seeded spam report tops the damage feed with −18 HP in the damage colour", async ({ page, context }) => {
    await signIn(context, "admin");
    const s = await (await context.request.get("/api/mailboxes")).json();
    expect(s.feed[0]).toMatchObject({ kind: "spam_report", severity: "damage", hp_delta: -18 });
    await page.goto("/mailboxes");
    const first = page.getByRole("region", { name: "Damage feed" }).locator("li.mh-ev").first();
    await expect(first).toHaveAttribute("data-kind", "spam_report");
    await expect(first).toHaveClass(/\bmh-sev-damage\b/);
    await expect(first.locator(".mh-ev-text")).toHaveText(s.feed[0].text);
    await expect(first.locator(".mh-delta")).toHaveText("−18");
    await expect(first.locator(".mh-delta")).toHaveCSS("color", "rgb(180, 35, 35)");
  });

  test("MH-E2E-013 member: no Mailboxes rail item, forbidden panel", async ({ page, context }) => {
    await signIn(context, "member");
    expect((await context.request.get("/api/mailboxes")).status()).toBe(403);
    await page.goto("/mailboxes");
    await expect(page.getByRole("heading", { name: "Not authorized" })).toBeVisible();
    await expect(page.locator("a.rail-item[data-nav='mailboxes'], a[href='/mailboxes']")).toHaveCount(0);
    await expect(page.locator("a.mh-card, section.mh-fleet")).toHaveCount(0);
  });

  test("UX-POLISH-003 the spam_report feed row names its mailbox once", async ({ page, context }) => {
    await signIn(context, "admin");
    const s = await (await context.request.get("/api/mailboxes")).json();
    const spam = s.feed.find((e: { kind: string; email: string | null }) => e.kind === "spam_report" && e.email);
    expect(spam.text).toContain(spam.email); // the server's text names it ...
    await page.goto("/mailboxes");
    const li = page.getByRole("region", { name: "Damage feed" }).locator(`li.mh-ev[data-kind='spam_report']`, { hasText: spam.email }).first();
    const txt = (await li.textContent()) || "";
    expect(txt.split(spam.email).length - 1).toBe(1); // ... so the row does not repeat it
  });
});
