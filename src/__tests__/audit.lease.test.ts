// CR-1 (fix round 7a) -- the audit's claim lease and owner token.
// The 1-minute drain lease let the next */10 tick re-claim a row whose tick
// was still inside POST /activities: two tasks (repro `CR-lease`, TASK-006).
// Now the audit leases for AUDIT_CLAIM_LEASE_MINUTES and stamps the claim
// with a per-tick token (claimed_by, migration 0018): a tick that lost its
// claim neither POSTs, settles nor retries.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIntentAudit } from "../audit";
import { utcDay } from "../acnotes";
import { createHarness, type Harness } from "./helpers/harness";
import { envelope, rawDeal, stubPipedrive } from "./helpers/acstub";

const SLOW = 30_000;
const DEAL = 801297;
let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

/** A due PHONE_REQUEST row, its note 40 min before t0; the live cursor is
 *  caught up so the ticks below only verify. */
async function seed(t0: Date, mode: "active" | "shadow"): Promise<void> {
  const iso = (ms: number) => new Date(t0.getTime() + ms).toISOString();
  await h.env.DB.prepare("UPDATE sdr_settings SET value = ? WHERE key = 'intent_audit.mode'").bind(mode).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES ('ac_notes', ?, 0, 'caught_up', ?)",
  ).bind(utcDay(t0), utcDay(t0)).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, check_after, verbatim) " +
      "VALUES (?, 'PHONE_REQUEST', 1, 583001, 'westi', ?, ?, ?, 'call me 555 123 4567')",
  ).bind(DEAL, iso(-40 * 60_000), iso(-39 * 60_000), iso(-10 * 60_000)).run();
}

const row = () =>
  h.env.DB.prepare("SELECT action, attempts, last_error, created_activity_id FROM sdr_intent_audit WHERE deal_id = ?")
    .bind(DEAL).first<Record<string, unknown>>();

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
}

/** A promise the test opens later. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

describe("CR-1: the audit lease outlives a slow tick", () => {
  it("CR-lease: tick A parked inside POST /activities, tick B at +10 min => exactly one POST", async () => {
    const t0 = new Date();
    await seed(t0, "active");
    const g = gate();
    let posts = 0;
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      createActivity: (async () => {
        posts += 1;
        const n = posts;
        if (n === 1) await g.wait;
        return envelope({ id: 7000000 + n });
      }) as never,
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const a = runIntentAudit(h.env, t0);
    await until(() => posts === 1); // A is parked inside its POST
    const tB = new Date(t0.getTime() + 10 * 60_000); // the next */10 tick
    await h.seedQuota(3_000_000, 4_130_000, tB.toISOString());
    const b = await runIntentAudit(h.env, tB);
    g.open();
    const ra = await a;
    expect(posts).toBe(1);
    expect(b.verify?.checked ?? 0).toBe(0);
    expect(ra.verify).toMatchObject({ checked: 1, created: 1 });
    expect(await row()).toMatchObject({ action: "created", created_activity_id: 7000001 });
  }, SLOW);
});

describe("CR-1: a tick that lost its claim writes nothing", () => {
  // A is parked in its activities read until past its lease; B (+16 min)
  // re-claims and parks in its own read. A then wakes up holding a stale
  // claim: it must not settle, retry or POST while B owns the row.
  it.each([
    ["shadow, A would settle would_create", "shadow", () => envelope([])],
    ["shadow, A would burn an attempt (503)", "shadow", () => new Response("upstream", { status: 503 })],
    ["active, A would POST", "active", () => envelope([])],
  ] as const)("%s", async (_name, mode, answerA) => {
    const t0 = new Date();
    await seed(t0, mode);
    const gA = gate();
    const gB = gate();
    let reads = 0;
    let posts = 0;
    stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: (async () => {
        reads += 1;
        if (reads === 1) { await gA.wait; return answerA(); }
        await gB.wait;
        return envelope([]);
      }) as never,
      createActivity: () => { posts += 1; return envelope({ id: 7100000 + posts }); },
    });
    await h.seedQuota(3_000_000, 4_130_000, t0.toISOString());
    const a = runIntentAudit(h.env, t0);
    await until(() => reads === 1);
    const tB = new Date(t0.getTime() + 16 * 60_000);
    await h.seedQuota(3_000_000, 4_130_000, tB.toISOString());
    const b = runIntentAudit(h.env, tB);
    await until(() => reads === 2);
    gA.open();
    await a;
    expect(posts).toBe(0);
    expect(await row()).toMatchObject({ action: "pending", attempts: 0, last_error: null });
    gB.open();
    await b;
    expect(posts).toBe(mode === "active" ? 1 : 0);
    expect(await row()).toMatchObject({ action: mode === "active" ? "created" : "would_create" });
  }, SLOW);
});
