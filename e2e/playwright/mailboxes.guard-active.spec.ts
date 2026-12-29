// GUARD-E2E-007 @guard-active: the Worker started with MH_GUARD_MODE=active.
// Runs ONLY in that mode (playwright.config.ts picks this file by mode):
//   MH_GUARD_MODE=active npm run test:e2e:ui
// The lead wrote to landon.rhodes (stub /emails/{id}); the lane first
// replies from grace.miller and is refused with the instruction, nothing
// reaches Instantly; it resends from expected_eaccount with the same body
// (signed Landon, so the persona guard passes) and it is sent once. The
// Would-have-acted tab labels the refused decision Blocked (G6).

import { expect, test } from "@playwright/test";
import { reseed } from "./d1.mjs";
import { laneSend } from "./lane.mjs";
import { signIn } from "./session.mjs";
import { calls, knob, posted, resetStub } from "./stub.mjs";

const RIGHT = "landon.rhodes@westpeakorder.example";
const WRONG = "grace.miller@westpeakorder.example";

test.describe("Mailboxes send-reply guards (active) @guard-active", () => {
  test.beforeEach(async () => { await resetStub(); });
  test.afterEach(async () => { reseed(); await resetStub(); });

  test("GUARD-E2E-007 active: wrong mailbox refused with the instruction; the resend sends once; the row reads Blocked", async ({ page, context, playwright }) => {
    await signIn(context, "admin");
    const actions = async () => (await context.request.get("/api/mailboxes/actions")).json();
    const before = await actions();
    expect(before.modes.guards).toBe("active");

    const replyTo = `e2e-guard-007-${Date.now()}`;
    await knob({ email_id: replyTo, eaccount: RIGHT });
    const body = "Thanks for the reply. Pricing depends on the plan; happy to walk you through it.\n\nBest,\nLandon";
    const send = { agent: "e2e-lane", workspace: "westpeak", reply_to_uuid: replyTo, subject: "Re: your demo question",
      inbound: "Sounds interesting, what does it cost?", body_text: body };

    const first = await laneSend(playwright, { ...send, eaccount: WRONG });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      allow: false, action: "wrong_mailbox", sent: false, expected_eaccount: RIGHT,
      instruction: `Reply from ${RIGHT}: the lead wrote to that mailbox. Resend with eaccount=${RIGHT}.`,
    });
    expect((await posted()).replies).toEqual([]);
    expect((await calls()).filter((c: { method: string }) => c.method !== "GET")).toEqual([]);

    const again = await laneSend(playwright, { ...send, eaccount: first.body.expected_eaccount });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ allow: true, sent: true, instantly_email_id: "stub-reply-1" });
    const p = await posted();
    expect(p.replies).toHaveLength(1);
    expect(JSON.parse(p.replies[0].body)).toEqual({ reply_to_uuid: replyTo, eaccount: RIGHT, subject: send.subject, body: { text: body } });

    const after = await actions();
    expect(after.counts.right_mailbox).toBe(before.counts.right_mailbox + 1);
    // grace.miller signing "Landon" also trips the persona guard (G1: the action is still wrong_mailbox)
    expect(after.counts.persona_name).toBe(before.counts.persona_name + 1);
    await page.goto("/mailboxes?tab=actions");
    const guard = (word: string) => page.locator("tr.ma-row", { has: page.locator(".ma-type-guard", { hasText: word }), hasText: WRONG });
    const row = guard("WRONG MAILBOX");
    await expect(row).toHaveCount(1);
    await expect(guard("PERSONA NAME").locator(".ma-decision")).toHaveText("Blocked");
    await expect(row.locator(".ma-type")).toHaveText("WRONG MAILBOX");
    await expect(row.locator(".ma-decision")).toHaveText("Blocked");
    await expect(row.locator(".ma-what")).toHaveText("Blocked (not sent)");
    await expect(row).toContainText(RIGHT);
    await expect(page.locator(".ma-live[data-mode='active']")).toBeVisible();
    await expect(page.locator(".mh-chip", { hasText: "GUARDS ACTIVE" })).toBeVisible();
  });
});
