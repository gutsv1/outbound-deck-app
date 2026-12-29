import { describe, expect, it } from "vitest";
import { computeSla } from "../sla";
import type { SdrAcDealRollup } from "../types";

const now = new Date("2026-10-02T12:00:00Z");
const lanes = [
  { key: "westi", label: "Westi" },
  { key: "plqi", label: "plqi" },
];
function row(n: number, inbound: string, reply: string | null, lane = "westi",
  extra: Partial<SdrAcDealRollup> = {}): SdrAcDealRollup {
  return {
    deal_id: n, lane, lane_source: "pipeline", campaign: null,
    first_inbound_at: inbound, first_inbound_head: "inbound",
    first_reply_at: reply, first_reply_head: reply ? "reply head" : null,
    cap_at: null, cap_head: null, inbound_after_cap_at: null,
    reply_after_cap_at: null, reply_after_cap_head: null,
    pd_pipeline_id: null, pd_status: "open", pd_person_id: null,
    pd_lookup_attempts: 0, pd_looked_up_at: null, updated_at: inbound, ...extra,
  };
}

describe("computeSla", () => {
  it("uses nearest-rank percentiles rounded to 0.1h", () => {
    const rows = [
      row(1, "2026-10-02T00:00:00Z", "2026-10-02T00:30:36Z"),
      row(2, "2026-10-02T01:00:00Z", "2026-10-02T05:15:00Z"),
      row(3, "2026-10-02T02:00:00Z", "2026-10-02T10:15:00Z"),
    ];
    expect(computeSla(rows, lanes, now, 7).overall).toMatchObject({
      inbound: 3, answered: 3, unanswered: 0, p50_hours: 4.3, p90_hours: 8.3, breaching: 2,
    });
  });

  it("uses an inclusive inbound window and excludes future/older rows", () => {
    const rows = [
      row(1, "2026-09-25T12:00:00Z", "2026-09-25T13:00:00Z"),
      row(2, "2026-09-25T11:59:59Z", "2026-09-25T13:00:00Z"),
      row(3, "2026-10-02T12:00:00Z", null),
      row(4, "2026-10-02T12:00:01Z", null),
    ];
    expect(computeSla(rows, lanes, now, 7).overall.inbound).toBe(2);
  });

  it("always includes unmapped and reports cap-locked rows newest first", () => {
    const rows = [
      row(1, "2026-10-01T00:00:00Z", null, "unmapped", {
        cap_at: "2026-09-30T00:00:00Z", cap_head: "cap-final",
        inbound_after_cap_at: "2026-10-01T00:00:00Z",
      }),
      row(2, "2026-10-01T01:00:00Z", "2026-10-01T02:00:00Z", "plqi"),
    ];
    const result = computeSla(rows, lanes, now, 7);
    expect(result.lanes.map((x) => x.lane)).toEqual(["westi", "plqi", "unmapped"]);
    expect(result.lanes[2]).toMatchObject({ label: "Unmapped", inbound: 1, unanswered: 1 });
    expect(result.cap_locked[0]).toMatchObject({ deal_id: 1, gap_hours: 24 });
  });
});
