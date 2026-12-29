import { describe, expect, it } from "vitest";
import { CONTRACT_TERMS_RE } from "../replyguard";

describe("CONTRACT_TERMS_RE (2026-11-12 plqi month-to-month)", () => {
  it.each([
    "$1,250/mo flat, month-to-month, 30-day cancel.",
    "It's month to month",
    "no long-term contract required",
    "No contracts, cancel anytime.",
    "you can cancel at any time",
    "with a 30 day notice",
    "requires an annual contract",
  ])("refuses %s", (t) => expect(CONTRACT_TERMS_RE.test(t)).toBe(true));
  it.each([
    "Plans start at $750 per month.",
    "5-10 meetings in a typical month",
    "Happy to walk you through plans on the call.",
    "Our team books on your calendar each month.",
  ])("allows %s", (t) => expect(CONTRACT_TERMS_RE.test(t)).toBe(false));
});
