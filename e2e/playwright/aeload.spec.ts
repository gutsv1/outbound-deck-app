// AE Load E2E (2026-11-02). Run through e2e/playwright/run.sh.
// AE-E2E-001: an admin opens SDR Ops > AE Load; the seeded AE's card shows
// tomorrow's NET demos (a cancelled one removed), the table toggle shows the
// same row, a capacity edit on the Roster tab turns the card red, and the
// Outbound page shows the AE load mini-panel. The spec deletes what it wrote.
// E2E_SHOTS=<dir> saves screenshots.

import { expect, test } from "@playwright/test";
import { d1 } from "./d1.mjs";
import { signIn } from "./session.mjs";

const AE = "e2e.ae@westpeak.example";
const shots = process.env.E2E_SHOTS;
// Tomorrow's PT calendar date; 16-19 UTC on it is 8-11 PST (9-12 PDT), same PT day.
const TOMORROW = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date(Date.now() + 86_400_000));
const ts = (h: number) => `'${TOMORROW}T${h}:00:00.000Z'`;

function booking(n: number, kind: string, hour: number) {
  d1(`INSERT INTO sdr_booking_events (kind, event_uri, invitee_uri, received_at, event_type_uri, route_key, start_time,
      invitee_email, host_email, host_name, ae_email, status, next_attempt_at)
      VALUES ('${kind}', 'https://e2e/ev/${n}', 'https://e2e/inv/${n}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'et', 'outbound', ${ts(hour)},
      'lead${n}@e2e.test', '${AE}', 'E2E Ae', '${AE}', 'done', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
}

test.beforeEach(() => {
  d1("DELETE FROM sdr_booking_events WHERE event_uri LIKE 'https://e2e/ev/%'");
  d1(`DELETE FROM ae_roster WHERE email = '${AE}'`);
  // 4 created at 16-19 UTC tomorrow (8-11 PT), one of them cancelled -> 3 net.
  for (let i = 1; i <= 4; i++) booking(i, "created", 15 + i);
  booking(4, "canceled", 19);
  d1(`INSERT INTO ae_roster (email, name, active, daily_capacity, weekly_capacity, source, created_at, updated_at)
      VALUES ('${AE}', 'E2E Ae', 1, 6, 25, 'manual', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
});

test.afterEach(() => {
  d1("DELETE FROM sdr_booking_events WHERE event_uri LIKE 'https://e2e/ev/%'");
  d1(`DELETE FROM ae_roster WHERE email = '${AE}'`);
});

test("AE-E2E-001 admin: board shows net demos, table toggle, roster edit recolours, Outbound mini-panel", async ({ page, context }) => {
  await signIn(context, "admin");
  await page.goto("/ae-load");
  await expect(page.locator("a.rail-item[data-nav='ae-load']")).toHaveAttribute("aria-current", "page");
  const card = page.locator(`.ae-card[data-ae='${AE}']`);
  await expect(card).toBeVisible();
  await expect(card.locator(".ae-tomorrow")).toHaveText("3 / 6");
  await expect(card).toHaveClass(/mh-lvl-green/);
  await expect(card.locator(".ae-next time")).toHaveAttribute("title", /^UTC \d{4}-\d\d-\d\d 16:00Z$/);
  await expect(page.locator(".ae-team")).toContainText("SDR demos tomorrow");
  if (shots) await page.screenshot({ path: `${shots}/ae-load-cards.png`, fullPage: true });

  await page.getByRole("button", { name: "Table" }).click();
  await expect(page).toHaveURL(/\/ae-load\?view=table$/);
  await expect(page.locator(`.ae-table tr[data-ae='${AE}']`)).toBeVisible();

  await page.getByRole("button", { name: "Roster" }).click();
  const row = page.locator(`.ae-roster-table tr[data-ae='${AE}']`);
  await row.locator("input[name='daily_capacity']").fill("3");
  await row.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".ob-msg-ok")).toContainText(`Saved ${AE}`);

  await page.getByRole("button", { name: "Cards" }).click();
  await expect(card.locator(".ae-tomorrow")).toHaveText("3 / 3");
  await expect(card).toHaveClass(/mh-lvl-red/);
  await expect(card.locator(".mh-badge", { hasText: "AT CAPACITY TOMORROW" })).toBeVisible();

  await page.goto("/outbound");
  await expect(page.locator("a.ae-mini")).toHaveAttribute("href", "/ae-load");
  await expect(page.locator("a.ae-mini")).toContainText("AE LOAD");
});
