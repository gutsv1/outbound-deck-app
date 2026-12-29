// 2026-10-16 (Rue): once a human has an open activity on the deal, Adam used
// to stop replying. The lane's own handoff task (< 15 min old) never blocked.
// 2026-10-21 (Abe via Pedro): an Adam-owned deal is AI-owned -- an open human
// task no longer blocks, it is taken over (activity-guard closes it after).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString().replace("T", " ").slice(0, 19);

describe("reply-guard: human task open", () => {
  let h: Harness;
  let acts: Record<string, unknown>[] = [];
  let dealOwner = 1000107; // Adam Stone
  beforeEach(async () => {
    h = await createHarness(true, true);
    acts = [];
    dealOwner = 1000107;
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
      if (/\/deals\/\d+\/activities$/.test(url.pathname)) {
        return new Response(JSON.stringify({ success: true, data: acts, additional_data: { pagination: { more_items_in_collection: false } } }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const deal = /\/deals\/(\d+)$/.exec(url.pathname);
      const data = deal ? { id: Number(deal[1]), user_id: { id: dealOwner }, pipeline_id: 37, status: "open" } : null;
      return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  const post = () => h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-guard", {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deal_id: 801714, inbound: "Gracias, me interesa", outbound: "Hi, thanks for getting back to me." }),
  }));

  it("HT-U-001 (2026-10-21, Abe): on an Adam-owned deal an hour-old open task for Rue is taken over, not blocking", async () => {
    acts = [{ id: 3443981, subject: "Cat 8 - Need Help Responding", type: "task", user_id: 10000198, done: false, add_time: ago(60) }];
    const r = await (await post()).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, action: "send" });
    expect(r.human_task_taken_over).toMatchObject({ id: 3443981, subject: "Cat 8 - Need Help Responding", user_id: 10000198 });
    expect(r.human_task).toMatchObject({ id: 3443981, user_id: 10000198 });
    expect(r.instruction).toBeNull();
  });
  it("HT-U-002: a just-created handoff, a done human task, Adam's own task and Rue's follow-up cadence task do not block", async () => {
    acts = [
      { id: 1, subject: "Call to Book", type: "call", user_id: 10000121, done: false, add_time: ago(2) },
      { id: 2, subject: "Cat 1", type: "task", user_id: 10000198, done: true, add_time: ago(600) },
      { id: 3, subject: "Follow up #1", type: "task", user_id: 1000107, done: false, add_time: ago(600) },
      { id: 4, subject: "Follow Up Email #1", type: "task", user_id: 10000198, done: false, add_time: ago(600) },
    ];
    const r = await (await post()).json() as Record<string, unknown>;
    expect(r.action).not.toBe("human_task_open");
    expect(r.allow).toBe(true);
    expect(r.human_task_taken_over).toBeUndefined();
  });
  it("HT-U-003 (2026-10-21, Abe): on a deal owned by someone else the not_owner block still wins", async () => {
    dealOwner = 10000198;
    acts = [{ id: 3443981, subject: "Cat 8 - Need Help Responding", type: "task", user_id: 10000121, done: false, add_time: ago(60) }];
    const r = await (await post()).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: false, owner_check: "not_owner", action: "not_owner" });
    expect(r.human_task_taken_over).toBeUndefined();
  });
  it("HT-U-004 (2026-10-21, Abe): stale and cadence exclusions are unchanged -- cadence tasks are never taken over", async () => {
    acts = [
      { id: 6, subject: "Follow Up Email #2", type: "task", user_id: 10000198, done: false, add_time: ago(600) },
      { id: 7, subject: "Lead replied, check", type: "task", user_id: 10000198, done: false, add_time: ago(600) },
      { id: 8, subject: "Close if not heard back", type: "task", user_id: 10000198, done: false, add_time: ago(600) },
    ];
    const r = await (await post()).json() as Record<string, unknown>;
    expect(r).toMatchObject({ allow: true, action: "send" });
    expect(r.human_task_taken_over).toBeUndefined();
  });
});
