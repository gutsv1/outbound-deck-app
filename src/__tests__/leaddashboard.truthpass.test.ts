import { describe, it, expect } from "vitest";
import { deriveStateFromThread } from "../leaddashboard";

const ROW = {
  state: "overdue", received_at: "2026-12-11T16:31:20.425Z",
  deadline_at: "2026-12-11T17:31:20.425Z", state_manual: 0, tag: "positive",
  response_type: "info_request",
};
const NOW = Date.parse("2026-12-11T18:00:00Z");

describe("deriveStateFromThread — a Resync applies the thread it read", () => {
  it("LP-U-001 treats a team reply after the inbound as answered, with latency", () => {
    const tp = deriveStateFromThread(ROW, [
      { direction: "in", ts: "2026-12-11T16:31:08.000Z" },
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW);
    expect(tp.state).toBe("answered");
    expect(tp.answered_at).toBe("2026-12-11T17:05:00.000Z");
    expect(tp.latency_min).toBeCloseTo(33.66, 1);
  });

  it("LP-U-002 ignores an outbound that came BEFORE the inbound (the beverley case)", () => {
    const tp = deriveStateFromThread(ROW, [
      { direction: "out", ts: "2026-12-11T16:02:07.000Z" },
      { direction: "in", ts: "2026-12-11T16:31:08.000Z" },
    ], NOW);
    expect(tp.state).toBeNull();
  });

  it("LP-U-003 ages a still-open row past its deadline to overdue", () => {
    const tp = deriveStateFromThread({ ...ROW, state: "open" }, [
      { direction: "in", ts: "2026-12-11T16:31:08.000Z" },
    ], NOW);
    expect(tp.state).toBe("overdue");
  });

  it("LP-U-004 leaves a row alone before its deadline", () => {
    const tp = deriveStateFromThread({ ...ROW, state: "open" }, [
      { direction: "in", ts: "2026-12-11T16:31:08.000Z" },
    ], Date.parse("2026-12-11T17:00:00Z"));
    expect(tp.state).toBeNull();
  });

  it("LP-U-005 never touches a human decision (state_manual)", () => {
    const tp = deriveStateFromThread({ ...ROW, state_manual: 1 }, [
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW);
    expect(tp.state).toBeNull();
  });

  it("LP-U-006 never touches a negative tag or a DNC", () => {
    const neg = deriveStateFromThread({ ...ROW, tag: "negative" }, [
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW);
    expect(neg.state).toBeNull();
    const dnc = deriveStateFromThread({ ...ROW, response_type: "dnc" }, [
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW);
    expect(dnc.state).toBeNull();
  });

  it("LP-U-007 never demotes an answered row, and never touches completed/closed", () => {
    expect(deriveStateFromThread({ ...ROW, state: "answered" }, [
      { direction: "in", ts: "2026-12-11T16:31:08.000Z" },
    ], NOW).state).toBeNull();
    expect(deriveStateFromThread({ ...ROW, state: "completed" }, [
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW).state).toBeNull();
    expect(deriveStateFromThread({ ...ROW, state: "closed" }, [
      { direction: "out", ts: "2026-12-11T17:05:00.000Z" },
    ], NOW).state).toBeNull();
  });

  it("LP-U-008 takes the LATEST outbound and survives an empty thread", () => {
    const tp = deriveStateFromThread(ROW, [
      { direction: "out", ts: "2026-12-11T16:40:00.000Z" },
      { direction: "out", ts: "2026-12-11T17:20:00.000Z" },
      { direction: "in", ts: "2026-12-11T17:30:00.000Z" },
    ], NOW);
    expect(tp.answered_at).toBe("2026-12-11T17:20:00.000Z");
    expect(deriveStateFromThread(ROW, [], NOW).state).toBeNull();
  });
});
