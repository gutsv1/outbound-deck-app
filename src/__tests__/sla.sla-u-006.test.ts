// SLA-U-006 (QA) — the `complete` flag per clarifications
// decision 4 and the empty-index shape of GET /api/sla.
//
// Rule pinned from src/sla.ts @ 12f7a30 (handleSla, lines 168-170):
//
//   indexed_to = rows.length && live?.last_add_time ? live.last_add_time : null
//   complete   = rows.length > 0
//             && live?.status === "caught_up"
//             && (backfill?.status === "done"
//                 || (!!live.seed_day && from.slice(0, 10) >= live.seed_day))
//
// `rows` = rollup rows whose first_inbound_at lies inside [now - days, now];
// `from` = the window start as ISO; `live` = cursor row `ac_notes`,
// `backfill` = cursor row `ac_backfill`. Decision 4: the live cursor seeds at
// TODAY and history before that day arrives only through the manual backfill,
// so a window is complete only when the index covers all of it: either the
// seed day is at or before the window's first day, or a backfill has finished.
//
// Fixed clock: NOW = 2026-10-05T14:40:02Z
//   days=7  -> from 2026-09-28T14:40:02Z (from-day 2026-09-28)
//   days=14 -> from 2026-09-21T14:40:02Z (from-day 2026-09-21)

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeSla, handleSla } from "../sla";
import { BACKFILL_CURSOR, LIVE_CURSOR } from "../acnotes";
import { SLA_BREACH_HOURS, UNMAPPED_LANE } from "../types";
import type { SdrLane, SdrUser } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const SLOW = 30_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date("2026-10-05T14:40:02.000Z");
const TODAY = "2026-10-05";
const LIVE_LAST_ADD = "2026-10-05T14:31:05Z";
// 0011 seeds six active lanes in this sort_order; computeSla appends unmapped.
const ACTIVE_LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"];
const ZERO = { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null };
const RESPONSE_KEYS = [
  // Fix round 5b-2 (F122, on purpose): + cursor_exists, last_run_at.
  "breach_hours", "breaches", "cap_locked", "complete", "cursor_exists", "days", "indexed_to", "lanes", "last_run_at", "ok", "overall", "window",
];

type Body = Record<string, any>;

function iso(ms: number): string { return new Date(ms).toISOString(); }
function hoursBefore(now: Date, h: number): string { return iso(now.getTime() - h * HOUR); }
function daysBefore(now: Date, d: number): string { return iso(now.getTime() - d * DAY); }

describe("SLA-U-006 — complete flag per decision 4 and empty-index shape", () => {
  let h: AuthHarness;
  let admin: SdrUser;
  let adminCookie: string;

  beforeEach(async () => {
    h = await createAuthHarness();
    const id = await h.seedUser({ email: "pedro@westpeak.example", role: "admin" });
    adminCookie = await h.sessionFor(id);
    admin = {
      id, email: "pedro@westpeak.example", name: "Seeded User", role: "admin", client_id: null,
      status: "active", google_sub: null, invited_by: null, created_at: NOW.toISOString(), last_seen_at: null,
    };
  });
  afterEach(async () => { await h.dispose(); });

  // ── seed helpers ────────────────────────────────────────────────────────

  async function seedLive(o: { status: string; seed_day: string | null; last_add_time?: string | null }) {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, last_add_time) VALUES (?, ?, 0, ?, ?, ?)",
    ).bind(LIVE_CURSOR, o.seed_day ?? TODAY, o.status, o.seed_day, o.last_add_time === undefined ? LIVE_LAST_ADD : o.last_add_time).run();
  }
  async function seedBackfill(status: string, startDay = "2026-09-21", endDay = TODAY) {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, end_day, started_by, started_at) " +
        "VALUES (?, ?, 0, ?, ?, ?, 'pedro@westpeak.example', ?)",
    ).bind(BACKFILL_CURSOR, startDay, status, startDay, endDay, NOW.toISOString()).run();
  }
  async function setBackfillStatus(status: string) {
    await h.env.DB.prepare("UPDATE sdr_ac_note_cursor SET status = ? WHERE name = ?").bind(status, BACKFILL_CURSOR).run();
  }
  async function seedRollup(deal_id: number, inboundAt: string, replyAt: string | null, lane = "westi") {
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, first_inbound_at, first_reply_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(deal_id, lane, inboundAt, replyAt, NOW.toISOString()).run();
  }
  /** Two rows inside both windows (now-2h unanswered, now-3d answered). */
  async function seedWindowRows(now = NOW) {
    await seedRollup(9001, hoursBefore(now, 2), null, "westi");
    await seedRollup(9002, daysBefore(now, 3), iso(now.getTime() - 3 * DAY + HOUR), "plqi");
  }
  async function activeLanes(): Promise<Pick<SdrLane, "key" | "label">[]> {
    const r = await h.env.DB.prepare("SELECT key, label FROM sdr_lanes WHERE active = 1 ORDER BY sort_order")
      .all<Pick<SdrLane, "key" | "label">>();
    return r.results ?? [];
  }

  // ── call helpers ────────────────────────────────────────────────────────

  /** handleSla directly, with the injectable clock (the router passes none). */
  async function sla(days: 7 | 14, now: Date = NOW): Promise<{ status: number; body: Body }> {
    const res = await handleSla(h.env, admin, new URL(`https://outbound-deck.test/api/sla?days=${days}`), now);
    return { status: res.status, body: (await res.json()) as Body };
  }
  /** The real router, real session cookie, default clock. */
  async function slaViaRouter(days: 7 | 14): Promise<{ status: number; headers: Headers; body: Body }> {
    const res = await h.api("GET", `/api/sla?days=${days}`, { cookie: adminCookie });
    return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
  }

  function expectEmptyShape(body: Body, days: 7 | 14) {
    expect(Object.keys(body).sort()).toEqual(RESPONSE_KEYS);
    expect(body.ok).toBe(true);
    expect(body.error).toBeUndefined();
    expect(body.days).toBe(days);
    expect(body.breach_hours).toBe(SLA_BREACH_HOURS);
    expect(body.indexed_to).toBeNull();
    expect(body.complete).toBe(false);
    expect(body.overall).toEqual(ZERO);
    expect(body.lanes.map((l: Body) => l.lane)).toEqual([...ACTIVE_LANES, UNMAPPED_LANE]);
    for (const lane of body.lanes) {
      expect(lane).toEqual({ lane: lane.lane, label: lane.label, ...ZERO });
      expect(typeof lane.label).toBe("string");
    }
    expect(body.lanes[body.lanes.length - 1].label).toBe("Unmapped");
    expect(body.breaches).toEqual([]);
    expect(body.cap_locked).toEqual([]);
    const from = Date.parse(body.window.from);
    const to = Date.parse(body.window.to);
    expect(Number.isFinite(from) && Number.isFinite(to)).toBe(true);
    expect(to - from).toBe(days * DAY);
    expect(JSON.stringify(body)).not.toContain("NaN");
  }

  // ═══════════════════════════════════════════════════════════════════════
  // A. Empty index (matrix EC-003, ST-003; spec §4.3 "Index empty (cron never ran)")
  // ═══════════════════════════════════════════════════════════════════════

  it("SLA-U-006 A1 pure: computeSla over no rows gives zero counts, null percentiles, every active lane plus unmapped, empty lists", async () => {
    const lanes = await activeLanes();
    expect(lanes.map((l) => l.key)).toEqual(ACTIVE_LANES);
    for (const days of [7, 14] as const) {
      const out = computeSla([], lanes, NOW, days);
      expect(out.overall).toEqual(ZERO);
      expect(out.lanes).toEqual([
        ...lanes.map((l) => ({ lane: l.key, label: l.label, ...ZERO })),
        { lane: UNMAPPED_LANE, label: "Unmapped", ...ZERO },
      ]);
      expect(out.breaches).toEqual([]);
      expect(out.cap_locked).toEqual([]);
      // computeSla itself carries no complete / indexed_to: those are handleSla's.
      expect(Object.keys(out).sort()).toEqual(["breaches", "cap_locked", "lanes", "overall"]);
    }
  });

  it("SLA-U-006 A2 router: fresh database (no rollups, no cursor rows) -> 200 with the documented empty shape, days=14", async () => {
    const cursors = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_note_cursor").first<{ n: number }>();
    const rollups = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_deal_rollup").first<{ n: number }>();
    expect(cursors?.n).toBe(0);
    expect(rollups?.n).toBe(0);

    const { status, headers, body } = await slaViaRouter(14);
    expect(status).toBe(200);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Cache-Control")).toBe("no-store");
    expectEmptyShape(body, 14);
  }, SLOW);

  it("SLA-U-006 A3 router: fresh database, days=7 -> 200 empty shape with a 7-day window", async () => {
    const { status, body } = await slaViaRouter(7);
    expect(status).toBe(200);
    expectEmptyShape(body, 7);
  }, SLOW);

  it("SLA-U-006 A4 handleSla with the fixed clock on an empty index: window is exactly [now-days, now], 200 not 503", async () => {
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      expectEmptyShape(body, days);
      expect(body.window).toEqual({ from: daysBefore(NOW, days), to: NOW.toISOString() });
    }
  });

  it("SLA-U-006 A5 / F30: caught-up live cursor + done backfill but no rollup rows (quiet window) -> 200, complete:true, indexed_to from the live cursor", async () => {
    await seedLive({ status: "caught_up", seed_day: TODAY });
    await seedBackfill("done");
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      // F30 (fix round 4): a quiet window is not an empty index. Before, the
      // rows.length > 0 guard reported complete:false / indexed_to:null and
      // the page said the cron had never run.
      expect(body.complete).toBe(true);
      expect(body.indexed_to).toBe(LIVE_LAST_ADD);
      expect(body.overall).toEqual(ZERO);
    }
  });

  it("SLA-U-006 A6 / F30: rollup rows only outside the window -> inbound 0, yet complete:true and indexed_to set (quiet, not unindexed)", async () => {
    await seedLive({ status: "caught_up", seed_day: "2026-09-01" });
    await seedBackfill("done");
    await seedRollup(9100, daysBefore(NOW, 20), hoursBefore(NOW, 20 * 24 - 1));
    await seedRollup(9101, iso(NOW.getTime() + HOUR), null); // future row, excluded too
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      expect(body.overall.inbound).toBe(0);
      expect(body.complete).toBe(true);
      expect(body.indexed_to).toBe(LIVE_LAST_ADD);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // B. complete flag (decision 4; matrix EC-004; spec §4.3 "cursor behind")
  // ═══════════════════════════════════════════════════════════════════════

  it("SLA-U-006 B1 live cursor seeded TODAY (inside both windows), caught up, no backfill row -> complete:false for 7 and 14; indexed_to from the live cursor", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY, last_add_time: LIVE_LAST_ADD });
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(false);
      expect(body.indexed_to).toBe(LIVE_LAST_ADD);
    }
  });

  it("SLA-U-006 B2 same, backfill row paging (EC-004) -> complete:false, numbers unchanged", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY });
    await seedBackfill("paging");
    for (const days of [7, 14] as const) {
      const { body } = await sla(days);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(false);
      expect(body.indexed_to).toBe(LIVE_LAST_ADD);
    }
  });

  it("SLA-U-006 B3 same, backfill row done -> complete:true for 7 and 14", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY });
    await seedBackfill("done");
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      expect(body.days).toBe(days);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(true);
      expect(body.indexed_to).toBe(LIVE_LAST_ADD);
    }
  });

  it("SLA-U-006 B4 the backfill flips the flag in place: paging -> done -> paging", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY });
    await seedBackfill("paging");
    expect((await sla(14)).body.complete).toBe(false);
    await setBackfillStatus("done");
    expect((await sla(14)).body.complete).toBe(true);
    await setBackfillStatus("paging");
    expect((await sla(14)).body.complete).toBe(false);
  });

  it("SLA-U-006 B5 only the literal backfill status 'done' counts: 'caught_up' on the backfill row does not complete the window", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY });
    await seedBackfill("caught_up");
    expect((await sla(7)).body.complete).toBe(false);
    expect((await sla(14)).body.complete).toBe(false);
  });

  it("SLA-U-006 B6 live cursor behind (status paging) -> complete:false even with a done backfill or a seed day before the window", async () => {
    await seedWindowRows();
    await seedLive({ status: "paging", seed_day: "2026-09-01" });
    expect((await sla(7)).body.complete).toBe(false);
    expect((await sla(14)).body.complete).toBe(false);
    await seedBackfill("done");
    expect((await sla(7)).body.complete).toBe(false);
    expect((await sla(14)).body.complete).toBe(false);
    // indexed_to still reports how far the live cursor got.
    expect((await sla(14)).body.indexed_to).toBe(LIVE_LAST_ADD);
  });

  it("SLA-U-006 B7 seed day before the window -> complete:true without any backfill row", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: "2026-09-20" }); // < 2026-09-21 (14-day from-day)
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_note_cursor WHERE name = ?").bind(BACKFILL_CURSOR).first<{ n: number }>();
    expect(n?.n).toBe(0);
    expect((await sla(7)).body.complete).toBe(true);
    expect((await sla(14)).body.complete).toBe(true);
  });

  it("SLA-U-006 B8 day-granular boundary: seed_day == from-day is complete (>=); seed_day one day later is not", async () => {
    await seedWindowRows();
    // 7-day from-day is 2026-09-28 (from = 2026-09-28T14:40:02Z).
    await seedLive({ status: "caught_up", seed_day: "2026-09-28" });
    expect((await sla(7)).body.complete).toBe(true);
    expect((await sla(14)).body.complete).toBe(false); // 14-day from-day 2026-09-21 < seed
    await h.env.DB.prepare("UPDATE sdr_ac_note_cursor SET seed_day = ? WHERE name = ?").bind("2026-09-29", LIVE_CURSOR).run();
    expect((await sla(7)).body.complete).toBe(false);
    expect((await sla(14)).body.complete).toBe(false);
    await h.env.DB.prepare("UPDATE sdr_ac_note_cursor SET seed_day = ? WHERE name = ?").bind("2026-09-27", LIVE_CURSOR).run();
    expect((await sla(7)).body.complete).toBe(true);
    expect((await sla(14)).body.complete).toBe(false);
    await h.env.DB.prepare("UPDATE sdr_ac_note_cursor SET seed_day = ? WHERE name = ?").bind("2026-09-21", LIVE_CURSOR).run();
    expect((await sla(14)).body.complete).toBe(true);
  });

  it("SLA-U-006 B9 the boundary is on the UTC date of `from`, not its time: a clock just after midnight and one just before give the same answer for the same from-day", async () => {
    await seedLive({ status: "caught_up", seed_day: "2026-09-28" });
    // from-day 2026-09-28 for both clocks (00:10Z and 23:50Z on 2026-10-05).
    const early = new Date("2026-10-05T00:10:00.000Z");
    const late = new Date("2026-10-05T23:50:00.000Z");
    await seedRollup(9201, hoursBefore(early, 1), null);
    expect((await sla(7, early)).body.complete).toBe(true);
    expect((await sla(7, late)).body.complete).toBe(true);
    // One day later the from-day becomes 2026-09-29 >= seed as well; one day
    // earlier (2026-10-04 clock) the from-day is 2026-09-27 < seed -> false.
    const dayBefore = new Date("2026-10-04T23:50:00.000Z");
    expect((await sla(7, dayBefore)).body.complete).toBe(false);
  });

  it("SLA-U-006 B10 no live cursor row but a done backfill -> complete:false, indexed_to:null", async () => {
    await seedWindowRows();
    await seedBackfill("done");
    for (const days of [7, 14] as const) {
      const { status, body } = await sla(days);
      expect(status).toBe(200);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(false);
      expect(body.indexed_to).toBeNull();
    }
  });

  it("SLA-U-006 B11 live row with NULL seed_day (caught up) completes only through a done backfill", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: null });
    expect((await sla(7)).body.complete).toBe(false);
    expect((await sla(14)).body.complete).toBe(false);
    await seedBackfill("done");
    expect((await sla(7)).body.complete).toBe(true);
    expect((await sla(14)).body.complete).toBe(true);
  });

  it("SLA-U-006 B12 indexed_to is the live cursor's last_add_time, null when that column is null, independent of complete", async () => {
    await seedWindowRows();
    await seedLive({ status: "caught_up", seed_day: TODAY, last_add_time: null });
    let body = (await sla(14)).body;
    expect(body.indexed_to).toBeNull();
    expect(body.complete).toBe(false);
    await h.env.DB.prepare("UPDATE sdr_ac_note_cursor SET last_add_time = ? WHERE name = ?").bind("2026-10-05T14:39:00Z", LIVE_CURSOR).run();
    body = (await sla(14)).body;
    expect(body.indexed_to).toBe("2026-10-05T14:39:00Z");
    expect(body.complete).toBe(false);
    await seedBackfill("done");
    body = (await sla(14)).body;
    expect(body.indexed_to).toBe("2026-10-05T14:39:00Z");
    expect(body.complete).toBe(true);
  });

  // ═══════════════════════════════════════════════════════════════════════
  // C. Through the real router with the default clock (S1-complete / S1-catching-up)
  // ═══════════════════════════════════════════════════════════════════════

  it("SLA-U-006 C1 router, default clock: S1-complete cursors -> complete:true; backfill set to paging -> complete:false; both 200", async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const lastAdd = hoursBefore(now, 0.1);
    await seedRollup(9301, hoursBefore(now, 2), null, "westi");
    await seedRollup(9302, daysBefore(now, 3), iso(now.getTime() - 3 * DAY + HOUR), "plqi");
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, last_add_time) VALUES (?, ?, 0, 'caught_up', ?, ?)",
    ).bind(LIVE_CURSOR, today, today, lastAdd).run();
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, end_day, started_by, started_at) " +
        "VALUES (?, ?, 0, 'done', ?, ?, 'pedro@westpeak.example', ?)",
    ).bind(BACKFILL_CURSOR, daysBefore(now, 14).slice(0, 10), daysBefore(now, 14).slice(0, 10), today, now.toISOString()).run();

    for (const days of [7, 14] as const) {
      const { status, body } = await slaViaRouter(days);
      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.days).toBe(days);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(true);
      expect(body.indexed_to).toBe(lastAdd);
    }

    await setBackfillStatus("paging"); // S1-catching-up: live seeded today, window starts before it
    for (const days of [7, 14] as const) {
      const { status, body } = await slaViaRouter(days);
      expect(status).toBe(200);
      expect(body.overall.inbound).toBe(2);
      expect(body.complete).toBe(false);
      expect(body.indexed_to).toBe(lastAdd);
    }
  }, SLOW);
});
