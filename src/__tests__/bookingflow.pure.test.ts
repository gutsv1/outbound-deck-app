// Pure helpers of the booking drain and the 10 s request
// deadlines (DEV-NOTE). No Miniflare: milliseconds.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityNote,
  cancelNote,
  cardSettled,
  companyDomains,
  leadTimeLabel,
  parseWarnings,
  pickDeal,
  routeByKey,
  safeError,
  utcDue,
  type BookingEventRow,
} from "../bookingflow";
import { getDealState, withPipedriveTimeout, type OpenDeal } from "../pipedrive";
import { clearEventTypeCache, eventTypeByUri } from "../calendly";
import type { Env } from "../types";

afterEach(() => vi.unstubAllGlobals());

const deal = (id: number, pipeline: number, update: string | null): OpenDeal =>
  ({ id, owner_id: 1, pipeline_id: pipeline, stage_id: 55, update_time: update });

describe("bookingflow pure helpers", () => {
  it("DEV-NOTE: warnings NULL means [] (and junk JSON too)", () => {
    expect(parseWarnings(null)).toEqual([]);
    expect(parseWarnings("not json")).toEqual([]);
    expect(parseWarnings('{"a":1}')).toEqual([]);
    expect(parseWarnings('["payload_truncated",3]')).toEqual(["payload_truncated"]);
  });

  it("PROC-RETRY-008: safeError drops api_token, pipedrive URLs and the raw token", () => {
    const env = { PIPEDRIVE_API_TOKEN: "sekrit-token-123" } as Env;
    const out = safeError(env, "pipedrive_500: GET https://x.pipedrive.com/v1/deals?api_token=sekrit-token-123 echo sekrit-token-123");
    expect(out).not.toContain("sekrit-token-123");
    expect(out).not.toContain("pipedrive.com");
    expect(out.startsWith("pipedrive_500")).toBe(true);
  });

  it("PROC-ACT-003: an evening Pacific demo is filed on its UTC date and time", () => {
    expect(utcDue("2026-11-06T03:30:00.000000Z")).toEqual({ due_date: "2026-11-06", due_time: "03:30" });
    expect(utcDue("2026-11-05T17:00:00.000000Z")).toEqual({ due_date: "2026-11-05", due_time: "17:00" });
    expect(utcDue("garbage")).toBeNull();
  });

  it("PROC-MATCH-002/003 (FLOW-U-006/007): routed pipeline only, latest update_time wins", () => {
    const p = pickDeal([deal(1, 59, "2026-10-30 12:00:00"), deal(2, 12, "2026-10-01 00:00:00"), deal(3, 12, "2026-10-20 00:00:00")], 12);
    expect(p).toEqual({ deal: expect.objectContaining({ id: 3 }), count: 2 });
    expect(pickDeal([deal(1, 59, null)], 12)).toEqual({ deal: null, count: 0 });
  });

  it("PROC-MATCH-005..008: website host, then the business email domain; never freemail or junk", () => {
    expect(companyDomains("https://www.HarborBakeryCo.com/menu", "dana@harborbakeryco.com")).toEqual(["harborbakeryco.com"]);
    expect(companyDomains(null, "grace@ekobod.ca")).toEqual(["ekobod.ca"]);
    expect(companyDomains("ekobod.ca", "grace@other.io")).toEqual(["ekobod.ca", "other.io"]);
    expect(companyDomains(null, "sam.ortega@gmail.com")).toEqual([]);
    expect(companyDomains("ortegaplumbing.com", "sam.ortega@gmail.com")).toEqual(["ortegaplumbing.com"]);
    expect(companyDomains("n/a", "sam@gmail.com")).toEqual([]);
    expect(companyDomains("Not provided (booked by our team from your email)", "x@yahoo.com")).toEqual([]);
    expect(companyDomains("gmail.com", "x@gmail.com")).toEqual([]);
  });

  it("routeByKey / cardSettled", () => {
    expect(routeByKey("inlume")?.booked_stage_id).toBe(184);
    expect(routeByKey(null)).toBeNull();
    const r = { slack_posted_at: null, slack_result: null };
    expect(cardSettled(r)).toBe(false);
    expect(cardSettled({ ...r, slack_result: "failed_500" })).toBe(false);
    expect(cardSettled({ ...r, slack_result: "unconfigured" })).toBe(true);
    expect(cardSettled({ ...r, slack_result: "failed_410" })).toBe(true);
    expect(cardSettled({ ...r, slack_posted_at: "2026-10-30T00:00:00Z" })).toBe(true);
  });
});

const noteRow = (o: Partial<BookingEventRow> = {}): BookingEventRow => ({
  id: 412, kind: "created", event_uri: "https://api.calendly.com/scheduled_events/EV123",
  event_type_uri: "https://api.calendly.com/event_types/ET789", event_name: "Pick a time for a demo",
  route_key: "outbound", start_time: "2026-11-05T17:00:00.000000Z", end_time: "2026-11-05T17:30:00.000000Z",
  invitee_name: "Dana Whitfield", invitee_email: "dana@harborbakeryco.com", invitee_timezone: "America/Los_Angeles",
  phone: null, website: null, host_email: "mark.ratner@westpeak.example", join_url: "https://zoom.us/j/000",
  reschedule_url: "https://calendly.com/reschedulings/INV456", source: null, attempts: 0,
  next_attempt_at: "", deal_id: null, match_method: null, candidate_deal_ids: null, stage_result: null,
  owner_result: null, activity_id: null, activity_result: null, slack_posted_at: null, slack_result: null,
  warnings: null, invitee_uri: null, old_invitee_uri: null, rescheduled: 0, canceled_by: null,
  cancel_reason: null, canceler_type: null, note_id: null, slack_channel: null, ...o,
});

describe("VIP DEMO note (mockup E)", () => {
  it("PROC-UX-E-003: who booked, lead time, join, reschedule, host, event number", () => {
    expect(activityNote(noteRow())).toBe(
      "<p>Booked via Calendly (&quot;Pick a time for a demo&quot;) by Dana Whitfield &lt;dana@harborbakeryco.com&gt;." +
        "<br>Lead time: Thu Nov 5, 9:00 AM (America/Los_Angeles). Join: https://zoom.us/j/000" +
        "<br>Reschedule: https://calendly.com/reschedulings/INV456 · Calendly host: mark.ratner@westpeak.example" +
        "<br>Outbound Deck booking event #412</p>",
    );
  });

  it("PROC-ACT-004 (FLOW-U-017): name and email are HTML-escaped", () => {
    const n = activityNote(noteRow({ invitee_name: "Dana <b>&Co", invitee_email: "d<x>@a.com" }));
    expect(n).toContain("Dana &lt;b&gt;&amp;Co &lt;d&lt;x&gt;@a.com&gt;");
    expect(n).not.toContain("<b>");
  });

  it("missing parts are left out; a bad zone falls back to UTC", () => {
    const n = activityNote(noteRow({ join_url: null, reschedule_url: null, host_email: null, event_name: null, invitee_timezone: "Mars/Base" }));
    expect(n).toBe("<p>Booked via Calendly by Dana Whitfield &lt;dana@harborbakeryco.com&gt;.<br>Lead time: Thu Nov 5, 5:00 PM (UTC).<br>Outbound Deck booking event #412</p>");
    expect(leadTimeLabel("2026-11-06T03:30:00Z", null)).toBe("Fri Nov 6, 3:30 AM (UTC)");
  });
});

describe("DEV-NOTE: outbound deadlines", () => {
  it("withPipedriveTimeout aborts a hung Pipedrive call and reads as a retryable timeout", async () => {
    vi.stubGlobal("fetch", (_: unknown, init?: RequestInit) => new Promise((_r, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const env = { PIPEDRIVE_API_TOKEN: "t", PIPEDRIVE_API_BASE: "http://pipedrive.stub/api/v1" } as Env;
    const r = await getDealState(withPipedriveTimeout(env, 50), 1);
    expect(r).toEqual({ ok: false, detail: "pipedrive_timeout: no answer in 0.05s", retryable: true });
  });

  it("the Calendly event-type lookup carries an AbortSignal", async () => {
    clearEventTypeCache();
    let signal: unknown = null;
    vi.stubGlobal("fetch", async (_: unknown, init?: RequestInit) => {
      signal = init?.signal;
      return new Response(JSON.stringify({ resource: { scheduling_url: "https://calendly.com/inlume/demo", duration: 30 } }));
    });
    const env = { CALENDLY_API_BASE: "http://calendly.stub" } as Env;
    const r = await eventTypeByUri(env, "pat", "https://api.calendly.com/event_types/ET-INV");
    expect(r).toEqual({ ok: true, data: { team_slug: "inlume", duration: 30 } });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("cancel note", () => {
  const cancel = (o: Partial<BookingEventRow> = {}) => cancelNote(noteRow({
    kind: "canceled", canceled_by: "Dana Whitfield", canceler_type: "invitee", cancel_reason: "Need to move it", ...o,
  }));

  it("CANC-U-002: who, why and when (ptLabel form), plus the event number", () => {
    expect(cancel()).toBe(
      "<p>Demo cancelled by Dana Whitfield (invitee) — &quot;Need to move it&quot; (was Thu Nov 5, 9:00 AM PT)." +
        "<br>Outbound Deck booking event #412</p>",
    );
  });

  it("CANC-U-003: hostile reason and name are escaped, line breaks collapse", () => {
    const n = cancel({ canceled_by: "<img src=x onerror=alert(1)>", cancel_reason: "a\n<script>x</script>&" });
    expect(n).not.toMatch(/<(img|script)/);
    expect(n).toContain("&lt;img src=x onerror=alert(1)&gt; (invitee) — &quot;a &lt;script&gt;x&lt;/script&gt;&amp;&quot;");
  });

  it("CANC-U-036: no reason -> no dash; no name -> unknown", () => {
    expect(cancel({ cancel_reason: null })).toContain("Demo cancelled by Dana Whitfield (invitee) (was ");
    expect(cancel({ canceled_by: null, canceler_type: "host", cancel_reason: " " }))
      .toContain("Demo cancelled by unknown (host) (was ");
  });

  it("CANC-U-017 (FLOW-U-032): reschedule wording, by the lead or the host", () => {
    expect(cancel({ rescheduled: 1 })).toBe(
      "<p>Demo rescheduled by the lead (was Thu Nov 5, 9:00 AM PT).<br>Outbound Deck booking event #412</p>",
    );
    expect(cancel({ rescheduled: 1, canceler_type: "host" })).toContain("Demo rescheduled by the host (was ");
  });

  it("CANC-U-037: 'was' is Pacific time on both sides of the DST change", () => {
    expect(cancel({ start_time: "2026-10-30T16:00:00Z" })).toContain("(was Fri Oct 30, 9:00 AM PT)");
    expect(cancel({ start_time: "2026-11-05T17:00:00Z" })).toContain("(was Thu Nov 5, 9:00 AM PT)");
  });
});
