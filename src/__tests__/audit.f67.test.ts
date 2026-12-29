// F67: a red budget reading older than QUOTA_STALE_MINUTES is
// re-probed before the intent-audit gate trusts it. Before the fix a red row
// written by the 03:00 reconcile skipped every */10 tick for ~20 h, because
// only an UNKNOWN reading was ever probed and a skipped tick makes no call
// whose headers could refresh it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIntentAudit } from "../audit";
import { QUOTA_STALE_MINUTES } from "../reconcile";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";
import { envelope, notesCalls, notesPage, stubPipedrive } from "./helpers/acstub";

let h: Harness;
let printed: string[];

const MIN = 60_000;
const ago = (now: Date, minutes: number) => new Date(now.getTime() - minutes * MIN).toISOString();
const meCalls = (calls: { path: string }[]) => calls.filter((c) => c.path.endsWith("/users/me"));
const lastLog = (tag: string) => JSON.parse(printed.filter((l) => l.startsWith(`${tag} {`)).at(-1)!.slice(tag.length + 1));
const quotaRow = () =>
  h.env.DB.prepare("SELECT daily_remaining, checked_at, last_error FROM sdr_pipedrive_quota").first<Record<string, unknown>>();
/** The production reading: 403,870 / 4,130,000 = 9.8 %, red. */
const seedRed = (checkedAt: string) => h.seedQuota(403_870, 4_130_000, checkedAt);

beforeEach(async () => {
  h = await createHarness(true, true);
  printed = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  for (const line of printed) expect(line).not.toContain(PIPEDRIVE_TOKEN);
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

describe("F67: the audit gate re-probes a stale budget reading", () => {
  it("F67-a: a red cache older than QUOTA_STALE_MINUTES is probed exactly once and, on healthy headers, the tick indexes", async () => {
    const now = new Date();
    await seedRed(ago(now, QUOTA_STALE_MINUTES + 1));
    const calls = stubPipedrive({ notes: () => notesPage(1_000_000, 3, false) });
    const r = await runIntentAudit(h.env, now);
    expect(calls[0].path).toBe("/api/v1/users/me");
    expect(meCalls(calls)).toHaveLength(1);
    expect(r).toMatchObject({ skipped: null, quota_level: "ok", error: null });
    expect(notesCalls(calls)).toHaveLength(1);
    expect(r.index).toMatchObject({ notes: 3, last_error: null });
    expect(await quotaRow()).toMatchObject({ daily_remaining: 3_611_000, last_error: null });
  });

  it("F67-b: a fresh red cache (< QUOTA_STALE_MINUTES) still skips with zero upstream calls", async () => {
    const now = new Date();
    await seedRed(ago(now, QUOTA_STALE_MINUTES - 1));
    const calls = stubPipedrive({ notes: () => notesPage(1_000_000, 3, false) });
    const r = await runIntentAudit(h.env, now);
    expect(calls).toHaveLength(0);
    expect(r).toMatchObject({ skipped: "quota_red", quota_level: "red", index: null });
    expect(lastLog("sdr_intent_audit")).toEqual({ skipped: "quota_red" });
  });

  it("F67-c: a failed probe keeps skipping, logs probe_error, records last_error and holds the window", async () => {
    const t0 = new Date();
    await seedRed(ago(t0, QUOTA_STALE_MINUTES + 5));
    const calls = stubPipedrive({ me: () => new Response("nope", { status: 401 }) });
    const r = await runIntentAudit(h.env, t0);
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/users/me"]);
    expect(r).toMatchObject({ skipped: "quota_red", quota_level: "red", index: null });
    expect(lastLog("sdr_intent_audit")).toMatchObject({ skipped: "quota_red", probe_error: expect.stringMatching(/^pipedrive_401/) });
    // The last known numbers stay; only checked_at and last_error move.
    expect(await quotaRow()).toMatchObject({ daily_remaining: 403_870, checked_at: t0.toISOString(), last_error: expect.stringMatching(/^pipedrive_401/) });

    // The next tick is inside the window: no probe storm on a broken token.
    const t1 = new Date(t0.getTime() + 10 * MIN);
    expect(await runIntentAudit(h.env, t1)).toMatchObject({ skipped: "quota_red" });
    expect(calls).toHaveLength(1);

    // Past the window it probes again -- once.
    const t2 = new Date(t0.getTime() + (QUOTA_STALE_MINUTES + 1) * MIN);
    expect(await runIntentAudit(h.env, t2)).toMatchObject({ skipped: "quota_red" });
    expect(meCalls(calls)).toHaveLength(2);
    expect(notesCalls(calls)).toHaveLength(0);
  });
});
