// AI reply drafts: the states where NO draft may reach the reply box, and the
// colours (TASK-004-012; spec 12.2 AID-E2E-013, 014 and AID-E2E-CONTRAST-001).
//
// A refused draft (the reply guard said no) and a failed one (JetHatch down)
// are the two cases where the page must say why, keep the reply box EMPTY and
// still let a person answer by hand: a draft problem must never block a
// reply. The contrast audit reads COMPUTED colours (contrast.mjs), as the
// Mailboxes contrast specs do, on the draft badges, the draft bar in each
// state and the AI Responder page.
//
// Time moves only by back-dating rows through d1(). Shared D1 + stubs: every
// test ends with reseedAiDrafts() + resetJh() + resetStub() (plan risk R9).

import { expect, test, type Page } from "@playwright/test";
import { cards, draftsFor, jhKnob, reseedAiDrafts, resetJh } from "./aidraft.mjs";
import { bar, box, cell, newReply, openList, openRow, rowOf, SEEDED, senderReady, sendBtn, sends, TEXT_OK, toast } from "./aidraftld.mjs";
import { contrastAudit } from "./contrast.mjs";
import { d1, tick } from "./d1.mjs";
import { signIn } from "./session.mjs";
import { resetStub } from "./stub.mjs";

const JH = process.env.E2E_JH_STUB_URL || "http://127.0.0.1:8798";
const cardPosts = async () => (await (await fetch(JH + "/_cards")).json()).attempts as number;
/** [r, g, b] of a computed colour. */
const rgb = (page: Page, sel: string, prop: string) => page.locator(sel).first().evaluate(
  (el, p) => (getComputedStyle(el).getPropertyValue(p).match(/[\d.]+/g) || []).slice(0, 3).map(Number), prop);

test.describe("AI reply drafts: refused, failed and contrast", () => {
  test.beforeEach(async ({ context }) => {
    reseedAiDrafts(["--on"]);
    await signIn(context, "admin");
  });
  test.afterEach(async () => {
    reseedAiDrafts();
    await resetJh();
    await resetStub();
  });

  test("AID-E2E-013 refused row: red bar AI draft refused by the reply guard, the stored reason, the refused text in the reference block, an empty reply box", async ({ page }) => {
    const stored = d1(`SELECT guard_instruction AS why, draft_text AS text FROM sdr_ai_drafts WHERE deadline_id = ${SEEDED.refused}`)[0];
    expect(stored.why).toContain("Do not promise an invite");
    await openList(page);
    await expect(cell(page, SEEDED.refused)).toHaveText("Refused by guard");
    await openRow(page, SEEDED.refused);

    const refused = page.locator("#ad-slot .ad-bar.ad-bar-bad");
    await expect(refused.locator(".ad-bar-top b")).toHaveText("AI draft refused by the reply guard");
    // red: the bar's own text and border are red-led colours
    for (const prop of ["color", "border-top-color"]) {
      const [r, g, b] = await rgb(page, "#ad-slot .ad-bar-bad", prop);
      expect(r, prop).toBeGreaterThan(g + 60);
      expect(r, prop).toBeGreaterThan(b + 60);
    }
    // The reason is the stored instruction. The page drops only the fixed
    // lead-in "Do NOT send this draft. ", which the bar's title already says.
    const why = (await refused.locator(".ad-why").innerText()).replace(/^Why:\s*/, "");
    expect(["", "Do NOT send this draft. "].map((lead) => lead + why)).toContain(stored.why);
    expect(await refused.locator(".ad-refused-text").evaluate((el) => el.textContent)).toBe(stored.text);
    await expect(refused.locator(".ad-refused-cap")).toHaveText(/not placed in the reply box/i);
    await expect(box(page)).toHaveValue("");
    await expect(refused.getByRole("button", { name: "Redraft" })).toBeVisible();
    await expect(sendBtn(page)).toBeInViewport({ ratio: 1 });
    expect(await sends()).toHaveLength(0);
  });

  test("AID-E2E-014 JetHatch answers 503 for three ticks: Draft failed, the bar says why and that nothing was sent, a manual send still succeeds", async ({ page, context, playwright }) => {
    test.setTimeout(180_000);
    await jhKnob({ fail_cards: "503" });
    const r = await newReply(playwright);
    expect(r.res.body).toMatchObject({ ok: true, warm: true });
    for (let n = 1; n <= 3; n++) {
      // the retry ladder waits 1, 5, 15 minutes: make the row due again instead
      d1(`UPDATE sdr_ai_drafts SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minutes')
          WHERE deadline_id = ${r.id} AND status = 'queued'`);
      await tick({ request: context.request });
      expect(draftsFor(r.id)[0].create_attempts, `tick ${n}`).toBe(n);
      expect(await cardPosts(), `tick ${n}`).toBe(n);
    }
    expect(draftsFor(r.id)[0]).toMatchObject({ status: "failed", error: "jethatch_unavailable", card_id: null });
    expect(await cards()).toHaveLength(0);

    await openList(page, `?q=${encodeURIComponent(r.lead)}`);
    await expect(cell(page, r.id)).toHaveText("Draft failed");
    await openRow(page, r.id);
    const failed = page.locator("#ad-slot .ad-bar.ad-bar-bad");
    await expect(failed.locator(".ad-bar-top b")).toHaveText("AI draft failed");
    await expect(failed).toContainText("JetHatch could not be reached");
    await expect(failed).toContainText("Nothing was sent to the lead");
    await expect(box(page)).toHaveValue("");
    expect(await sends()).toHaveLength(0);

    await box(page).fill(TEXT_OK);
    await senderReady(page);
    await sendBtn(page).click();
    await expect(toast(page)).toContainText("Reply sent");
    await expect(rowOf(page, r.id).locator(".pill-ready")).toHaveText("Replied / Waiting");
    const out = await sends();
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe(TEXT_OK);
    expect(draftsFor(r.id)[0].used_at).toBeNull(); // a failed draft was not what was sent
  });

  for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
    test(`AID-E2E-CONTRAST-001 draft badges, draft bars and the AI Responder page at ${size.width}x${size.height}: text AA from computed colours`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize(size);
      const audit = async (what: string, roots: string, min: number) => {
        await page.evaluate(() => document.fonts.ready);
        const { counts, failures } = await contrastAudit(page, roots);
        bad.push(...failures.map((f: string) => `${what}: ${f}`)); // every screen is read before the verdict
        expect(counts.text, what).toBeGreaterThanOrEqual(min);
      };
      const bad: string[] = [];

      // every badge of the AI Draft column: ready, drafting, queued, refused, failed, sent, sent edited, none
      await openList(page);
      for (const [id, text] of [[SEEDED.ready, "✦ Draft ready"], [SEEDED.drafting, "Drafting…"], [SEEDED.queued, "Queued"],
        [SEEDED.refused, "Refused by guard"], [SEEDED.failed, "Draft failed"], [900007, "Draft sent"], [900008, "Draft sent · edited"],
        [SEEDED.none, "—"]] as const) await expect(cell(page, id)).toHaveText(text);
      await audit("badges", "td.ld-draftcell", 8);

      // the bar above the composer, in each state
      for (const [id, title] of [[SEEDED.ready, "✦ AI draft"], [SEEDED.drafting, "AI draft · Drafting…"], [SEEDED.queued, "AI draft · Queued"],
        [SEEDED.refused, "AI draft refused by the reply guard"], [SEEDED.failed, "AI draft failed"]] as const) {
        await openRow(page, id);
        await expect(bar(page).locator(".ad-bar-top b")).toHaveText(title);
        await audit(`bar of ${id}`, "#ad-slot, .ld-compose-mode-note", 2);
        await page.locator("#ld-side-close").click(); // the table gets its full width back
        await expect(page.locator("#ld-side")).toBeHidden();
      }

      // AI Responder: master switch, settings, knowledge base list, then the editor beside it
      await page.goto("/ai-responder");
      await expect(page.locator("#ar-h")).toHaveText("AI Responder");
      await expect(page.locator("tr[data-ar-entry]").first()).toBeVisible();
      await audit("AI Responder", "#ar-root", 30);
      await page.locator("tr[data-ar-entry]", { hasText: "Starter plan pricing" }).click();
      await expect(page.locator("#ar-editor")).toBeVisible();
      await audit("AI Responder editor", "#ar-root", 30);
      expect(bad).toEqual([]);
    });
  }
});
