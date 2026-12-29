// AI reply drafts on the Lead Dashboard, end to end (TASK-004-012; spec 12.2
// AID-E2E-007..012, 015..017 and 019).
//
// A real browser on the real Worker. The three outside parties are played by
// the test itself: Instantly's listener (postReply), the minute cron (tick)
// and the JetHatch agent (agentCallback), so no step waits on a stub timer.
// What these scenarios protect is the feature's one promise: a draft is only
// ever TEXT IN THE REPLY BOX. Nothing reaches the lead before a person clicks
// Send (AID-E2E-010 counts the sends before and after the click), and text a
// person typed is never replaced without a confirmation (AID-E2E-016).
//
// The page learns about a new draft from its own 20 s poll, so "within 30 s"
// below is the real timer, not a reload. Shared D1 + stubs: every test starts
// from a fresh seed with the switch ON and ends with reseedAiDrafts() +
// resetJh() + resetStub() (plan risk R9). Retries stay 0.

import { expect, test, type Page } from "@playwright/test";
import { cards, draftsFor, reseedAiDrafts, resetJh } from "./aidraft.mjs";
import {
  answerCard, answerSeeded, bar, box, cardsFor, cell, KB_USED, newReply, openList, openRow, rowOf, SEEDED, senderReady, sendBtn, sends,
  TEXT_EDITED, TEXT_OK, toast,
} from "./aidraftld.mjs";
import { d1, tick } from "./d1.mjs";
import { signIn } from "./session.mjs";
import { resetStub } from "./stub.mjs";

const POLL = { timeout: 30_000 }; // one 20 s poll of the page, plus the read
const draftCells = (page: Page) => page.locator("tr.ld-row td.ld-draftcell");
const apiTotal = async (page: Page, query: string) =>
  (await (await page.context().request.get("/api/leaddashboard?" + query)).json()).total as number;

test.describe("AI reply drafts on the Lead Dashboard", () => {
  test.beforeEach(async ({ context }) => {
    reseedAiDrafts(["--on"]);
    await signIn(context, "admin");
  });
  test.afterEach(async () => {
    reseedAiDrafts();
    await resetJh();
    await resetStub();
  });

  test("AID-E2E-007 a qualifying reply and one cron tick: the cell reads Drafting… and the stub got exactly one card titled with the lead email", async ({ page, context, playwright }) => {
    const r = await newReply(playwright);
    expect(r.res.status).toBe(200);
    expect(r.res.body).toMatchObject({ ok: true, warm: true });
    expect(await cards()).toHaveLength(0); // the ingest only queues: the card is the cron's
    await tick({ request: context.request });

    await openList(page, `?q=${encodeURIComponent(r.lead)}`);
    await expect(cell(page, r.id)).toHaveText("Drafting…");
    const all = await cards();
    expect(all).toHaveLength(1);
    expect(all[0].request.title).toContain(r.lead);
    expect(draftsFor(r.id).map((d) => d.status)).toEqual(["drafting"]);
  });

  test("AID-E2E-008 the agent's callback while the page is open: the cell becomes ✦ Draft ready within 30 s with no navigation", async ({ page, playwright }) => {
    await openList(page);
    await expect(cell(page, SEEDED.drafting)).toHaveText("Drafting…");
    const url = page.url();
    let navigations = 0;
    page.on("framenavigated", (f) => { if (f === page.mainFrame()) navigations++; });
    await page.evaluate(() => { (window as unknown as { __aidSamePage: boolean }).__aidSamePage = true; });

    const cb = await answerSeeded(playwright, SEEDED.drafting);
    expect(cb.status).toBe(200);
    await expect(cell(page, SEEDED.drafting)).toHaveText("✦ Draft ready", POLL);
    expect(navigations).toBe(0);
    expect(page.url()).toBe(url);
    // the same document: a reload would have dropped the mark
    expect(await page.evaluate(() => (window as unknown as { __aidSamePage?: boolean }).__aidSamePage)).toBe(true);
  });

  for (const size of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }]) {
    test(`AID-E2E-009 open the ready row at ${size.width}x${size.height}: the box holds the posted draft, bar AI draft, knowledge base chips, Redraft, Send inside the viewport`, async ({ page, playwright }) => {
      const cb = await answerSeeded(playwright, SEEDED.drafting, { kb_used: KB_USED.map((k) => k.id) });
      expect(cb.status).toBe(200);
      await page.setViewportSize(size);
      await openList(page);
      await expect(cell(page, SEEDED.drafting)).toHaveText("✦ Draft ready");
      await openRow(page, SEEDED.drafting);
      await expect(box(page)).toHaveValue(TEXT_OK);
      await expect(bar(page).locator(".ad-bar-top b")).toHaveText("✦ AI draft");
      await expect(bar(page).locator(".ad-chip")).toHaveText(KB_USED.map((k) => new RegExp(k.title + "$")));
      await expect(bar(page).getByRole("button", { name: "Redraft" })).toBeVisible();
      await expect(sendBtn(page)).toBeInViewport({ ratio: 1 });
      expect(await sends()).toHaveLength(0); // opening a draft sends nothing
    });
  }

  test("AID-E2E-010 edit one sentence and Send: toast, Replied / Waiting, Draft sent · edited, exactly ONE send with the edited text and none before the click", async ({ page, playwright }) => {
    expect((await answerSeeded(playwright, SEEDED.drafting)).status).toBe(200);
    await openList(page);
    await openRow(page, SEEDED.drafting);
    await expect(box(page)).toHaveValue(TEXT_OK);
    await box(page).fill(TEXT_EDITED);
    expect(await sends()).toHaveLength(0); // draft made, placed and edited: still nothing sent

    await senderReady(page);
    await sendBtn(page).click();
    await expect(toast(page)).toContainText("Reply sent");
    await expect(rowOf(page, SEEDED.drafting).locator(".pill-ready")).toHaveText("Replied / Waiting");
    await expect(cell(page, SEEDED.drafting)).toHaveText("Draft sent · edited");
    const out = await sends();
    expect(out).toHaveLength(1);
    expect(out[0].text).toBe(TEXT_EDITED);
    const d = draftsFor(SEEDED.drafting).pop();
    expect(d.used_at).toBeTruthy();
    expect(d.used_edited).toBe(1);
    // and the server agrees after a reload
    await page.reload();
    await expect(cell(page, SEEDED.drafting)).toHaveText("Draft sent · edited");
  });

  test("AID-E2E-011 filter Draft ready: only ready unused rows, draft=ready in the URL, row count = API total, a workspace filter narrows further", async ({ page, context, playwright }) => {
    // a second ready draft, in the other workspace, so the workspace filter has something to cut
    const r = await newReply(playwright, { workspace: "pelicaniq" });
    await tick({ request: context.request });
    expect((await answerCard(playwright, r.lead)).status).toBe(200);

    await openList(page);
    await page.locator("#ld-draft").selectOption("ready");
    await expect(page).toHaveURL(/[?&]draft=ready(&|$)/);
    await expect(cell(page, r.id)).toHaveText("✦ Draft ready");
    const all = await draftCells(page).allTextContents();
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.every((t) => t === "✦ Draft ready")).toBe(true);
    expect(all.length).toBe(await apiTotal(page, "draft=ready"));
    await expect(cell(page, SEEDED.ready)).toBeVisible();
    for (const id of [900007, 900008]) await expect(cell(page, id)).toHaveCount(0); // ready but already used

    await page.locator("#ld-ws").selectOption("pelicaniq");
    await expect(page).toHaveURL(/draft=ready/);
    await expect(page).toHaveURL(/workspace=pelicaniq/);
    await expect(cell(page, SEEDED.ready)).toHaveCount(0); // the westpeak one is gone
    await expect(cell(page, r.id)).toHaveText("✦ Draft ready");
    const narrowed = await draftCells(page).count();
    expect(narrowed).toBeLessThan(all.length);
    expect(narrowed).toBe(await apiTotal(page, "draft=ready&workspace=pelicaniq"));
  });

  test("AID-E2E-012 filter Failed or refused, then No draft: the cell text of every visible row", async ({ page }) => {
    await openList(page);
    await page.locator("#ld-draft").selectOption("problem");
    await expect(page).toHaveURL(/draft=problem/);
    await expect(cell(page, SEEDED.refused)).toHaveText("Refused by guard");
    await expect(cell(page, SEEDED.failed)).toHaveText("Draft failed");
    await expect(cell(page, SEEDED.timedOut)).toHaveText("Draft failed");
    const problem = await draftCells(page).allTextContents();
    expect(problem.length).toBe(await apiTotal(page, "draft=problem"));
    expect(problem.filter((t) => t !== "Refused by guard" && t !== "Draft failed")).toEqual([]);

    await page.locator("#ld-draft").selectOption("none");
    await expect(page).toHaveURL(/draft=none/);
    await expect(cell(page, SEEDED.none)).toHaveText("—");
    await expect(cell(page, SEEDED.refused)).toHaveCount(0);
    const none = await draftCells(page).allTextContents();
    expect(none.length).toBe(await apiTotal(page, "draft=none"));
    expect(none.length).toBeGreaterThan(0);
    expect(none.filter((t) => t !== "—")).toEqual([]);
  });

  test("AID-E2E-015 Redraft on a ready row: Queued then Drafting…, a second card with a2 in the title, an immediate second click shows the cooldown message", async ({ page, context, playwright }) => {
    test.setTimeout(180_000);
    const r = await newReply(playwright);
    await tick({ request: context.request });
    expect((await answerCard(playwright, r.lead)).status).toBe(200);
    // the first attempt is 10 minutes old: its own Redraft cooldown (120 s) is over
    d1(`UPDATE sdr_ai_drafts SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-10 minutes') WHERE deadline_id = ${r.id}`);

    await openList(page, `?q=${encodeURIComponent(r.lead)}`);
    await expect(cell(page, r.id)).toHaveText("✦ Draft ready");
    await openRow(page, r.id);
    await expect(box(page)).toHaveValue(TEXT_OK);
    await bar(page).getByRole("button", { name: "Redraft" }).click();
    await expect(cell(page, r.id)).toHaveText("Queued");
    await expect(bar(page)).toContainText("AI draft · Queued");
    expect(await cardsFor(r.lead)).toHaveLength(1); // the click only queues

    await tick({ request: context.request });
    await expect(cell(page, r.id)).toHaveText("Drafting…", POLL);
    const mine = await cardsFor(r.lead);
    expect(await cards()).toHaveLength(2);
    expect(mine).toHaveLength(2);
    expect(mine[1].request.title).toContain(`LR-${r.id} a2`);
    expect(draftsFor(r.id).map((d) => [d.attempt, d.trigger_kind, d.status])).toEqual([[1, "auto", "ready"], [2, "redraft", "drafting"]]);

    // The bar has no button while a draft is being written, so the first
    // moment a person CAN click again is when the second draft is back.
    const second = TEXT_OK.replace("Happy to answer", "Glad to take");
    expect((await answerCard(playwright, r.lead, { body_text: second })).status).toBe(200);
    await expect(cell(page, r.id)).toHaveText("✦ Draft ready", POLL);
    await expect(box(page)).toHaveValue(second, POLL); // the unedited first draft gives way to the new one
    await bar(page).getByRole("button", { name: "Redraft" }).click();
    await expect(toast(page)).toHaveText(/^Please wait \d+ seconds? before asking for another draft\.$/);
    await expect(cell(page, r.id)).toHaveText("✦ Draft ready");
    expect(draftsFor(r.id)).toHaveLength(2);
    expect(await cards()).toHaveLength(2);
  });

  test("AID-E2E-016 text typed in the box of a drafting row survives the callback: a Use draft prompt, and it replaces only after confirmation", async ({ page, playwright }) => {
    const typed = "My own half-written answer.";
    await openList(page);
    await openRow(page, SEEDED.drafting);
    await expect(bar(page)).toContainText("AI draft · Drafting…");
    await box(page).fill(typed);

    expect((await answerSeeded(playwright, SEEDED.drafting)).status).toBe(200);
    const use = bar(page).getByRole("button", { name: "Use draft" });
    await expect(use).toBeVisible(POLL);
    await expect(bar(page).locator(".ad-bar-top b")).toHaveText("✦ A draft is ready");
    await expect(box(page)).toHaveValue(typed);

    const asked: string[] = [];
    page.once("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
    await use.click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toContain("Replace what is in the reply box");
    await expect(box(page)).toHaveValue(typed); // Cancel keeps the person's text

    page.once("dialog", (d) => { asked.push(d.message()); void d.accept(); });
    await use.click();
    await expect(box(page)).toHaveValue(TEXT_OK);
    expect(asked).toHaveLength(2);
    await expect(bar(page).locator(".ad-bar-top b")).toHaveText("✦ AI draft");
    expect(await sends()).toHaveLength(0);
  });

  // A plain "not interested" is stored as `skipped:auto_or_no_or_bulk`, which
  // the list never shows. An opt-out is an outcome: it is stored closed as Do
  // Not Contact and stays listed. Neither may get a draft, and every listed
  // negative row (the opt-out, and the seeded Not Interested) reads —.
  test("AID-E2E-017 a not interested reply and a remove me reply: no draft row, no card, no draft badge on the page; the listed negative row reads —", async ({ page, context, playwright }) => {
    const no = await newReply(playwright, { text: "Not interested, thanks." });
    const out = await newReply(playwright, { text: "Please remove me from your list. Unsubscribe." });
    for (const r of [no, out]) expect(r.res.body).toMatchObject({ ok: true, warm: false });
    await tick({ request: context.request });

    const stored = (lead: string) => d1(`SELECT state, preview, response_type FROM sdr_reply_deadlines WHERE lead_email = '${lead}'`);
    expect(stored(no.lead)).toMatchObject([{ state: "skipped", preview: "skipped:auto_or_no_or_bulk" }]);
    expect(stored(out.lead)).toMatchObject([{ state: "closed", response_type: "dnc" }]);
    for (const r of [no, out]) {
      expect(d1(`SELECT COUNT(*) AS n FROM sdr_ai_drafts WHERE lead_email = '${r.lead}'`)[0].n).toBe(0);
      await openList(page, `?q=${encodeURIComponent(r.lead)}`);
      if (r === no) await expect(page.locator(".empty-sm")).toContainText("No replies match these filters.");
      else await expect(cell(page, r.id)).toHaveText("—");
      await expect(page.locator(".ad-pill")).toHaveCount(0);
    }
    expect(await cards()).toHaveLength(0);

    await openList(page);
    await expect(rowOf(page, 900010).locator(".pill-negative")).toHaveText("Closed - Not Interested");
    await expect(cell(page, 900010)).toHaveText("—");
    await expect(cell(page, 900010).locator(".ad-none")).toHaveAttribute("title", /^Never drafted/);
    await openRow(page, 900010);
    await expect(bar(page)).toHaveCount(0); // and no "Draft with AI" offer either
  });

  test("AID-E2E-019 feature off and no drafts: the existing filters, opening a conversation and a manual send still work", async ({ page, context, playwright }) => {
    reseedAiDrafts(["--empty"]); // first-run state: switch OFF, no knowledge base, no draft row
    const a = await newReply(playwright);
    const b = await newReply(playwright, { workspace: "pelicaniq", text: "Yes, I would like to hear more about this." });
    await tick({ request: context.request });
    expect(await cards()).toHaveLength(0);
    expect(d1("SELECT COUNT(*) AS n FROM sdr_ai_drafts")[0].n).toBe(0);

    await openList(page);
    await expect(page.locator("#ld-root .ld3-title h2")).toHaveText("Lead Responses");
    await expect(page.locator("table.ld-table thead")).toContainText("Response Type");
    for (const r of [a, b]) await expect(cell(page, r.id)).toHaveText("—");
    expect((await draftCells(page).allTextContents()).filter((t) => t !== "—")).toEqual([]);

    // existing filters: workspace, state, search
    await page.locator("#ld-ws").selectOption("pelicaniq");
    await expect(page).toHaveURL(/workspace=pelicaniq/);
    await expect(cell(page, b.id)).toBeVisible();
    await expect(cell(page, a.id)).toHaveCount(0);
    await page.locator("#ld-ws").selectOption("");
    await page.locator("#ld-state").selectOption("negative");
    await expect(page).toHaveURL(/state=negative/);
    await expect(cell(page, a.id)).toHaveCount(0);
    await page.locator("#ld-state").selectOption("");
    await page.locator("#ld-q").fill(a.lead);
    await page.locator("#ld-apply").click();
    await expect(page).toHaveURL(/[?&]q=/);
    await expect(page.locator("tr.ld-row")).toHaveCount(1);

    // a conversation opens with an empty reply box and no draft bar
    await openRow(page, a.id);
    await expect(page.locator("#ld-compose-to")).toHaveValue(a.lead);
    await expect(box(page)).toHaveValue("");
    await expect(page.locator("#ad-slot")).toBeHidden();
    await expect(bar(page)).toHaveCount(0);

    // a manual send, exactly as before the feature
    await box(page).fill(TEXT_OK);
    await sendBtn(page).click();
    await expect(toast(page)).toContainText("Reply sent");
    await expect(rowOf(page, a.id).locator(".pill-ready")).toHaveText("Replied / Waiting");
    await expect(cell(page, a.id)).toHaveText("—");
    const out = await sends();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ws: "westpeak", text: TEXT_OK });
    expect(d1("SELECT COUNT(*) AS n FROM sdr_ai_drafts")[0].n).toBe(0);
    expect(await cards()).toHaveLength(0);
  });
});
