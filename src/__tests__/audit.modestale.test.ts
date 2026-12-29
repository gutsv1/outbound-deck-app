// AUD-AUDIT-U-025: the mode switch and the stale guard
// compose correctly. One journey, through the REAL cron dispatch
// (h.tick(AUDIT_CRON) -> scheduled() -> runIntentAudit(env) with its own
// `new Date()`) and the REAL PUT /api/audit/mode route on the auth harness,
// under a stepped, pinned clock (vi.useFakeTimers toFake Date only, the
// audit.routes.test.ts pattern -- Miniflare's proxies keep real timers).
//
//   C0  D0 10:30Z  shadow   tick  -> O (08:00), A (09:00), B (09:50) settle would_create
//   C1  D1 08:55Z  PUT active     -> reopens A and B only (O is 24 h 55 min old)
//   C2  D1 09:10Z  active   tick  -> A crossed the 24 h line between C1 and C2: skipped_stale
//                                    B is still < 24 h: created (the one POST of the run)
//   C3  D1 09:20Z  PUT shadow     -> nothing reopened, B stays created
//   C4  D1 10:00Z  shadow   tick  -> F (D1 09:00), G (D1 09:15) settle would_create
//   C5  D1 10:05Z  PUT active     -> reopens F and G (pending)
//   C6  D1 10:07Z  PUT shadow     -> mid-flight: F and G are still pending, nothing settled
//   C7  D1 10:10Z  shadow   tick  -> F and G settle would_create AGAIN, never created;
//                                    B still created, A still skipped_stale; POST count still 1
//
// Pipedrive is never reached: helpers/acstub.ts stubs fetch by origin and
// records every call; POST /activities answers only for B and THROWS for
// any other deal (pipedrive.ts turns that into a retryable failure, which
// the row assertions below would expose as `pending`/`failed`, never
// `created`). No row is ever written to sdr_intent_audit directly: every
// row is LIVE-indexed from a /notes page by the tick.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These tests are written on a 30-minute grace timeline; the production
// value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { AUDIT_ACTIVE_BACKFILL_HOURS, AUDIT_CRON, HUMAN_SDR_USER_ID } from "../types";
import { LIVE_CURSOR } from "../acnotes";
import { businessDate, readAuditMode } from "../audit";
import { activitiesCalls, envelope, paging, postedActivities, rawDeal, rawNote, stubPipedrive } from "./helpers/acstub";

const SLOW = 90_000;
const HOUR = 3_600_000;

/** Two consecutive UTC days, fixed so the test is independent of the wall clock. */
const D0 = "2026-10-03";
const D1 = "2026-10-04";

const DEAL_OLD = 801297; // O: would_create, already > 24 h at the switch -- never reopened
const DEAL_STALE = 801310; // A: reopened, crosses 24 h before its next verification
const DEAL_FRESH = 801323; // B: reopened, still < 24 h at verification -- the one create
const DEAL_F = 801336; // F, G: reopened then the mode flips back before any tick
const DEAL_G = 801349;
const CREATED_ID = 9120500;

const INBOUND = (campaign: string, body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
const note = (id: number, deal: number, addTime: string) =>
  rawNote(id, { deal_id: deal, person_id: 583000 + (deal % 500), add_time: addTime, content: INBOUND("PLQ Outbound NV", "Please call me back at 555-0134") });

let h: AuthHarness;
let adminId: number;
let printed: string[];
/** Evidence lines (JSON) for the QA result, written when QA_EVIDENCE_DIR is set. */
let evidence: Record<string, unknown>[];

beforeEach(async () => {
  h = await createAuthHarness();
  adminId = await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null });
  // createAuthHarness builds Env WITHOUT the Pipedrive token: set the fake one.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  printed = [];
  evidence = [];
  for (const level of ["log", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
  // Date only: Miniflare's D1/R2 proxies keep their real timers.
  vi.useFakeTimers({ toFake: ["Date"] });
  // 72 %: `ok`, so the budget gate never throttles the index or the verifier.
  await h.seedQuota(3_000_000, 4_130_000);
});

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  const dir = process.env.QA_EVIDENCE_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "timeline.json"), JSON.stringify(evidence, null, 2));
    writeFileSync(join(dir, "console.log"), printed.join("\n"));
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

describe("AUD-AUDIT-U-025: mode switch x stale guard", () => {
  it("shadow->active reopens only < 24 h would_create rows; a reopened row that crosses 24 h before its tick is skipped_stale, one still < 24 h is created; active->shadow mid-flight settles reopened rows would_create again; a created row stays created", async () => {
    const clock = (iso: string): Date => {
      vi.setSystemTime(new Date(iso));
      return new Date(iso);
    };
    const rows = async () =>
      (await h.env.DB.prepare(
        "SELECT deal_id, action, note_add_time, check_after, checked_at, attempts, created_activity_id, last_error " +
          "FROM sdr_intent_audit ORDER BY deal_id",
      ).all<Record<string, unknown>>()).results;
    const byDeal = async () => Object.fromEntries((await rows()).map((r) => [String(r.deal_id), r]));
    const cursor = () => h.env.DB.prepare("SELECT day, offset, status FROM sdr_ac_note_cursor WHERE name = ?").bind(LIVE_CURSOR).first<Record<string, unknown>>();
    /** The real route, with a cookie minted at the CURRENT pinned clock (sessionFor mints 24 h). */
    const put = async (mode: "shadow" | "active", step: string) => {
      const res = await h.api("PUT", "/api/audit/mode", { cookie: await h.sessionFor(adminId), body: { mode } });
      const body = (await res.json()) as Record<string, any>;
      expect(res.status, `${step}: PUT ${mode} status ${JSON.stringify(body)}`).toBe(200);
      return body;
    };
    /** Every `sdr_intent_audit {...}` summary line, parsed. */
    const summaries = () =>
      printed.filter((l) => l.startsWith("sdr_intent_audit {")).map((l) => JSON.parse(l.slice("sdr_intent_audit ".length)) as Record<string, unknown>);
    const record = async (step: string, extra: Record<string, unknown> = {}) => {
      evidence.push({ step, now: new Date().toISOString(), mode: await readAuditMode(h.env), rows: await rows(), posts: postedActivities(calls).map((p) => p.body), ...extra });
    };

    const calls = stubPipedrive({
      // The live cursor pages ONE UTC day per request: D0 carries O/A/B, D1 carries F/G.
      notes: (_start, day) =>
        envelope(
          day === D0
            ? [note(70001, DEAL_OLD, `${D0} 08:00:00`), note(70002, DEAL_STALE, `${D0} 09:00:00`), note(70003, DEAL_FRESH, `${D0} 09:50:00`)]
            : day === D1
              ? [note(70004, DEAL_F, `${D1} 09:00:00`), note(70005, DEAL_G, `${D1} 09:15:00`)]
              : [],
          paging(false),
        ),
      // No existing task on any deal: every verification falls through to the mode branch.
      activities: () => envelope([]),
      // Every deal is open in Pipedrive: the F78 re-read before acting lets each row through.
      deal: (id) => rawDeal(id, 59),
      // The ONLY deal that may ever be created. Anything else is a forbidden write.
      createActivity: (body) => {
        if (body.deal_id !== DEAL_FRESH) throw new Error(`forbidden POST /activities for deal ${String(body.deal_id)}`);
        return envelope({ id: CREATED_ID });
      },
    });

    // ── C0: shadow, the three D0 inbounds are indexed and settle would_create ──
    const C0 = clock(`${D0}T10:30:00.000Z`);
    expect(await readAuditMode(h.env)).toBe("shadow");
    await h.tick(AUDIT_CRON);
    let r = await byDeal();
    expect(Object.keys(r), "C0 rows").toEqual([String(DEAL_OLD), String(DEAL_STALE), String(DEAL_FRESH)]);
    for (const [deal, addTime] of [[DEAL_OLD, `${D0}T08:00:00Z`], [DEAL_STALE, `${D0}T09:00:00Z`], [DEAL_FRESH, `${D0}T09:50:00Z`]] as const) {
      expect(r[deal], `C0 deal ${deal}`).toMatchObject({ action: "would_create", note_add_time: addTime, checked_at: C0.toISOString(), attempts: 0, created_activity_id: null });
    }
    expect(postedActivities(calls), "C0: shadow never POSTs").toEqual([]);
    expect(await cursor()).toMatchObject({ day: D0, status: "caught_up" });
    expect(summaries().at(-1)).toMatchObject({ checked: 3, would_create: 3, created: 0, skipped_stale: 0, mode: "shadow" });
    await record("C0 shadow tick: O/A/B live-indexed and settled would_create");

    // ── C1: shadow -> active through the real route. O is 24 h 55 min old, A 23 h 55 min, B 23 h 05 min ──
    const C1 = clock(`${D1}T08:55:00.000Z`);
    const windowStartC1 = C1.getTime() - AUDIT_ACTIVE_BACKFILL_HOURS * HOUR;
    expect(Date.parse(`${D0}T08:00:00Z`), "O is outside the reopen window at C1").toBeLessThan(windowStartC1);
    expect(Date.parse(`${D0}T09:00:00Z`), "A is inside the reopen window at C1").toBeGreaterThanOrEqual(windowStartC1);
    const sw1 = await put("active", "C1");
    expect(sw1.backfill, "C1: only A and B reopened").toEqual({ rows_reopened: 2 });
    expect(sw1.mode).toMatchObject({ value: "active", updated_by: "pedro@westpeak.example", updated_at: C1.toISOString() });
    r = await byDeal();
    expect(r[DEAL_OLD], "C1: O untouched (> 24 h)").toMatchObject({ action: "would_create", checked_at: C0.toISOString() });
    expect(r[DEAL_STALE], "C1: A reopened").toMatchObject({ action: "pending", check_after: C1.toISOString(), attempts: 0, last_error: null });
    expect(r[DEAL_FRESH], "C1: B reopened").toMatchObject({ action: "pending", check_after: C1.toISOString(), attempts: 0, last_error: null });
    expect(postedActivities(calls), "C1: the switch itself creates nothing").toEqual([]);
    await record("C1 PUT active: A and B reopened, O left as history", { response: sw1 });

    // ── C2: the next tick, 15 min later. A crossed the 24 h line in between; B did not ──
    const C2 = clock(`${D1}T09:10:00.000Z`);
    const staleLineC2 = C2.getTime() - AUDIT_ACTIVE_BACKFILL_HOURS * HOUR;
    expect(Date.parse(`${D0}T09:00:00Z`), "A is now older than 24 h").toBeLessThan(staleLineC2);
    expect(Date.parse(`${D0}T09:50:00Z`), "B is still younger than 24 h").toBeGreaterThanOrEqual(staleLineC2);
    const activitiesBefore = activitiesCalls(calls).length;
    await h.tick(AUDIT_CRON);
    r = await byDeal();
    expect(r[DEAL_STALE], "C2: A settles skipped_stale, not created").toMatchObject({
      action: "skipped_stale", checked_at: C2.toISOString(), created_activity_id: null, attempts: 0, last_error: null,
    });
    expect(r[DEAL_FRESH], "C2: B settles created").toMatchObject({
      action: "created", checked_at: C2.toISOString(), created_activity_id: CREATED_ID, attempts: 0, last_error: null,
    });
    expect(r[DEAL_OLD], "C2: O still would_create").toMatchObject({ action: "would_create", checked_at: C0.toISOString() });
    const posts = postedActivities(calls);
    expect(posts, "C2: exactly one POST, for B").toHaveLength(1);
    expect(posts[0].body).toMatchObject({ deal_id: DEAL_FRESH, subject: "Call to Book", type: "task", user_id: HUMAN_SDR_USER_ID, due_date: businessDate(C2) });
    expect(businessDate(C2)).toBe(D1);
    // The exists check ran for both reopened rows (a stale row whose task Ken made would read `exists`).
    expect(activitiesCalls(calls).slice(activitiesBefore).sort(), "C2: GET activities for A and B").toEqual([DEAL_STALE, DEAL_FRESH]);
    expect(summaries().at(-1)).toMatchObject({ checked: 2, exists: 0, would_create: 0, created: 1, skipped_stale: 1, failed: 0, retried: 0, mode: "active", last_error: null });
    await record("C2 active tick: A skipped_stale (crossed 24 h after the switch), B created");

    // ── C3: active -> shadow. Nothing reopened; the created row is history now ──
    const C3 = clock(`${D1}T09:20:00.000Z`);
    const sw2 = await put("shadow", "C3");
    expect(sw2.backfill).toEqual({ rows_reopened: 0 });
    expect(sw2.mode).toMatchObject({ value: "shadow", updated_at: C3.toISOString() });
    expect((await byDeal())[DEAL_FRESH], "C3: B stays created across the switch back").toMatchObject({ action: "created", created_activity_id: CREATED_ID });
    await record("C3 PUT shadow: nothing reopened, B stays created", { response: sw2 });

    // ── C4: a shadow tick indexes D1's inbounds (F, G) and settles them would_create ──
    const C4 = clock(`${D1}T10:00:00.000Z`);
    expect(await cursor(), "the live cursor rolled to D1 at C2 (D0 settled 2 h after midnight)").toMatchObject({ day: D1 });
    await h.tick(AUDIT_CRON);
    r = await byDeal();
    expect(Object.keys(r)).toHaveLength(5);
    expect(r[DEAL_F], "C4: F would_create").toMatchObject({ action: "would_create", note_add_time: `${D1}T09:00:00Z`, checked_at: C4.toISOString() });
    expect(r[DEAL_G], "C4: G would_create").toMatchObject({ action: "would_create", note_add_time: `${D1}T09:15:00Z`, checked_at: C4.toISOString() });
    expect(r[DEAL_FRESH]).toMatchObject({ action: "created", created_activity_id: CREATED_ID });
    expect(r[DEAL_STALE]).toMatchObject({ action: "skipped_stale" });
    expect(postedActivities(calls), "C4: still only B").toHaveLength(1);
    expect(summaries().at(-1)).toMatchObject({ checked: 2, would_create: 2, created: 0, mode: "shadow" });
    await record("C4 shadow tick: F and G live-indexed and settled would_create");

    // ── C5: shadow -> active reopens F and G only (O is 26 h old; A/B are not would_create) ──
    const C5 = clock(`${D1}T10:05:00.000Z`);
    const sw3 = await put("active", "C5");
    expect(sw3.backfill, "C5: F and G reopened, nothing else").toEqual({ rows_reopened: 2 });
    r = await byDeal();
    expect(r[DEAL_F], "C5: F pending").toMatchObject({ action: "pending", check_after: C5.toISOString(), attempts: 0 });
    expect(r[DEAL_G], "C5: G pending").toMatchObject({ action: "pending", check_after: C5.toISOString(), attempts: 0 });
    expect(r[DEAL_OLD]).toMatchObject({ action: "would_create" });
    expect(r[DEAL_STALE]).toMatchObject({ action: "skipped_stale" });
    expect(r[DEAL_FRESH]).toMatchObject({ action: "created" });
    await record("C5 PUT active: F and G reopened", { response: sw3 });

    // ── C6: active -> shadow BEFORE any tick: F and G are reopened-but-unverified ──
    const C6 = clock(`${D1}T10:07:00.000Z`);
    const sw4 = await put("shadow", "C6");
    expect(sw4.backfill).toEqual({ rows_reopened: 0 });
    expect(sw4.mode).toMatchObject({ value: "shadow", updated_at: C6.toISOString() });
    r = await byDeal();
    expect(r[DEAL_F], "C6: F still pending (the switch back leaves reopened rows alone)").toMatchObject({ action: "pending", check_after: C5.toISOString() });
    expect(r[DEAL_G], "C6: G still pending").toMatchObject({ action: "pending", check_after: C5.toISOString() });
    expect(postedActivities(calls), "C6: no POST from either switch").toHaveLength(1);
    await record("C6 PUT shadow mid-flight: F and G still pending, unverified", { response: sw4 });

    // ── C7: the tick after the mid-flight switch: F and G settle would_create again, never created ──
    const C7 = clock(`${D1}T10:10:00.000Z`);
    await h.tick(AUDIT_CRON);
    r = await byDeal();
    expect(r[DEAL_F], "C7: F would_create again").toMatchObject({ action: "would_create", checked_at: C7.toISOString(), created_activity_id: null, attempts: 0, last_error: null });
    expect(r[DEAL_G], "C7: G would_create again").toMatchObject({ action: "would_create", checked_at: C7.toISOString(), created_activity_id: null, attempts: 0, last_error: null });
    expect(r[DEAL_FRESH], "C7: B created survives both switches").toMatchObject({ action: "created", created_activity_id: CREATED_ID, checked_at: C2.toISOString() });
    expect(r[DEAL_STALE], "C7: A stays skipped_stale").toMatchObject({ action: "skipped_stale", checked_at: C2.toISOString() });
    expect(r[DEAL_OLD], "C7: O never reopened").toMatchObject({ action: "would_create", checked_at: C0.toISOString() });
    const finalPosts = postedActivities(calls);
    expect(finalPosts, "whole run: exactly one POST /activities, for B").toHaveLength(1);
    expect(finalPosts[0].body.deal_id).toBe(DEAL_FRESH);
    expect(summaries().at(-1)).toMatchObject({ checked: 2, would_create: 2, created: 0, skipped_stale: 0, failed: 0, retried: 0, mode: "shadow" });
    expect(calls.filter((c) => c.method !== "GET"), "the only non-GET of the run is B's POST").toHaveLength(1);
    await record("C7 shadow tick: F and G would_create again; B created, A skipped_stale, O untouched");

    // ── The admin's view agrees with the table ──
    const list = (await (await h.api("GET", "/api/audit", { cookie: await h.sessionFor(adminId) })).json()) as Record<string, any>;
    expect(list.ok).toBe(true);
    expect(list.mode.value).toBe("shadow");
    expect(Object.fromEntries(list.rows.map((x: { deal_id: number; action: string }) => [x.deal_id, x.action]))).toEqual({
      [DEAL_OLD]: "would_create", [DEAL_STALE]: "skipped_stale", [DEAL_FRESH]: "created", [DEAL_F]: "would_create", [DEAL_G]: "would_create",
    });
    expect(list.counts_24h).toMatchObject({ flagged: 5, would_create: 3, created: 1, skipped_stale: 1, pending: 0, failed: 0 });
    await record("GET /api/audit at C7", { counts_24h: list.counts_24h, mode: list.mode });
  }, SLOW);
});
