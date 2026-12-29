// Mailbox Health task 10 (MH-5, GAP-2): the OPTIONAL eaccount on
// POST /api/ingest/reply-sla. Pinned:
//   GUARD-INT-015  stored lower-cased on warm AND skipped rows; absent -> NULL
//   GUARD-INT-016  odd values (over-long, malformed, non-string, blank) -> NULL,
//                  never truncated (G5), never an error
//   GUARD-INT-017  the response (status, headers, body bytes) is the same with
//                  and without eaccount
// GUARD-INT-018 (the existing replysla.test.ts unchanged and green) is the
// old suite itself. No Instantly call on this path (nonGet + total = 0).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { stubInstantly, nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { EACCOUNT_MAX, normaliseEaccount } from "../replysla";

let h: Harness;
let ix: IxCall[];

beforeEach(async () => {
  h = await createHarness();
  ix = stubInstantly({ workspaces: { "k-westpeak": "westpeak" } });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

const postTo = (hx: Harness, body: unknown) =>
  hx.fetch(
    new Request("https://outbound-deck.test/api/ingest/reply-sla", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    }),
  );
const post = (body: unknown) => postTo(h, body);

const RECEIVED = "2026-11-01T10:00:00.000Z";
const WARM = {
  workspace: "westpeak",
  lead_email: "lead@example.com",
  email_id: "em-1",
  received_at: RECEIVED,
  subject: "Re: quick question",
  body_text: "Sounds good, can you send me the details and a demo link?",
};
const COLD = { ...WARM, body_text: "No thanks, we are not interested at this time." };

const deadlines = async () =>
  (await h.env.DB.prepare("SELECT state, eaccount FROM sdr_reply_deadlines ORDER BY id")
    .all<{ state: string; eaccount: string | null }>()).results ?? [];

/** Everything a caller can observe of a Response. */
async function snap(res: Response) {
  return { status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() };
}

describe("reply-sla eaccount (GUARD-INT-015)", () => {
  it("GUARD-INT-015 a valid eaccount is stored lower-cased on a warm (open) row", async () => {
    const res = await post({ ...WARM, eaccount: "  Bettina@GrowthSalesCanyonAI.example " });
    expect(res.status).toBe(200);
    expect(await deadlines()).toEqual([{ state: "open", eaccount: "bettina@growthsalescanyonai.example" }]);
    expect(ix).toHaveLength(0);
  });

  it("GUARD-INT-015 a valid eaccount is stored on a not-warm (skipped) row", async () => {
    await post({ ...COLD, eaccount: "Mark@BrytServices.example" });
    expect(await deadlines()).toEqual([{ state: "skipped", eaccount: "mark@brytservices.example" }]);
  });

  it("GUARD-INT-015 absent eaccount stores NULL on both row kinds", async () => {
    await post(WARM);
    await post({ ...COLD, lead_email: "other@example.com", email_id: "em-2" });
    expect(await deadlines()).toEqual([
      { state: "open", eaccount: null },
      { state: "skipped", eaccount: null },
    ]);
    expect(nonGetCalls(ix)).toEqual([]);
    expect(ix).toHaveLength(0);
  });
});

describe("reply-sla odd eaccount values (GUARD-INT-016, G5)", () => {
  const atLimit = `${"a".repeat(EACCOUNT_MAX - "@x.io".length)}@x.io`;
  const odd: [string, unknown][] = [
    ["over-long (201 chars)", `${"a".repeat(EACCOUNT_MAX - "@x.io".length + 1)}@x.io`],
    ["no @", "bettina.growthsalescanyonai.example"],
    ["two @", "a@b@c.com"],
    ["no dot in domain", "bettina@localhost"],
    ["spaces inside", "bry elle@x.com"],
    ["display-name form", "Bettina <bettina@x.com>"],
    ["blank", "   "],
    ["number", 42],
    ["object", { email: "a@b.com" }],
    ["array", ["a@b.com"]],
    ["null", null],
    ["boolean", true],
  ];
  for (const [label, value] of odd) {
    it(`GUARD-INT-016 ${label} -> NULL, same 200, never truncated`, async () => {
      const res = await post({ ...WARM, eaccount: value });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      expect(await deadlines()).toEqual([{ state: "open", eaccount: null }]);
    });
  }

  it("GUARD-INT-016 exactly 200 chars is kept whole", async () => {
    expect(atLimit).toHaveLength(EACCOUNT_MAX);
    await post({ ...WARM, eaccount: atLimit });
    expect(await deadlines()).toEqual([{ state: "open", eaccount: atLimit }]);
  });

  it("GUARD-INT-016 normaliseEaccount is pure and total", () => {
    expect(normaliseEaccount("A@B.CO")).toBe("a@b.co");
    expect(normaliseEaccount(undefined)).toBeNull();
    expect(normaliseEaccount(`${"a".repeat(300)}@x.io`)).toBeNull();
  });
});

describe("reply-sla response unchanged (GUARD-INT-017)", () => {
  const SLOW = 30_000;
  const pairs: [string, Record<string, unknown>, string][] = [
    ["warm", WARM, `{"ok":true,"warm":true,"lane":"westi","pinged":false,"ping_error":"no_running_session","id":1}`],
    ["skipped", COLD, `{"ok":true,"warm":false,"reason":"auto_or_no_or_bulk","id":1}`],
  ];
  for (const [label, base, bytes] of pairs) {
    it(`GUARD-INT-017 ${label}: with / without / malformed eaccount answer the same bytes`, async () => {
      const without = await snap(await post(base));
      const others: Harness[] = [await createHarness(), await createHarness()];
      try {
        const withIt = await snap(await postTo(others[0], { ...base, eaccount: "bettina@growthsalescanyonai.example" }));
        const bad = await snap(await postTo(others[1], { ...base, eaccount: "x".repeat(500) }));
        expect(without.status).toBe(200);
        expect(without.body).toBe(bytes);
        expect(withIt).toEqual(without);
        expect(bad).toEqual(without);
      } finally {
        for (const o of others) await o.dispose();
      }
      expect(ix).toHaveLength(0);
    }, SLOW);
  }

  it("GUARD-INT-017 a duplicate answers the same bytes with or without eaccount", async () => {
    await post({ ...WARM, eaccount: "bettina@growthsalescanyonai.example" });
    const a = await snap(await post({ ...WARM, email_id: "em-9" }));
    const b = await snap(await post({ ...WARM, email_id: "em-10", eaccount: "other@x.com" }));
    expect(a.body).toBe(`{"ok":true,"duplicate":true,"id":1,"state":"open"}`);
    expect(b).toEqual(a);
    expect(await deadlines()).toHaveLength(1);
  }, SLOW);
});
