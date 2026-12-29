// Shots 01-06 of the demo walkthrough: the AI Responder page (Admin only).
// Narration for each id: docs/ai-reply-drafts/demo-script.md.

const NEW_ENTRY = {
  title: "When we can take a call",
  content: "Calls and demos are offered Monday to Friday, 9am to 5pm Pacific time. Never offer a weekend call.",
};
const EDIT_TITLE = "Westpeak pricing";
const EDIT_ADD = " Annual billing is not available.";

export const CONFIG_SHOTS = [
  { id: "01-first-run", title: "AI Responder on first open: switch OFF, empty knowledge base",
    async run({ page, expect, p }) {
      await page.goto("/ai-responder");
      await expect(page.locator("#ar-master")).toContainText("AI reply drafts are OFF");
      await expect(page.locator("#ar-empty")).toContainText("No knowledge base entries yet.");
      await p.pause(3500);
      await p.hover(page.locator("#ar-master"));
      await p.pause(2500);
    } },

  { id: "02-add-entry", title: "Add a knowledge base entry",
    async run({ page, expect, p }) {
      await p.click(page.locator("#ar-add"));
      await expect(page.locator("#ar-editor")).toBeVisible();
      await p.type(page.locator("#ar-e-title"), NEW_ENTRY.title);
      await p.choose(page.locator("#ar-e-cat"), "faq");
      await p.type(page.locator("#ar-e-content"), NEW_ENTRY.content);
      await p.pause(800);
      await p.click(page.locator("#ar-e-save"));
      await expect(page.locator("tr[data-ar-entry]", { hasText: NEW_ENTRY.title })).toBeVisible();
      await p.pause(2500);
    } },

  { id: "03-knowledge-base", title: "The filled knowledge base (ten more entries loaded off camera)",
    async run({ page, expect, p, demo }) {
      demo("load-kb");
      await page.goto("/ai-responder");
      await expect(page.locator("tr[data-ar-entry]")).toHaveCount(11);
      await p.hover(page.locator("tr[data-ar-entry]", { hasText: "Tone of voice" }));
      await p.pause(2000);
      const off = page.locator("tr[data-ar-entry]", { hasText: "Spring promotion (ended)" });
      await expect(off.locator(".pill")).toHaveText("Off");
      await p.hover(off);
      await p.pause(3000);
    } },

  { id: "04-edit-entry", title: "Edit an entry and save it",
    async run({ page, expect, p }) {
      await p.click(page.locator("tr[data-ar-entry]", { hasText: EDIT_TITLE }));
      await expect(page.locator("#ar-e-title")).toHaveValue(EDIT_TITLE);
      await p.pause(1500);
      const box = page.locator("#ar-e-content");
      await p.click(box);
      await page.keyboard.press("Control+End");
      await box.pressSequentially(EDIT_ADD, { delay: 30 });
      await p.pause(800);
      await p.click(page.locator("#ar-e-save"));
      await expect(page.locator(".ar-e-meta")).toContainText(/by /);
      await expect(box).toHaveValue(/Annual billing is not available\.$/);
      await p.pause(2500);
      await p.click(page.locator("#ar-e-close"));
    } },

  { id: "05-reply-types", title: "Choose which replies get a draft, and for which workspaces",
    async run({ page, expect, p }) {
      await p.hover(page.locator("#ar-types-h"));
      await p.pause(1500);
      const chip = (kind, key) => page.locator(`label.ar-chip:has(input[data-ar-${kind}="${key}"])`);
      await p.click(chip("type", "follow_up"));
      await expect(page.locator('input[data-ar-type="follow_up"]')).toBeChecked();
      await p.hover(chip("type", "not_interested"));
      await expect(page.locator('input[data-ar-type="not_interested"]')).toBeDisabled();
      await p.pause(2000);
      await p.hover(page.locator("#ar-ws-h"));
      await p.pause(1500);
      await p.click(page.locator("#ar-save"));
      await expect(page.locator("#ar-notice")).toContainText("Saved");
      await p.pause(2000);
    } },

  { id: "06-switch-on", title: "Turn the switch ON through the confirmation",
    async run({ page, expect, p, users, snap }) {
      await p.click(page.getByRole("switch", { name: "AI reply drafts" }));
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("Turn AI reply drafts on?");
      await p.pause(4000);
      await snap("06a-confirm-dialog");
      await p.click(page.getByRole("button", { name: "Turn drafts on" }));
      await expect(page.locator("#ar-master")).toContainText("AI reply drafts are ON");
      await expect(page.locator(".ar-master-meta")).toContainText(users.admin.email);
      await p.pause(3000);
    } },
];
