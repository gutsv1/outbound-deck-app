// MH-E2E-014 (spec 14): a lane replies from the WRONG mailbox through the
// dev server in shadow mode. The send must reach (stub) Instantly exactly as
// the lane asked -- same mailbox, same body, nothing added -- and the
// decision shows on the Would-have-acted tab after a reload. The lead wrote
// to landon.rhodes (the stub's /emails/{id} answer); the lane sends from
// grace.miller. No sign-off, so only the right-mailbox guard has a say.

import { expect, test } from "@playwright/test";
import { reseed } from "./d1.mjs";
import { signIn } from "./session.mjs";
import { calls, knob, posted, resetStub } from "./stub.mjs";

const RIGHT = "landon.rhodes@westpeakorder.example";
const WRONG = "grace.miller@westpeakorder.example";

test.describe("Mailboxes send-reply guards (shadow)", () => {
  test.beforeEach(async () => { await resetStub(); });
  test.afterEach(async () => { reseed(); await resetStub(); });

  test("MH-E2E-014 wrong-mailbox send-reply in shadow: Instantly gets it unchanged; Would have acted shows the row", async ({ page, context, playwright }) => {
    await signIn(context, "admin");
    const counts = async () => (await (await context.request.get("/api/mailboxes/actions")).json()).counts;
    const before = await counts();
    await page.goto("/mailboxes?tab=actions");
    // grace.miller already has a seeded BENCH row; the guard row is what is new
    const guardRow = page.locator("tr.ma-row", { has: page.locator(".ma-type-guard"), hasText: WRONG });
    await expect(page.locator("tr.ma-row").first()).toBeVisible();
    await expect(guardRow).toHaveCount(0);

    const replyTo = `e2e-mh-014-${Date.now()}`;
    await knob({ email_id: replyTo, eaccount: RIGHT });
    const send = {
      agent: "e2e-lane", workspace: "westpeak", reply_to_uuid: replyTo, eaccount: WRONG,
      subject: "Re: your demo question", inbound: "Sounds interesting, what does it cost?",
      body_text: "Thanks for the reply. Pricing depends on the plan; happy to walk you through it.",
    };
    // A lane has no session: the bearer-gated ingest route, no cookies.
    const lane = await playwright.request.newContext({ baseURL: process.env.E2E_BASE_URL || "http://127.0.0.1:8787" });
    const res = await lane.post("/api/ingest/send-reply", { headers: { authorization: "Bearer e2e-ingest-token" }, data: send });
    const out = await res.json();
    await lane.dispose();
    expect(res.status()).toBe(200);
    expect(out).toMatchObject({ allow: true, sent: true, instantly_email_id: "stub-reply-1" });
    expect(out).not.toHaveProperty("expected_eaccount"); // shadow adds nothing to the answer

    const p = await posted();
    expect(p.replies).toHaveLength(1);
    expect(p.replies[0].ws).toBe("westpeak");
    expect(JSON.parse(p.replies[0].body)).toEqual({
      reply_to_uuid: replyTo, eaccount: WRONG, subject: send.subject, body: { text: send.body_text },
    });
    expect(p.refused).toEqual([]);
    expect((await calls()).filter((c: { method: string }) => c.method !== "GET").map((c: { path: string }) => c.path))
      .toEqual(["/api/v2/emails/reply"]);

    const after = await counts();
    expect(after.right_mailbox).toBe(before.right_mailbox + 1);
    await page.reload();
    const row = guardRow;
    await expect(row).toHaveCount(1);
    await expect(row.locator(".ma-type")).toHaveText("WRONG MAILBOX");
    await expect(row).toContainText(RIGHT);
    await expect(row).toContainText("westi"); // the westpeak workspace's lane
    await expect(row.locator(".ma-what")).toHaveText("Sent anyway (shadow)");
    await expect(page.locator("[data-count='right_mailbox'] b")).toHaveText(String(after.right_mailbox));
  });
});
