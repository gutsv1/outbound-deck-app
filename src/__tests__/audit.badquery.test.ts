// AUD-AUDIT-U-023 -- GET /api/audit rejects bad queries and
// tolerates unknown values. Independent QA test against origin/master 12f7a30.
//
// AUD-AUDIT-U-014 already covered the headline cases (bad
// limit/before/deal_id -> 400 bad_query with field; unknown lane/intent/action
// -> 200 rows []). This id pins the EDGES the parser in handleAuditList has:
//   limit    /^\d{1,6}$/ and >= 1, else 400; Math.min(AUDIT_LIST_MAX = 100, n)
//   before   Date.parse(); NaN -> 400; normalised with toISOString(); exclusive
//   deal_id  /^\d{1,12}$/, else 400; Number()
//   order    lane, intent, action (never validated) -> deal_id -> before -> limit
//   repeats  URLSearchParams.get() = FIRST value wins
//   ""       an empty value is the same as an absent one (falsy / "" checks)
// through the real router with createAuthHarness(). Pipedrive is stubbed by
// origin (helpers/acstub.ts) and the token is set on the env, so "zero calls"
// and "the token is never echoed" are real assertions, not vacuous ones.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import { stubPipedrive, type AcCall } from "./helpers/acstub";

const LIST_MAX = 100; // AUDIT_LIST_MAX in src/audit.ts (private)
const LIST_DEFAULT = 50; // AUDIT_LIST_DEFAULT
const N = 105; // westi rows, strictly more than LIST_MAX so a clamp is observable
const BASE = Date.parse("2026-10-02T10:00:00.000Z");
const at = (i: number) => new Date(BASE + i * 1000).toISOString(); // row i's detected_at, i = 0..N-1
const T50 = at(50); // "2026-10-02T10:00:50.000Z" -- the cursor every `before` encoding must equal
const OLD = "2026-10-01T00:00:00.000Z"; // the two extra rows, older than every westi row
const DEAL_SEVEN = 7; // lane unmapped, AVAILABILITY -- the leading-zeros and alias target
const DEAL_MAX12 = 123456789012; // 12 digits, the longest deal_id the regex accepts
const TOTAL = N + 2;

let h: AuthHarness;
let admin: string;
let member: string;
let calls: AcCall[];
let printed: string[];

type Pin = Record<string, unknown>;
const pins: Pin[] = [];

const get = (qs: string, cookie: string | null = admin) => h.api("GET", `/api/audit${qs}`, { cookie });
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;
const countRows = async () =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_intent_audit").first<{ n: number }>())!.n;

/** A 400 bad_query: exact body, exact headers, and nothing secret in it. */
async function expect400(qs: string, field: "limit" | "before" | "deal_id") {
  const res = await get(qs);
  const text = await res.text();
  expect(res.status, qs).toBe(400);
  expect(res.headers.get("Content-Type"), qs).toBe("application/json");
  expect(res.headers.get("Cache-Control"), qs).toBe("no-store");
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body, qs).toEqual({ ok: false, error: "bad_query", field });
  expect(Object.keys(body).sort(), qs).toEqual(["error", "field", "ok"]);
  for (const forbidden of [PIPEDRIVE_TOKEN, "api_token", "stack", "    at ", "pipedrive.com", "SELECT", "Error:"]) {
    expect(text, `${qs} must not contain ${JSON.stringify(forbidden)}`).not.toContain(forbidden);
  }
  pins.push({ query: qs, status: 400, field });
  return body;
}

/** A 200: the documented envelope is intact whatever the filter was. */
async function expect200(qs: string) {
  const res = await get(qs);
  expect(res.status, qs).toBe(200);
  expect(res.headers.get("Cache-Control"), qs).toBe("no-store");
  const body = await bodyOf(res);
  expect(body.ok, qs).toBe(true);
  expect(body.mode.value, qs).toBe("shadow");
  expect(Array.isArray(body.rows), qs).toBe(true);
  expect(body.lanes[body.lanes.length - 1], qs).toEqual({ key: "unmapped", label: "Unmapped" });
  expect(typeof body.counts_24h.flagged, qs).toBe("number");
  expect(JSON.stringify(body), qs).not.toContain(PIPEDRIVE_TOKEN);
  pins.push({
    query: qs, status: 200, rows: body.rows.length,
    first_detected_at: body.rows[0]?.detected_at ?? null, next_before: body.next_before,
  });
  return body;
}

beforeEach(async () => {
  h = await createAuthHarness();
  // The token exists, so a GET that reached Pipedrive COULD, and a 400 that
  // echoed the env WOULD, show it. Neither must.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  calls = stubPipedrive();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  printed = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
  const ins = h.env.DB.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, " +
      "check_after, action, verbatim) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmts = [];
  for (let i = 0; i < N; i++) {
    stmts.push(ins.bind(1000 + i, "PHONE_REQUEST", 70000 + i, 583000, "westi", at(i).replace(".000Z", "Z"), at(i), at(i), "pending", `Call me ${i}`));
  }
  stmts.push(ins.bind(DEAL_SEVEN, "AVAILABILITY", 69007, 583000, "unmapped", "2026-09-30T23:00:00Z", OLD, OLD, "would_create", "Tuesday works"));
  stmts.push(ins.bind(DEAL_MAX12, "PHONE_REQUEST", 69012, 583000, "plqi", "2026-09-30T23:00:00Z", OLD, OLD, "exists", "Ring me"));
  await h.env.DB.batch(stmts);
  expect(await countRows()).toBe(TOTAL);
});

afterEach(async () => {
  // Every GET in this id reads D1 only.
  expect(calls, "Pipedrive must never be called by GET /api/audit").toHaveLength(0);
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

afterAll(() => {
  const dir = process.env.QA_EVIDENCE_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/observations.json`, JSON.stringify(pins, null, 2));
  }
});

describe("AUD-AUDIT-U-023 GET /api/audit bad-query edges", () => {
  it("AUD-AUDIT-U-023 limit boundaries: 0/00/-1/1e3/10abc/' 10 '/+10/1.0/7 digits/abc/0x10 are 400 limit; 1 and 01 give one row; 100 gives 100; 101/200/201/999999 CLAMP to 100 (handoff-008 decision 6, see observation); absent or empty is 50", async () => {
    const rowsBefore = await countRows();
    for (const bad of ["0", "00", "-1", "1e3", "10abc", "%2010%20", "%2B10", "1.0", "1000000", "abc", "0x10", "%E2%91%A0"]) {
      await expect400(`?limit=${bad}`, "limit");
    }
    expect(await countRows(), "a 400 writes nothing").toBe(rowsBefore);

    for (const one of ["1", "01", "000001"]) {
      const b = await expect200(`?limit=${one}`);
      expect(b.rows.map((r: any) => r.detected_at), one).toEqual([at(N - 1)]);
      expect(b.next_before, one).toBe(at(N - 1));
    }
    const hundred = await expect200("?limit=100");
    expect(hundred.rows).toHaveLength(LIST_MAX);
    expect(hundred.rows[0].detected_at).toBe(at(N - 1));
    expect(hundred.rows[LIST_MAX - 1].detected_at).toBe(at(N - LIST_MAX));
    expect(hundred.next_before).toBe(at(N - LIST_MAX));

    // Above the max: the code clamps (Math.min(AUDIT_LIST_MAX, n)); the
    // table holds 107 rows, so an unclamped 101/200 would return more.
    for (const over of ["101", "200", "201", "999999"]) {
      const b = await expect200(`?limit=${over}`);
      expect(b.rows, over).toHaveLength(LIST_MAX);
      expect(b.next_before, over).toBe(hundred.next_before);
      expect(b.rows.map((r: any) => r.deal_id), over).toEqual(hundred.rows.map((r: any) => r.deal_id));
    }

    for (const dflt of ["", "?limit=", "?limit", "?limit=&lane="]) {
      const b = await expect200(dflt);
      expect(b.rows, dflt).toHaveLength(LIST_DEFAULT);
      expect(b.rows[0].detected_at, dflt).toBe(at(N - 1));
      expect(b.next_before, dflt).toBe(at(N - LIST_DEFAULT));
    }
  });

  it("AUD-AUDIT-U-023 before encodings: no-ms, +00:00, +02:00, -03:00, 6-digit fraction and 'YYYY-MM-DD HH:MM:SS' all normalise to the same exclusive cursor; date-only is UTC midnight; empty is ignored; a raw unencoded '+' decodes to a space and is 400; epoch numbers, junk and out-of-range fields are 400; legacy forms are accepted (observation)", async () => {
    // Everything older than T50: westi i = 49..0 (50 rows) + the two OLD rows.
    const canonical = await expect200(`?limit=100&before=${T50}`);
    expect(canonical.rows).toHaveLength(52);
    expect(canonical.rows[0].detected_at).toBe(at(49));
    expect(canonical.rows.every((r: any) => r.detected_at < T50)).toBe(true);
    expect(canonical.rows.some((r: any) => r.detected_at === T50), "before is exclusive").toBe(false);
    expect(canonical.next_before).toBeNull();
    const ids = canonical.rows.map((r: any) => r.deal_id);

    const equivalents: Record<string, string> = {
      "no-ms": "2026-10-02T10:00:50Z",
      "+00:00 encoded": "2026-10-02T10:00:50%2B00:00",
      "+02:00 encoded": "2026-10-02T12:00:50%2B02:00",
      "-03:00": "2026-10-02T07:00:50-03:00",
      "6-digit fraction": "2026-10-02T10:00:50.000000Z",
      "space separator (encoded)": "2026-10-02%2010:00:50",
    };
    for (const [label, enc] of Object.entries(equivalents)) {
      const b = await expect200(`?limit=100&before=${enc}`);
      expect(b.rows.map((r: any) => r.deal_id), label).toEqual(ids);
    }

    // A later cursor shows exclusivity at the newest row too.
    const newest = await expect200(`?limit=100&before=${at(N - 1)}`);
    expect(newest.rows[0].detected_at).toBe(at(N - 2));

    // Date-only = UTC midnight of that day: only the two OLD rows are older.
    const dateOnly = await expect200("?before=2026-10-02");
    expect(dateOnly.rows.map((r: any) => r.deal_id).sort()).toEqual([DEAL_SEVEN, DEAL_MAX12].sort());
    expect(dateOnly.next_before).toBeNull();

    // Empty = absent.
    const empty = await expect200("?before=");
    expect(empty.rows).toHaveLength(LIST_DEFAULT);
    expect(empty.rows[0].detected_at).toBe(at(N - 1));

    // The raw '+' of an offset is a space after form decoding -> NaN -> 400.
    await expect400("?before=2026-10-02T12:00:50+02:00", "before");
    await expect400("?before=2026-10-02T10:00:50+00:00", "before");
    // Epoch numbers (ms and s) are not dates to Date.parse.
    await expect400(`?before=${Date.parse(T50)}`, "before");
    await expect400(`?before=${Math.floor(Date.parse(T50) / 1000)}`, "before");
    // Junk, out-of-range fields, and whitespace padding.
    for (const junk of ["notadate", "2026-13-45T00:00:00Z", "2026-10-02T25:00:00Z", "2026-10-02T10:00:60Z", "%202026-10-02T10:00:50Z", "2026-10-02T10:00:50Z%20", "null", "undefined", "NaN", "Infinity"]) {
      await expect400(`?before=${junk}`, "before");
    }

    // OBSERVATION: Date.parse's legacy grammar is accepted as well (spec says
    // "ISO"): a US date, RFC-1123, a bare year, even "0" (year 2000).
    const us = await expect200("?before=10/02/2026");
    expect(us.rows.map((r: any) => r.deal_id).sort()).toEqual([DEAL_SEVEN, DEAL_MAX12].sort());
    const rfc = await expect200("?before=Thu,%2001%20Oct%202026%2000:00:00%20GMT");
    expect(rfc.rows).toHaveLength(0); // OLD is exactly that instant, not before it
    for (const lenient of ["2026", "0"]) {
      const b = await expect200(`?before=${lenient}`);
      expect(b.rows, lenient).toHaveLength(0);
    }
  });

  it("AUD-AUDIT-U-023 deal_id edges: 0 is accepted and matches nothing; leading zeros are accepted and count toward the 12-digit cap; the 12-digit maximum matches; 13 digits and 2^53 are 400; negative, float, exponent, padded, signed and alphanumeric are 400; empty is ignored", async () => {
    const zero = await expect200("?deal_id=0");
    expect(zero.rows).toHaveLength(0);
    expect(zero.next_before).toBeNull();

    for (const seven of ["7", "07", "007", "000000000007"]) {
      const b = await expect200(`?deal_id=${seven}`);
      expect(b.rows.map((r: any) => r.deal_id), seven).toEqual([DEAL_SEVEN]);
      expect(b.rows[0].lane, seven).toBe("unmapped");
    }
    await expect400("?deal_id=0000000000007", "deal_id"); // 13 chars: zeros count

    const max = await expect200(`?deal_id=${DEAL_MAX12}`);
    expect(max.rows.map((r: any) => r.deal_id)).toEqual([DEAL_MAX12]);
    expect(max.rows[0].pipedrive_url).toBe(`https://example-co.pipedrive.com/deal/${DEAL_MAX12}`);

    for (const bad of ["1234567890123", "9007199254740992", "9007199254740993", "-1", "-0", "1.5", "1.0", "1e3", "%207%20", "%2B7", "7abc", "abc", "0x7", "7%00", "٧"]) {
      await expect400(`?deal_id=${bad}`, "deal_id");
    }

    const empty = await expect200("?deal_id=");
    expect(empty.rows).toHaveLength(LIST_DEFAULT);

    const known = await expect200("?deal_id=1000");
    expect(known.rows.map((r: any) => r.deal_id)).toEqual([1000]);
  });

  it("AUD-AUDIT-U-023 multiple bad params: the field reported is the first in CODE order deal_id -> before -> limit, whatever the query order; unknown lane/intent/action never pre-empt or mask a 400", async () => {
    await expect400("?deal_id=abc&before=junk&limit=0", "deal_id");
    await expect400("?limit=0&before=junk&deal_id=abc", "deal_id");
    await expect400("?before=junk&limit=0&deal_id=abc", "deal_id");
    await expect400("?limit=0&before=junk", "before");
    await expect400("?before=junk&limit=0", "before");
    await expect400("?limit=0&deal_id=7", "limit");
    await expect400("?lane=zzz&intent=zzz&action=zzz&limit=0", "limit");
    await expect400("?lane=zzz&deal_id=abc", "deal_id");
    await expect400("?lane=westi&intent=PHONE_REQUEST&action=pending&before=junk&limit=101", "before");
    // A valid deal_id with a bad before: the first bad one in code order wins.
    await expect400("?deal_id=7&before=junk&limit=abc", "before");
  });

  it("AUD-AUDIT-U-023 repeated query keys: the FIRST value wins for limit, deal_id, before and lane (URLSearchParams.get); the second is silently ignored, even when it is the bad one", async () => {
    await expect400("?limit=abc&limit=5", "limit");
    const l = await expect200("?limit=5&limit=abc");
    expect(l.rows).toHaveLength(5);
    const l2 = await expect200("?limit=1&limit=100");
    expect(l2.rows).toHaveLength(1);

    await expect400("?deal_id=abc&deal_id=7", "deal_id");
    const d = await expect200("?deal_id=7&deal_id=abc");
    expect(d.rows.map((r: any) => r.deal_id)).toEqual([DEAL_SEVEN]);
    const d2 = await expect200("?deal_id=7&deal_id=1000");
    expect(d2.rows.map((r: any) => r.deal_id)).toEqual([DEAL_SEVEN]);

    await expect400("?before=junk&before=2026-10-02", "before");
    const b = await expect200("?before=2026-10-02&before=junk");
    expect(b.rows).toHaveLength(2);

    const lane = await expect200("?lane=westi&lane=zzz");
    expect(lane.rows).toHaveLength(LIST_DEFAULT);
    expect(lane.rows.every((r: any) => r.lane === "westi")).toBe(true);
    const lane2 = await expect200("?lane=zzz&lane=westi");
    expect(lane2.rows).toHaveLength(0);
  });

  it("AUD-AUDIT-U-023 unknown values: percent-encoded, whitespace-padded, SQL-ish and 2000-char lane/intent/action are 200 with rows [] and the envelope intact; lane is case-folded (Westi matches, None/NONE/Unmapped alias) while intent/action are case-sensitive; unknown and case-variant KEYS are ignored", async () => {
    for (const unknown of [
      "?lane=%7A%7A%7A", "?lane=westi%20", "?lane=%20", "?lane=westi%00", `?lane=${"z".repeat(2000)}`,
      "?intent=phone_request", "?intent=PHONE_REQUEST%20", "?intent=Phone_Request", "?intent=OTHER",
      "?action=PENDING", "?action=Pending", "?action=%27%3B%20DROP%20TABLE%20sdr_intent_audit%3B--",
      "?lane=westi&intent=AVAILABILITY", "?lane=unmapped&intent=PHONE_REQUEST",
    ]) {
      const b = await expect200(unknown);
      expect(b.rows, unknown).toEqual([]);
      expect(b.next_before, unknown).toBeNull();
      expect(b.lanes.length, unknown).toBeGreaterThan(1);
    }
    expect(await countRows(), "the SQL-ish action was bound, not interpolated").toBe(TOTAL);

    // lane folds case; none/unmapped are the same key.
    for (const folded of ["Westi", "WESTI", "Westi"]) {
      const b = await expect200(`?lane=${folded}`);
      expect(b.rows, folded).toHaveLength(LIST_DEFAULT);
      expect(b.rows.every((r: any) => r.lane === "westi"), folded).toBe(true);
    }
    for (const alias of ["none", "None", "NONE", "unmapped", "Unmapped", "UNMAPPED"]) {
      const b = await expect200(`?lane=${alias}`);
      expect(b.rows.map((r: any) => r.deal_id), alias).toEqual([DEAL_SEVEN]);
    }
    // intent/action do not fold: the exact enum spelling is the only match.
    expect((await expect200("?intent=PHONE_REQUEST&limit=100")).rows).toHaveLength(LIST_MAX);
    expect((await expect200("?intent=AVAILABILITY")).rows.map((r: any) => r.deal_id)).toEqual([DEAL_SEVEN]);
    expect((await expect200("?action=would_create")).rows.map((r: any) => r.deal_id)).toEqual([DEAL_SEVEN]);

    // Unknown keys and case-variant keys are not the parameters; defaults apply.
    const keys = await expect200("?foo=bar&LIMIT=0&Limit=abc&DEAL_ID=abc&Before=junk&Lane=zzz&limit%20=0");
    expect(keys.rows).toHaveLength(LIST_DEFAULT);
    expect(keys.rows[0].detected_at).toBe(at(N - 1));
  });

  it("AUD-AUDIT-U-023 a 400 never echoes the token, a stack, a URL or SQL; it is no-store JSON with exactly {ok,error,field}; the session gate (401) and the admin gate (403) come before validation; zero Pipedrive calls", async () => {
    const bodies = [
      await expect400("?limit=0", "limit"),
      await expect400(`?before=${PIPEDRIVE_TOKEN}`, "before"),
      await expect400(`?deal_id=${PIPEDRIVE_TOKEN}`, "deal_id"),
      await expect400("?limit=%3Cscript%3Ealert(1)%3C/script%3E", "limit"),
      await expect400("?before=%27%3B%20DROP%20TABLE%20sdr_intent_audit%3B--", "before"),
      await expect400(`?deal_id=${"9".repeat(5000)}`, "deal_id"),
    ];
    for (const b of bodies) {
      const s = JSON.stringify(b);
      expect(s).not.toContain(PIPEDRIVE_TOKEN);
      expect(s).not.toMatch(/https?:\/\//);
      expect(s).not.toMatch(/\bat\s+\w+\s*\(/); // no stack frame
      expect(s).not.toMatch(/sdr_intent_audit|SELECT|WHERE/);
    }
    // A 400 is also silent: nothing is logged for it.
    expect(printed).toEqual([]);
    expect(await countRows()).toBe(TOTAL);

    // Gates first: a bad query from no session / a member is 401 / 403, not 400.
    const anon = await get("?limit=0&deal_id=abc&before=junk", null);
    expect(anon.status).toBe(401);
    expect((await bodyOf(anon)).error).toBe("unauthenticated");
    const mem = await get("?limit=0&deal_id=abc&before=junk", member);
    expect(mem.status).toBe(403);
    expect((await bodyOf(mem)).error).toBe("admin_required");
    const garbage = await get("?limit=0", "not-a-session-token");
    expect(garbage.status).toBe(401);
    pins.push({ query: "?limit=0&deal_id=abc&before=junk", anon: anon.status, member: mem.status, garbage_cookie: garbage.status });

    expect(calls).toHaveLength(0);
  });
});
