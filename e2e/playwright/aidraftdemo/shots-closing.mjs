// Shots 17-18 of the demo walkthrough: who can see AI Responder, and the close.
// Narration for each id: docs/ai-reply-drafts/demo-script.md.

export const CLOSING_SHOTS = [
  { id: "17-team-member", title: "A Team Member does not see AI Responder",
    async run({ page, expect, p, signIn }) {
      await signIn("member");
      await page.goto("/");
      await expect(page.locator("nav, aside").first()).toBeVisible();
      await expect(page.locator("[data-nav='ai-responder']")).toHaveCount(0);
      await p.pause(3500);
      await page.goto("/ai-responder");
      await expect(page.locator("main")).toContainText("have access to AI Responder");
      await p.pause(3000);
    } },

  { id: "18-close", title: "Close: a person always clicks Send; the switch ships OFF",
    async run({ page, expect, p, signIn }) {
      await signIn("admin");
      await page.goto("/ai-responder");
      await expect(page.locator("#ar-master")).toContainText("AI reply drafts are ON");
      await p.hover(page.getByRole("switch", { name: "AI reply drafts" }));
      await p.pause(6000);
    } },
];
