// Shots 07-16 of the demo walkthrough: the Lead Dashboard.
// Narration for each id: docs/ai-reply-drafts/demo-script.md.
// Reply ids are the fixed ids of scripts/aidseed/demo-leads.mjs (900001 + index).

const ID = { maya: 900001, omar: 900005, greta: 900006, pablo: 900007, tess: 900010, ravi: 900011, carla: 900012 };
const PS = "\n\nP.S. If a call is hard to fit in, I can send the review by email instead.";

const cell = (page, id) => page.locator(`#ld-draft-${id}`);
const rowOf = (page, id) => page.locator("tr.ld-row", { has: page.locator(`#ld-draft-${id}`) });
const box = (page) => page.locator("#ld-compose-body");
const bar = (page) => page.locator("#ad-slot .ad-bar");

async function openRow({ page, expect, p }, id) {
  await p.click(rowOf(page, id).locator(".ld-toggle"));
  await p.click(page.locator(`.ld-conv[data-row-id="${id}"] .ld-open-reply`));
  await expect(page.locator(`.ld-conv[data-row-id="${id}"] #ld-compose-send`)).toBeVisible();
  await p.pause(1200);
}
async function closeRow({ page, p }) {
  const x = page.locator("#ld-side-close");
  if (await x.isVisible().catch(() => false)) await p.click(x);
}
async function filter({ page, expect, p }, value) {
  await p.choose(page.locator("#ld-draft"), value);
  await p.click(page.locator("#ld-apply"));
  await expect(page.locator("#ld-draft")).toHaveValue(value);
  await p.pause(1200);
}

export const DRAFT_SHOTS = [
  { id: "07-lead-dashboard", title: "Lead Dashboard: the new AI Draft column",
    async run({ page, expect, p }) {
      await p.click(page.locator("[data-nav='leaddashboard'], [data-nav='lead-dashboard']").first());
      await expect(page.locator("#ld-draft")).toBeVisible();
      await expect(cell(page, ID.maya)).toContainText("Draft ready");
      await p.hover(page.locator("th", { hasText: "AI Draft" }));
      await p.pause(2500);
      await p.hover(cell(page, ID.maya));
      await p.pause(2500);
    } },

  { id: "08-draft-filter", title: "The draft filter: Draft ready, Failed or refused, No draft",
    async run(c) {
      const { page, expect, p } = c;
      await filter(c, "ready");
      await expect(cell(page, ID.maya)).toBeVisible();
      await expect(cell(page, ID.omar)).toHaveCount(0);
      await p.pause(1800);
      await filter(c, "problem");
      await expect(cell(page, ID.omar)).toContainText("Refused by guard");
      await expect(cell(page, ID.greta)).toContainText("Draft failed");
      await expect(cell(page, ID.maya)).toHaveCount(0);
      await p.pause(1800);
      await filter(c, "none");
      await expect(cell(page, ID.tess)).toHaveText("—");
      await p.pause(1800);
      await filter(c, "");
      await expect(cell(page, ID.maya)).toBeVisible();
    } },

  { id: "09-open-ready-draft", title: "Open a ready draft: the text is in the reply box, with the entries it used",
    async run(c) {
      const { page, expect, p } = c;
      await openRow(c, ID.maya);
      await expect(box(page)).toHaveValue(/99 dollars per month/);
      await expect(bar(page)).toContainText("Knowledge base used");
      await expect(bar(page)).toContainText("Westpeak pricing");
      await p.hover(bar(page).locator(".ad-kb"));
      await p.pause(3500);
      // The whole draft is readable in the reply box: point at it, no scrolling.
      await p.hover(box(page));
      await p.pause(4500);
    } },

  { id: "10-edit-and-send", title: "Edit the draft and click Send: the row reads Draft sent, edited",
    async run(c) {
      const { page, expect, p, snap } = c;
      await p.click(box(page));
      await page.keyboard.press("Control+End");
      await box(page).pressSequentially(PS, { delay: 30 });
      await p.pause(1500);
      await p.click(page.locator("#ld-compose-send"));
      await expect(cell(page, ID.maya)).toContainText("Draft sent · edited");
      await p.pause(2500);
      await snap("10a-sent-toast");
      await closeRow(c);
      await p.hover(cell(page, ID.maya));
      await p.pause(3000);
    } },

  { id: "11-new-reply", title: "A new reply arrives: Queued, Drafting, Draft ready without a reload",
    async run(c) {
      const { page, expect, p, demo, snap } = c;
      await closeRow(c);
      const id = JSON.parse(demo("reply", "pricing").trim().split("\n").pop()).id;
      c.newReplyId = id;
      // The list does not add rows by itself: Apply reads it again.
      await p.click(page.locator("#ld-apply"));
      await expect(cell(page, id)).toContainText(/Queued|Drafting/);
      await p.hover(cell(page, id));
      await snap("11a-queued");
      await expect(cell(page, id)).toContainText("Drafting", { timeout: 45_000 });
      await p.pause(1500);
      await snap("11b-drafting");
      await expect(cell(page, id)).toContainText("Draft ready", { timeout: 90_000 });
      await p.pause(2500);
    } },

  { id: "12-open-new-draft", title: "Open the new draft",
    async run(c) {
      const { page, expect, p } = c;
      await openRow(c, c.newReplyId);
      await expect(box(page)).toHaveValue(/Hi Hannah,[\s\S]*99 dollars per month/);
      await expect(bar(page)).toContainText("Knowledge base used");
      await p.hover(box(page));
      await p.pause(4000);
    } },

  { id: "13-refused-draft", title: "A refused draft: the reason, the struck-through text, an empty reply box",
    async run(c) {
      const { page, expect, p } = c;
      await closeRow(c);
      await openRow(c, ID.omar);
      await expect(bar(page)).toContainText("AI draft refused by the reply guard");
      await expect(bar(page).locator(".ad-why")).toContainText("no meeting is booked");
      await expect(bar(page).locator(".ad-refused-text")).toContainText("calendar invite");
      await expect(box(page)).toHaveValue("");
      await p.hover(bar(page).locator(".ad-why"));
      await p.pause(4000);
      await p.hover(bar(page).locator(".ad-refused-text"));
      await p.pause(2500);
      await p.hover(box(page));
      await p.pause(2000);
    } },

  { id: "14-redraft", title: "Redraft: the guard's reason goes to the agent and a new draft comes back",
    async run({ page, expect, p, snap }) {
      await p.click(bar(page).locator('[data-ad="redraft"]'));
      await expect(bar(page)).toContainText(/Queued|Drafting/);
      await p.pause(1500);
      await snap("14a-redrafting");
      await expect(box(page)).toHaveValue(/book\.westpeak-demo\.example/, { timeout: 100_000 });
      await expect(cell(page, ID.omar)).toContainText("Draft ready");
      await expect(bar(page)).toContainText("Knowledge base used");
      await p.hover(box(page));
      await p.pause(4000);
    } },

  { id: "15-failed-draft", title: "A failed draft: a plain reason, nothing was sent, Try again",
    async run(c) {
      const { page, expect, p } = c;
      await closeRow(c);
      await openRow(c, ID.greta);
      await expect(bar(page)).toContainText("AI draft failed");
      await expect(bar(page)).toContainText("Nothing was sent to the lead");
      await expect(bar(page).locator('[data-ad="redraft"]')).toContainText("Try again");
      await p.hover(bar(page).locator(".ad-why"));
      await p.pause(4500);
    } },

  { id: "16-no-draft", title: "Not interested and do-not-contact replies never get a draft",
    async run(c) {
      const { page, expect, p } = c;
      await closeRow(c);
      await filter(c, "none");
      await expect(cell(page, ID.ravi)).toHaveText("—");
      await expect(cell(page, ID.carla)).toHaveText("—");
      await p.hover(cell(page, ID.ravi));
      await p.pause(2000);
      await p.hover(cell(page, ID.carla));
      await p.pause(2500);
    } },
];
