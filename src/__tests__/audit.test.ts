// AUDIT-U-016 for TASK-004-005 -- the */10 slot is dispatched on the cron
// string in its own waitUntil and returns before the minute jobs; the minute
// tick never touches /notes; a throw inside the audit never escapes
// scheduled(). AUDIT-U-001/002 (task 6): a flagged inbound becomes one
// pending row per (deal, intent). AUDIT-U-003..012, 017, 018, 019 (task 7; 019 = hotfix TASK-004-020 prefix match): the
// verification state machine -- grace, subject match, shadow vs active, the
// byte-exact POST with the Vancouver due date, the retry ladder, closed and
// stale skips, the atomic claim, the mode fail-safe and the batch cap. Every
// case stubs fetch by origin; shadow cases prove ZERO POSTs reach
// api.pipedrive.com (the stub throws on a write nobody opted into). The
// three routes (AUDIT-U-013..015, BACKFILL-U-001..004, task 8) live in
// audit.routes.test.ts on the auth harness.
//
// The three minute jobs and the nightly reconcile are replaced by spies HERE
// ONLY, so "did it run?" is a call count rather than an inference from side
// effects. The audit itself is spied THROUGH to the real implementation, so
// the dispatch is proven against the real runIntentAudit and the throw
// cases swap it for one call at a time.

// These state-machine tests are written on a 30-minute grace timeline; the
// production value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_CRON, RECONCILE_CRON } from "../types";
import { businessDate, readAuditMode, runIntentAudit, writeAuditMode } from "../audit";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";
import {
  activitiesCalls,
  endlessNotes,
  envelope,
  notesCalls,
  paging,
  postedActivities,
  QUOTA_HEADERS,
  rawActivity,
  rawDeal,
  rawNote,
  auditCalls,
  stubPipedrive,
} from "./helpers/acstub";

// A 100-note page is ~1 s under Miniflare (handoff 006, "Cost per page"); the
// cron-isolation case indexes five of them across three ticks, which under
// the full suite's four workers overruns vitest's 5 s default (seen at 6.7 s
// in the TASK-004-015 full run). Same budget as acnotes.test.ts.
const SLOW = 30_000;

const spies = vi.hoisted(() => ({
  prune: vi.fn(async () => undefined),
  fleet: vi.fn(async () => undefined),
  reconcile: vi.fn(async () => undefined),
  audit: vi.fn(),
}));

vi.mock("../ingest", async (actual) => ({
  ...(await actual<typeof import("../ingest")>()),
  pruneRejections: spies.prune,
}));
vi.mock("../agents", async (actual) => ({
  ...(await actual<typeof import("../agents")>()),
  runFleetSampling: spies.fleet,
}));
vi.mock("../reconcile", async (actual) => ({
  ...(await actual<typeof import("../reconcile")>()),
  runSdrReconcile: spies.reconcile,
}));
vi.mock("../audit", async (actual) => {
  const real = await actual<typeof import("../audit")>();
  spies.audit.mockImplementation(real.runIntentAudit);
  return { ...real, runIntentAudit: spies.audit };
});

let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  await h.seedQuota(3_000_000, 4_130_000);
  for (const spy of Object.values(spies)) spy.mockClear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

describe("AUDIT-U-016: cron isolation", () => {
  it("the minute tick runs its jobs and never calls /notes; the audit slot runs only the audit", async () => {
    const calls = stubPipedrive({ notes: (start) => endlessNotes(start) });
    await h.tick();
    expect(spies.prune).toHaveBeenCalledTimes(1);
    expect(spies.fleet).toHaveBeenCalledTimes(1);
    expect(spies.audit).not.toHaveBeenCalled();
    expect(notesCalls(calls)).toHaveLength(0);

    await h.tick(AUDIT_CRON);
    expect(spies.audit).toHaveBeenCalledTimes(1);
    expect(spies.audit.mock.calls[0][0]).toBe(h.env);
    expect(spies.prune).toHaveBeenCalledTimes(1);
    expect(spies.fleet).toHaveBeenCalledTimes(1);
    expect(spies.reconcile).not.toHaveBeenCalled();
    // The real audit ran through the real dispatch: five GETs, no write.
    expect(notesCalls(calls)).toHaveLength(5);
    expect(calls.every((c) => c.method === "GET")).toBe(true);

    // The nightly slot is untouched by the new block.
    await h.tick(RECONCILE_CRON);
    expect(spies.reconcile).toHaveBeenCalledTimes(1);
    expect(spies.audit).toHaveBeenCalledTimes(1);
    expect(spies.prune).toHaveBeenCalledTimes(1);
  }, SLOW);

  it("a throw inside the audit -- rejected or synchronous -- is caught in scheduled() and the tick resolves", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = stubPipedrive();
    spies.audit.mockRejectedValueOnce(new Error("async boom"));
    await expect(h.tick(AUDIT_CRON)).resolves.toBeUndefined();
    spies.audit.mockImplementationOnce(() => {
      throw new Error("sync boom");
    });
    await expect(h.tick(AUDIT_CRON)).resolves.toBeUndefined();
    // The other jobs on this slot may warn about the empty stub; only the audit's lines count.
    const failed = warn.mock.calls.filter((c) => String(c[0]) === "intent audit failed:");
    expect(failed).toHaveLength(2);
    expect(failed.map((c) => String(c[1]))).toEqual([
      expect.stringContaining("async boom"),
      expect.stringContaining("sync boom"),
    ]);
    expect(spies.prune).not.toHaveBeenCalled();
    // The other jobs on this slot (call-task sweep, early-demo sweep, funnel
    // sync, ...) list their own collections; the audit's own reads made none.
    expect(auditCalls(calls).filter((c) => !c.path.endsWith("/users/me"))).toHaveLength(0);
    warn.mockRestore();
  });
});

describe("flagged inbound notes become pending audit rows (AUDIT-U-001, 002)", () => {
  const INBOUND = (campaign: string, body: string) =>
    `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
  const all = async () =>
    (await h.env.DB.prepare("SELECT * FROM sdr_intent_audit ORDER BY deal_id, intent").all<Record<string, unknown>>()).results;
  let printed: string[];

  beforeEach(() => {
    printed = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    // The summary line names deals and lanes, never the token or a URL.
    for (const line of printed) {
      expect(line).not.toContain("api_token");
      expect(line).not.toContain(PIPEDRIVE_TOKEN);
    }
    vi.restoreAllMocks();
  });

  it("AUDIT-U-001: a PHONE_REQUEST inbound becomes a pending row with check_after = add_time + 30 min and a verbatim capped at 300 chars", async () => {
    const now = new Date("2026-10-02T10:20:00.000Z");
    const body = `Please call me at +1 555 0100 whenever suits. ${"More detail ".repeat(40)}`.trim();
    stubPipedrive({
      notes: () => envelope([
        rawNote(70001, { deal_id: 801492, person_id: 583907, add_time: "2026-10-02 10:00:00", content: INBOUND("PLQ Outbound NV", body) }),
      ], paging(false)),
    });
    await runIntentAudit(h.env, now);
    const rows = await all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      deal_id: 801492, intent: "PHONE_REQUEST", note_id: 70001, person_id: 583907, lane: "plqi",
      note_add_time: "2026-10-02T10:00:00Z", detected_at: "2026-10-02T10:20:00.000Z", check_after: "2026-10-02T10:30:00.000Z",
      checked_at: null, action: "pending", attempts: 0, created_activity_id: null, existing_activity_id: null,
      ac_reply_status: null, last_error: null,
    });
    expect(String(rows[0].verbatim)).toHaveLength(300);
    expect(String(rows[0].verbatim)).toBe(body.slice(0, 300));
  });

  it("AUDIT-U-002: (deal_id, intent) is unique -- two phone requests on one deal are one row; phone + availability on one deal are two", async () => {
    const A = 801505;
    const B = 801518;
    stubPipedrive({
      notes: () => envelope([
        rawNote(70011, { deal_id: A, add_time: "2026-10-02 09:00:00", content: INBOUND("PLQ Outbound NV", "Call me") }),
        rawNote(70012, { deal_id: A, add_time: "2026-10-02 09:30:00", content: INBOUND("PLQ Outbound NV", "Please call me back") }),
        rawNote(70013, { deal_id: B, add_time: "2026-10-02 09:10:00", content: INBOUND("Bryt eComm", "You can call me") }),
        rawNote(70014, { deal_id: B, add_time: "2026-10-02 09:40:00", content: INBOUND("Bryt eComm", "Tuesday at 3pm works") }),
      ], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    expect(await all()).toMatchObject([
      { deal_id: A, intent: "PHONE_REQUEST", note_id: 70011, note_add_time: "2026-10-02T09:00:00Z", lane: "plqi" },
      { deal_id: B, intent: "AVAILABILITY", note_id: 70014, lane: "bry" },
      { deal_id: B, intent: "PHONE_REQUEST", note_id: 70013, lane: "bry" },
    ]);
    // The overlap re-read of the same page adds nothing.
    await h.tick(AUDIT_CRON);
    expect(await all()).toHaveLength(3);
  });
});

describe("verifyAndAct: the state machine (AUDIT-U-003..012, 017, 018, 019)", () => {
  const INBOUND = (campaign: string, body: string) =>
    `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
  const DEAL = 801531;
  const PERSON = 583940;
  /** The inbound's add_time (Pipedrive shape). Every clock below is minutes after it. */
  const T0 = "2026-10-03 04:00:00";
  const at = (minutes: number) => new Date(Date.parse(`${T0.replace(" ", "T")}Z`) + minutes * 60_000);
  /** A flagged inbound on `deal` at T0: PHONE_REQUEST unless `body` says otherwise. */
  const flagged = (id: number, deal: number, body = "Call me at 555-0134 & mornings are best") =>
    rawNote(id, { deal_id: deal, person_id: PERSON, add_time: T0, content: INBOUND("PLQ Outbound NV", body) });
  /** F78: the verifier re-reads the deal right before it acts, and the
   *  stub's default answer is "deal missing" (which now settles
   *  skipped_closed). These cases are about open deals, so they say so;
   *  the closed / missing / re-opened cases live in audit.f78.test.ts. */
  const stubOpen = (opts: Parameters<typeof stubPipedrive>[0]) => stubPipedrive({ deal: (id) => rawDeal(id, 59), ...opts });
  const row = (deal = DEAL, intent = "PHONE_REQUEST") =>
    h.env.DB.prepare("SELECT * FROM sdr_intent_audit WHERE deal_id = ? AND intent = ?").bind(deal, intent).first<Record<string, unknown>>();
  const activate = () => writeAuditMode(h.env, "active", "pedro@westpeak.example", at(0));
  const created = (id: number) => () => envelope({ id });
  const rejected = (status: number) => () =>
    new Response(JSON.stringify({ success: false, error: `status ${status}` }), { status, headers: QUOTA_HEADERS });
  let printed: string[];
  /** Every `sdr_intent_audit {...}` summary line, parsed, in order. */
  const summary = () =>
    printed.filter((l) => l.startsWith("sdr_intent_audit {")).map((l) => JSON.parse(l.slice("sdr_intent_audit ".length)) as Record<string, unknown>);

  beforeEach(() => {
    printed = [];
    const keep = (...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(keep);
    vi.spyOn(console, "warn").mockImplementation(keep);
  });

  afterEach(() => {
    // Nothing printed -- summary, warning or row detail -- may carry the token.
    for (const line of printed) {
      expect(line).not.toContain("api_token");
      expect(line).not.toContain(PIPEDRIVE_TOKEN);
    }
    vi.restoreAllMocks();
  });

  it("AUDIT-U-003: no activities call before note_add_time + 30 min; one GET /deals/:id/activities after; settled rows are never re-checked", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70101, DEAL)], paging(false)) });
    await runIntentAudit(h.env, at(29));
    expect(activitiesCalls(calls)).toEqual([]);
    expect(await row()).toMatchObject({ action: "pending", checked_at: null, check_after: at(30).toISOString() });

    const r = await runIntentAudit(h.env, at(31));
    expect(activitiesCalls(calls)).toEqual([DEAL]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(await row()).toMatchObject({
      action: "would_create", checked_at: at(31).toISOString(), ac_reply_status: "none", attempts: 0, last_error: null,
    });
    expect(r.mode).toBe("shadow");
    expect(r.verify).toMatchObject({ mode: "shadow", checked: 1, would_create: 1, created: 0, last_error: null });
    expect(summary().at(-1)).toMatchObject({ checked: 1, exists: 0, would_create: 1, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0, mode: "shadow" });

    await runIntentAudit(h.env, at(41));
    expect(activitiesCalls(calls)).toEqual([DEAL]);
  });

  it("AUDIT-U-004: a matching subject -- case-insensitive, trimmed, done or not, any creator, add_time >= inbound - 5 min -- is `exists`; older or differently titled tasks do not count; no POST even in active mode", async () => {
    const calls = stubOpen({
      notes: () => envelope([flagged(70102, DEAL)], paging(false)),
      activities: () => envelope([
        // The 6-hourly job writes this in the NOTE, never the subject (GAP-4).
        rawActivity(901, "Audit finding (auto-created)", "2026-10-03 04:10:00"),
        // Yesterday's task: before inbound - 5 min.
        rawActivity(902, "Call to Book", "2026-10-02 10:00:00"),
        // Adam Stone's own, already done, one minute inside the slack.
        rawActivity(903, "  call TO book ", "2026-10-03 03:56:00", { done: 1, user_id: 1000107 }),
      ]),
    });
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 903, created_activity_id: null, ac_reply_status: "none" });
    expect(postedActivities(calls)).toEqual([]);
    expect(summary().at(-1)).toMatchObject({ checked: 1, exists: 1, created: 0, mode: "active" });
  });

  it("AUDIT-U-019 / AUD-INTENT-U-015: the match is a PREFIX after trim, lower-case and en/em-dash folding -- the agents' suffixed subjects are `exists`; a different subject is not", async () => {
    const avail = 801570;
    const other = 801583;
    const calls = stubOpen({
      notes: () => envelope([flagged(70120, DEAL), flagged(70121, avail, "Tuesday at 3pm works"), flagged(70122, other)], paging(false)),
      activities: (id) =>
        envelope(
          id === DEAL
            ? [
                // Not a prefix of "call to book": must NOT match.
                rawActivity(911, "Callback requested", "2026-10-03 04:10:00"),
                // Westi's remediation subject: em dash + suffix.
                rawActivity(912, "Call to Book — ASAP (lead free now)", "2026-10-03 04:12:00"),
              ]
            : id === avail
              ? [rawActivity(913, "Lead Gave Availability – Book ASAP", "2026-10-03 04:11:00")] // en dash
              : [rawActivity(914, "Callback requested", "2026-10-03 04:10:00")],
        ),
    });
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "exists", existing_activity_id: 912, created_activity_id: null });
    expect(await row(avail, "AVAILABILITY")).toMatchObject({ action: "exists", existing_activity_id: 913 });
    expect(await row(other)).toMatchObject({ action: "would_create", existing_activity_id: null });
    expect(activitiesCalls(calls).sort()).toEqual([DEAL, avail, other]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(summary().at(-1)).toMatchObject({ checked: 3, exists: 2, would_create: 1, created: 0, mode: "shadow" });
  });

  it("AUDIT-U-005: shadow -- no match is `would_create` with ac_reply_status computed, and ZERO POSTs reach Pipedrive", async () => {
    const other = 801544;
    const calls = stubOpen({
      notes: () => envelope([
        flagged(70103, DEAL),
        flagged(70104, other),
        // AC's reply on `other`, five minutes after its inbound.
        rawNote(70105, { deal_id: other, add_time: "2026-10-03 04:05:00" }),
      ], paging(false)),
    });
    expect(await readAuditMode(h.env)).toBe("shadow");
    const r = await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "would_create", ac_reply_status: "none", created_activity_id: null, existing_activity_id: null });
    expect(await row(other)).toMatchObject({ action: "would_create", ac_reply_status: "sent" });
    expect(activitiesCalls(calls).sort()).toEqual([DEAL, other]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(r.verify).toMatchObject({ checked: 2, would_create: 2, created: 0 });
  });

  it("AUDIT-U-006: active -- one POST /activities, body byte-for-byte, due_date = the America/Vancouver date (05:30Z on the 3rd is the 2nd), row `created` with the id", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70106, DEAL)], paging(false)), createActivity: created(9120402) });
    await activate();
    const now = new Date("2026-10-03T05:30:00Z");
    expect(businessDate(now)).toBe("2026-10-02");
    expect(businessDate(now, "UTC")).toBe("2026-10-03");
    await runIntentAudit(h.env, now);
    const posts = postedActivities(calls);
    expect(posts).toHaveLength(1);
    const url = "https://example-co.pipedrive.com/deal/801531";
    expect(posts[0].raw).toBe(
      '{"subject":"Call to Book","type":"task","due_date":"2026-10-02","user_id":10000121,"deal_id":801531,"person_id":583940,' +
        '"note":"Outbound Deck audit: PHONE_REQUEST; verbatim: Call me at 555-0134 &amp; mornings are best; AC reply status: none' +
        `<br><a href=\\"${url}\\">${url}</a>"}`,
    );
    expect(await row()).toMatchObject({
      action: "created", created_activity_id: 9120402, existing_activity_id: null, checked_at: "2026-10-03T05:30:00.000Z",
      ac_reply_status: "none", attempts: 0, last_error: null,
    });
    expect(summary().at(-1)).toMatchObject({ checked: 1, created: 1, would_create: 0, mode: "active" });
    // The next tick re-reads the page, finds nothing pending and posts nothing.
    await runIntentAudit(h.env, new Date("2026-10-03T05:40:00Z"));
    expect(postedActivities(calls)).toHaveLength(1);
  });

  it("AUDIT-U-007: AVAILABILITY carries its own subject; 'AC reply status: sent' only when a reply note is strictly after the inbound", async () => {
    const early = 801557;
    const calls = stubOpen({
      notes: () => envelope([
        flagged(70107, DEAL, "Tuesday at 3pm works"),
        rawNote(70108, { deal_id: DEAL, add_time: "2026-10-03 04:05:00" }),
        flagged(70109, early, "Tuesday at 3pm works"),
        // A reply BEFORE the inbound is not a reply to it.
        rawNote(70110, { deal_id: early, add_time: "2026-10-03 03:50:00" }),
      ], paging(false)),
      createActivity: created(9120403),
    });
    await activate();
    await runIntentAudit(h.env, at(31));
    const posts = postedActivities(calls);
    expect(posts.map((p) => p.body.subject)).toEqual(["Lead Gave Availability - Book ASAP", "Lead Gave Availability - Book ASAP"]);
    const noteFor = Object.fromEntries(posts.map((p) => [Number(p.body.deal_id), String(p.body.note)]));
    expect(noteFor[DEAL]).toMatch(/^Outbound Deck audit: AVAILABILITY; verbatim: Tuesday at 3pm works; AC reply status: sent<br>/);
    expect(noteFor[early]).toMatch(/^Outbound Deck audit: AVAILABILITY; verbatim: Tuesday at 3pm works; AC reply status: none<br>/);
    expect(await row(DEAL, "AVAILABILITY")).toMatchObject({ action: "created", created_activity_id: 9120403, ac_reply_status: "sent" });
    expect(await row(early, "AVAILABILITY")).toMatchObject({ action: "created", ac_reply_status: "none" });
    expect(await row(DEAL)).toBeNull();
  });

  it("AUDIT-U-008: a retryable create failure (503) stays pending with attempts + 1 and check_after + 10 min; the third failure is `failed` with last_error", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70111, DEAL)], paging(false)), createActivity: rejected(503) });
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(postedActivities(calls)).toHaveLength(1);
    let r = await row();
    expect(r).toMatchObject({ action: "pending", attempts: 1, check_after: at(41).toISOString(), checked_at: at(31).toISOString(), ac_reply_status: "none" });
    expect(String(r?.last_error)).toMatch(/^pipedrive_503: /);
    expect(summary().at(-1)).toMatchObject({ checked: 1, retried: 1, failed: 0, created: 0 });
    // Not due until check_after: a tick at +35 does nothing to it.
    await runIntentAudit(h.env, at(35));
    expect(postedActivities(calls)).toHaveLength(1);
    await runIntentAudit(h.env, at(41));
    expect(postedActivities(calls)).toHaveLength(2);
    expect(await row()).toMatchObject({ action: "pending", attempts: 2, check_after: at(51).toISOString() });
    await runIntentAudit(h.env, at(51));
    expect(postedActivities(calls)).toHaveLength(3);
    r = await row();
    expect(r).toMatchObject({ action: "failed", attempts: 3, created_activity_id: null });
    expect(String(r?.last_error)).toMatch(/^pipedrive_503: /);
    expect(summary().at(-1)).toMatchObject({ checked: 1, failed: 1, retried: 0 });
    // Failed is terminal.
    await runIntentAudit(h.env, at(61));
    expect(postedActivities(calls)).toHaveLength(3);
  });

  it("AUDIT-U-009: a terminal create failure (400) is `failed` at once with attempts 1, never retried", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70112, DEAL)], paging(false)), createActivity: rejected(400) });
    await activate();
    await runIntentAudit(h.env, at(31));
    const r = await row();
    expect(r).toMatchObject({ action: "failed", attempts: 1, created_activity_id: null, ac_reply_status: "none", checked_at: at(31).toISOString() });
    expect(String(r?.last_error)).toMatch(/^pipedrive_400: /);
    expect(postedActivities(calls)).toHaveLength(1);
    expect(summary().at(-1)).toMatchObject({ failed: 1, retried: 0 });
    await runIntentAudit(h.env, at(41));
    expect(postedActivities(calls)).toHaveLength(1);
  });

  it("AUDIT-U-010: a closed deal -- sdr_deals.status lost, or pd_status won from the lookup -- is skipped_closed with no upstream call", async () => {
    const lost = 801570;
    const won = 801583;
    await h.env.DB.prepare("INSERT INTO sdr_deals (deal_id, lane, status) VALUES (?, 'plqi', 'lost')").bind(lost).run();
    const calls = stubOpen({
      notes: () => envelope([flagged(70113, lost), flagged(70114, won)], paging(false)),
      deal: (id) => rawDeal(id, 59, id === won ? { status: "won" } : {}),
      createActivity: created(1),
    });
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(await row(lost)).toMatchObject({ action: "skipped_closed", checked_at: at(31).toISOString(), ac_reply_status: null });
    expect(await row(won)).toMatchObject({ action: "skipped_closed" });
    expect(activitiesCalls(calls)).toEqual([]);
    expect(postedActivities(calls)).toEqual([]);
    expect(summary().at(-1)).toMatchObject({ checked: 2, skipped_closed: 2, created: 0 });
  });

  it("AUDIT-U-011: two concurrent runs on one due row => exactly one POST (the claim is atomic)", async () => {
    // CR-10: forced interleaving. Run A is parked inside its activities read
    // (it holds the claim); run B starts at the same instant and finishes
    // while A is parked, so B's claim attempt provably meets A's lease.
    let release!: () => void;
    const parked = new Promise<void>((r) => { release = r; });
    let reads = 0;
    const calls = stubOpen({
      notes: () => envelope([flagged(70115, DEAL)], paging(false)),
      activities: (async () => { reads += 1; await parked; return envelope([]); }) as never,
      createActivity: created(9120411),
    });
    // Index the row first (not due yet), so both runs below find it pending.
    await runIntentAudit(h.env, at(10));
    expect(await row()).toMatchObject({ action: "pending" });
    await activate();
    const runA = runIntentAudit(h.env, at(31));
    for (let i = 0; i < 250 && reads === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(reads).toBe(1);
    const b = await runIntentAudit(h.env, at(31));
    expect(b.verify?.checked).toBe(0);
    release();
    const a = await runA;
    expect(reads).toBe(1);
    expect(postedActivities(calls)).toHaveLength(1);
    expect(await row()).toMatchObject({ action: "created", created_activity_id: 9120411 });
    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect((a.verify?.checked ?? 0) + (b.verify?.checked ?? 0)).toBe(1);
    expect((a.verify?.created ?? 0) + (b.verify?.created ?? 0)).toBe(1);
  });

  it("AUDIT-U-012: an unreadable mode -- 'banana', or no sdr_settings table at all -- behaves as shadow and never throws", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70116, DEAL)], paging(false)), createActivity: created(1) });
    await h.env.DB.prepare("UPDATE sdr_settings SET value = 'banana' WHERE key = 'intent_audit.mode'").run();
    expect(await readAuditMode(h.env)).toBe("shadow");
    let r = await runIntentAudit(h.env, at(31));
    expect(r.mode).toBe("shadow");
    expect(await row()).toMatchObject({ action: "would_create" });

    await h.env.DB.prepare("DROP TABLE sdr_settings").run();
    expect(await readAuditMode(h.env)).toBe("shadow");
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'pending', check_after = detected_at").run();
    r = await runIntentAudit(h.env, at(41));
    expect(r.error).toBeNull();
    expect(r.mode).toBe("shadow");
    expect(await row()).toMatchObject({ action: "would_create", checked_at: at(41).toISOString() });
    expect(postedActivities(calls)).toEqual([]);
    expect(printed.some((l) => l.startsWith("sdr_intent_audit_mode_unreadable "))).toBe(true);
  });

  it("AUDIT-U-017: the verification batch is capped at 20 -- 30 due rows => 20 this tick, 10 the next", async () => {
    const notes = Array.from({ length: 30 }, (_, i) => flagged(70200 + i, 846000 + i));
    const calls = stubOpen({ notes: () => envelope(notes, paging(false)) });
    const count = async (action: string) =>
      (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_intent_audit WHERE action = ?").bind(action).first<{ n: number }>())?.n;
    await runIntentAudit(h.env, at(31));
    expect(await count("would_create")).toBe(20);
    expect(await count("pending")).toBe(10);
    expect(activitiesCalls(calls)).toHaveLength(20);
    expect(summary().at(-1)).toMatchObject({ checked: 20, would_create: 20 });
    await runIntentAudit(h.env, at(41));
    expect(await count("would_create")).toBe(30);
    expect(await count("pending")).toBe(0);
    expect(activitiesCalls(calls)).toHaveLength(30);
    expect(postedActivities(calls)).toEqual([]);
    // 30 notes => ~600 statements; 4-5 s alone, 8 s beside two sibling files (F2).
  }, SLOW);

  it("AUDIT-U-018: active -- an inbound older than 24 h with no match is skipped_stale and never POSTed; the same row in shadow reads would_create", async () => {
    const calls = stubOpen({ notes: () => envelope([flagged(70117, DEAL)], paging(false)), createActivity: created(1) });
    await activate();
    const later = at(30 * 60);
    await runIntentAudit(h.env, later);
    expect(await row()).toMatchObject({ action: "skipped_stale", checked_at: later.toISOString(), ac_reply_status: "none", created_activity_id: null });
    expect(postedActivities(calls)).toEqual([]);
    // The exists check still ran: a stale row whose task Ken already made reads `exists` (module header).
    expect(activitiesCalls(calls)).toEqual([DEAL]);
    expect(summary().at(-1)).toMatchObject({ checked: 1, skipped_stale: 1, created: 0, mode: "active" });

    await writeAuditMode(h.env, "shadow", "pedro@westpeak.example", later);
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'pending', check_after = detected_at").run();
    await runIntentAudit(h.env, at(30 * 60 + 10));
    expect(await row()).toMatchObject({ action: "would_create" });
    expect(postedActivities(calls)).toEqual([]);
  });
});
