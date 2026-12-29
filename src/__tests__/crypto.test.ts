import { describe, it, expect } from "vitest";
import { randomToken, sha256Hex, isoIn, timingSafeEqual } from "../crypto";

// Scaffold smoke suite. It covers the only behavioural code task 1 ships, and
// it keeps `npm test` green from the first commit so the CI gate is
// meaningful on day one (R-8) -- without resorting to --passWithNoTests,
// which would also hide a later suite silently failing to be collected.

describe("randomToken", () => {
  it("is URL-safe base64 with no padding", () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("does not repeat across calls", () => {
    const seen = new Set(Array.from({ length: 100 }, () => randomToken()));
    expect(seen.size).toBe(100);
  });

  it("carries 256 bits of entropy", () => {
    // 32 bytes -> 43 base64 chars once the '=' padding is stripped.
    expect(randomToken()).toHaveLength(43);
  });
});

describe("sha256Hex", () => {
  it("matches the known digest of the empty string", () => {
    return expect(sha256Hex("")).resolves.toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("is 64 lowercase hex chars", async () => {
    expect(await sha256Hex("toby@westpeak.example")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable for the same input", async () => {
    expect(await sha256Hex("abc")).toBe(await sha256Hex("abc"));
  });
});

describe("isoIn", () => {
  it("returns ISO-8601 Zulu", () => {
    expect(isoIn(0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("offsets forward by the given milliseconds", () => {
    const delta = Date.parse(isoIn(60_000)) - Date.now();
    expect(delta).toBeGreaterThan(55_000);
    expect(delta).toBeLessThanOrEqual(60_000);
  });

  it("string-compares correctly against now, which is how expiry is checked", () => {
    const now = new Date().toISOString();
    expect(isoIn(60_000) > now).toBe(true);
    expect(isoIn(-60_000) < now).toBe(true);
  });
});

describe("timingSafeEqual", () => {
  it("accepts identical strings", () => {
    expect(timingSafeEqual("abc123", "abc123")).toBe(true);
  });

  it("rejects a differing character", () => {
    expect(timingSafeEqual("abc123", "abc124")).toBe(false);
  });

  it("rejects differing lengths without throwing", () => {
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });

  it("rejects the empty-vs-populated case", () => {
    expect(timingSafeEqual("", "x")).toBe(false);
  });
});
