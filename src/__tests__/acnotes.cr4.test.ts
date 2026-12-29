// CR-4 (fix round 7b): on an amber budget (one request per tick) the live
// indexer re-read the overlap page [offset-100, offset) every tick and never
// advanced once a day had 100+ notes (repro `CR-amber`, TASK-006: offset 200
// after 3 amber ticks, notes 200-299 never read). The single amber request
// now covers the overlap AND the next page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_CURSOR } from "../acnotes";
import { runIntentAudit } from "../audit";
import { createHarness, type Harness } from "./helpers/harness";
import { envelope, notesCalls, paging, rawNote, stubPipedrive } from "./helpers/acstub";

const DAY_NOTES = 350;
let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const cursor = () =>
  h.env.DB.prepare("SELECT offset, status FROM sdr_ac_note_cursor WHERE name = ?").bind(LIVE_CURSOR).first<Record<string, unknown>>();
const noteCount = async () => (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_ac_notes").first<{ n: number }>())!.n;

describe("CR-4: amber makes progress", () => {
  it("CR-4: four amber ticks over a 350-note day: one request each, the cursor advances every tick and every note is indexed", async () => {
    // A day of DAY_NOTES notes that honours start AND limit, as v1 does.
    const calls = stubPipedrive({
      notes: (start, _day, call) => {
        const end = Math.min(start + Number(call.query.limit), DAY_NOTES);
        const rows = Array.from({ length: Math.max(0, end - start) }, (_, i) => rawNote(3_000_000 + start + i));
        return envelope(rows, end < DAY_NOTES ? paging(true, end) : paging(false));
      },
    });
    const offsets: unknown[] = [];
    for (let tick = 0; tick < 4; tick++) {
      await h.seedQuota(19 * 41_300, 4_130_000); // 19 %: amber, re-seeded (the page's headers say ok)
      const out = await runIntentAudit(h.env);
      expect(out.quota_level).toBe("amber");
      expect(out.index?.pages).toBe(1);
      offsets.push((await cursor())?.offset);
    }
    expect(notesCalls(calls)).toHaveLength(4);
    expect(notesCalls(calls).map((c) => [c.query.start, c.query.limit])).toEqual([
      ["0", "100"], // nothing applied yet: no overlap to re-read
      ["0", "200"], // overlap [0,100) + new [100,200)
      ["100", "200"], // overlap [100,200) + new [200,300)
      ["200", "200"], // overlap [200,300) + the short tail
    ]);
    expect(offsets).toEqual([100, 200, 300, DAY_NOTES]);
    expect(await cursor()).toMatchObject({ offset: DAY_NOTES, status: "caught_up" });
    expect(await noteCount()).toBe(DAY_NOTES);
  }, 60_000);
});
