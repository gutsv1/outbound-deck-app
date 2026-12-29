// Customizer Load to Instantly E2E (task 5, mockup C). Run through e2e/playwright/run.sh.
// CZL-E2E-001: dialog (workspace line, pelicaniq-only campaigns + chips, step-1
//   preview, count), Cancel/Escape send nothing, Load -> Loading… -> one real
//   minute tick -> result banner; the stub got skip_if_in_workspace leads.
// CZL-E2E-002: campaign list down -> visible error, Cancel; a 400 chunk ->
//   loaded_partial banner with failed count; Load again finishes, no duplicates.
// Uses the dev stub's campaigns=on knob (built-in "PLQ - Agencies Nov" etc.).
// E2E_SHOTS=<dir> saves screenshots.

import { expect, test, type Page } from "@playwright/test";
import { czReadyJob, czRow } from "./czhost.mjs";
import { d1, tick } from "./d1.mjs";
import { signIn } from "./session.mjs";
import { addLeadsPosted, knob, resetStub } from "./stub.mjs";

const shots = process.env.E2E_SHOTS;
const PLQ_C = "c0ffee00-0000-4000-8000-000000000011";
const clean = () => d1("DELETE FROM lg_cz_rows; DELETE FROM lg_cz_events; DELETE FROM lg_cz_jobs; UPDATE lg_cz_host SET last_seen_at = NULL, running = 0");

test.beforeEach(async () => { clean(); await resetStub(); await knob({ campaigns: "on" }); });
test.afterEach(async () => { clean(); await resetStub(); });

/** One real minute tick, then wait until the drain settled the load. */
async function drainTick(id: string): Promise<string> {
  await tick();
  let st = "";
  await expect.poll(() => {
    st = String(d1(`SELECT load_state FROM lg_cz_jobs WHERE id = '${id}'`)[0]?.load_state ?? "");
    return ["done", "partial", "failed"].includes(st);
  }, { timeout: 60_000, intervals: [500] }).toBe(true);
  return st;
}
const dialog = (page: Page) => page.getByRole("dialog");
const banner = (page: Page) => page.locator(".cz-banner");

async function openAndPick(page: Page, n: number) {
  await page.getByRole("button", { name: "Load to Instantly…" }).click();
  await dialog(page).getByRole("option", { name: /PLQ - Agencies Nov/ }).click();
  await expect(dialog(page).locator(".cz-pvbox")).toContainText("Quick question, Jane");
  await expect(dialog(page).getByRole("button", { name: `Load ${n.toLocaleString("en-US")} leads` })).toBeEnabled();
}

test("CZL-E2E-001 pick a campaign, load, see Loading… then the result banner", async ({ page, context }) => {
  await knob({ in_workspace: "a1@shop1.com", in_ws: "pelicaniq" });
  await signIn(context, "admin");
  await page.goto("/customizer");
  const id = await czReadyJob(page, [czRow(0), czRow(1), czRow(2), czRow(3), czRow(4), czRow(5, { elv_result: "ok_for_all" })], "bw_plq_nov_a.csv");
  await page.goto(`/customizer/${id}`);
  await expect(page.getByRole("button", { name: "Load to Instantly…" })).toBeDisabled(); // nothing approved yet
  await page.getByRole("button", { name: "Approve all loadable (5)" }).click();
  await expect(page.getByRole("button", { name: "Load to Instantly…" })).toBeEnabled();

  // Dialog: workspace line, pelicaniq campaigns only, chips; confirm gated on a pick.
  await page.getByRole("button", { name: "Load to Instantly…" }).click();
  const dlg = dialog(page);
  await expect(dlg).toContainText("Workspace pelicaniq (from profile PLQ). Emails already in this workspace are skipped.");
  await expect(dlg.getByRole("option")).toHaveText([/PLQ - Agencies Nov\s*Active/, /PLQ - Draft\s*Draft/]);
  await expect(dlg).not.toContainText("Bryt");
  await expect(dlg).toContainText("5 approved, loadable leads will be sent. Catch-all and unverified rows are never loaded.");
  await expect(dlg.getByRole("button", { name: "Load 5 leads" })).toBeDisabled();
  await dlg.getByPlaceholder("Search campaigns…").fill("draft");
  await expect(dlg.getByRole("option")).toHaveText([/PLQ - Draft/]);
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(dlg).toHaveCount(0);
  await page.getByRole("button", { name: "Load to Instantly…" }).click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  expect(await addLeadsPosted()).toHaveLength(0);
  expect(d1(`SELECT load_state FROM lg_cz_jobs WHERE id = '${id}'`)[0].load_state).toBeNull();

  // Pick -> step-1 preview with the first approved row -> Load.
  await openAndPick(page, 5);
  await expect(dialog(page).locator(".cz-pvbox")).toContainText("saw Shop 0 and thought of you.");
  if (shots) await page.screenshot({ path: `${shots}/czl-e2e-001-dialog.png` });
  await dialog(page).getByRole("button", { name: "Load 5 leads" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(banner(page)).toContainText("Loading into “PLQ - Agencies Nov”…");
  await expect(page.locator(".page-title .cz-chip")).toHaveText("Loading");
  await expect(page.getByRole("button", { name: "Loading…" })).toBeDisabled();

  expect(await drainTick(id)).toBe("done");
  await page.reload();
  await expect(banner(page)).toContainText("Loaded 4 into “PLQ - Agencies Nov” · skipped 1 already in pelicaniq · 0 failed");
  await expect(banner(page)).toContainText("Requested by e2e-admin@");
  await expect(page.locator(".page-title .cz-chip")).toHaveText("Loaded");
  await expect(page.locator(".cz-tile", { hasText: "Loaded" })).toContainText("4");
  await expect(page.locator(".cz-events")).toContainText("Load requested");
  if (shots) await page.screenshot({ path: `${shots}/czl-e2e-001-banner.png`, fullPage: true });
  const sent = await addLeadsPosted();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ ws: "pelicaniq", campaign_id: PLQ_C, skip_if_in_workspace: true, total_sent: 5 });
  expect(sent[0].idempotency_key).toMatch(new RegExp(`^cz-${id}-r1-\\d+$`));
  expect(sent[0].leads.map((l: { email: string }) => l.email)).toEqual(["a0@shop0.com", "a1@shop1.com", "a2@shop2.com", "a3@shop3.com", "a4@shop4.com"]);
  expect(sent[0].leads[0].custom_variables).toMatchObject({ ev_status: "ok", ev_ok: 1, ev_catchall: 0, ev_block: 0 });
});

test("CZL-E2E-002 Instantly failures: list error, partial load, Load again recovers", async ({ page, context }) => {
  test.setTimeout(180_000);
  await signIn(context, "admin");
  await page.goto("/customizer");
  const id = await czReadyJob(page, Array.from({ length: 501 }, (_, i) => czRow(i)), "bw_plq_nov_b.csv");
  await page.goto(`/customizer/${id}`);
  await page.getByRole("button", { name: "Approve all loadable (501)" }).click();
  await expect(page.getByRole("button", { name: "Load to Instantly…" })).toBeEnabled();

  // Campaign list down: a visible error, Load stays off, Cancel sends nothing.
  await knob({ ws: "pelicaniq", status: "503", path: "campaigns" });
  await page.getByRole("button", { name: "Load to Instantly…" }).click();
  await expect(dialog(page).getByRole("alert")).toContainText("Instantly didn't answer");
  await expect(dialog(page).getByRole("button", { name: /^Load / })).toBeDisabled();
  // The count still comes through when the list fails (not "0 ... / Load 0 leads").
  await expect(dialog(page)).toContainText("501 approved, loadable leads will be sent.");
  await expect(dialog(page).getByRole("button", { name: "Load 501 leads" })).toBeDisabled();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await knob({ ws: "pelicaniq", status: "ok" });

  // First leads/add call 400 (500 rows fail), the second (1 row) goes through.
  await knob({ leads_fail: "400" });
  await openAndPick(page, 501);
  await dialog(page).getByRole("button", { name: "Load 501 leads" }).click();
  await expect(banner(page)).toContainText("Loading into"); // the POST landed before the tick
  expect(await drainTick(id)).toBe("partial");
  await page.reload();
  await expect(banner(page)).toContainText("Loaded 1 into “PLQ - Agencies Nov” · skipped 0 already in pelicaniq · 500 failed — Load again retries them");
  await expect(page.locator(".page-title .cz-chip")).toHaveText("Loaded (partial)");
  if (shots) await page.screenshot({ path: `${shots}/czl-e2e-002-partial.png`, fullPage: true });

  // Load again: only the 500 failed rows, new run key, ends loaded with no duplicates.
  await openAndPick(page, 500);
  await expect(dialog(page)).toContainText("500 approved, loadable leads will be sent.");
  await dialog(page).getByRole("button", { name: "Load 500 leads" }).click();
  await expect(banner(page)).toContainText("Loading into");
  expect(await drainTick(id)).toBe("done");
  await page.reload();
  await expect(banner(page)).toContainText("Loaded 501 into “PLQ - Agencies Nov” · skipped 0 already in pelicaniq · 0 failed");
  await expect(page.locator(".page-title .cz-chip")).toHaveText("Loaded");
  const sent = await addLeadsPosted();
  expect(sent.map((s: { status: number; total_sent?: number }) => [s.status, s.total_sent ?? null])).toEqual([[400, null], [200, 1], [200, 500]]);
  expect(sent[2].idempotency_key).toMatch(new RegExp(`^cz-${id}-r2-\\d+$`));
  const emails = sent.filter((s: { status: number }) => s.status === 200).flatMap((s: { leads: { email: string }[] }) => s.leads.map((l) => l.email));
  expect(new Set(emails).size).toBe(501);
  expect(d1(`SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = '${id}' AND load_status = 'uploaded'`)[0].n).toBe(501);
});
