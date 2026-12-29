import { describe, it, expect } from "vitest";
import { OLD_PRICE_RE } from "../replyguard";

describe("OLD_PRICE_RE ($750/month rate, 2026-10-12)", () => {
  it.each([
    "our standard plans start at $1,000 per month.",
    "plans typically range between $500 and $1,000 per month",
    "$500-$1,000/month",
    "around $1000/mo",
    "USD 1,000 a month",
    "$1k/month",
  ])("flags %s", (t) => {
    expect(OLD_PRICE_RE.test(t)).toBe(true);
  });

  it.each([
    "our plans start at $750 per month",
    "our plans start at $1,250/month depending on the setup",
    "$500/month",
    "$11,000 per month in revenue",
    "$1,000,000 per month",
    "a $1,000 setup fee",
  ])("allows %s", (t) => {
    expect(OLD_PRICE_RE.test(t)).toBe(false);
  });
});
