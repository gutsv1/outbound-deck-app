// mhLaneFor (2026-11-02): inlume / bryt mailboxes live in the westpeak
// workspace, so westpeak lanes come from the domain; other workspaces keep
// their fixed lane. Pure, no Miniflare.
import { describe, expect, it } from "vitest";
import { mhLaneFor } from "../mhlane";

describe("mhLaneFor", () => {
  it("westpeak: inlume domains -> inlu", () => {
    for (const d of ["inlumemedia.example", "getinlume.example", "INLUME-team.example", "tryinlume.example"]) {
      expect(mhLaneFor("westpeak", d)).toBe("inlu");
    }
  });

  it("westpeak: bryt domains -> bry", () => {
    for (const d of ["bryt-sales.example", "brytsales.example", "getbryt.example", "trybryt.example", "brytservices.example", "GetBryt.example"]) {
      expect(mhLaneFor("westpeak", d)).toBe("bry");
    }
  });

  it("westpeak: anything else -> westi", () => {
    for (const d of ["westpeak.example", "trywestpeak.example", "", null, undefined]) {
      expect(mhLaneFor("westpeak", d)).toBe("westi");
    }
  });

  it("accepts a full address and uses only the domain part", () => {
    expect(mhLaneFor("westpeak", "anna@getbryt.example")).toBe("bry");
    expect(mhLaneFor("westpeak", "Leo@InlumeMedia.example")).toBe("inlu");
    // a local part naming a brand does not move the lane
    expect(mhLaneFor("westpeak", "bryt.inlume@westpeak.example")).toBe("westi");
  });

  it("other workspaces keep their fixed lane, whatever the domain", () => {
    expect(mhLaneFor("salescanyon", "getbryt.example")).toBe("saleout");
    expect(mhLaneFor("salescanyon_ws2", "x.com")).toBe("unmapped"); // not an MH workspace (2026-11-02)
    expect(mhLaneFor("pelicaniq", "inlumemedia.example")).toBe("plqi");
  });

  it("inlume / bryt are not workspaces any more -> unmapped", () => {
    expect(mhLaneFor("inlume", "inlumemedia.example")).toBe("unmapped");
    expect(mhLaneFor("bryt", "getbryt.example")).toBe("unmapped");
    expect(mhLaneFor("nope")).toBe("unmapped");
  });
});
