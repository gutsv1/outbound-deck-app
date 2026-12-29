// Code review fix batch 4 (decisions II4), read side:
// - S6  the drill-down feed query uses (domain, at); the fleet feed uses (at)
// - N3  the sibling-spam count reads sdr_mh_spam_reports by received_at
// - S9  stale counts (banner, fleet) agree with the rendered rows
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FEED_DOMAIN_SQL, FEED_SQL } from "../mbxfeed";
import { SCORE_MB_SQL } from "../mhsweep";
import { createHarness, type Harness } from "./helpers/harness";

let h: Harness;
beforeEach(async () => { h = await createHarness(); });
afterEach(async () => { await h.dispose(); });

async function plan(sql: string, ...binds: unknown[]): Promise<string> {
  const r = await h.env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return (r.results ?? []).map((x) => x.detail).join("\n");
}

describe("indexable queries (code review S6, N3)", () => {
  it("MH-REV-S6-001 the drill-down feed searches idx_sdr_mh_events_domain, no scan, no sort", async () => {
    const p = await plan(FEED_DOMAIN_SQL, null, "a.test", null, "2026-10-01T00:00:00.000Z", null, 51);
    expect(p).toMatch(/SEARCH sdr_mh_events USING INDEX idx_sdr_mh_events_domain \(domain=\? AND at>\?\)/);
    expect(p).not.toMatch(/SCAN sdr_mh_events/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("MH-REV-S6-002 the fleet feed searches the time index by range", async () => {
    const p = await plan(FEED_SQL, null, null, null, "2026-10-01T00:00:00.000Z", null, 51);
    expect(p).toMatch(/SEARCH sdr_mh_events USING INDEX idx_sdr_mh_events_at \(at>\?\)/);
    expect(p).not.toMatch(/TEMP B-TREE/);
  });

  it("MH-REV-N3-001 the sibling-spam count reads spam reports by received_at, never a full scan", async () => {
    const p = await plan(SCORE_MB_SQL, 1, "", "2026-10-18T00:00:00.000Z", "2026-10-25T00:00:00.000Z", "[\"westpeak\"]", 100);
    expect(p).not.toMatch(/SCAN r\b/);
    expect(p).toMatch(/idx_sdr_mh_spam_received|idx_sdr_mh_spam_eaccount/);
    expect(p).toMatch(/SEARCH r USING INDEX idx_sdr_mh_spam_received \(received_at>\?\)/);
  });
});
