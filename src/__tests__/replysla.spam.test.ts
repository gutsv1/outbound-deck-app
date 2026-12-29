// Mailbox Health task 10 (MH-5): spam-report detection on the reply-sla hop.
// Pinned (spec 6 / 10.3, decisions F1, G5, K4):
//   MH-SPAM-U-001 / SCORE-INT-009 / ALERT-SPAM-INT-001  a match writes ONE
//     sdr_mh_spam_reports row (with eaccount), ONE spam_report event, ONE
//     pending alert; response bytes as without the match path
//   MH-SPAM-U-002 / ALERT-SPAM-INT-002  a re-delivery (new email id, inside the
//     dedupe window) writes nothing more; alerts once per lead per mailbox
//   MH-SPAM-U-003 (this half)  no eaccount -> row with NULL eaccount and NULL
//     attribution for the sweep; the hop itself makes NO Instantly call
//   SCORE-INT-010 / ALERT-SPAM-INT-004  instructions / quoted text -> nothing;
//     a failing spam, event or alert write leaves the response byte-identical
// Every case asserts zero Instantly calls (decisions R1: nonGetCalls empty).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { stubInstantly, nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { flushAlerts } from "../mhalerts";
import { MH_HOOK, stubSlack } from "./helpers/slackstub";

const SLOW = 30_000;
let h: Harness;
let ix: IxCall[];
/** Every outbound request that is not Miniflare's own loopback traffic. */
let outbound: string[];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

beforeEach(async () => {
  h = await createHarness();
  ix = stubInstantly({ workspaces: { "k-sc": "salescanyon" } });
  outbound = [];
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw);
    if (!LOOPBACK.has(u.hostname)) {
      const m = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      outbound.push(`${m} ${u.origin}${u.pathname}`);
      if (m !== "GET") throw new Error(`unexpected outbound write: ${m} ${u.origin}`);
    }
    return inner(input as RequestInfo, init);
  });
});

afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  expect(ix).toHaveLength(0);
  expect(outbound).toEqual([]);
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
async function snap(res: Response) {
  return { status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() };
}

const MB = "bettina@growthsalescanyonai.example";
const BASE = {
  workspace: "salescanyon",
  lead_email: "Lead@Example.com",
  email_id: "em-1",
  received_at: "2026-11-01T10:00:00.000Z",
  subject: "Re: quick question",
};
/** Incident phrasing 2 + an ask -> warm. */
const WARM_SPAM = { ...BASE, eaccount: MB, body_text: "Your email went to spam btw. Can you send me the details and a demo link?" };
/** Incident phrasing 1 + a hard no -> skipped. */
const COLD_SPAM = { ...BASE, eaccount: MB, body_text: "No thanks, not interested. Also found this in my junk folder." };

const q = async <T>(sql: string) => ((await h.env.DB.prepare(sql).all<T>()).results ?? []) as T[];
const reports = () => q<Record<string, unknown>>(
  "SELECT workspace, lead_email, email_id, eaccount, domain, attribution, phrase, received_at, resolve_attempts FROM sdr_mh_spam_reports ORDER BY id");
const events = () => q<Record<string, unknown>>(
  "SELECT kind, severity, hp_delta, workspace, lane, domain, email, detail, shadow, sweep_id FROM sdr_mh_events ORDER BY id");
const alerts = () => q<{ dedupe_key: string; kind: string; state: string; payload_json: string }>(
  "SELECT dedupe_key, kind, state, payload_json FROM sdr_mh_alerts ORDER BY id");
const deadlines = () => q<{ state: string }>("SELECT state FROM sdr_reply_deadlines ORDER BY id");

describe("reply-sla spam report: a match (MH-SPAM-U-001, SCORE-INT-009, ALERT-SPAM-INT-001)", () => {
  for (const [label, payload, state, phrase] of [
    ["warm", WARM_SPAM, "open", "your email went to spam"], // II1: match only (was "...spam btw")
    ["skipped", COLD_SPAM, "skipped", "found this in my junk folder"], // II1: match only (was "also ...")
  ] as const) {
    it(`MH-SPAM-U-001 ${label}: one report, one event, one pending alert`, async () => {
      const res = await post(payload);
      expect(res.status).toBe(200);
      expect(await deadlines()).toEqual([{ state }]);
      expect(await reports()).toEqual([{
        workspace: "salescanyon", lead_email: "lead@example.com", email_id: "em-1", eaccount: MB,
        domain: "growthsalescanyonai.example", attribution: "mailbox", phrase,
        received_at: "2026-11-01T10:00:00.000Z", resolve_attempts: 0,
      }]);
      expect(await events()).toEqual([{
        kind: "spam_report", severity: "damage", hp_delta: null, workspace: "salescanyon", lane: "saleout",
        domain: "growthsalescanyonai.example", email: MB, detail: `Lead reports spam folder · ${MB}`,
        shadow: 0, sweep_id: null,
      }]);
      const al = await alerts();
      expect(al.map((a) => [a.kind, a.dedupe_key, a.state])).toEqual([
        ["spam_report", `spam:lead@example.com:${MB}`, "pending"],
      ]);
      expect(JSON.parse(al[0].payload_json)).toEqual({
        lead_email: "lead@example.com", eaccount: MB, email_id: "em-1", workspace: "salescanyon", phrase,
      });
      // R16: no reply body in the report, event or alert.
      expect(JSON.stringify([await reports(), await events(), al])).not.toContain("demo link");
    }, SLOW);
  }

  it("MH-SPAM-U-001 the response is the same bytes as a matching reply's control run", async () => {
    // Control: same payload in a harness where the spam path cannot write.
    const ctl = await createHarness();
    try {
      await ctl.env.DB.exec("DROP TABLE sdr_mh_spam_reports");
      const a = await snap(await post(WARM_SPAM));
      const b = await snap(await postTo(ctl, WARM_SPAM));
      expect(a).toEqual(b);
      expect(a.body).toBe(`{"ok":true,"warm":true,"lane":"saleout","pinged":false,"ping_error":"no_running_session","id":1}`);
    } finally {
      await ctl.dispose();
    }
  }, SLOW);
});

describe("reply-sla spam report: re-delivery (MH-SPAM-U-002, ALERT-SPAM-INT-002)", () => {
  it("MH-SPAM-U-002 a re-delivery with a new email id inside the window writes nothing more", async () => {
    await post(WARM_SPAM);
    const dup = await post({ ...WARM_SPAM, email_id: "em-2", received_at: "2026-11-01T10:03:00.000Z" });
    expect(await dup.text()).toBe(`{"ok":true,"duplicate":true,"id":1,"state":"open"}`);
    expect(await reports()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await alerts()).toHaveLength(1);
  }, SLOW);

  it("MH-SPAM-U-002 the same re-delivery WITHOUT eaccount also never doubles the report", async () => {
    const p = { ...WARM_SPAM, eaccount: undefined };
    await post(p);
    await post({ ...p, email_id: "em-2", received_at: "2026-11-01T10:05:00.000Z" });
    await post({ ...p, email_id: "em-3", workspace: "salescanyon_ws2" });
    expect(await reports()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await alerts()).toHaveLength(1);
  }, SLOW);

  it("ALERT-SPAM-INT-002 a new report from the same lead to the same mailbox, days later, does not re-alert", async () => {
    await post(WARM_SPAM);
    await post({ ...WARM_SPAM, email_id: "em-7", received_at: "2026-11-04T10:00:00.000Z" });
    expect(await reports()).toHaveLength(2); // two distinct reports count for scoring
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([`spam:lead@example.com:${MB}`]);
  }, SLOW);

  it("ALERT-SPAM-INT-002 the same lead reporting a DIFFERENT mailbox alerts again", async () => {
    await post(WARM_SPAM);
    await post({ ...WARM_SPAM, email_id: "em-8", eaccount: "sam@growthsalescanyonai.example", received_at: "2026-11-04T10:00:00.000Z" });
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([
      `spam:lead@example.com:${MB}`, "spam:lead@example.com:sam@growthsalescanyonai.example",
    ]);
  }, SLOW);
});

describe("reply-sla spam report: no mailbox yet (MH-SPAM-U-003 hop half, ALERT-SPAM-INT-003 hop half)", () => {
  it("MH-SPAM-U-003 no eaccount -> NULL eaccount + NULL attribution (pending for the sweep), alert keyed by email id", async () => {
    await post({ ...WARM_SPAM, eaccount: undefined });
    expect(await reports()).toEqual([expect.objectContaining({
      email_id: "em-1", eaccount: null, domain: null, attribution: null, resolve_attempts: 0,
    })]);
    expect(await events()).toEqual([expect.objectContaining({
      kind: "spam_report", email: null, domain: null, detail: "Lead reports spam folder · mailbox not yet known",
    })]);
    expect((await alerts()).map((a) => [a.dedupe_key, a.state])).toEqual([["spam:lead@example.com:em-1", "pending"]]);
  }, SLOW);

  it("MH-SPAM-U-003 a malformed eaccount is treated as absent (G5), not stored cut", async () => {
    await post({ ...WARM_SPAM, eaccount: `${"b".repeat(250)}@growthsalescanyonai.example` });
    expect(await reports()).toEqual([expect.objectContaining({ eaccount: null, attribution: null })]);
  }, SLOW);

  it("no email_id and no eaccount -> a per-deadline id, unattributed at once (nothing to resolve)", async () => {
    await post({ ...WARM_SPAM, eaccount: undefined, email_id: undefined });
    expect(await reports()).toEqual([expect.objectContaining({
      email_id: "deadline:1", eaccount: null, attribution: "unattributed",
    })]);
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual(["spam:lead@example.com:deadline:1"]);
    expect(JSON.parse((await alerts())[0].payload_json).email_id).toBeNull();
  }, SLOW);
});

describe("reply-sla spam report: no match writes nothing (SCORE-INT-010, ALERT-SPAM-INT-004)", () => {
  const none: [string, string][] = [
    ["plain warm reply", "Sounds good, can you send me the details and a demo link?"],
    ["instruction: check your spam", "Can you send it again? If you don't see it, check your spam folder."],
    ["lead's own mail went to spam", "My last reply went to your spam folder I think, can we talk Tuesday?"],
    ["negation", "Your email did not go to spam, it is fine. Can you send the details?"],
    ["quoted: our bump line", "Not interested.\n\nOn Mon, Oct 6, 2025 at 9:00 AM Bettina <bettina@growthsalescanyonai.example> wrote:\n> In case this landed in your spam folder, bumping it up."],
    ["quoted: '>' lines", "Sure, Tuesday works.\n\n> Hi Sam, found this in my junk folder - circling back in case my last email went to spam."],
    ["spammy without a folder", "Stop spamming me."],
  ];
  for (const [label, body_text] of none) {
    it(`SCORE-INT-010 ${label}`, async () => {
      const res = await post({ ...BASE, eaccount: MB, body_text });
      expect(res.status).toBe(200);
      expect(await deadlines()).toHaveLength(1);
      expect(await reports()).toEqual([]);
      expect(await events()).toEqual([]);
      expect(await alerts()).toEqual([]);
    }, SLOW);
  }

  it("SCORE-INT-010 F1: a report ABOVE our quoted text still counts (.full, not .core)", async () => {
    await post({ ...BASE, eaccount: MB, body_text: "Thanks, your email went to spam.\n\nOn Tue, Oct 7, 2025 at 10:00 AM Bettina <bettina@growthsalescanyonai.example> wrote:\n> Quick question about your outbound." });
    expect(await reports()).toHaveLength(1);
  }, SLOW);
});

describe("reply-sla spam report: failures are swallowed (GUARD-INT-017, ALERT-SPAM-INT-004)", () => {
  for (const [label, payload] of [["warm", WARM_SPAM], ["skipped", COLD_SPAM]] as const) {
    for (const table of ["sdr_mh_spam_reports", "sdr_mh_events", "sdr_mh_alerts"]) {
      it(`GUARD-INT-017 ${label}: ${table} write fails -> same status, headers and body bytes`, async () => {
        const healthy = await snap(await post(payload));
        const broken = await createHarness();
        try {
          await broken.env.DB.exec(`DROP TABLE ${table}`);
          const got = await snap(await postTo(broken, payload));
          expect(got).toEqual(healthy);
          const n = async (t: string) => t === table ? -1
            : ((await broken.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())?.n ?? 0);
          expect(await n("sdr_reply_deadlines")).toBe(1);
          // A failed report row stops the event and alert; a failed event
          // still queues the alert; a failed alert keeps report + event.
          const want = table === "sdr_mh_spam_reports" ? [-1, 0, 0]
            : table === "sdr_mh_events" ? [1, -1, 1] : [1, 1, -1];
          expect([await n("sdr_mh_spam_reports"), await n("sdr_mh_events"), await n("sdr_mh_alerts")]).toEqual(want);
          // The deduped re-delivery still answers normally on the broken box.
          const again = await postTo(broken, { ...payload, email_id: "em-2" });
          expect(await again.text()).toMatch(/^\{"ok":true,"duplicate":true,"id":1,/);
        } finally {
          await broken.dispose();
        }
      }, SLOW);
    }
  }
});

describe("reply-sla spam report: a line break ends the phrase (QA fix batch 1, ALERT-E2E-SMOKE-001)", () => {
  it("MH-SPAM-U-001 the QA repro stores and posts only the reported line", async () => {
    const body_text = "Hi <!channel> & <b>team</b>,\nfound this in my junk folder\nQA-BODY-MARKER-7731 do not leak";
    expect((await post({ ...BASE, eaccount: MB, body_text })).status).toBe(200);
    const phrase = "found this in my junk folder";
    expect((await reports()).map((r) => r.phrase)).toEqual([phrase]);
    const al = await alerts();
    expect(al.map((a) => JSON.parse(a.payload_json).phrase)).toEqual([phrase]);
    const posts = stubSlack();
    const env = { ...h.env, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK };
    const later = new Date(Math.max(Date.now(), Date.parse(BASE.received_at)) + 60 * 60_000);
    expect((await flushAlerts(env, later)).outcome).toBe("sent");
    expect(posts).toHaveLength(1);
    const line = posts[0].text.split("\n").find((l) => l.includes("*SPAM*"));
    expect(line).toBe(`\u2022 *SPAM* ${MB} \u2014 lead: \u201c${phrase}\u201d`);
    const all = JSON.stringify([await reports(), await events(), await alerts(), posts]).toLowerCase();
    expect(all).not.toContain("qa-body-marker");
    expect(all).not.toContain("do not leak");
  }, SLOW);
});

describe("reply-sla spam report: the phrase is the match only (II1, code review B1)", () => {
  for (const [id, body_text] of [
    ["MH-SPAM-U-002", "Your email went to spam call me at 555 123 4567 and my home address is 12 Elm St Springfield"],
    ["MH-SPAM-U-003", "Hi Sam my cell is 555-1234 your email went to spam"],
  ] as const) {
    it(`${id} a same-line phone number / address is never stored or posted`, async () => {
      expect((await post({ ...BASE, eaccount: MB, body_text })).status).toBe(200);
      const phrase = "your email went to spam";
      expect((await reports()).map((r) => r.phrase)).toEqual([phrase]);
      expect((await alerts()).map((a) => JSON.parse(a.payload_json).phrase)).toEqual([phrase]);
      const posts = stubSlack();
      const env = { ...h.env, SLACK_WEBHOOK_MAILBOX_HEALTH: MH_HOOK };
      const later = new Date(Math.max(Date.now(), Date.parse(BASE.received_at)) + 60 * 60_000);
      expect((await flushAlerts(env, later)).outcome).toBe("sent");
      expect(posts).toHaveLength(1);
      const line = posts[0].text.split("\n").find((l) => l.includes("*SPAM*"));
      expect(line).toBe(`• *SPAM* ${MB} — lead: “${phrase}”`);
      const all = JSON.stringify([await reports(), await events(), await alerts(), posts]).toLowerCase();
      for (const leak of ["555", "elm st", "springfield", "my cell", "hi sam", "call me"]) expect(all, leak).not.toContain(leak);
    }, SLOW);
  }
});
