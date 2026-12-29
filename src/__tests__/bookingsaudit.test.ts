// BKAUD-* (2026-12-02): the booking-event audit -- GET /api/bookings/audit and
// the MCP tool `audit_booking_events` that wraps it.
//
// Two halves, on purpose:
//   - The CHECKS are tested as themselves, through the pure function, with a
//     factory for a settled row. Every threshold is proven from both sides
//     (14 min late is not overdue, 16 is), because a threshold tested only on
//     the failing side is a threshold nobody knows the location of.
//   - The WIRING is tested through the real router and real D1: admin gate,
//     filter fallbacks, the shape the MCP client sees, and that the MCP answer
//     is byte-identical to the page route's.

import { beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import {
  AUDIT_RETRY_OVERDUE_MINUTES,
  AUDIT_EVENTS_PER_FINDING,
  auditBookingEvents,
  parseAuditFilters,
  type AuditInput,
} from "../bookingsaudit";
import { serializeBookingRow, type BookingListRow } from "../bookingsadmin";
import { TOOLS } from "../mcp";

const SLOW = 30_000;
const NOW = new Date("2026-12-02T12:00:00.000Z");
const iso = (offsetMinutes: number): string => new Date(NOW.getTime() + offsetMinutes * 60_000).toISOString();

/** A row that is fully settled: every step recorded, card posted, deal
 *  matched. Each test perturbs exactly the one thing it is about. */
function row(over: Partial<BookingListRow> = {}): BookingListRow {
  return {
    id: 1, kind: "created", status: "done", attempts: 0,
    received_at: iso(-60), processed_at: iso(-59), next_attempt_at: iso(-59),
    route_key: "outbound", team_slug: "demos-example", source: "self",
    event_name: "Westpeak Demo", start_time: iso(24 * 60), invitee_name: "Dana",
    invitee_email: "dana@acme.test", host_email: "mark@westpeak.test", host_name: "Mark",
    canceled_by: null, cancel_reason: null, canceler_type: null, rescheduled: 0,
    deal_id: 1001, match_method: "email", candidate_deal_ids: null,
    ae_email: "mark@westpeak.test", ae_pipedrive_user_id: 10000156,
    stage_result: "moved", owner_result: "set", activity_id: 9, activity_result: "created",
    note_id: null, slack_channel: "C0EXAMPL013", slack_posted_at: iso(-59),
    slack_result: "posted", last_error: null, warnings: null,
    ...over,
  };
}

const input = (rows: BookingListRow[], over: Partial<AuditInput> = {}): AuditInput => ({
  rows, alerts: [], last_received_at: iso(-60), now: NOW, windowDays: 7,
  route: "all", rows_truncated: false, ...over,
});

const codes = (r: ReturnType<typeof auditBookingEvents>): string[] => r.findings.map((f) => f.code);

describe("audit checks", () => {
  it("BKAUD-001 a fully settled window is ok with no findings", () => {
    const r = auditBookingEvents(input([row(), row({ id: 2, kind: "canceled", note_id: 55, activity_result: "marked_done" })]));
    expect(r.verdict).toBe("ok");
    expect(r.findings).toEqual([]);
    expect(r.counts).toMatchObject({ total: 2, created: 1, canceled: 1, done: 2 });
    expect(r.headline).toContain("No booking event");
  });

  it("BKAUD-002 a failed event is high and degrades the verdict, with its unfinished steps echoed", () => {
    // A created row that failed after its stage step: owner, activity and the
    // card never landed.
    const r = auditBookingEvents(input([row({ status: "failed", attempts: 6, last_error: "HTTP 500 from pipedrive",
      owner_result: null, activity_id: null, activity_result: null, slack_posted_at: null, slack_result: null })]));
    expect(r.verdict).toBe("degraded");
    const f = r.findings.find((x) => x.code === "failed_terminal")!;
    expect(f.severity).toBe("high");
    expect(f.count).toBe(1);
    const view = f.events[0] as ReturnType<typeof serializeBookingRow>;
    expect(view.steps.unfinished).toEqual(["owner", "activity", "slack"]);
    expect(r.needs_human).toBe(1);
  });

  it("BKAUD-003 retry overdue is measured from next_attempt_at, and 14 minutes late is not overdue", () => {
    const late = row({ status: "pending", attempts: 2, next_attempt_at: iso(-(AUDIT_RETRY_OVERDUE_MINUTES + 1)) });
    const justDue = row({ status: "pending", attempts: 2, next_attempt_at: iso(-(AUDIT_RETRY_OVERDUE_MINUTES - 1)) });
    // A backoff in the FUTURE is the drain working normally, never a finding.
    const backingOff = row({ status: "pending", attempts: 5, next_attempt_at: iso(360) });
    expect(codes(auditBookingEvents(input([late])))).toContain("retry_overdue");
    expect(codes(auditBookingEvents(input([justDue])))).not.toContain("retry_overdue");
    expect(codes(auditBookingEvents(input([backingOff])))).not.toContain("retry_overdue");
  });

  it("BKAUD-004 a pending row on attempt 0 is 'never picked up' only once settling is long past", () => {
    const stale = row({ status: "pending", attempts: 0, received_at: iso(-31), next_attempt_at: iso(-31),
      stage_result: null, owner_result: null, activity_id: null, activity_result: null,
      slack_posted_at: null, slack_result: null, deal_id: null, match_method: null });
    const settling = { ...stale, received_at: iso(-1), next_attempt_at: iso(-1) };
    expect(codes(auditBookingEvents(input([stale])))).toContain("never_picked_up");
    expect(codes(auditBookingEvents(input([settling])))).not.toContain("never_picked_up");
  });

  it("BKAUD-005 done without its activity step is high; done without its cancel note is medium", () => {
    const noActivity = row({ activity_id: null, activity_result: null });
    expect(auditBookingEvents(input([noActivity])).findings[0]).toMatchObject({
      code: "done_without_activity", severity: "high",
    });
    const noNote = row({ kind: "canceled", activity_result: "marked_done", note_id: null });
    const r = auditBookingEvents(input([noNote]));
    expect(codes(r)).toContain("note_missing");
    expect(r.findings.find((f) => f.code === "note_missing")!.severity).toBe("medium");
    expect(r.verdict).toBe("attention");
  });

  it("BKAUD-006 a cancel queued behind its booking is flagged after 2 h, not after 1", () => {
    const waiting = row({ kind: "canceled", status: "pending", attempts: 1, last_error: "awaiting_created",
      received_at: iso(-121), activity_result: null, note_id: null, slack_posted_at: null, slack_result: null });
    const fresh = { ...waiting, received_at: iso(-60), next_attempt_at: iso(5) };
    expect(codes(auditBookingEvents(input([waiting])))).toContain("cancel_waiting");
    expect(codes(auditBookingEvents(input([fresh])))).not.toContain("cancel_waiting");
  });

  it("BKAUD-007 slack unsettled: a retryable failure is flagged, a dead or unconfigured webhook is not", () => {
    const retryable = row({ slack_posted_at: null, slack_result: "failed_429" });
    const unconfigured = row({ slack_posted_at: null, slack_result: "unconfigured" });
    const dead = row({ slack_posted_at: null, slack_result: "failed_404" });
    expect(codes(auditBookingEvents(input([retryable])))).toContain("slack_unsettled");
    expect(codes(auditBookingEvents(input([unconfigured])))).not.toContain("slack_unsettled");
    expect(codes(auditBookingEvents(input([dead])))).not.toContain("slack_unsettled");
  });

  it("BKAUD-008 booked with no open deal is medium; an unrouted calendar is low and stays ok", () => {
    const orphan = row({ status: "no_deal", deal_id: null, match_method: "none" });
    expect(auditBookingEvents(input([orphan])).findings[0]).toMatchObject({
      code: "booked_with_no_deal", severity: "medium",
    });
    const unrouted = row({ status: "ignored", route_key: null, team_slug: "personal-xyz",
      deal_id: null, match_method: null, processed_at: iso(-59) });
    const r = auditBookingEvents(input([unrouted]));
    expect(codes(r)).toEqual(["unrouted_calendar"]);
    expect(r.verdict, "a low finding is not a verdict").toBe("ok");
  });

  it("BKAUD-009 a silent feed is high, whether the table is empty or just old", () => {
    for (const last of [null, iso(-60 * 25)]) {
      const r = auditBookingEvents(input([], { last_received_at: last }));
      expect(codes(r)).toContain("webhook_silent");
      expect(r.verdict).toBe("degraded");
      expect(r.needs_human, "the silence is the feed's, not an event's").toBe(0);
    }
    expect(codes(auditBookingEvents(input([], { last_received_at: iso(-120) })))).not.toContain("webhook_silent");
  });

  it("BKAUD-010 stuck and dead no-deal alerts are findings; settled ones are not", () => {
    const alerts = [
      { key: "booking:7", status: "retry", ref: "7", checked_at: iso(-120), posted_at: null, slack_result: "failed_429" },
      { key: "booking:8", status: "dead", ref: "8", checked_at: iso(-5), posted_at: null, slack_result: "failed_403" },
      { key: "booking:9", status: "posted", ref: "9", checked_at: iso(-5), posted_at: iso(-5), slack_result: "posted" },
      { key: "reply:x:y@z.test", status: "retry", ref: null, checked_at: iso(-120), posted_at: null, slack_result: null },
    ];
    const r = auditBookingEvents(input([row()], { alerts }));
    expect(codes(r).sort()).toEqual(["orphan_alert_dead", "orphan_alert_stuck"]);
    expect(r.findings.find((f) => f.code === "orphan_alert_stuck")!.count).toBe(1);
  });

  it("BKAUD-011 the echo is capped but the count is still the truth", () => {
    const many = Array.from({ length: AUDIT_EVENTS_PER_FINDING + 4 }, (_, i) =>
      row({ id: i + 1, status: "failed", attempts: 6 }));
    const f = auditBookingEvents(input(many)).findings.find((x) => x.code === "failed_terminal")!;
    expect(f.count).toBe(AUDIT_EVENTS_PER_FINDING + 4);
    expect(f.events).toHaveLength(AUDIT_EVENTS_PER_FINDING);
    expect(f.events_truncated).toBe(true);
  });

  it("BKAUD-012 a truncated read says so instead of quietly auditing a slice", () => {
    const r = auditBookingEvents(input([row()], { rows_truncated: true }));
    expect(codes(r)).toEqual(["rows_truncated"]);
    expect(r.verdict).toBe("ok");
  });
});

describe("audit filters", () => {
  it("BKAUD-013 unknown values fall back to the defaults, never a 400", () => {
    const q = (s: string) => parseAuditFilters(new URL(`https://x.test/api/bookings/audit${s}`));
    expect(q("")).toEqual({ days: 7, route: "all" });
    expect(q("?days=90")).toEqual({ days: 7, route: "all" });
    expect(q("?days=abc")).toEqual({ days: 7, route: "all" });
    expect(q("?days=30&route=inlume")).toEqual({ days: 30, route: "inlume" });
    expect(q("?window=1&company=plq"), "window and company are the screen's aliases").toEqual({ days: 1, route: "plq" });
    expect(q("?route=../../etc")).toEqual({ days: 7, route: "all" });
  });
});

// ── The route and the MCP tool, against real D1 ────────────────────────────

let h: AuthHarness;
let admin: string;
let seedSeq = 0;

/** A stored ledger row with every step settled; each case perturbs one thing. */
async function seed(over: Record<string, unknown> = {}): Promise<number> {
  seedSeq += 1;
  const values: Record<string, unknown> = {
    kind: "created",
    event_uri: `https://api.calendly.com/scheduled_events/e${seedSeq}`,
    received_at: new Date(Date.now() - 3_600_000).toISOString(),
    event_type_uri: "https://api.calendly.com/event_types/et1",
    team_slug: "demos-example", route_key: "outbound",
    start_time: new Date(Date.now() + 86_400_000).toISOString(),
    invitee_email: "dana@acme.test", invitee_name: "Dana",
    host_email: "mark@westpeak.test", host_name: "Mark",
    status: "done", attempts: 0,
    next_attempt_at: new Date(Date.now() - 3_540_000).toISOString(),
    processed_at: new Date(Date.now() - 3_540_000).toISOString(),
    deal_id: 1001, match_method: "email",
    stage_result: "moved", owner_result: "set", activity_id: 9, activity_result: "created",
    slack_channel: "C0EXAMPL013", slack_result: "posted",
    slack_posted_at: new Date(Date.now() - 3_540_000).toISOString(),
    ...over,
  };
  const cols = Object.keys(values);
  const res = await h.env.DB
    .prepare(`INSERT INTO sdr_booking_events (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .bind(...cols.map((c) => values[c] as never))
    .run();
  return Number(res.meta.last_row_id);
}

const audit = (query = "", cookie = admin) => h.api("GET", `/api/bookings/audit${query}`, { cookie });

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});

describe("GET /api/bookings/audit", () => {
  it("BKAUD-020 an admin gets the verdict, the counts and the checks that ran", async () => {
    await seed();
    await seed({ kind: "canceled", note_id: 55, activity_result: "marked_done", canceler_type: "invitee" });
    const res = await audit();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({
      ok: true, window_days: 7, route: "all", verdict: "ok", needs_human: 0,
      rows_scanned: 2, rows_truncated: false, max_attempts: 6, ever_received: true,
    });
    expect(body.findings).toEqual([]);
    expect(body.counts).toMatchObject({ total: 2, created: 1, canceled: 1, done: 2 });
    expect(body.checks).toContain("failed_terminal");
    expect(body.last_received_pt, "PT labels are made on the server").toMatch(/[AP]M$/);
  }, SLOW);

  it("BKAUD-021 a member is refused: the audit is admin-only, like the list", async () => {
    const member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
    const res = await audit("", member);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "admin_required" });
  }, SLOW);

  it("BKAUD-022 the route filter narrows the window; unknown values fall back", async () => {
    await seed({ status: "failed", attempts: 6 });
    await seed({ route_key: "inlume", team_slug: "inlume", slack_channel: "C0EXAMPL015" });
    const all = (await (await audit("?days=1")).json()) as Record<string, any>;
    expect(all.rows_scanned).toBe(2);
    const inlume = (await (await audit("?route=inlume")).json()) as Record<string, any>;
    expect(inlume.rows_scanned).toBe(1);
    expect(inlume.verdict, "the only failure belongs to another route").toBe("ok");
    const bogus = (await (await audit("?route=nope&days=90")).json()) as Record<string, any>;
    expect(bogus).toMatchObject({ route: "all", window_days: 7 });
  }, SLOW);

  it("BKAUD-023 an empty table is a degraded verdict with the silence finding, not an empty ok", async () => {
    const body = (await (await audit()).json()) as Record<string, any>;
    expect(body.ever_received).toBe(false);
    expect(body.verdict).toBe("degraded");
    expect(body.findings.map((f: any) => f.code)).toEqual(["webhook_silent"]);
  }, SLOW);

  it("BKAUD-024 list_bookings can be narrowed by kind and deal_id (audit drill-down)", async () => {
    await seed();
    await seed({ kind: "canceled", deal_id: 2002, note_id: 7, activity_result: "marked_done" });
    const canceled = (await (await h.api("GET", "/api/bookings?kind=canceled", { cookie: admin })).json()) as Record<string, any>;
    expect(canceled.rows).toHaveLength(1);
    expect(canceled.rows[0].kind).toBe("canceled");
    expect(canceled.filters).toMatchObject({ kind: "canceled", deal_id: null });
    const deal = (await (await h.api("GET", "/api/bookings?deal_id=2002", { cookie: admin })).json()) as Record<string, any>;
    expect(deal.rows).toHaveLength(1);
    expect(deal.rows[0].deal.id).toBe(2002);
    const none = (await (await h.api("GET", "/api/bookings?deal_id=nope", { cookie: admin })).json()) as Record<string, any>;
    expect(none.rows, "a bad deal_id is ignored, not a 400").toHaveLength(2);
  }, SLOW);
});

describe("MCP audit_booking_events", () => {
  const mcp = (token: string, body: unknown) =>
    h.fetch(new Request("https://outbound-deck.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }));

  async function token(): Promise<string> {
    const res = await h.api("POST", "/api/integrations/tokens", { cookie: admin, body: { name: "Claude" } });
    expect(res.status).toBe(201);
    return ((await res.json()) as Record<string, any>).token as string;
  }

  it("BKAUD-030 the tool is listed as a read-only GET, and its call equals the page route", async () => {
    await seed({ status: "failed", attempts: 6 });
    const t = await token();
    const listed = (await (await mcp(t, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as Record<string, any>;
    const tool = listed.result.tools.find((x: any) => x.name === "audit_booking_events");
    expect(tool).toBeTruthy();
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(tool.inputSchema.properties.days.enum).toEqual([1, 3, 7, 14, 30]);

    const viaTool = (await (await mcp(t, { jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "audit_booking_events", arguments: { days: 7 } } })).json()) as Record<string, any>;
    expect(viaTool.result.isError).toBe(false);
    const fromTool = JSON.parse(viaTool.result.content[0].text);
    const fromPage = (await (await audit("?days=7")).json()) as Record<string, any>;
    delete fromTool.generated_at; delete fromPage.generated_at;
    expect(fromTool).toEqual(fromPage);
    expect(fromTool.verdict).toBe("degraded");
    expect(TOOLS.some((x) => x.path === "/api/bookings/audit")).toBe(true);
  }, SLOW);

  it("BKAUD-031 a bad window value is refused by the tool schema, not silently widened", async () => {
    const t = await token();
    const r = (await (await mcp(t, { jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "audit_booking_events", arguments: { days: 365 } } })).json()) as Record<string, any>;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("days must be one of");
  }, SLOW);
});
