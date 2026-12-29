// SLA-U-011 — Breach list ordering, cap 200, field shape and token-free
// pipedrive_url (computeSla pure + GET /api/sla route). Independent QA test for
// TASK-005-128 against origin/master 12f7a30.
//
// Ordering rule pinned from src/sla.ts L114-120 (matches spec §4.3 "sorted by
// latency desc (unanswered first, by age)"):
//   1. unanswered rows (first_reply_at === null) before every answered row;
//   2. among unanswered: open_hours DESC (oldest inbound first);
//   3. among answered: latency_hours DESC;
//   4. the comparator reads the ROUNDED 0.1h values, so rows that round equal are
//      ties and keep input (window-filtered rollupRows) order — Array.prototype.sort
//      is stable on Node 20.
// Cap pinned from L133: `breaches.slice(0, SLA_BREACH_CAP)` AFTER the sort, so the
// 200 highest-ranked rows survive (all unanswered first, then the longest answered
// latencies); the dropped rows are the shortest answered latencies, or, when the
// unanswered alone exceed 200, the youngest unanswered.
// Matrix rows: EC-011 (unanswered listed first), EC-021 (205 → 200, order
// preserved), EC-024 (token leakage), IE-008 (deal link = pipedrive_url).
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeSla } from "../sla";
import type { SlaBreach } from "../sla";
import { pipedriveDealUrl } from "../pipedrive";
import { SLA_BREACH_CAP, UNMAPPED_LANE } from "../types";
import type { SdrAcDealRollup } from "../types";
import { createAuthHarness } from "./helpers/auth";
import type { AuthHarness } from "./helpers/auth";

const T = new Date("2026-10-05T12:00:00Z");
const HOUR = 3_600_000;
const TENTH = HOUR / 10; // 0.1h in ms, so latencies land exactly on the 0.1h grid
/** ISO timestamp `ms` milliseconds before T. */
function before(ms: number): string { return new Date(T.getTime() - ms).toISOString(); }
function ago(hours: number): string { return before(hours * HOUR); }

const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
  { key: "inlu", label: "Inlu" },
];

function row(n: number, inbound: string, reply: string | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id: n, lane, lane_source: "pipeline", campaign: "westpeak-q4",
    first_inbound_at: inbound, first_inbound_head: "Initial inbound reply",
    first_reply_at: reply, first_reply_head: reply ? `Scenario E reply (deal ${n})` : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: 12, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 1, pd_looked_up_at: inbound, updated_at: inbound, ...extra,
  };
}
/** Answered breach: inbound `inboundAgoMs` before T, reply `latencyMs` later. */
function answered(n: number, inboundAgoMs: number, latencyMs: number, lane = "westi"): SdrAcDealRollup {
  return row(n, before(inboundAgoMs), before(inboundAgoMs - latencyMs), lane);
}
/** Unanswered breach: inbound `openMs` before T, no reply. */
function open(n: number, openMs: number, lane = "westi"): SdrAcDealRollup {
  return row(n, before(openMs), null, lane);
}
function ids(list: SlaBreach[]): number[] { return list.map((b) => b.deal_id); }
/** Deterministic shuffle (LCG) so a failure is reproducible. */
function shuffled<T>(list: T[], seed = 7): T[] {
  const out = [...list]; let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = s % (i + 1); [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const ANSWERED_KEYS = ["deal_id", "lane", "inbound_at", "first_reply_at", "latency_hours", "reply_head", "pipedrive_url"];
const UNANSWERED_KEYS = ["deal_id", "lane", "inbound_at", "first_reply_at", "latency_hours", "open_hours", "reply_head", "pipedrive_url"];
const DEAL_URL = (id: number) => `https://example-co.pipedrive.com/deal/${id}`;

/** A 205-breach fixture: 3 unanswered (open 100h / 30h / 5h) + 202 answered with
 *  distinct latencies 4.1h .. 24.2h (deal 10_000+i has latency (41+i)/10 h). */
function fixture205(): SdrAcDealRollup[] {
  const rows: SdrAcDealRollup[] = [];
  for (let i = 0; i < 202; i++) rows.push(answered(10_000 + i, 2 * 24 * HOUR + i * 60_000, (41 + i) * TENTH));
  rows.push(open(20_001, 5 * HOUR), open(20_002, 30 * HOUR), open(20_003, 100 * HOUR));
  return rows;
}
/** Expected ordering for fixture205 before the cap: 20_003, 20_002, 20_001, then 10_201 .. 10_000. */
function expected205(): number[] {
  const out = [20_003, 20_002, 20_001];
  for (let i = 201; i >= 0; i--) out.push(10_000 + i);
  return out;
}

describe("SLA-U-011 computeSla breaches — ordering rule", () => {
  it("SLA-U-011 unanswered rows come first, oldest open first; then answered by latency desc", () => {
    const rows = [
      answered(1, 24 * HOUR, 5 * HOUR),         // latency 5.0
      open(2, 4.5 * HOUR),                      // open 4.5
      answered(3, 48 * HOUR, 30 * HOUR),        // latency 30.0
      open(4, 50 * HOUR),                       // open 50.0
      answered(5, 6 * HOUR, 4.1 * HOUR, "plqi"), // latency 4.1
      open(6, 9 * HOUR, "plqi"),                // open 9.0
      answered(7, 30 * HOUR, 12 * HOUR, ""),    // latency 12.0, blank lane -> unmapped
      row(8, ago(2), null),                     // open 2h -> NOT a breach (carrier only)
      row(9, ago(20), ago(16)),                 // exactly 4.0h -> NOT a breach (carrier only)
    ];
    const list = computeSla(rows, lanes, T, 7).breaches;
    expect(ids(list)).toEqual([4, 6, 2, 3, 7, 1, 5]);
    expect(list.slice(0, 3).map((b) => b.open_hours)).toEqual([50, 9, 4.5]);
    expect(list.slice(3).map((b) => b.latency_hours)).toEqual([30, 12, 5, 4.1]);
    expect(list.slice(0, 3).every((b) => b.first_reply_at === null)).toBe(true);
    expect(list.slice(3).every((b) => b.first_reply_at !== null)).toBe(true);
  });

  it("SLA-U-011 the ordering is independent of input order, lane, deal_id and inbound time", () => {
    const rows = [
      answered(900, 24 * HOUR, 5 * HOUR), open(1, 4.5 * HOUR), answered(500, 48 * HOUR, 30 * HOUR),
      open(999, 50 * HOUR), answered(2, 6 * HOUR, 4.1 * HOUR, "plqi"), open(3, 9 * HOUR, "inlu"),
    ];
    const base = ids(computeSla(rows, lanes, T, 7).breaches);
    expect(base).toEqual([999, 3, 1, 500, 900, 2]);
    expect(ids(computeSla([...rows].reverse(), lanes, T, 7).breaches)).toEqual(base);
    expect(ids(computeSla(shuffled(rows, 3), lanes, T, 7).breaches)).toEqual(base);
    expect(ids(computeSla(shuffled(rows, 11), lanes, T, 14).breaches)).toEqual(base);
  });

  it("SLA-U-011 an unanswered breach barely over 4h still precedes an answered breach of 100h", () => {
    const rows = [answered(1, 120 * HOUR, 100 * HOUR), open(2, 4 * HOUR + 6 * 60_000)]; // open 4.1h
    const list = computeSla(rows, lanes, T, 7).breaches;
    expect(ids(list)).toEqual([2, 1]);
    expect(list[0].open_hours).toBe(4.1);
    expect(list[1].latency_hours).toBe(100);
  });

  it("SLA-U-011 ties are decided on the ROUNDED 0.1h value and keep input order (stable sort)", () => {
    // 5.04h and 5.01h both round to 5.0 -> tie -> input order preserved.
    const a = answered(1, 24 * HOUR, 5.04 * HOUR);
    const b = answered(2, 30 * HOUR, 5.01 * HOUR);
    // 9.02h open and 9.03h open both round to 9.0 -> tie among unanswered.
    const c = open(3, 9.02 * HOUR);
    const d = open(4, 9.03 * HOUR);
    const forward = computeSla([a, b, c, d], lanes, T, 7).breaches;
    expect(ids(forward)).toEqual([3, 4, 1, 2]);
    expect(forward.map((x) => x.open_hours ?? x.latency_hours)).toEqual([9, 9, 5, 5]);
    const backward = computeSla([b, a, d, c], lanes, T, 7).breaches;
    expect(ids(backward)).toEqual([4, 3, 2, 1]);
    // A clear 0.1h difference is NOT a tie: 5.06h -> 5.1 beats 5.04h -> 5.0 regardless of input order.
    const e = answered(5, 24 * HOUR, 5.06 * HOUR);
    expect(ids(computeSla([a, e], lanes, T, 7).breaches)).toEqual([5, 1]);
    expect(ids(computeSla([e, a], lanes, T, 7).breaches)).toEqual([5, 1]);
  });
});

describe("SLA-U-011 computeSla breaches — cap 200", () => {
  it("SLA-U-011 SLA_BREACH_CAP is 200", () => {
    expect(SLA_BREACH_CAP).toBe(200);
  });

  it("SLA-U-011 205 breaches -> exactly 200 rows: all unanswered + the 197 longest answered; the 5 shortest latencies are dropped (EC-021)", () => {
    const result = computeSla(fixture205(), lanes, T, 7);
    expect(result.overall.breaching).toBe(205);   // the COUNT is not capped
    expect(result.overall.inbound).toBe(205);
    expect(result.breaches).toHaveLength(200);
    expect(ids(result.breaches)).toEqual(expected205().slice(0, 200));
    const dropped = [10_000, 10_001, 10_002, 10_003, 10_004]; // latencies 4.1 .. 4.5
    for (const id of dropped) expect(ids(result.breaches)).not.toContain(id);
    expect(result.breaches[199]).toMatchObject({ deal_id: 10_005, latency_hours: 4.6 });
    expect(result.breaches[0]).toMatchObject({ deal_id: 20_003, open_hours: 100, first_reply_at: null });
  });

  it("SLA-U-011 which 200 survive does not depend on input order (sort happens before the cap)", () => {
    const base = computeSla(fixture205(), lanes, T, 7).breaches;
    for (const seed of [1, 2, 3]) {
      const other = computeSla(shuffled(fixture205(), seed), lanes, T, 7).breaches;
      expect(other).toStrictEqual(base);
    }
    expect(computeSla([...fixture205()].reverse(), lanes, T, 14).breaches).toStrictEqual(base);
  });

  it("SLA-U-011 more than 200 unanswered -> the 200 OLDEST survive; the youngest are dropped", () => {
    // deal 30_000+i open (41+i)/10 h; i = 0..202 -> 203 unanswered breaches
    const rows: SdrAcDealRollup[] = [];
    for (let i = 0; i < 203; i++) rows.push(open(30_000 + i, (41 + i) * TENTH));
    rows.push(answered(40_000, 48 * HOUR, 40 * HOUR)); // a 40h answered breach, ranked AFTER every unanswered one
    const result = computeSla(shuffled(rows), lanes, T, 7);
    expect(result.overall.breaching).toBe(204);
    expect(result.breaches).toHaveLength(200);
    const want: number[] = [];
    for (let i = 202; i >= 3; i--) want.push(30_000 + i);
    expect(ids(result.breaches)).toEqual(want);
    expect(ids(result.breaches)).not.toContain(40_000);
    expect(result.breaches[0].open_hours).toBe(24.3);
    expect(result.breaches[199].open_hours).toBe(4.4);
  });

  it("SLA-U-011 at or below the cap nothing is dropped and rows are identical to the uncapped ordering", () => {
    const all = fixture205();
    const uncapped = expected205();
    // exactly 200 breaches: the 200 input rows that would survive anyway
    const exactly200 = all.filter((r) => !uncapped.slice(200).includes(r.deal_id));
    const r200 = computeSla(exactly200, lanes, T, 7);
    expect(r200.breaches).toHaveLength(200);
    expect(r200.overall.breaching).toBe(200);
    expect(ids(r200.breaches)).toEqual(uncapped.slice(0, 200));
    // 199 breaches -> 199 rows
    const r199 = computeSla(exactly200.filter((r) => r.deal_id !== 10_005), lanes, T, 7);
    expect(r199.breaches).toHaveLength(199);
    expect(ids(r199.breaches)).toEqual(uncapped.slice(0, 200).filter((id) => id !== 10_005));
    // The first 200 rows of the 205 case are deep-equal, row by row, to the 200 case.
    const r205 = computeSla(all, lanes, T, 7);
    expect(r205.breaches).toStrictEqual(r200.breaches);
    // 7 breaches -> 7 rows, every row present once
    const small = all.slice(0, 4).concat(all.slice(-3));
    const r7 = computeSla(small, lanes, T, 7).breaches;
    expect(r7).toHaveLength(7);
    expect(new Set(ids(r7)).size).toBe(7);
  });
});

describe("SLA-U-011 computeSla breaches — field shape", () => {
  it("SLA-U-011 answered breach row has EXACTLY the seven spec §4.3 keys in code order, no open_hours", () => {
    const src = row(801466, "2026-10-01T06:12:00Z", "2026-10-03T18:05:00Z", "westi", {
      first_reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied…",
      campaign: "westi-oct", first_inbound_head: "Initial inbound reply from X",
    });
    const [b] = computeSla([src], lanes, T, 7).breaches;
    expect(Object.keys(b)).toEqual(ANSWERED_KEYS);
    expect(b).toStrictEqual({
      deal_id: 801466,
      lane: "westi",
      inbound_at: "2026-10-01T06:12:00Z",
      first_reply_at: "2026-10-03T18:05:00Z",
      latency_hours: 59.9,
      reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied…",
      pipedrive_url: "https://example-co.pipedrive.com/deal/801466",
    });
    expect("open_hours" in b).toBe(false);
    for (const absent of ["campaign", "head", "first_inbound_at", "first_inbound_head", "first_reply_head", "lane_source", "pd_status", "updated_at"]) {
      expect(absent in b).toBe(false);
    }
    expect(typeof b.deal_id).toBe("number");
    expect(JSON.stringify(b)).toBe(
      '{"deal_id":801466,"lane":"westi","inbound_at":"2026-10-01T06:12:00Z","first_reply_at":"2026-10-03T18:05:00Z",' +
      '"latency_hours":59.9,"reply_head":"Scenario E (r331-P1-B6): Recent contact. Prospect replied…",' +
      '"pipedrive_url":"https://example-co.pipedrive.com/deal/801466"}',
    );
  });

  it("SLA-U-011 unanswered breach row has EXACTLY the eight keys: nulls for reply fields plus open_hours", () => {
    const src = row(801609, ago(9.7), null, "plqi", { campaign: "plqi-oct" });
    const [b] = computeSla([src], lanes, T, 7).breaches;
    expect(Object.keys(b)).toEqual(UNANSWERED_KEYS);
    expect(b).toStrictEqual({
      deal_id: 801609,
      lane: "plqi",
      inbound_at: ago(9.7),
      first_reply_at: null,
      latency_hours: null,
      open_hours: 9.7,
      reply_head: null,
      pipedrive_url: "https://example-co.pipedrive.com/deal/801609",
    });
    expect("campaign" in b).toBe(false);
    expect(JSON.parse(JSON.stringify(b))).toStrictEqual(b); // nulls survive serialisation, nothing is undefined
  });

  it("SLA-U-011 reply_head is first_reply_head verbatim on answered rows, and null (key present) when the head is missing", () => {
    const withHead = row(1, ago(30), ago(20), "westi", { first_reply_head: "Reply sent · Instantly send ID 42 <b>&amp;</b>" });
    const noHead = row(2, ago(31), ago(21), "westi", { first_reply_head: null });
    const list = computeSla([withHead, noHead], lanes, T, 7).breaches;
    expect(list.map((b) => b.reply_head)).toEqual(["Reply sent · Instantly send ID 42 <b>&amp;</b>", null]);
    expect(Object.keys(list[1])).toEqual(ANSWERED_KEYS);
  });

  it("SLA-U-011 unanswered row never carries a head even if the rollup has a stale first_reply_head", () => {
    const stale = row(3, ago(12), null, "westi", { first_reply_head: "stale head" });
    const [b] = computeSla([stale], lanes, T, 7).breaches;
    expect(b.reply_head).toBeNull();
    expect(Object.keys(b)).toEqual(UNANSWERED_KEYS);
  });

  it("SLA-U-011 a rollup whose first_reply_at is not after the inbound is reported as unanswered (first_reply_at null in the row)", () => {
    // carrier of U-003's rule, pinned here only for the SHAPE it produces
    const same = row(4, ago(12), ago(12));
    const earlier = row(5, ago(13), ago(14));
    const list = computeSla([same, earlier], lanes, T, 7).breaches;
    expect(ids(list)).toEqual([5, 4]);
    for (const b of list) {
      expect(Object.keys(b)).toEqual(UNANSWERED_KEYS);
      expect(b.first_reply_at).toBeNull();
      expect(b.latency_hours).toBeNull();
    }
    expect(list.map((b) => b.open_hours)).toEqual([13, 12]);
  });

  it("SLA-U-011 lane is the rollup lane; blank lane falls back to 'unmapped'; an unknown key folds into 'unmapped' (F29)", () => {
    const list = computeSla([
      open(1, 10 * HOUR, ""), open(2, 9 * HOUR, "unmapped"), open(3, 8 * HOUR, "zzz-not-a-lane"), open(4, 7 * HOUR, "inlu"),
    ], lanes, T, 7).breaches;
    expect(list.map((b) => b.lane)).toEqual([UNMAPPED_LANE, "unmapped", UNMAPPED_LANE, "inlu"]); // F29: unknown key folds
    expect(list.every((b) => typeof b.lane === "string" && b.lane.length > 0)).toBe(true);
  });

  it("SLA-U-011 inbound_at is the rollup first_inbound_at string verbatim (not re-serialised)", () => {
    const [b] = computeSla([row(1, "2026-10-04T01:02:03Z", null)], lanes, T, 7).breaches;
    expect(b.inbound_at).toBe("2026-10-04T01:02:03Z");
    const [c] = computeSla([row(2, "2026-10-04T01:02:03.000Z", "2026-10-04T09:02:03.000Z")], lanes, T, 7).breaches;
    expect(c.inbound_at).toBe("2026-10-04T01:02:03.000Z");
    expect(c.first_reply_at).toBe("2026-10-04T09:02:03.000Z");
    expect(c.latency_hours).toBe(8);
  });
});

describe("SLA-U-011 computeSla breaches — token-free pipedrive_url", () => {
  it("SLA-U-011 every row's pipedrive_url is exactly https://example-co.pipedrive.com/deal/<deal_id>", () => {
    const list = computeSla(fixture205(), lanes, T, 7).breaches;
    expect(list).toHaveLength(200);
    for (const b of list) {
      expect(b.pipedrive_url).toBe(DEAL_URL(b.deal_id));
      const u = new URL(b.pipedrive_url);
      expect(u.protocol).toBe("https:");
      expect(u.host).toBe("example-co.pipedrive.com");
      expect(u.pathname).toBe(`/deal/${b.deal_id}`);
      expect(u.search).toBe("");
      expect(u.hash).toBe("");
      expect(u.username).toBe("");
      expect(u.password).toBe("");
      expect(b.pipedrive_url).not.toMatch(/api_token|\?|&|\/api\/v1|token/i);
    }
  });

  it("SLA-U-011 pipedriveDealUrl is env-free: one numeric parameter, built from the default host, never from PIPEDRIVE_API_BASE", () => {
    expect(pipedriveDealUrl.length).toBe(1);
    expect(pipedriveDealUrl(801531)).toBe("https://example-co.pipedrive.com/deal/801531");
    // the deal link must not be the API base (which is /api/v1 and carries the token on requests)
    expect(pipedriveDealUrl(1)).not.toContain("/api/v1");
  });
});

describe("SLA-U-011 computeSla breaches — empty list shape", () => {
  it("SLA-U-011 no rollup rows -> breaches is exactly []", () => {
    const r = computeSla([], lanes, T, 7);
    expect(Array.isArray(r.breaches)).toBe(true);
    expect(r.breaches).toStrictEqual([]);
    expect(r.overall.breaching).toBe(0);
    expect(JSON.stringify(r)).toContain('"breaches":[]');
  });

  it("SLA-U-011 rows that are not breaches, or sit outside the window, -> breaches is exactly []", () => {
    const rows = [
      row(1, ago(2), null),                         // open 2h
      row(2, ago(20), ago(16)),                     // exactly 4.0h
      row(3, ago(10), ago(9.5)),                    // 0.5h
      row(4, ago(8 * 24), ago(8 * 24 - 50)),        // 50h breach but 8 days old -> outside the 7-day window
      row(5, before(-HOUR), null),                  // inbound in the future -> excluded
      row(6, null as unknown as string, null),      // no inbound at all
    ];
    const r7 = computeSla(rows, lanes, T, 7);
    expect(r7.breaches).toStrictEqual([]);
    expect(r7.overall.inbound).toBe(3);
    // the same 8-day-old row IS a breach on the 14-day window (carrier of U-002)
    expect(ids(computeSla(rows, lanes, T, 14).breaches)).toEqual([4]);
    expect(computeSla(rows, lanes, T, 14).breaches[0].latency_hours).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Route level: GET /api/sla through the real router with Miniflare D1, with
// PIPEDRIVE_API_BASE overridden to a token-carrying stub base. The deal links
// in the response must still be the default host with no query string.
// ---------------------------------------------------------------------------
describe("SLA-U-011 GET /api/sla — breach list through the route", () => {
  let h: AuthHarness;
  const SLOW = 60_000;
  const LEAK_BASE = "http://127.0.0.1:8089/api/v1";
  const LEAK_TOKEN = "LEAKED-PIPEDRIVE-TOKEN-5ff1";

  afterEach(async () => {
    await h?.dispose();
    vi.unstubAllGlobals();
  });

  async function seedRollups(rows: Array<{ deal_id: number; lane: string; inbound: string; reply: string | null; head: string | null }>) {
    const stmt = h.env.DB.prepare(
      "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, lane_source, campaign, first_inbound_at, first_inbound_head, " +
      "first_reply_at, first_reply_head, pd_pipeline_id, pd_status, pd_lookup_attempts, updated_at) " +
      "VALUES (?, ?, 'pipeline', 'camp', ?, 'Initial inbound reply', ?, ?, 12, 'open', 1, ?)",
    );
    for (let i = 0; i < rows.length; i += 50) {
      await h.env.DB.batch(rows.slice(i, i + 50).map((r) =>
        stmt.bind(r.deal_id, r.lane, r.inbound, r.reply, r.head, r.inbound)));
    }
  }

  async function adminCookie(): Promise<string> {
    const id = await h.seedUser({ email: "qa-sla@westpeak.example", role: "admin" });
    return h.sessionFor(id);
  }

  it("SLA-U-011 205 breaches in D1 -> 200 rows, unanswered first, exact keys, token-free links even with PIPEDRIVE_API_BASE overridden", async () => {
    h = await createAuthHarness();
    h.env.PIPEDRIVE_API_BASE = LEAK_BASE;
    h.env.PIPEDRIVE_API_TOKEN = LEAK_TOKEN;
    const now = Date.now();
    const iso = (ms: number) => new Date(now - ms).toISOString();
    const rows: Array<{ deal_id: number; lane: string; inbound: string; reply: string | null; head: string | null }> = [];
    // 202 answered breaches, latency (41+i)/10 h, inbound ~2 days ago
    for (let i = 0; i < 202; i++) {
      const inboundAgo = 2 * 24 * HOUR + i * 60_000;
      rows.push({ deal_id: 10_000 + i, lane: i % 2 ? "westi" : "plqi", inbound: iso(inboundAgo),
        reply: iso(inboundAgo - (41 + i) * TENTH), head: `Scenario E reply ${i}` });
    }
    // 3 unanswered breaches (open ~100h / 30h / 5h) + 2 non-breaches
    rows.push({ deal_id: 20_003, lane: "inlu", inbound: iso(100 * HOUR), reply: null, head: null });
    rows.push({ deal_id: 20_002, lane: "unmapped", inbound: iso(30 * HOUR), reply: null, head: null });
    rows.push({ deal_id: 20_001, lane: "bry", inbound: iso(5 * HOUR), reply: null, head: null });
    rows.push({ deal_id: 30_001, lane: "westi", inbound: iso(2 * HOUR), reply: null, head: null }); // open 2h
    rows.push({ deal_id: 30_002, lane: "westi", inbound: iso(10 * HOUR), reply: iso(9.5 * HOUR), head: "quick" }); // 0.5h
    await seedRollups(shuffled(rows, 5));
    const cookie = await adminCookie();

    const res = await h.api("GET", "/api/sla?days=7", { cookie });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { ok: boolean; overall: { breaching: number; inbound: number }; breaches: SlaBreach[] };
    expect(body.ok).toBe(true);
    expect(body.overall.inbound).toBe(207);
    expect(body.overall.breaching).toBe(205);
    expect(body.breaches).toHaveLength(200);
    expect(ids(body.breaches)).toEqual(expected205().slice(0, 200));
    expect(body.breaches.slice(0, 3).map((b) => b.lane)).toEqual(["inlu", "unmapped", "bry"]);
    for (const [i, b] of body.breaches.entries()) {
      expect(Object.keys(b)).toEqual(i < 3 ? UNANSWERED_KEYS : ANSWERED_KEYS);
      expect(b.pipedrive_url).toBe(DEAL_URL(b.deal_id));
    }
    expect(body.breaches[3]).toMatchObject({ deal_id: 10_201, latency_hours: 24.2, reply_head: "Scenario E reply 201", lane: "westi" });
    expect(body.breaches[199]).toMatchObject({ deal_id: 10_005, latency_hours: 4.6 });
    expect(body.breaches[0].open_hours).toBeGreaterThanOrEqual(100);
    expect(body.breaches[0].open_hours).toBeLessThan(100.1);
    // EC-024: nothing from the overridden base or the token reaches the wire
    expect(text).not.toContain(LEAK_TOKEN);
    expect(text).not.toContain("api_token");
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("8089");
    expect(text).not.toContain("/api/v1");
    expect((text.match(/https:\/\/example-co\.pipedrive\.com\/deal\/\d+/g) ?? []).length).toBe(200);

    // 14-day window: same list (every row is inside both windows)
    const res14 = await h.api("GET", "/api/sla?days=14", { cookie });
    expect(res14.status).toBe(200);
    const body14 = JSON.parse(await res14.text()) as { breaches: SlaBreach[] };
    expect(ids(body14.breaches)).toEqual(ids(body.breaches));
  }, SLOW);

  it("SLA-U-011 empty index -> \"breaches\":[] on the wire; a single unanswered breach -> one eight-key row", async () => {
    h = await createAuthHarness();
    h.env.PIPEDRIVE_API_BASE = LEAK_BASE;
    const cookie = await adminCookie();
    const empty = await h.api("GET", "/api/sla?days=7", { cookie });
    expect(empty.status).toBe(200);
    const emptyText = await empty.text();
    expect(emptyText).toContain('"breaches":[]');
    expect(JSON.parse(emptyText).breaches).toStrictEqual([]);

    await seedRollups([{ deal_id: 801609, lane: "plqi", inbound: new Date(Date.now() - 9.7 * HOUR).toISOString(), reply: null, head: null }]);
    const one = await h.api("GET", "/api/sla?days=7", { cookie });
    const oneBody = JSON.parse(await one.text()) as { breaches: SlaBreach[] };
    expect(oneBody.breaches).toHaveLength(1);
    expect(Object.keys(oneBody.breaches[0])).toEqual(UNANSWERED_KEYS);
    expect(oneBody.breaches[0]).toMatchObject({
      deal_id: 801609, lane: "plqi", first_reply_at: null, latency_hours: null, reply_head: null,
      pipedrive_url: "https://example-co.pipedrive.com/deal/801609",
    });
    expect(oneBody.breaches[0].open_hours).toBeGreaterThanOrEqual(9.7);
    expect(oneBody.breaches[0].open_hours).toBeLessThan(9.8);
  }, SLOW);
});
