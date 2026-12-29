// SDR-U-031..045 for TASK-004-001 -- deriveDeal() as a pure function at every
// boundary of spec 7.2. No harness: the rules are thresholds and mappings,
// and the whole reason they live on the server is that a test can only reach
// them here.

import { describe, expect, it } from "vitest";
import { ACTIONS, clampFu, deriveDeal, type DealEventInput, type DerivedDeal } from "../sdrevents";
import { FU_MAX } from "../types";

function ev(action: string, extra: Partial<DealEventInput> = {}): DealEventInput {
  return {
    agent: "westi",
    deal_id: 1,
    action,
    raw_action: action,
    occurred_at: "2026-09-25T14:00:00.000Z",
    phase: null,
    fu_count: null,
    status: null,
    hold_reason: null,
    hold_reason_present: false,
    lost_reason: null,
    person_email: null,
    ...extra,
  };
}

/** Feeds a sequence of events through the derivation, the way the ingest
 *  applies them one at a time. */
function run(...events: DealEventInput[]): DerivedDeal {
  let state: DerivedDeal | null = null;
  for (const e of events) state = deriveDeal(state, e);
  return state!;
}

describe("deriveDeal()", () => {
  it("SDR-U-031: first fu_sent without a count is 1, open, first_seen set", () => {
    const d = run(ev("fu_sent"));
    expect(d.fu_count).toBe(1);
    expect(d.status).toBe("open");
    expect(d.first_seen_at).toBe("2026-09-25T14:00:00.000Z");
  });

  it("SDR-U-032: fu_sent at FU_MAX stays at FU_MAX", () => {
    const d = run(ev("fu_sent", { fu_count: FU_MAX }), ev("fu_sent"));
    expect(d.fu_count).toBe(FU_MAX);
  });

  it("SDR-U-033: clampFu() clamps 9 / -1 / 2.7 / '3' to 5 / 0 / 2 / 3", () => {
    expect(clampFu(9)).toBe(5);
    expect(clampFu(-1)).toBe(0);
    expect(clampFu(2.7)).toBe(2);
    expect(clampFu("3")).toBe(3);
    expect(clampFu("lots")).toBeNull();
  });

  it("SDR-U-034: hold without a reason is 'unspecified'; with geo is geo", () => {
    expect(run(ev("hold")).hold_reason).toBe("unspecified");
    expect(run(ev("hold", { hold_reason: "geo" })).hold_reason).toBe("geo");
  });

  it("SDR-U-035: fu_sent after hold clears the hold", () => {
    expect(run(ev("hold", { hold_reason: "geo" }), ev("fu_sent")).hold_reason).toBeNull();
  });

  it("SDR-U-036: raise_to_human twice keeps the first timestamp", () => {
    const d = run(
      ev("raise_to_human", { occurred_at: "2026-09-25T10:00:00.000Z" }),
      ev("raise_to_human", { occurred_at: "2026-09-25T11:00:00.000Z" }),
    );
    expect(d.raised_at).toBe("2026-09-25T10:00:00.000Z");
  });

  it("SDR-U-037: lost after a raise clears the raise and keeps the reason", () => {
    const d = run(ev("raise_to_human"), ev("lost", { lost_reason: "cap_reached_close_if" }));
    expect(d.status).toBe("lost");
    expect(d.raised_at).toBeNull();
    expect(d.lost_reason).toBe("cap_reached_close_if");
  });

  it("SDR-U-038: an explicit status reopens a lost deal", () => {
    const d = run(ev("lost"), ev("other", { status: "open" }));
    expect(d.status).toBe("open");
  });

  it("SDR-U-039: an explicit hold_reason: null clears a hold", () => {
    const d = run(ev("hold", { hold_reason: "geo" }), ev("other", { hold_reason_present: true }));
    expect(d.hold_reason).toBeNull();
  });

  it("SDR-U-040: demo_booked is handoff with hold and raise cleared", () => {
    const d = run(ev("hold"), ev("raise_to_human"), ev("demo_booked"));
    expect(d.status).toBe("handoff");
    expect(d.hold_reason).toBeNull();
    expect(d.raised_at).toBeNull();
  });

  it("SDR-U-041: noop / budget_guard / reply_recovered move only the bookkeeping", () => {
    const base = run(ev("hold", { hold_reason: "geo" }), ev("fu_sent", { fu_count: 3 }), ev("raise_to_human"));
    for (const action of ["noop", "budget_guard", "reply_recovered"]) {
      const d = deriveDeal(base, ev(action, { occurred_at: "2026-09-25T15:00:00.000Z" }));
      expect(d.last_action).toBe(action);
      expect(d.last_event_at).toBe("2026-09-25T15:00:00.000Z");
      expect({ ...d, last_action: base.last_action, last_event_at: base.last_event_at }).toEqual(base);
    }
  });

  it("SDR-U-042: failed sets failed_at; the next fu_sent clears it", () => {
    const failed = run(ev("failed"));
    expect(failed.failed_at).toBe("2026-09-25T14:00:00.000Z");
    expect(deriveDeal(failed, ev("fu_sent")).failed_at).toBeNull();
  });

  it("SDR-U-043/044: absent phase and person_email keep the previous values", () => {
    const d = run(
      ev("fu_sent", { phase: "phase1", person_email: "dana@acme.com" }),
      ev("hold"),
    );
    expect(d.phase).toBe("phase1");
    expect(d.person_email).toBe("dana@acme.com");
  });

  it("SDR-U-045: every ACTIONS entry derives without throwing (table-driven)", () => {
    const expected: Record<string, string> = {
      fu_sent: "open", lost: "lost", hold: "open", raise_to_human: "open", demo_booked: "handoff",
      won: "won", reply_recovered: "open", noop: "open", failed: "open", budget_guard: "open", other: "open",
    };
    for (const action of ACTIONS) {
      const d = run(ev(action));
      expect(d.status, action).toBe(expected[action]);
      expect(d.last_action).toBe(action);
    }
  });
});
