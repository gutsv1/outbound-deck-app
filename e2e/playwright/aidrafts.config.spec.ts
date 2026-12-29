// AI Responder page E2E (TASK-004-011; spec 12.2 AID-E2E-001..006 and 018).
//
// One page holds the master switch, the draft settings and the knowledge
// base. These scenarios drive it in a real browser against the real Worker,
// with JetHatch and Instantly answered by the loopback stubs of run.sh.
// Shared D1 + stubs: every test ends with reseedAiDrafts() + resetJh() +
// resetStub(), so no scenario depends on file order. Retries stay 0.

import { expect, test, type Page } from "@playwright/test";
import { cards, draftsFor, postReply, reseedAiDrafts, resetJh } from "./aidraft.mjs";
import { d1, tick } from "./d1.mjs";
import { SESSIONS, signIn } from "./session.mjs";
import { resetStub } from "./stub.mjs";

const ADMIN = SESSIONS.admin.email;
const master = (page: Page) => page.getByRole("switch", { name: "AI reply drafts" });
const entryRow = (page: Page, title: string) => page.locator("tr[data-ar-entry]", { hasText: title });
const chip = (page: Page, type: string) => page.locator(`input[data-ar-type="${type}"]`);

async function openPage(page: Page) {
  await page.goto("/ai-responder");
  await expect(page.locator("#ar-h")).toHaveText("AI Responder");
}

test.describe("AI Responder page", () => {
  test.afterEach(async () => {
    reseedAiDrafts();
    await resetJh();
    await resetStub();
  });

  test("AID-E2E-001 fresh database: title, switch OFF, settings and an empty knowledge base on one page", async ({ page, context }) => {
    reseedAiDrafts(["--empty"]);
    await signIn(context, "admin");
    await openPage(page);
    await expect(master(page)).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#ar-master")).toContainText("AI reply drafts are OFF");
    // Both panels on the same page, no navigation between them.
    await expect(page.locator("#ar-save")).toBeVisible();
    await expect(page.locator("#ar-kb-h")).toHaveText("Knowledge base");
    await expect(page.locator("#ar-empty")).toContainText("No knowledge base entries yet.");
    await expect(page.locator("tr[data-ar-entry]")).toHaveCount(0);
    await expect(page).toHaveURL(/\/ai-responder$/);
  });

  test("AID-E2E-002 add an entry: it is listed as Pricing, Westpeak, Active and survives a reload", async ({ page, context }) => {
    await signIn(context, "admin");
    await openPage(page);
    await page.locator("#ar-add").click();
    await page.locator("#ar-e-title").fill("E2E annual plan");
    await page.locator("#ar-e-cat").selectOption("pricing");
    await page.locator("#ar-e-scope").selectOption("westpeak");
    await page.locator("#ar-e-content").fill("Fixture text: the annual plan is billed once a year.");
    await page.locator("#ar-e-save").click();
    const row = entryRow(page, "E2E annual plan");
    await expect(row).toContainText("Pricing");
    await expect(row).toContainText("Westpeak");
    await expect(row.locator(".pill")).toHaveText("Active");
    await page.reload();
    await expect(entryRow(page, "E2E annual plan").locator(".pill")).toHaveText("Active");
  });

  test("AID-E2E-003 edit an entry beside the list, then switch Active off: the row reads Off", async ({ page, context }) => {
    await signIn(context, "admin");
    await openPage(page);
    await entryRow(page, "Starter plan pricing").click();
    await expect(page.locator("#ar-editor")).toBeVisible();
    await expect(page.locator("#ar-list")).toBeVisible(); // the editor opens beside the list, not instead of it
    await page.locator("#ar-e-content").fill("Fixture text, edited in AID-E2E-003.");
    await page.locator("#ar-e-save").click();
    await expect(page.locator(".ar-e-meta")).toContainText(ADMIN);
    const entry = async () => ((await (await context.request.get("/api/airesponder")).json()).kb as Array<{ title: string; content: string; active: boolean }>)
      .find((e) => e.title === "Starter plan pricing");
    expect((await entry())?.content).toBe("Fixture text, edited in AID-E2E-003.");
    await page.getByRole("switch", { name: "Active" }).click();
    await page.locator("#ar-e-save").click();
    await expect(entryRow(page, "Starter plan pricing").locator(".pill")).toHaveText("Off");
    expect((await entry())?.active).toBe(false);
  });

  test("AID-E2E-004 master switch on: a confirm dialog, Cancel leaves it OFF, confirming turns it ON by the admin", async ({ page, context }) => {
    await signIn(context, "admin");
    await openPage(page);
    await master(page).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Turn AI reply drafts on?");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(master(page)).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#ar-master")).toContainText("AI reply drafts are OFF");
    expect(d1("SELECT value FROM sdr_settings WHERE key = 'ai_responder.enabled'")[0]?.value).toBe("off");

    await master(page).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn drafts on" }).click();
    await expect(page.locator("#ar-master")).toContainText("AI reply drafts are ON");
    await expect(master(page)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(".ar-master-meta")).toContainText(/Turned on .* by /);
    await expect(page.locator(".ar-master-meta")).toContainText(`by ${ADMIN}`);
    expect(d1("SELECT value FROM sdr_settings WHERE key = 'ai_responder.enabled'")[0]?.value).toBe("on");
  });

  test("AID-E2E-005 untick Interested and save: still unticked after a reload; Do Not Contact cannot be ticked", async ({ page, context }) => {
    await signIn(context, "admin");
    await openPage(page);
    await expect(chip(page, "interested")).toBeChecked();
    await chip(page, "interested").uncheck();
    await page.locator("#ar-save").click();
    await expect(page.locator("#ar-notice")).toContainText("Saved");
    await page.reload();
    await expect(page.locator("#ar-h")).toHaveText("AI Responder");
    await expect(chip(page, "interested")).not.toBeChecked();
    await expect(chip(page, "pricing_inquiry")).toBeChecked();
    await expect(chip(page, "dnc")).toBeDisabled();
    await expect(chip(page, "dnc")).not.toBeChecked();
    await chip(page, "dnc").click({ force: true });
    await expect(chip(page, "dnc")).not.toBeChecked();
  });

  test("AID-E2E-006 member session: the forbidden screen, no AI Responder in the rail, the API answers 403", async ({ page, context }) => {
    await signIn(context, "member");
    await page.goto("/ai-responder");
    await expect(page.locator("h1.page-title")).toHaveText("Not authorized");
    await expect(page.locator("main")).toContainText("have access to AI Responder");
    await expect(page.locator("#ar-root")).toHaveCount(0);
    await expect(page.locator("[data-nav='ai-responder']")).toHaveCount(0);
    expect((await context.request.get("/api/airesponder")).status()).toBe(403);
    const put = await context.request.put("/api/airesponder/settings", { data: { enabled: true, confirm: true } });
    expect(put.status()).toBe(403);
  });

  test("AID-E2E-018 switch OFF: a qualifying reply and a cron tick leave the row at — and create no card", async ({ page, context, playwright }) => {
    reseedAiDrafts(["--on"]);
    await signIn(context, "admin");
    await openPage(page);
    await expect(master(page)).toHaveAttribute("aria-checked", "true");
    await master(page).click(); // OFF is immediate, no dialog
    await expect(page.locator("#ar-master")).toContainText("AI reply drafts are OFF");
    const before = (await cards()).length;

    const lead = `e2e018-${Date.now()}@switch-off.example`;
    const reply = await postReply(playwright, {
      lead_email: lead, email_id: `e2e018-${Date.now()}`, subject: "Re: A quick idea",
      body_text: "Thanks for reaching out. What does it cost per month? Happy to see a demo this week.",
      eaccount: "dan.price@westpeakgrowth.example",
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ ok: true, warm: true });
    await tick({ request: context.request });

    await page.goto(`/lead-dashboard?q=${encodeURIComponent(lead)}`);
    await expect(page.locator(`#ld-draft-${reply.body.id}`)).toHaveText("—");
    expect(draftsFor(reply.body.id)).toHaveLength(0);
    expect(await cards()).toHaveLength(before);
  });
});
