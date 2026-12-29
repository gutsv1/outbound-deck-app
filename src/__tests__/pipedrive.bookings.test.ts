// PDBK-U-001..006 -- the Pipedrive and Calendly client helpers the Calendly
// booking webhook's drain is built on (run af4b2396).
//
// Pure client tests: a bare Env pointed at stub origins through
// PIPEDRIVE_API_BASE / CALENDLY_API_BASE, and a `globalThis.fetch` stub that
// records every call and THROWS on any other origin, so nothing here can
// reach the live CRM. No Miniflare: call() only touches D1 when a response
// carries quota headers, and these stubs send none.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityStartMs,
  createActivity,
  dealMissing,
  dueNear,
  findPersonsByEmailDomain,
  getDealState,
  listDealActivities,
  meetingDuration,
  updateActivity,
  type PipedriveErr,
} from "../pipedrive";
import { clearEventTypeCache, eventTypeByUri, eventTypeTeamSlug } from "../calendly";
import type { Env } from "../types";

const TOKEN = "pd-test-token";
const env = {
  PIPEDRIVE_API_TOKEN: TOKEN,
  PIPEDRIVE_API_BASE: "http://pipedrive.stub/api/v1",
  CALENDLY_API_BASE: "http://calendly.stub",
} as unknown as Env;

interface Call { method: string; url: URL; headers: Headers; body: string | null }
let calls: Call[];
let answer: (c: Call) => Response;

const ok = (data: unknown, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ success: true, data, ...extra }), { status: 200 });

beforeEach(() => {
  calls = [];
  answer = () => ok(null);
  clearEventTypeCache();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== "http://pipedrive.stub" && url.origin !== "http://calendly.stub") {
      throw new Error(`unexpected fetch to ${url.origin}`);
    }
    const c: Call = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(c);
    return answer(c);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PDBK-U-001: updateActivity", () => {
  it("PDBK-U-001: PUTs only the defined keys, in a fixed order, done as 1/0", async () => {
    answer = () => ok({ id: 77 });
    const r = await updateActivity(env, 77, {
      note: "<b>n</b>", done: false, duration: "00:30", due_time: "17:00", due_date: "2026-11-05",
      user_id: 10000135, subject: "VIP DEMO", type: "vip_demo",
    });
    expect(r).toEqual({ ok: true, data: 77 });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("PUT");
    expect(calls[0].url.pathname).toBe("/api/v1/activities/77");
    expect(calls[0].url.searchParams.get("api_token")).toBe(TOKEN);
    expect(calls[0].body).toBe(
      '{"type":"vip_demo","subject":"VIP DEMO","user_id":10000135,"due_date":"2026-11-05",' +
        '"due_time":"17:00","duration":"00:30","done":0,"note":"<b>n</b>"}',
    );
  });

  it("PDBK-U-001: a cancel sends {done:1} and nothing else", async () => {
    answer = () => ok({ id: 9 });
    await updateActivity(env, 9, { done: true });
    expect(calls[0].body).toBe('{"done":1}');
  });

  it("PDBK-U-001: a 404 is terminal and never carries the token", async () => {
    answer = () => new Response('{"success":false,"error":"Activity not found"}', { status: 404 });
    const r = (await updateActivity(env, 9, { done: true })) as PipedriveErr;
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(false);
    expect(r.detail).toMatch(/^pipedrive_404: /);
    expect(r.detail).not.toContain(TOKEN);
  });

  it("PDBK-U-001: a 429 is retryable", async () => {
    answer = () => new Response("slow down", { status: 429 });
    const r = (await updateActivity(env, 9, { done: true })) as PipedriveErr;
    expect(r.retryable).toBe(true);
  });
});

describe("PDBK-U-002: activity duration", () => {
  const audit = { subject: "Call to Book", type: "task", due_date: "2026-10-03", user_id: 1, deal_id: 2, note: "x" };

  it("PDBK-U-002: the audit-shaped POST body has no duration key (R4 byte pin)", async () => {
    answer = () => ok({ id: 1 });
    await createActivity(env, audit);
    expect(calls[0].body).toBe(
      '{"subject":"Call to Book","type":"task","due_date":"2026-10-03","user_id":1,"deal_id":2,"note":"x"}',
    );
  });

  it("PDBK-U-002: a VIP DEMO body carries duration right after due_time", async () => {
    answer = () => ok({ id: 1 });
    await createActivity(env, {
      subject: "VIP DEMO", type: "vip_demo", due_date: "2026-11-05", due_time: "17:00", duration: "00:30",
      user_id: 10000135, deal_id: 802246, person_id: 42, note: "n",
    });
    expect(calls[0].body).toBe(
      '{"subject":"VIP DEMO","type":"vip_demo","due_date":"2026-11-05","due_time":"17:00",' +
        '"duration":"00:30","user_id":10000135,"deal_id":802246,"person_id":42,"note":"n"}',
    );
  });

  it("PDBK-U-002: meetingDuration = end - start, else event type, else 30 min (GAP-PROC-4)", () => {
    const s = "2026-11-05T17:00:00.000000Z";
    expect(meetingDuration(s, "2026-11-05T17:30:00.000000Z", 60)).toBe("00:30");
    expect(meetingDuration(s, "2026-11-05T18:00:00Z", null)).toBe("01:00");
    expect(meetingDuration(s, "2026-11-05T17:45:00Z", null)).toBe("00:45");
    expect(meetingDuration(s, "2026-11-05T18:30:00Z", null)).toBe("01:30");
    expect(meetingDuration(s, null, 45)).toBe("00:45");
    expect(meetingDuration(s, "not a time", 60)).toBe("01:00");
    expect(meetingDuration(s, s, 15)).toBe("00:15");
    expect(meetingDuration(s, null, null)).toBe("00:30");
    expect(meetingDuration(s, null, 0)).toBe("00:30");
    expect(meetingDuration(s, null, Number.NaN)).toBe("00:30");
  });
});

describe("PDBK-U-003: findPersonsByEmailDomain", () => {
  const person = (id: number, emails: unknown, primary?: string) => ({
    result_score: 1, item: { id, type: "person", emails, ...(primary ? { primary_email: primary } : {}) },
  });

  it("PDBK-U-003: fuzzy search on the email field, look-alike domains dropped (R13)", async () => {
    answer = () => ok({ items: [
      person(1, ["ana@acme.com"]),
      person(2, ["bo@acme.co"]),
      person(3, ["cy@notacme.com"]),
      person(4, ["di@acme.com.evil.io"]),
      person(5, [{ value: "Ed@ACME.com" }]),
      person(6, ["fe@gmail.com"], "fe@acme.com"),
      person(1, ["ana@acme.com"]),
    ] });
    const r = await findPersonsByEmailDomain(env, " @ACME.com ");
    expect(r).toEqual({ ok: true, data: [
      { id: 1, email: "ana@acme.com", emails: ["ana@acme.com"] },
      { id: 5, email: "ed@acme.com", emails: ["ed@acme.com"] },
      { id: 6, email: "fe@acme.com", emails: ["fe@acme.com"] },
    ] });
    expect(calls).toHaveLength(1);
    const q = calls[0].url.searchParams;
    expect(calls[0].url.pathname).toBe("/api/v1/persons/search");
    expect([q.get("term"), q.get("fields"), q.get("exact_match"), q.get("limit")])
      .toEqual(["acme.com", "email", "false", "10"]);
  });

  it("PDBK-U-003: at most 5 persons are returned", async () => {
    answer = () => ok({ items: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => person(i, [`p${i}@acme.com`])) });
    const r = await findPersonsByEmailDomain(env, "acme.com");
    expect(r.ok && r.data.map((p) => p.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it("PDBK-U-003: nothing found is ok:[] (data null or no items)", async () => {
    answer = () => ok(null);
    expect(await findPersonsByEmailDomain(env, "acme.com")).toEqual({ ok: true, data: [] });
  });

  it("PDBK-U-003: an empty or dotless domain answers [] without a call", async () => {
    expect(await findPersonsByEmailDomain(env, "")).toEqual({ ok: true, data: [] });
    expect(await findPersonsByEmailDomain(env, "localhost")).toEqual({ ok: true, data: [] });
    expect(calls).toHaveLength(0);
  });

  it("PDBK-U-003: an upstream error is an error, never an empty match", async () => {
    answer = () => new Response("boom", { status: 503 });
    const r = (await findPersonsByEmailDomain(env, "acme.com")) as PipedriveErr;
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
  });
});

describe("PDBK-U-004: getDealState", () => {
  it("PDBK-U-004: stage AND owner from one GET, v1 refs flattened", async () => {
    answer = () => ok({
      id: 802246, status: "open", pipeline_id: 12, stage_id: 53, title: "ignored",
      user_id: { id: 10000135, name: "Jarvis", value: 10000135 }, person_id: { value: 42, name: "Ana" },
      update_time: "2026-10-29 17:00:00",
    });
    const r = await getDealState(env, 802246);
    expect(r).toEqual({ ok: true, data: {
      id: 802246, status: "open", pipeline_id: 12, stage_id: 53, owner_id: 10000135, person_id: 42,
      update_time: "2026-10-29 17:00:00",
    } });
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/api/v1/deals/802246");
  });

  it("PDBK-U-004: plain-number refs, missing fields read as null / open", async () => {
    answer = () => ok({ id: 7, user_id: 5 });
    expect(await getDealState(env, 7)).toEqual({ ok: true, data: {
      id: 7, status: "open", pipeline_id: null, stage_id: null, owner_id: 5, person_id: null, update_time: null,
    } });
  });

  it("PDBK-U-004: a 200 with no deal is terminal and reads as missing", async () => {
    answer = () => ok(null);
    const r = (await getDealState(env, 7)) as PipedriveErr;
    expect(r).toEqual({ ok: false, detail: "pipedrive_deal_missing: 7", retryable: false });
    expect(dealMissing(r)).toBe(true);
  });

  it("PDBK-U-004: a 404 reads as missing, a 500 is retryable", async () => {
    answer = () => new Response("{}", { status: 404 });
    expect(dealMissing((await getDealState(env, 7)) as PipedriveErr)).toBe(true);
    answer = () => new Response("{}", { status: 500 });
    expect(((await getDealState(env, 7)) as PipedriveErr).retryable).toBe(true);
  });
});

describe("PDBK-U-005: activity due_time", () => {
  it("PDBK-U-005: listDealActivities carries due_time as HH:MM, '' and missing as null", async () => {
    answer = () => ok([
      { id: 1, type: "vip_demo", subject: "VIP DEMO", due_date: "2026-11-05", due_time: "17:00", done: false },
      { id: 2, type: "meeting", subject: "Demo booked (Calendly)", due_date: "2026-11-05", due_time: "17:00:00", done: 0 },
      { id: 3, type: "task", subject: "all day", due_date: "2026-11-05", due_time: "" },
      { id: 4, type: "task", subject: "old shape", due_date: "2026-11-05" },
    ]);
    const r = await listDealActivities(env, 802246);
    if (!r.ok) throw new Error(r.detail);
    expect(r.data.complete).toBe(true);
    expect(r.data.activities.map((a) => [a.id, a.due_time])).toEqual([[1, "17:00"], [2, "17:00"], [3, null], [4, null]]);
  });

  it("PDBK-U-005: activityStartMs reads date + time as UTC; no time is null", () => {
    expect(activityStartMs({ due_date: "2026-11-05", due_time: "17:00" })).toBe(Date.parse("2026-11-05T17:00:00Z"));
    expect(activityStartMs({ due_date: "2026-11-05", due_time: null })).toBeNull();
    expect(activityStartMs({ due_date: null, due_time: "17:00" })).toBeNull();
    expect(activityStartMs({ due_date: "05/11/2026", due_time: "17:00" })).toBeNull();
  });

  it("PDBK-U-005: dueNear is the same start within ±5 min, inclusive (GAP-PROC-3)", () => {
    const start = "2026-11-05T17:00:00.000000Z";
    const at = (d: string, t: string | null) => dueNear({ due_date: d, due_time: t }, start);
    expect(at("2026-11-05", "17:00")).toBe(true);
    expect(at("2026-11-05", "17:05")).toBe(true);
    expect(at("2026-11-05", "16:55")).toBe(true);
    expect(at("2026-11-05", "17:06")).toBe(false);
    expect(at("2026-11-05", "16:54")).toBe(false);
    expect(at("2026-11-06", "17:00")).toBe(false);
    expect(at("2026-11-05", null)).toBe(false);
    // Midnight crossing: 23:58 UTC on the 4th is 3 min before 00:01 on the 5th.
    expect(dueNear({ due_date: "2026-11-04", due_time: "23:58" }, "2026-11-05T00:01:00Z")).toBe(true);
    expect(dueNear({ due_date: "2026-11-05", due_time: "17:00" }, "garbage")).toBe(false);
  });
});

describe("PDBK-U-006: eventTypeTeamSlug", () => {
  const URI = "https://api.calendly.com/event_types/ABC-123";
  const et = (scheduling_url: unknown, duration: unknown = 30) =>
    new Response(JSON.stringify({ resource: { uri: URI, scheduling_url, duration } }), { status: 200 });

  it("PDBK-U-006: GET /event_types/{uuid} on the API base, bearer token, slug lower case", async () => {
    answer = () => et("https://calendly.com/Demos-Example/pick-a-time-for-a-demo");
    expect(await eventTypeTeamSlug(env, "cal-pat", URI)).toEqual({ ok: true, data: "demos-example" });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.href).toBe("http://calendly.stub/event_types/ABC-123");
    expect(calls[0].headers.get("authorization")).toBe("Bearer cal-pat");
  });

  it("PDBK-U-006: one lookup per event type per hour; clearEventTypeCache forgets it", async () => {
    answer = () => et("https://calendly.com/pelicaniq/demo", 45);
    expect(await eventTypeByUri(env, "t", URI)).toEqual({ ok: true, data: { team_slug: "pelicaniq", duration: 45 } });
    await eventTypeTeamSlug(env, "t", URI);
    await eventTypeTeamSlug(env, "t", `${URI}/`);
    expect(calls).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3600_000 + 1);
    await eventTypeTeamSlug(env, "t", URI);
    expect(calls).toHaveLength(2);
    vi.restoreAllMocks();
    clearEventTypeCache();
    await eventTypeTeamSlug(env, "t", URI);
    expect(calls).toHaveLength(3);
  });

  it("PDBK-U-006: a 404 or outage is an error (never a null slug) and is not cached", async () => {
    answer = () => new Response('{"title":"Resource Not Found"}', { status: 404 });
    const r = await eventTypeTeamSlug(env, "t", URI);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.status).toBe(404);
    answer = () => { throw new TypeError("network down"); };
    const r2 = await eventTypeTeamSlug(env, "t", URI);
    expect(!r2.ok && r2.status).toBe(0);
    answer = () => et("https://calendly.com/inlume/demo");
    expect(await eventTypeTeamSlug(env, "t", URI)).toEqual({ ok: true, data: "inlume" });
    expect(calls).toHaveLength(3);
  });

  it("PDBK-U-006: a personal page answers its own slug; no usable scheduling_url is null", async () => {
    answer = () => et("https://calendly.com/jane-doe/30min");
    expect(await eventTypeTeamSlug(env, "t", URI)).toEqual({ ok: true, data: "jane-doe" });
    clearEventTypeCache();
    answer = () => et(undefined, "x");
    expect(await eventTypeByUri(env, "t", URI)).toEqual({ ok: true, data: { team_slug: null, duration: null } });
  });

  it("PDBK-U-006: a URI on any other host is refused without a call (HOOK-ROUTE-013)", async () => {
    for (const bad of [
      "https://evil.example/event_types/ABC-123",
      "https://api.calendly.com/scheduled_events/ABC-123",
      "https://api.calendly.com/event_types/ABC-123?x=1",
      "",
    ]) {
      expect(await eventTypeTeamSlug(env, "t", bad)).toEqual({ ok: false, status: 400, detail: "calendly_event_type_uri_invalid" });
    }
    expect(calls).toHaveLength(0);
    answer = () => et("https://calendly.com/inlume/demo");
    expect((await eventTypeTeamSlug(env, "t", "http://calendly.stub/event_types/XYZ")).ok).toBe(true);
    expect(calls[0].url.href).toBe("http://calendly.stub/event_types/XYZ");
  });
});
