// Lead Automation draft category table (run a629f256, Phase 2 task 13):
// ENG-UNIT-021 / LA-U-024 plus the low-fit list (LA-U-009 on real data).
import { describe, expect, it } from "vitest";
import { COPY_BAD, COPY_MAX_WORDS, examplesOk } from "../czcore";
import { categoryVars, copyCoverage, isLowFit, LA_BRAND_PROFILE, LA_BRANDS, normVertical } from "../lacore";
import {
  CATEGORY_TABLE_STATUS, hasCategoryTable, LA_CATEGORY_TABLE, LA_LOW_FIT, REQUIRED_VARS,
} from "../lacategories";

const words = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;

// Active variants of the LEGACY BuiltWith campaigns (2026-12-04). The
// greeting / follow-up spintax is kept: copyCoverage skips it (task 14 fix).
const LIVE_COPY: Record<string, string[]> = {
  cloudpeak: [
    "{{Hi|Hey|Hello}}, I came across your website and read about your {{services}}. {{explanation}} {{examples}} Can we chat?",
    "Hope you're doing well. {{explanation2}} Are you interested in a quick call to learn more?",
  ],
  inlume: [
    "about {{services}}", "I'm bringing in new {{services}} clients for {{companyName}} and need your {{ai_subject}} growth lead.",
    "quick question {{firstName|there}}", "{{thoughts?|quick thoughts?|bumping my previous email}}", "{{Hi|Hey|Hello}}, the right point of contact for new {{customers}} inquires. I asked because {{explanation}}.",
  ],
  pelicaniq: ["I came across your website and read about your {{services}}. {{examples}} Do you have 10 minutes?"],
};

describe("lacategories draft table (task 13)", () => {
  it("ENG-UNIT-021 LA-U-024 every row fills the brand's required variables and passes the copy sanity rules", () => {
    expect(CATEGORY_TABLE_STATUS).toBe("approved");
    for (const brand of LA_BRANDS) {
      const rows = LA_CATEGORY_TABLE[brand];
      expect(hasCategoryTable(brand), brand).toBe(true);
      const need = REQUIRED_VARS[LA_BRAND_PROFILE[brand]];
      for (const [vertical, vars] of Object.entries(rows)) {
        const at = `${brand}/${vertical}`;
        for (const k of need) expect(vars[k]?.trim(), `${at} ${k}`).toBeTruthy();
        for (const [k, v] of Object.entries(vars)) {
          expect(COPY_BAD.test(v), `${at} ${k}`).toBe(false);
          expect(words(v), `${at} ${k}`).toBeLessThanOrEqual(COPY_MAX_WORDS);
          expect(v, `${at} ${k}`).toBe(v.trim());
          expect(k.startsWith("ev_") || k.startsWith("la_"), `${at} ${k}`).toBe(false);
        }
        if (vars.examples) expect(examplesOk(vars.examples), `${at} examples`).toBe(true);
        if (brand === "inlume") expect(vars.explanation.endsWith("."), `${at} no double full stop`).toBe(false);
        expect(categoryVars(rows, ` ${vertical.toUpperCase()} `), at).toEqual(vars);
      }
      expect(new Set(Object.keys(rows).map(normVertical)).size, brand).toBe(Object.keys(rows).length);
    }
  });

  it("ENG-UNIT-021 AC-017 each brand's table covers its live copy", () => {
    for (const brand of LA_BRANDS) {
      for (const vars of Object.values(LA_CATEGORY_TABLE[brand])) {
        expect(copyCoverage(LIVE_COPY[brand], Object.keys(vars)).uncovered, brand).toEqual([]);
      }
    }
  });

  it("ENG-UNIT-021 LA-U-009 low-fit verticals have a CloudPeak row and are gated for CloudPeak only", () => {
    for (const v of LA_LOW_FIT) {
      expect(categoryVars(LA_CATEGORY_TABLE.cloudpeak, v), v).not.toBeNull();
      expect(isLowFit("cloudpeak", v, LA_LOW_FIT), v).toBe(true);
      expect(isLowFit("inlume", v, LA_LOW_FIT), v).toBe(false);
      expect(isLowFit("pelicaniq", v, LA_LOW_FIT), v).toBe(false);
    }
    for (const v of ["Style And Fashion", "Shopping", "Unknown"]) expect(isLowFit("cloudpeak", v, LA_LOW_FIT), v).toBe(false);
    expect(isLowFit("pelicaniq", "Finance", LA_LOW_FIT)).toBe(false);
    expect(categoryVars(LA_CATEGORY_TABLE.pelicaniq, "Finance")).not.toBeNull();
  });

  it("ENG-UNIT-021 verticals the live builders drop stay unmapped", () => {
    for (const v of ["Health And Fitness", "Pets", "Adult"]) expect(categoryVars(LA_CATEGORY_TABLE.cloudpeak, v), v).toBeNull();
    for (const v of ["Law, Govt And Politics", "Adult"]) expect(categoryVars(LA_CATEGORY_TABLE.pelicaniq, v), v).toBeNull();
    for (const v of ["Unknown", "Science", "Adult"]) expect(categoryVars(LA_CATEGORY_TABLE.inlume, v), v).toBeNull();
  });
});
