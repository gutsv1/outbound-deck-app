// F98 (fix round 7a) -- no Pipedrive fetch can hang past
// PIPEDRIVE_FETCH_TIMEOUT_MS: every request carries AbortSignal.timeout(),
// a hang reads as a retryable `pipedrive_timeout`, and the audit's outage
// path records it on the row (last_error) instead of outliving its lease.
// AbortSignal.timeout is spied to a 30 ms signal so the case runs fast; the
// spy also proves the production value is the one asked for.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivity, getDealLite, listDealActivities, listNotes, probeQuota } from "../pipedrive";
import { runIntentAudit, writeAuditMode } from "../audit";
import { indexNotes } from "../acnotes";
import { INTENT_GRACE_MINUTES, PIPEDRIVE_FETCH_TIMEOUT_MS } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { envelope, rawDeal } from "./helpers/acstub";

let h: Harness;
let asked: number[];
let signals: (AbortSignal | undefined)[];

beforeEach(async () => {
  h = await createHarness(true, true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  asked = [];
  signals = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => { asked.push(ms); return real(30); });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

/** Pipedrive answers `answer(path)`, or hangs until the request's signal
 *  fires (then rejects exactly as fetch does) when that returns null. */
function stub(answer: (path: string) => Response | null): void {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
    signals.push(init?.signal ?? undefined);
    const res = answer(url.pathname);
    if (res !== null) return Promise.resolve(res);
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
}

describe("F98: every Pipedrive fetch has a deadline", () => {
  it("a hang on any operation is a retryable pipedrive_timeout, never a stuck promise", async () => {
    stub(() => null);
    const results = await Promise.all([
      listDealActivities(h.env, 1),
      getDealLite(h.env, 1),
      listNotes(h.env, { userId: 1, day: "2026-10-03", start: 0, limit: 100 }),
      probeQuota(h.env),
      createActivity(h.env, { subject: "Call to Book", type: "task", due_date: "2026-10-03", user_id: 1, deal_id: 1, note: "x" }),
    ]);
    for (const r of results) {
      expect(r).toEqual({ ok: false, retryable: true, detail: `pipedrive_timeout: no answer in ${PIPEDRIVE_FETCH_TIMEOUT_MS / 1000}s` });
    }
    expect(signals).toHaveLength(5);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(asked).toEqual(Array(5).fill(PIPEDRIVE_FETCH_TIMEOUT_MS));
    expect(PIPEDRIVE_FETCH_TIMEOUT_MS).toBe(20_000);
  });

  it("the audit's outage path: a hung activities read is recorded on the row and retried, no POST", async () => {
    const T0 = Math.floor(Date.now() / 1000) * 1000 - 150 * 60_000;
    const at = (m: number) => new Date(T0 + m * 60_000);
    let posts = 0;
    stub((path) => {
      if (path.endsWith("/activities") && !path.startsWith("/api/v1/deals")) { posts += 1; return envelope({ id: 1 }); }
      if (/\/deals\/\d+\/activities$/.test(path)) return null;
      if (/\/deals\/\d+$/.test(path)) return rawDeal(862201, 59);
      return envelope(null);
    });
    await h.seedQuota(3_000_000, 4_130_000);
    await writeAuditMode(h.env, "active", "pedro@westpeak.example", at(0));
    await indexNotes(h.env, [{
      id: 1, deal_id: 862201, person_id: 583001, add_time: at(0).toISOString().replace(".000Z", "Z"), active_flag: true,
      content: "<p>Initial inbound reply from Instantly campaign</p><p>Campaign: PLQ Outbound NV</p><p>Reply body: call me at 555-0134</p>",
    }], at(1));
    const r = await runIntentAudit(h.env, at(INTENT_GRACE_MINUTES + 1));
    expect(posts).toBe(0);
    expect(r.verify).toMatchObject({ checked: 1, retried: 1, last_error: expect.stringMatching(/^pipedrive_timeout/) });
    const row = await h.env.DB.prepare("SELECT action, attempts, last_error FROM sdr_intent_audit WHERE deal_id = 862201").first();
    expect(row).toMatchObject({ action: "pending", attempts: 1, last_error: expect.stringMatching(/^pipedrive_timeout/) });
  }, 30_000);
});
