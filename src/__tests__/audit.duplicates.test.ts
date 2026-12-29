// Fix round 7a -- the duplicate-task paths, each with a test
// that fails when the guard is removed. CR-2: the "task already exists"
// check reads every activities page, and past the page cap it fails safe
// (never creates). CR-10: a POST that landed but whose settle threw is not
// laddered to `failed`; the next check reads `exists` -- one task in total.
// CR-3: a newer inbound re-arms a row whose outcome made no task.
// (CR-1, the lease and owner token, is audit.lease.test.ts.)

// These state-machine tests are written on a 30-minute grace timeline; the
// production value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runIntentAudit, writeAuditMode } from "../audit";
import { indexNotes } from "../acnotes";
import { PIPEDRIVE_ACTIVITY_PAGES_MAX } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import {
  activitiesCalls,
  envelope,
  pagedActivities,
  postedActivities,
  rawActivity,
  rawDeal,
  stubPipedrive,
  type AcCall,
} from "./helpers/acstub";

const SLOW = 30_000;
const DEAL = 862101;
const PERSON = 583941;
const T0 = "2026-10-03T04:00:00Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000);
const iso = (minutes: number) => at(minutes).toISOString().replace(".000Z", "Z");
const INBOUND = (body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: PLQ Outbound NV</p><p>Reply body: ${body}</p>`;
/** A flagged PHONE_REQUEST inbound on DEAL, `minutes` after T0. */
const inbound = (id: number, minutes = 0, body = "Call me at 555-0134 please") => ({
  id, deal_id: DEAL, person_id: PERSON, add_time: iso(minutes), active_flag: true as const, content: INBOUND(body),
});

let h: Harness;
beforeEach(async () => {
  h = await createHarness(true, true);
  await h.seedQuota(3_000_000, 4_130_000);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await h.dispose();
});

const row = () =>
  h.env.DB.prepare("SELECT * FROM sdr_intent_audit WHERE deal_id = ? AND intent = 'PHONE_REQUEST'")
    .bind(DEAL).first<Record<string, unknown>>();
const activate = (minutes = 0) => writeAuditMode(h.env, "active", "pedro@westpeak.example", at(minutes));
const filler = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => rawActivity(9300000 + from + i, "Follow up", "2026-10-03 04:10:00"));
const starts = (calls: AcCall[]) =>
  calls.filter((c) => /\/activities$/.test(c.path) && c.method === "GET").map((c) => c.query.start);

describe("CR-2: the exists check pages", () => {
  it("a matching task on page 2 reads exists: no POST", async () => {
    const match = rawActivity(9399999, "Call to Book", "2026-10-03 04:20:00");
    const calls = stubPipedrive({
      deal: (id) => rawDeal(id, 59),
      activities: pagedActivities([...filler(120), match, ...filler(10, 120)]),
      createActivity: () => envelope({ id: 1 }),
    });
    await activate();
    await indexNotes(h.env, [inbound(1)], at(1));
    const r = await runIntentAudit(h.env, at(31));
    expect(starts(calls)).toEqual(["0", "100"]);
    expect(postedActivities(calls)).toEqual([]);
    expect(r.verify).toMatchObject({ checked: 1, exists: 1, created: 0 });
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 9399999 });
  }, SLOW);

  it.each(["active", "shadow"] as const)("%s: at the page cap with no match it fails safe -- no POST, no would_create", async (mode) => {
    const calls = stubPipedrive({
      deal: (id) => rawDeal(id, 59),
      activities: pagedActivities(filler(PIPEDRIVE_ACTIVITY_PAGES_MAX * 100 + 1)),
      createActivity: () => envelope({ id: 1 }),
    });
    if (mode === "active") await activate();
    await indexNotes(h.env, [inbound(1)], at(1));
    await runIntentAudit(h.env, at(31));
    expect(activitiesCalls(calls)).toHaveLength(PIPEDRIVE_ACTIVITY_PAGES_MAX);
    expect(postedActivities(calls)).toEqual([]);
    expect(await row()).toMatchObject({
      action: "failed", created_activity_id: null, last_error: expect.stringMatching(/^audit_activities_unknown/),
    });
  }, SLOW);

  it("the same match on the cap's last page still reads exists", async () => {
    const rows = filler(PIPEDRIVE_ACTIVITY_PAGES_MAX * 100 + 50);
    rows[PIPEDRIVE_ACTIVITY_PAGES_MAX * 100 - 1] = rawActivity(9399998, "Call to Book", "2026-10-03 04:20:00");
    const calls = stubPipedrive({ deal: (id) => rawDeal(id, 59), activities: pagedActivities(rows), createActivity: () => envelope({ id: 1 }) });
    await activate();
    await indexNotes(h.env, [inbound(1)], at(1));
    await runIntentAudit(h.env, at(31));
    expect(postedActivities(calls)).toEqual([]);
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 9399998 });
  }, SLOW);
});

describe("CR-10: the POST landed, the settle threw", () => {
  /** The DB with SETTLE_SQL throwing for action = 'created' only. */
  function failCreatedSettle(): void {
    const real = h.env.DB;
    h.env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.startsWith("UPDATE sdr_intent_audit SET action = ?1")) return stmt;
            return {
              bind: (...args: unknown[]) =>
                args[0] === "created" ? { run: () => Promise.reject(new Error("D1_ERROR: settle lost")) } : stmt.bind(...args),
            };
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }

  it.each([0, 2])("attempts=%i: the row stays pending (never failed), and 11 min later reads exists -- 1 POST", async (attempts) => {
    let posted: number | null = null;
    const calls = stubPipedrive({
      deal: (id) => rawDeal(id, 59),
      activities: () => envelope(posted === null ? [] : [rawActivity(posted, "Call to Book", "2026-10-03 04:31:00")]),
      createActivity: () => { posted = 7200001; return envelope({ id: posted }); },
    });
    await activate();
    await indexNotes(h.env, [inbound(1)], at(1));
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET attempts = ?").bind(attempts).run();
    failCreatedSettle();
    const r1 = await runIntentAudit(h.env, at(31));
    expect(postedActivities(calls)).toHaveLength(1);
    expect(r1.verify).toMatchObject({ checked: 1, created: 0, failed: 0, retried: 1 });
    expect(await row()).toMatchObject({
      action: "pending", attempts, created_activity_id: null, last_error: expect.stringContaining("settle lost"),
    });

    const r2 = await runIntentAudit(h.env, at(42));
    expect(postedActivities(calls)).toHaveLength(1);
    expect(r2.verify).toMatchObject({ checked: 1, exists: 1, created: 0 });
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 7200001, last_error: null });
  }, SLOW);
});

describe("CR-3: a newer inbound re-arms a row that made no task", () => {
  const H = 60;
  let status = "open";
  let posts = 0;
  const stub = () =>
    stubPipedrive({
      deal: (id) => rawDeal(id, 59, { status }),
      createActivity: () => { posts += 1; return envelope({ id: 7300000 + posts }); },
    });
  beforeEach(() => { status = "open"; posts = 0; });

  it("shadow would_create, then a newer same-intent inbound => pending => created in active, exactly once", async () => {
    stub();
    await indexNotes(h.env, [inbound(1)], at(1));
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "would_create", note_id: 1 });

    await activate(26 * H);
    await indexNotes(h.env, [inbound(2, 26 * H, "Ring me tomorrow on 555-0199")], at(26 * H + 1));
    expect(await row()).toMatchObject({
      action: "pending", note_id: 2, note_add_time: iso(26 * H), attempts: 0, last_error: null, claimed_by: null,
      check_after: at(26 * H + 30).toISOString(), verbatim: expect.stringContaining("555-0199"),
    });
    await runIntentAudit(h.env, at(26 * H + 31));
    await runIntentAudit(h.env, at(26 * H + 51));
    expect(posts).toBe(1);
    expect(await row()).toMatchObject({ action: "created", created_activity_id: 7300001 });
  }, SLOW);

  it("skipped_closed, the deal re-opens, a newer inbound => created", async () => {
    stub();
    await activate();
    status = "lost";
    await indexNotes(h.env, [inbound(1)], at(1));
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "skipped_closed" });
    status = "open";
    await indexNotes(h.env, [inbound(2, 2 * H)], at(2 * H + 1));
    await runIntentAudit(h.env, at(2 * H + 31));
    expect(posts).toBe(1);
    expect(await row()).toMatchObject({ action: "created", note_id: 2 });
  }, SLOW);

  it("an older or equal note changes nothing; created / exists are never re-armed", async () => {
    stub();
    await indexNotes(h.env, [inbound(1)], at(1));
    await runIntentAudit(h.env, at(31));
    const before = await row();
    expect(before).toMatchObject({ action: "would_create" });
    await indexNotes(h.env, [inbound(2, -H), inbound(3, 0)], at(40));
    expect(await row()).toEqual(before);

    await activate(H);
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'pending', check_after = detected_at").run();
    await runIntentAudit(h.env, at(H));
    expect(await row()).toMatchObject({ action: "created" });
    const created = await row();
    await indexNotes(h.env, [inbound(4, 3 * H)], at(3 * H + 1));
    expect(await row()).toEqual(created);
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'exists'").run();
    const exists = await row();
    await indexNotes(h.env, [inbound(5, 4 * H)], at(4 * H + 1));
    expect(await row()).toEqual(exists);
    expect(posts).toBe(1);
  }, SLOW);
});
