// COLD-U-* (2026-11-06): Cold Emailing Campaigns pure helpers.
import { describe, expect, it } from "vitest";
import { coldRates, htmlToText, parseColdName, parseRange, renderTemplate, weekOf } from "../coldcampaigns";

describe("parseColdName", () => {
  it("COLD-U-001 reads family, brand and kind/source", () => {
    expect(parseColdName("LEGACY · CloudPeak · Store Leads")).toEqual({ family: "LEGACY", brand: "CloudPeak", kind: "Store Leads" });
    expect(parseColdName("NEW · Pelican · Decision-maker")).toEqual({ family: "NEW", brand: "Pelican", kind: "Decision-maker" });
  });
  it("COLD-U-002 ignores HOLD, PARK and old campaigns", () => {
    expect(parseColdName("HOLD · Inlume · Generic (awaiting v3 copy)")).toBeNull();
    expect(parseColdName("PARK · Legacy re-personalize (2026-11-05)")).toBeNull();
    expect(parseColdName("Inlume - Discover Ways")).toBeNull();
  });
});

describe("copy rendering", () => {
  it("COLD-U-003 html body becomes text with line breaks", () => {
    expect(htmlToText("<div>Hi Ann,</div><div><br></div><div>We help &amp; grow.</div>")).toBe("Hi Ann,\n\nWe help & grow.");
  });
  it("COLD-U-004 fills lead variables, spintax first option, flags missing", () => {
    const missing = new Set<string>();
    const out = renderTemplate("Hi {{firstName}}, {{RANDOM | quick | short}} note on {{ services }} {{nope}} - {{sendingAccountFirstName}}",
      { firstName: "Ann", services: "SEO" }, missing);
    expect(out).toBe("Hi Ann, quick note on SEO [[nope]] - [sendingAccountFirstName]");
    expect([...missing]).toEqual(["nope"]);
  });
  it("COLD-U-009 plain spintax and RANDOM blocks with variables inside", () => {
    const missing = new Set<string>();
    const out = renderTemplate("{{Hi|Hey|Hello}} {{firstName}},\n{{RANDOM | I help {{companyName}} grow. | Other line.}} {{thoughts?|quick thoughts?}}",
      { firstName: "Ann", companyName: "Acme" }, missing);
    expect(out).toBe("Hi Ann,\nI help Acme grow. thoughts?");
    expect([...missing]).toEqual([]);
  });
  it("COLD-U-005 variable lookup is case-insensitive", () => {
    expect(renderTemplate("{{CompanyName}}", { companyName: "Acme" }, new Set())).toBe("Acme");
  });
});

describe("rates and ranges", () => {
  it("COLD-U-006 rates use Reports targets; zero denominator is null", () => {
    const r = coldRates({ contacted: 1000, replies: 20, positive: 10, booked: 3, held: 2, won: 0 });
    const by = Object.fromEntries(r.map((x) => [x.key, x]));
    expect(by.positive.pct).toBe(1);
    expect(by.positive.met).toBe(true);
    expect(by.book.pct).toBe(30);
    expect(by.won.pct).toBe(0);
    expect(by.won.met).toBe(false);
    expect(coldRates({ contacted: 0, replies: 0, positive: 0, booked: 0, held: 0, won: 0 })[0].pct).toBeNull();
  });
  it("COLD-U-007 week is Sun-Sat", () => {
    expect(weekOf("2026-11-06")).toEqual({ from: "2026-11-01", to: "2026-11-07" });
  });
  it("COLD-U-008 range validation", () => {
    const now = new Date("2026-11-06T18:00:00Z");
    expect(parseRange(new URL("https://x/a"), now)).toEqual({ from: "2026-11-01", to: "2026-11-07" });
    expect(parseRange(new URL("https://x/a?from=2026-11-07&to=2026-11-01"), now)).toBe("invalid_range");
    expect(parseRange(new URL("https://x/a?from=2026-01-01&to=2026-11-01"), now)).toBe("range_too_long");
  });
});
