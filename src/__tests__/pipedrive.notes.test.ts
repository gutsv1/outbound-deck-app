// PDN-U-* for TASK-004-004 -- the audit's four Pipedrive operations.
//
// THE REAL PIPEDRIVE API IS NEVER CALLED FROM HERE. `globalThis.fetch` is
// stubbed BY ORIGIN in every case: a pipedrive.com URL is recorded and
// answered, anything else is handed to the real fetch (Miniflare's own
// proxy), and a write the test did not expect THROWS -- a future edit that
// adds a POST cannot quietly start reaching the live CRM.
//
// Every case also pins the file's first rule: the token rides in the URL, so
// nothing this module prints may contain it. Console is spied for the whole
// file and checked in afterEach.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  listNotes,
  listDealActivities,
  createActivity,
  getDealLite,
  pipedriveDealUrl,
  scrub,
} from "../pipedrive";
import { readQuota } from "../quota";
import { PIPEDRIVE_API_BASE_DEFAULT } from "../types";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";

let h: Harness;
let printed: string[];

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
  // Rule 1 of src/pipedrive.ts: the URL is a secret. Checked on EVERY case,
  // including the failure paths, which are where a lazy `console.warn(url)`
  // would land.
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

// -- the stub ----------------------------------------------------------------

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
  /** The raw body text, for key-order assertions. */
  raw: string | null;
}

const QUOTA_HEADERS = {
  "Content-Type": "application/json",
  "x-daily-ratelimit-token-limit": "5090000",
  "x-daily-ratelimit-token-remaining": "3611000",
  "x-ratelimit-limit": "80",
  "x-ratelimit-remaining": "79",
};

/** Pipedrive's v1 envelope, with the rate-limit headers every real response
 *  carries. `extra` lands beside `data` (that is where `additional_data` lives). */
function envelope(data: unknown, extra: Record<string, unknown> = {}, status = 200): Response {
  return new Response(JSON.stringify({ success: true, data, ...extra }), {
    status,
    headers: QUOTA_HEADERS,
  });
}

interface StubOpts {
  notes?: (call: Recorded) => Response;
  activities?: (call: Recorded) => Response;
  activityCreate?: (call: Recorded) => Response;
  deal?: (call: Recorded) => Response;
}

/** Routes BY ORIGIN. Records every Pipedrive request; a write with no
 *  handler throws, as does any path this file does not know. */
function stubPipedrive(opts: StubOpts = {}): Recorded[] {
  const calls: Recorded[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("pipedrive.com")) return previous(input as RequestInfo, init);
    const text = init?.body ? String(init.body) : null;
    const call: Recorded = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      raw: text,
    };
    calls.push(call);
    if (call.method !== "GET") {
      if (call.path.endsWith("/activities") && opts.activityCreate) return opts.activityCreate(call);
      throw new Error(`unexpected Pipedrive write: ${call.method} ${call.path}`);
    }
    if (call.path.endsWith("/notes")) return (opts.notes ?? (() => envelope(null)))(call);
    if (/\/deals\/\d+\/activities$/.test(call.path)) {
      return (opts.activities ?? (() => envelope(null)))(call);
    }
    if (/\/deals\/\d+$/.test(call.path)) return (opts.deal ?? (() => envelope(null)))(call);
    throw new Error(`unexpected Pipedrive path: ${call.path}`);
  });
  return calls;
}

const USER = 1000107;
const DAY = "2026-10-02";

/** A `/notes` row as v1 serialises it (fixtures/ac-notes.json shape). */
function rawNote(id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    user_id: USER,
    deal_id: 801531,
    person_id: 583940,
    org_id: 561074,
    content: `<p>Reply body: note ${id}</p>`,
    add_time: "2026-10-02 14:05:09",
    update_time: "2026-10-02 14:05:09",
    active_flag: true,
    ...extra,
  };
}

const paging = (start: number, more: boolean, next?: number) => ({
  additional_data: {
    pagination: { start, limit: 100, more_items_in_collection: more, ...(next === undefined ? {} : { next_start: next }) },
  },
});

// ── PDN-U-001: listNotes ─────────────────────────────────────────────────────

describe("listNotes", () => {
  it("PDN-U-001: query shape, paging parse, add_time normalised, active_flag:false dropped", async () => {
    const calls = stubPipedrive({
      notes: () =>
        envelope(
          [
            rawNote(1042741),
            rawNote(1042653, { active_flag: false }),
            rawNote(1042800, { person_id: { value: 583941, name: "D. O." } }),
            rawNote(1042801, { deal_id: null }),
            { ...rawNote(0), id: "1042802" },
            rawNote(1042803, { add_time: "2026-10-02T14:05:09Z", content: null }),
          ],
          paging(100, true, 200),
        ),
    });

    const res = await listNotes(h.env, { userId: USER, day: DAY, start: 100, limit: 100 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The request: spec §6.1's exact query, token as ?api_token=, v1 path.
    expect(calls).toHaveLength(1);
    const [c] = calls;
    expect(c.method).toBe("GET");
    expect(c.path).toBe("/api/v1/notes");
    expect(c.body).toBeNull();
    expect(Object.fromEntries(c.query)).toEqual({
      user_id: String(USER),
      start_date: DAY,
      end_date: DAY,
      sort: "add_time ASC",
      start: "100",
      limit: "100",
      api_token: PIPEDRIVE_TOKEN,
    });

    // The rows: the deleted one, the deal-less one and the string-id one are
    // gone; the object person_id is flattened; the stamp is ISO Z.
    expect(res.data.notes.map((n) => n.id)).toEqual([1042741, 1042800, 1042803]);
    expect(res.data.notes[0]).toEqual({
      id: 1042741,
      deal_id: 801531,
      person_id: 583940,
      content: "<p>Reply body: note 1042741</p>",
      add_time: "2026-10-02T14:05:09Z",
      active_flag: true,
    });
    expect(res.data.notes[1].person_id).toBe(583941);
    // Already-ISO passes through; a null content is an empty string.
    expect(res.data.notes[2]).toMatchObject({ add_time: "2026-10-02T14:05:09Z", content: "" });

    // The cursor, parsed exactly like listDealsByOwner.
    expect(res.data.more).toBe(true);
    expect(res.data.next_start).toBe(200);
  });

  it("PDN-U-001b: the last page, an empty day, and the quota headers reach the cache", async () => {
    stubPipedrive({
      notes: (c) => (c.query.get("start") === "0" ? envelope([rawNote(5)], paging(0, false)) : envelope(null)),
    });

    const last = await listNotes(h.env, { userId: USER, day: DAY, start: 0, limit: 100 });
    expect(last).toEqual({
      ok: true,
      data: { notes: [expect.objectContaining({ id: 5 })], more: false, next_start: null, raw_count: 1 },
    });

    const empty = await listNotes(h.env, { userId: USER, day: DAY, start: 100, limit: 100 });
    expect(empty).toEqual({ ok: true, data: { notes: [], more: false, next_start: null, raw_count: 0 } });

    // Surfaced for the audit's quota gate: the daily pair AND the burst pair.
    expect(await readQuota(h.env)).toMatchObject({
      daily_limit: 5090000,
      daily_remaining: 3611000,
      window_limit: 80,
      window_remaining: 79,
    });
  });

  it("PDN-U-001c: a 429 is retryable, a 401 is terminal, neither throws or prints the URL", async () => {
    stubPipedrive({ notes: () => new Response("slow down", { status: 429, headers: QUOTA_HEADERS }) });
    expect(await listNotes(h.env, { userId: USER, day: DAY, start: 0, limit: 100 })).toEqual({
      ok: false,
      detail: "pipedrive_429: slow down",
      retryable: true,
    });

    vi.unstubAllGlobals();
    stubPipedrive({ notes: () => new Response('{"success":false,"error":"unauthorized"}', { status: 401 }) });
    const bad = await listNotes(h.env, { userId: USER, day: DAY, start: 0, limit: 100 });
    expect(bad).toMatchObject({ ok: false, retryable: false });
    if (!bad.ok) expect(bad.detail).not.toContain(PIPEDRIVE_TOKEN);
  });

  it("PDN-U-001d (F18): error text that echoes our request -- a thrown fetch naming the URL, a 500 body reflecting it -- loses the token and the host before it becomes `detail`", async () => {
    const SECRETS = [PIPEDRIVE_TOKEN, "api_token", "/api/v1", "pipedrive.com"];
    const hrefOf = (input: RequestInfo | URL) => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    let href = "";
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      href = hrefOf(input);
      throw new TypeError(`request to ${href} failed, reason: connect ECONNREFUSED`);
    });
    const down = await listNotes(h.env, { userId: USER, day: DAY, start: 0, limit: 100 });
    expect(href).toContain(`api_token=${PIPEDRIVE_TOKEN}`);
    expect(down).toMatchObject({ ok: false, retryable: true });
    if (!down.ok) {
      expect(down.detail).toBe("pipedrive_unreachable: TypeError: request to <pipedrive-url> failed, reason: connect ECONNREFUSED");
      for (const s of SECRETS) expect(down.detail).not.toContain(s);
    }

    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
      new Response(JSON.stringify({ success: false, error: `upstream refused ${hrefOf(input)}` }), { status: 500, headers: QUOTA_HEADERS }));
    const reflected = await listNotes(h.env, { userId: USER, day: DAY, start: 0, limit: 100 });
    expect(reflected).toMatchObject({ ok: false, retryable: true });
    if (!reflected.ok) {
      expect(reflected.detail).toBe('pipedrive_500: {"success":false,"error":"upstream refused <pipedrive-url>"}');
      for (const s of SECRETS) expect(reflected.detail).not.toContain(s);
    }

    // The scrubber alone: a token inside a URL, a bare token, and text with neither.
    expect(scrub("GET https://x.pipedrive.com/api/v1/notes?user_id=1&api_token=abc123&start=0 -> 502")).toBe("GET <pipedrive-url> -> 502");
    expect(scrub("api_token=abc123 trailing")).toBe("api_token=[redacted] trailing");
    expect(scrub("fetch failed")).toBe("fetch failed");
  });
});

// ── PDN-U-002: listDealActivities ────────────────────────────────────────────

describe("listDealActivities", () => {
  it("PDN-U-002: GET /deals/:id/activities?start=0&limit=100, rows reduced, data:null -> []", async () => {
    const calls = stubPipedrive({
      activities: () =>
        envelope([
          {
            id: 9120331,
            subject: "Lead Gave Availability - Book ASAP",
            type: "task",
            due_date: "2026-10-02",
            due_time: "09:00",
            user_id: 10000121,
            deal_id: 801492,
            add_time: "2026-10-02 14:40:12",
            done: true,
            marked_as_done_time: "2026-10-02 15:00:00",
          },
          { id: 9120332, subject: "Call to Book", type: "task", user_id: { id: 10000121 }, add_time: "2026-10-02 14:41:00", done: 0 },
          { subject: "no id, dropped" },
        ]),
    });

    const res = await listDealActivities(h.env, 801492);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/api/v1/deals/801492/activities", body: null });
    expect(Object.fromEntries(calls[0].query)).toEqual({ start: "0", limit: "100", api_token: PIPEDRIVE_TOKEN });

    expect(res).toEqual({
      ok: true,
      data: { complete: true, activities: [
        {
          id: 9120331,
          subject: "Lead Gave Availability - Book ASAP",
          type: "task",
          due_date: "2026-10-02",
          due_time: "09:00",
          user_id: 10000121,
          add_time: "2026-10-02T14:40:12Z",
          done: true,
        },
        {
          id: 9120332,
          subject: "Call to Book",
          type: "task",
          due_date: null,
          due_time: null,
          user_id: 10000121,
          add_time: "2026-10-02T14:41:00Z",
          done: false,
        },
      ] },
    });

    // A deal with no activities at all: v1 says `data: null`.
    vi.unstubAllGlobals();
    stubPipedrive({ activities: () => envelope(null) });
    expect(await listDealActivities(h.env, 801531)).toEqual({ ok: true, data: { activities: [], complete: true } });
  });

  it("PDN-U-002b: a 5xx is retryable and a 404 is terminal", async () => {
    stubPipedrive({ activities: () => new Response("upstream", { status: 503 }) });
    expect(await listDealActivities(h.env, 1)).toMatchObject({ ok: false, retryable: true });
    vi.unstubAllGlobals();
    stubPipedrive({ activities: () => new Response('{"success":false,"error":"not found"}', { status: 404 }) });
    expect(await listDealActivities(h.env, 1)).toMatchObject({ ok: false, retryable: false, detail: expect.stringContaining("pipedrive_404") });
  });
});

// ── PDN-U-003: createActivity ────────────────────────────────────────────────

describe("createActivity", () => {
  const INPUT = {
    subject: "Call to Book",
    type: "task",
    due_date: "2026-10-02",
    user_id: 10000121,
    deal_id: 801531,
    person_id: 583940,
    note: "Outbound Deck audit: PHONE_REQUEST; verbatim: Call me at 555-0134; AC reply status: none",
  };

  it("PDN-U-003: POST /activities passes the body through in spec §5.8 order", async () => {
    const calls = stubPipedrive({ activityCreate: () => envelope({ id: 9120402, subject: "Call to Book" }) });

    expect(await createActivity(h.env, INPUT)).toEqual({ ok: true, data: 9120402 });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/v1/activities" });
    expect(Object.fromEntries(calls[0].query)).toEqual({ api_token: PIPEDRIVE_TOKEN });
    // Byte-for-byte: the keys, their order, and nothing else.
    expect(calls[0].raw).toBe(JSON.stringify(INPUT));
    expect(Object.keys(calls[0].body ?? {})).toEqual([
      "subject", "type", "due_date", "user_id", "deal_id", "person_id", "note",
    ]);
  });

  it("PDN-U-003b: person_id is OMITTED when null or absent; due_time rides when given", async () => {
    const calls = stubPipedrive({ activityCreate: () => envelope({ id: 1 }) });

    await createActivity(h.env, { ...INPUT, person_id: null });
    expect(calls[0].body).not.toHaveProperty("person_id");
    expect(Object.keys(calls[0].body ?? {})).toEqual(["subject", "type", "due_date", "user_id", "deal_id", "note"]);

    const { person_id: _omitted, ...without } = INPUT;
    await createActivity(h.env, without);
    expect(calls[1].body).not.toHaveProperty("person_id");

    await createActivity(h.env, { ...INPUT, due_time: "09:30" });
    expect(Object.keys(calls[2].body ?? {})).toEqual([
      "subject", "type", "due_date", "due_time", "user_id", "deal_id", "person_id", "note",
    ]);
  });

  it("PDN-U-003c: a 200 without an id is TERMINAL -- retrying would create a second task", async () => {
    stubPipedrive({ activityCreate: () => envelope({}) });
    expect(await createActivity(h.env, INPUT)).toEqual({
      ok: false,
      detail: "pipedrive_activity_no_id",
      retryable: false,
    });
  });

  it("PDN-U-003d: a success:false 200 is terminal; a 500 is retryable; nothing throws", async () => {
    stubPipedrive({
      activityCreate: () => new Response('{"success":false,"error":"due_date is invalid"}', { status: 200 }),
    });
    expect(await createActivity(h.env, INPUT)).toEqual({
      ok: false,
      detail: "pipedrive_rejected: due_date is invalid",
      retryable: false,
    });
    vi.unstubAllGlobals();
    stubPipedrive({ activityCreate: () => new Response("boom", { status: 500 }) });
    expect(await createActivity(h.env, INPUT)).toMatchObject({ ok: false, retryable: true });
  });

  it("PDN-U-003e: an unset token fails closed before any request", async () => {
    const calls = stubPipedrive({ activityCreate: () => envelope({ id: 1 }) });
    const res = await createActivity({ ...h.env, PIPEDRIVE_API_TOKEN: undefined }, INPUT);
    expect(res).toEqual({ ok: false, detail: "pipedrive_unconfigured", retryable: true });
    expect(calls).toHaveLength(0);
  });
});

// ── PDN-U-004: getDealLite and pipedriveDealUrl ──────────────────────────────

describe("getDealLite", () => {
  it("PDN-U-004: GET /deals/:id, user_id/person_id objects flattened, the rest ignored", async () => {
    const calls = stubPipedrive({
      deal: () =>
        envelope({
          id: 801531,
          title: "Dana Okafor — Demo Held",
          pipeline_id: 63,
          stage_id: 251,
          status: "open",
          user_id: { id: 1000107, name: "Adam Stone", value: 1000107 },
          person_id: { name: "Dana Okafor", value: 583940, email: [{ value: "d@a.com" }] },
          org_id: { value: 561074 },
          value: 0,
        }),
    });

    expect(await getDealLite(h.env, 801531)).toEqual({
      ok: true,
      data: { id: 801531, pipeline_id: 63, stage_id: 251, status: "open", person_id: 583940 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/api/v1/deals/801531", body: null });
    expect(Object.fromEntries(calls[0].query)).toEqual({ api_token: PIPEDRIVE_TOKEN });
  });

  it("PDN-U-004b: numeric refs, missing fields, and a deleted deal", async () => {
    stubPipedrive({ deal: () => envelope({ id: 7, person_id: 9, status: "lost" }) });
    expect(await getDealLite(h.env, 7)).toEqual({
      ok: true,
      data: { id: 7, pipeline_id: null, stage_id: null, status: "lost", person_id: 9 },
    });

    // A 200 with no deal in it is terminal: the indexer counts the attempt
    // rather than retrying a lookup that will answer the same way forever.
    vi.unstubAllGlobals();
    stubPipedrive({ deal: () => envelope(null) });
    expect(await getDealLite(h.env, 8)).toEqual({
      ok: false,
      detail: "pipedrive_deal_missing: 8",
      retryable: false,
    });

    vi.unstubAllGlobals();
    stubPipedrive({ deal: () => new Response('{"success":false,"error":"Deal not found"}', { status: 404 }) });
    expect(await getDealLite(h.env, 9)).toMatchObject({ ok: false, retryable: false });
  });

  it("PDN-U-004c: pipedriveDealUrl is the UI deep link, built from the default host, no token", () => {
    const url = pipedriveDealUrl(801531);
    expect(url).toBe("https://example-co.pipedrive.com/deal/801531");
    expect(url).toBe(`${new URL(PIPEDRIVE_API_BASE_DEFAULT).origin}/deal/801531`);
    expect(url).not.toContain("api_token");
    expect(url).not.toContain("/api/v1");
    // And it ignores the base override, which points at a local stub.
    expect(h.env.PIPEDRIVE_API_BASE ?? "").not.toContain("/deal/");
  });
});
