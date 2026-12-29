// Invites with a broken mail service (INVITE-E2E-011).
//
// The E2E stack runs `wrangler dev --env-file ...`, which replaces `.dev.vars`,
// so MAILGUN_API_KEY is UNSET here — exactly the production symptom this spec
// was written for: the key does not authenticate, and inviting people used to
// fail outright with 502 email_send_failed and no invite row.
//
// An invite is a URL. The email is the convenient delivery, so the screen must
// still issue the invite and hand the link over. This spec drives the real
// screen against the real Worker and then opens the link it produced: if the
// token was not real, the acceptance page says "no longer valid" and this
// fails.

import { expect, test } from "@playwright/test";
import { signIn } from "./session.mjs";

test("INVITE-E2E-011 admin: no mail service — the invite is created and the link is shown", async ({
  page,
  context,
}) => {
  await signIn(context, "admin");
  await page.goto("/invites");
  await expect(page.locator("h1.page-title")).toHaveText("Invites");

  // Member + the client 0001 seeds (583 Westpeak): the form's default state.
  const email = "dana.e2e@acme.com";
  await page.fill("#inv-email", email);
  await page.click("#inv-send");

  // AMBER, not red and not green: the invite exists, the mail did not go.
  const notice = page.locator("#inv-notice .notice-warn");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("the email was not sent");
  await expect(notice).toContainText(email);
  // The mail service's own words are kept, for whoever fixes the key.
  await expect(notice).toContainText("mailgun_unconfigured");

  // THE LINK IS THE DELIVERABLE. Present, complete, copyable.
  const link = await notice.locator("input.notice-link").inputValue();
  expect(link).toMatch(/^https?:\/\/[^/]+\/invite\/[A-Za-z0-9_-]{20,}$/);
  await expect(notice.locator("button[data-copy]")).toBeVisible();

  // The table agrees, and the row is live rather than a leftover.
  const row = page.locator("#inv-table tbody tr", { hasText: email }).first();
  await expect(row).toBeVisible();
  await expect(row.locator(".pill-pending")).toHaveText("Pending");

  // And the link handed over actually accepts: this is the whole point.
  await page.goto(new URL(link).pathname);
  const card = page.locator("[data-view='invite']");
  await expect(card).toBeVisible();
  await expect(card).toContainText("You've been invited");
  await expect(card).toContainText(email);
});
