// GUARD-E2E-009 @guard-case: the Worker started with MH_GUARD_MODE=Active
// (capital A). G3: only the exact "active" acts, so this must behave as
// shadow. Runs ONLY under a non-shadow, non-"active" mode:
//   MH_GUARD_MODE=Active npm run test:e2e:ui
// The wrong-mailbox send reaches Instantly unchanged, the answer carries no
// refusal fields, the tab row reads Would block / Sent anyway (shadow) and
// the chip reads GUARDS SHADOW.

import { expect, test } from "@playwright/test";
import { reseed } from "./d1.mjs";
import { laneSend } from "./lane.mjs";
import { signIn } from "./session.mjs";
import { knob, posted, resetStub } from "./stub.mjs";

const RIGHT = "landon.rhodes@westpeakorder.example";
const WRONG = "grace.miller@westpeakorder.example";

test.describe("Mailboxes send-reply guards (\"Active\" = shadow) @guard-case", () => {
  test.beforeEach(async () => { await resetStub(); });
  test.afterEach(async () => { reseed(); await resetStub(); });

  test("GUARD-E2E-009 \"Active\" behaves as shadow: sent unchanged, no refusal fields, Would block row, SHADOW chip", async ({ page, context, playwright }) => {
    expect(process.env.E2E_GUARD_MODE).toBe("Active"); // this file is only picked for a non-exact mode
    await signIn(context, "admin");
    const actions = async () => (await context.request.get("/api/mailboxes/actions")).json();
    const before = await actions();
    expect(before.modes.guards).toBe("shadow");

    const replyTo = `e2e-guard-009-${Date.now()}`;
    await knob({ email_id: replyTo, eaccount: RIGHT });
    const send = { agent: "e2e-lane", workspace: "westpeak", reply_to_uuid: replyTo, eaccount: WRONG,
      subject: "Re: your demo question", inbound: "Sounds interesting, what does it cost?",
      body_text: "Thanks for the reply. Pricing depends on the plan; happy to walk you through it." };
    const out = await laneSend(playwright, send);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ allow: true, sent: true, instantly_email_id: "stub-reply-1" });
    expect(out.body).not.toHaveProperty("expected_eaccount");
    expect(out.body.instruction ?? null).toBeNull(); // the normal body's null, no guard instruction
    expect(out.body.action ?? null).not.toBe("wrong_mailbox");
    const p = await posted();
    expect(p.replies).toHaveLength(1);
    expect(JSON.parse(p.replies[0].body)).toEqual({ reply_to_uuid: replyTo, eaccount: WRONG, subject: send.subject, body: { text: send.body_text } });

    const after = await actions();
    expect(after.counts.right_mailbox).toBe(before.counts.right_mailbox + 1);
    await page.goto("/mailboxes?tab=actions");
    const row = page.locator("tr.ma-row", { has: page.locator(".ma-type-guard"), hasText: WRONG });
    await expect(row).toHaveCount(1);
    await expect(row.locator(".ma-type")).toHaveText("WRONG MAILBOX");
    await expect(row.locator(".ma-decision")).toHaveText("Would block");
    await expect(row.locator(".ma-what")).toHaveText("Sent anyway (shadow)");
    await expect(page.locator(".mh-chip", { hasText: "GUARDS SHADOW" })).toBeVisible();
    await expect(page.locator(".ma-live")).toHaveCount(0);
  });
});
