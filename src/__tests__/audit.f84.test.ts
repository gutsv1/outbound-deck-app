// F84 (fix round 5b-3): a `failed` audit row was permanent and
// invisible -- no count, no retry. GET /api/audit now carries `failed`
// ({open, last_retry}) and POST /api/admin/audit/retry-failed re-arms every
// failed row to pending (attempts 0, no owner), recorded in sdr_settings_log.
// The retry itself POSTs nothing: the next tick re-checks each row under the
// claim lease, and the activities read (CR-2) settles a task that already
// exists as `exists` -- never a second task.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIntentAudit } from "../audit";
import { utcDay } from "../acnotes";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { envelope, postedActivities, rawActivity, rawDeal, stubPipedrive } from "./helpers/acstub";

const SLOW = 60_000;
const DEAL = 801622;
let h: AuthHarness;
let admin: string;
let member: string;
let printed: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  printed = [];
  for (const level of ["log", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
}, SLOW);
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
}, SLOW);

/** The browser's request: session cookie AND its own Origin (CR-7). */
const retry = (cookie: string, origin = ORIGIN) =>
  h.fetch(new Request(`${ORIGIN}/api/admin/audit/retry-failed`, {
    method: "POST",
    headers: { Cookie: `sdr_session=${cookie}`, Origin: origin },
  }));
const list = async () => (await (await h.api("GET", "/api/audit", { cookie: admin })).json()) as Record<string, any>;
const iso = (t0: Date, min: number) => new Date(t0.getTime() + min * 60_000).toISOString();
const row = (deal = DEAL) =>
  h.env.DB.prepare(
    "SELECT action, attempts, last_error, claimed_by, check_after, existing_activity_id, created_activity_id " +
      "FROM sdr_intent_audit WHERE deal_id = ?",
  ).bind(deal).first<Record<string, unknown>>();

/** A PHONE_REQUEST row that gave up: three attempts, the last one a POST
 *  that timed out (F120 -- it may well have landed), and the token of the
 *  tick that failed it. The live cursor is caught up so a tick only verifies. */
async function seedFailed(t0: Date, mode: "active" | "shadow", deal = DEAL): Promise<void> {
  await h.env.DB.prepare("UPDATE sdr_settings SET value = ? WHERE key = 'intent_audit.mode'").bind(mode).run();
  await h.env.DB.prepare(
    "INSERT OR IGNORE INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES ('ac_notes', ?, 0, 'caught_up', ?)",
  ).bind(utcDay(t0), utcDay(t0)).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, check_after, " +
      "verbatim, action, attempts, last_error, claimed_by) " +
      "VALUES (?, 'PHONE_REQUEST', ?, 583001, 'westi', ?, ?, ?, 'call me 555 123 4567', 'failed', 3, " +
      "'pipedrive_timeout: POST /activities', 'old-tick-token')",
  ).bind(deal, deal - 840000, iso(t0, -60), iso(t0, -59), iso(t0, -20)).run();
}

/** One real tick at `t` with the token set (the auth harness has none). */
async function tick(t: Date) {
  await h.seedQuota(3_000_000, 4_130_000, t.toISOString());
  return runIntentAudit({ ...h.env, PIPEDRIVE_API_TOKEN: PIPEDRIVE_TOKEN }, t);
}

describe("F84: failed rows are visible", () => {
  it("F84-1 GET /api/audit counts EVERY failed row (not 24 h) in failed.open; last_retry null before any retry", async () => {
    const t0 = new Date();
    await seedFailed(t0, "shadow");
    await seedFailed(new Date(t0.getTime() - 3 * 86_400_000), "shadow", DEAL + 1); // 3 days old
    const body = await list();
    expect(body.failed).toMatchObject({ open: 2, last_retry: null });
    expect(body.counts_24h.failed).toBe(1); // the 24 h count is unchanged
  }, SLOW);
});

describe("F84: Retry failed is admin-only and same-origin", () => {
  it("F84-2 member => 403 admin_required; another origin => 403 cross_origin (CR-7); the row stays failed", async () => {
    await seedFailed(new Date(), "active");
    const m = await retry(member);
    expect(m.status).toBe(403);
    expect(await m.json()).toEqual({ ok: false, error: "admin_required" });
    const x = await retry(admin, "https://evil.outbound-deck.example");
    expect(x.status).toBe(403);
    expect(await x.json()).toEqual({ ok: false, error: "cross_origin" });
    expect(await row()).toMatchObject({ action: "failed", attempts: 3 });
  }, SLOW);
});

describe("F84: Retry failed re-arms and records who/when", () => {
  it("F84-3 failed -> pending, due now, attempts 0, no owner; logged + sdr_settings_log; a second click re-arms nothing", async () => {
    await seedFailed(new Date(), "shadow");
    const before = Date.now();
    const res = await retry(admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rows_rearmed: 1, rows_stale: 0 });
    const r = (await row())!;
    expect(r).toMatchObject({ action: "pending", attempts: 0, last_error: null, claimed_by: null });
    expect(Date.parse(String(r.check_after))).toBeGreaterThanOrEqual(before - 1000);
    const body = await list();
    expect(body.failed.open).toBe(0);
    expect(body.failed.last_retry).toMatchObject({ rows: 1, by: "pedro@westpeak.example" });
    expect(Date.parse(body.failed.last_retry.at)).toBeGreaterThanOrEqual(before - 1000);
    expect(printed.some((l) => l.startsWith('sdr_intent_audit retry_failed {"by":"pedro@westpeak.example","rows":1,"stale":0}'))).toBe(true);
    expect(await (await retry(admin)).json()).toMatchObject({ ok: true, rows_rearmed: 0 });
    const logged = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_settings_log WHERE key = 'intent_audit.retry_failed'").first<{ n: number }>();
    expect(logged!.n).toBe(1);
  }, SLOW);
});

describe("F84: a retried row can never create a duplicate", () => {
  it("F84-4 active: the failed row's task DID land in Pipedrive (F120) -> retry -> next tick reads it: exists, 0 POSTs", async () => {
    const t0 = new Date();
    await seedFailed(t0, "active");
    let posts = 0;
    const calls = stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: () => envelope([rawActivity(9100001, "Call to Book - ASAP", iso(t0, -55))]),
      // Opted in on purpose: a POST would SUCCEED here, so 0 is the code's doing.
      createActivity: () => { posts += 1; return envelope({ id: 9200000 + posts }); },
    });
    expect((await retry(admin)).status).toBe(200);
    const r = await tick(new Date(t0.getTime() + 60_000));
    expect(r.verify).toMatchObject({ checked: 1, exists: 1, created: 0, failed: 0 });
    expect(posts).toBe(0);
    expect(postedActivities(calls)).toEqual([]);
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 9100001, created_activity_id: null });
  }, SLOW);

  it("F84-5 active, no task yet: two overlapping ticks after the retry create exactly one (claim lease, CR-1)", async () => {
    const t0 = new Date();
    await seedFailed(t0, "active");
    let posts = 0;
    let made: unknown[] = [];
    const calls = stubPipedrive({
      deal: (id) => rawDeal(id, 12),
      activities: () => envelope(made),
      createActivity: () => {
        posts += 1;
        made = [rawActivity(9300000 + posts, "Call to Book - ASAP", new Date().toISOString())];
        return envelope({ id: 9300000 + posts });
      },
    });
    expect(await (await retry(admin)).json()).toEqual({ ok: true, rows_rearmed: 1, rows_stale: 0, stale: [] });
    const t1 = new Date(t0.getTime() + 60_000);
    await Promise.all([tick(t1), tick(t1)]);
    await tick(new Date(t0.getTime() + 11 * 60_000));
    expect(posts).toBe(1);
    expect(postedActivities(calls)).toHaveLength(1);
    expect(await row()).toMatchObject({ action: "created", created_activity_id: 9300001 });
  }, SLOW);

  it("F84-6 shadow: the retried row re-verifies as would_create and POSTs nothing", async () => {
    const t0 = new Date();
    await seedFailed(t0, "shadow");
    const calls = stubPipedrive({ deal: (id) => rawDeal(id, 12) }); // no createActivity: a POST throws
    await retry(admin);
    const r = await tick(new Date(t0.getTime() + 60_000));
    expect(r.verify).toMatchObject({ checked: 1, would_create: 1 });
    expect(postedActivities(calls)).toEqual([]);
    expect(await row()).toMatchObject({ action: "would_create" });
  }, SLOW);
});

// F133 (fix round 5b-3 follow-up): a retried row whose inbound is older than
// AUDIT_ACTIVE_BACKFILL_HOURS settles skipped_stale -- no task. GET and the
// retry response say how many, with their deal links, so the admin creates
// those by hand instead of trusting "N re-armed".
describe("F133: Retry failed names the rows past the 24 h window", () => {
  it("F133-1 GET counts stale failed rows; the retry reports rows_stale + deal links", async () => {
    const t0 = new Date();
    await seedFailed(t0, "active");
    await seedFailed(new Date(t0.getTime() - 3 * 86_400_000), "active", DEAL + 1); // weekend outage
    const body = await list();
    expect(body.failed).toMatchObject({ open: 2, stale: 1 });
    expect(body.failed.stale_deals).toEqual([{ deal_id: DEAL + 1, pipedrive_url: `https://example-co.pipedrive.com/deal/${DEAL + 1}` }]);
    const res = await retry(admin);
    expect(await res.json()).toEqual({
      ok: true, rows_rearmed: 2, rows_stale: 1,
      stale: [{ deal_id: DEAL + 1, pipedrive_url: `https://example-co.pipedrive.com/deal/${DEAL + 1}` }],
    });
    expect((await list()).failed).toMatchObject({ open: 0, stale: 0, stale_deals: [] });
    expect(await (await retry(admin)).json()).toEqual({ ok: true, rows_rearmed: 0, rows_stale: 0, stale: [] });
  }, SLOW);
});
