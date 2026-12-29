// CR-5 (fix round 7b): the SLA rollup must not depend on the order notes are
// indexed. The backfill indexes older days AFTER the live cursor indexed the
// newer ones; the seam deals are TASK-005-151's browser repro (900901 /
// 900902, straddling the live seed day's midnight). Every order below must
// land on the same row, equal to the truth read off the notes. Also pins the
// one-off repair (REPAIR_ROLLUPS_SQL, scripts/repair-sla-rollups.sql).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPAIR_ROLLUPS_SQL, indexNotes } from "../acnotes";
import type { PipedriveNote } from "../pipedrive";
import { createHarness, type Harness } from "./helpers/harness";

const INBOUND = "<p>Initial inbound reply from Instantly campaign</p><p>Campaign: Westpeak Wordpress</p><p>Reply body: call me</p>";
const REPLY = "<p>Reply sent to prospect</p>";
const CAP = "<p>cap-final: thread locked</p>";

const n = (id: number, deal: number, at: string, content: string): PipedriveNote =>
  ({ id, deal_id: deal, person_id: 1, content, add_time: at, active_flag: true });

/** Backfill side (before the live seed day 10-07) and live side. */
const BACKFILL = [
  n(1, 900901, "2026-10-06T20:00:06Z", INBOUND),
  n(2, 900902, "2026-10-04T00:00:06Z", INBOUND),
  n(3, 900902, "2026-10-04T01:00:06Z", REPLY),
  n(4, 900902, "2026-10-06T22:00:06Z", CAP),
];
const LIVE = [
  n(5, 900901, "2026-10-07T00:36:06Z", INBOUND),
  n(6, 900901, "2026-10-07T01:06:06Z", REPLY),
  n(7, 900902, "2026-10-07T00:30:06Z", INBOUND),
  n(8, 900902, "2026-10-07T01:00:06Z", REPLY),
];
const TRUTH = {
  900901: {
    first_inbound_at: "2026-10-06T20:00:06Z", first_reply_at: "2026-10-07T01:06:06Z",
    cap_at: null, inbound_after_cap_at: null, reply_after_cap_at: null,
  },
  900902: {
    first_inbound_at: "2026-10-04T00:00:06Z", first_reply_at: "2026-10-04T01:00:06Z",
    cap_at: "2026-10-06T22:00:06Z", inbound_after_cap_at: "2026-10-07T00:30:06Z",
    reply_after_cap_at: "2026-10-07T01:00:06Z",
  },
};
const NOW = new Date("2026-10-07T03:00:00Z");
const STAMPS =
  "deal_id, first_inbound_at, first_inbound_head, first_reply_at, first_reply_head, cap_at, cap_head, " +
  "inbound_after_cap_at, reply_after_cap_at, reply_after_cap_head, lane, campaign";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.dispose();
});

async function rollups(): Promise<Record<string, unknown>[]> {
  return (await h.env.DB.prepare(`SELECT ${STAMPS} FROM sdr_ac_deal_rollup ORDER BY deal_id`).all<Record<string, unknown>>()).results ?? [];
}
async function reset(): Promise<void> {
  await h.env.DB.batch([h.env.DB.prepare("DELETE FROM sdr_ac_notes"), h.env.DB.prepare("DELETE FROM sdr_ac_deal_rollup"), h.env.DB.prepare("DELETE FROM sdr_intent_audit")]);
}

describe("CR-5: rollups are order-independent", () => {
  it("CR-5: live-then-backfill, backfill-then-live, reversed and one-note pages all give the same rollup, equal to the notes' truth", async () => {
    const orders: PipedriveNote[][][] = [
      [BACKFILL, LIVE], // chronological, two pages
      [LIVE, BACKFILL], // the seam: live cursor first, then the 14-day backfill
      [[...LIVE, ...BACKFILL].reverse()], // one page, newest first (sorted on apply)
      [...LIVE, ...BACKFILL].reverse().map((x) => [x]), // one note per page, newest first
    ];
    const seen: string[] = [];
    for (const pages of orders) {
      await reset();
      for (const page of pages) await indexNotes(h.env, page, NOW);
      const rows = await rollups();
      expect(rows.map((r) => r.deal_id)).toEqual([900901, 900902]);
      expect(rows[0]).toMatchObject(TRUTH[900901]);
      expect(rows[1]).toMatchObject(TRUTH[900902]);
      expect(rows[1]).toMatchObject({ first_reply_head: "Reply sent to prospect", cap_head: "cap-final: thread locked" });
      seen.push(JSON.stringify(rows));
    }
    expect(new Set(seen).size).toBe(1);
  }, 60_000);

  it("CR-5: an overlap re-read of an already-indexed page changes nothing", async () => {
    await indexNotes(h.env, LIVE, NOW);
    await indexNotes(h.env, BACKFILL, NOW);
    const once = await rollups();
    await indexNotes(h.env, [...BACKFILL, ...LIVE], NOW);
    expect(await rollups()).toEqual(once);
  }, 30_000);

  it("CR-5: a stored stamp whose note was pruned still counts (rollups outlive notes)", async () => {
    // The first inbound's note is gone (45-day prune); the rollup remembers it.
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, first_inbound_at, first_inbound_head, updated_at) VALUES (900903, 'unmapped', '2026-08-20T10:00:00Z', 'old', '2026-08-20T10:00:00Z')",
    ).run();
    await indexNotes(h.env, [n(9, 900903, "2026-10-06T09:00:00Z", INBOUND), n(10, 900903, "2026-10-06T09:30:00Z", REPLY)], NOW);
    const row = (await rollups())[0];
    expect(row).toMatchObject({ first_inbound_at: "2026-08-20T10:00:00Z", first_inbound_head: "old", first_reply_at: "2026-10-06T09:30:00Z" });
  }, 30_000);
});

describe("CR-5 repair (REPAIR_ROLLUPS_SQL)", () => {
  it("CR-5 repair: re-derives rows an older build left too late, keeps correct and note-less rows as they are, and is idempotent", async () => {
    await indexNotes(h.env, [...LIVE, ...BACKFILL], NOW);
    const good = await rollups();
    // What the pre-7b chain left behind on the seam (TASK-005-151 cr5-seam.json).
    await h.env.DB.batch([
      h.env.DB.prepare("UPDATE sdr_ac_deal_rollup SET first_inbound_at = '2026-10-07T00:36:06Z' WHERE deal_id = 900901"),
      h.env.DB.prepare(
        "UPDATE sdr_ac_deal_rollup SET first_inbound_at = '2026-10-07T00:30:06Z', first_reply_at = '2026-10-07T01:00:06Z', " +
          "inbound_after_cap_at = NULL, reply_after_cap_at = NULL, reply_after_cap_head = NULL WHERE deal_id = 900902",
      ),
      h.env.DB.prepare(
        "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, first_inbound_at, first_inbound_head, cap_at, cap_head, updated_at) " +
          "VALUES (900904, 'unmapped', '2026-08-20T10:00:00Z', 'old', '2026-08-20T11:00:00Z', 'cap', '2026-08-20T10:00:00Z')",
      ),
    ]);
    const noteless = (await rollups())[2];
    expect((await rollups())[0]).not.toEqual(good[0]);
    const res = await h.env.DB.prepare(REPAIR_ROLLUPS_SQL).run();
    expect(res.meta.changes).toBe(3);
    const fixed = await rollups();
    expect(fixed.slice(0, 2)).toEqual(good);
    expect(fixed[2]).toEqual(noteless);
    await h.env.DB.prepare(REPAIR_ROLLUPS_SQL).run();
    expect(await rollups()).toEqual(fixed);
  }, 30_000);

  it("CR-5 repair: scripts/repair-sla-rollups.sql is exactly REPAIR_ROLLUPS_SQL (the file DEPLOY.md runs)", () => {
    const file = readFileSync(join(__dirname, "../../scripts/repair-sla-rollups.sql"), "utf8");
    const body = file.split("\n").filter((l) => !l.startsWith("--")).join("\n").trim();
    expect(body).toBe(`${REPAIR_ROLLUPS_SQL};`);
  });
});
