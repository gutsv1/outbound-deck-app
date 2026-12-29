import { describe, expect, it } from "vitest";
import { dealRule, WORKSPACE_DEAL_TARGET } from "../replysla";

describe("reply-SLA ping deal rule (2026-11-12 wrong-pipeline / 2026-11-16 repeat-reply duplicates)", () => {
  it("inlume: never tells the lane to create a deal, names pipeline 37 / stage 183", () => {
    const r = dealRule("inlume");
    expect(r).toContain("Do NOT create a Pipedrive deal -- ever.");
    expect(r).toContain("Inlume pipeline (37, stage 183");
    expect(r).not.toContain("63");
  });
  it("westpeak -> 12/55, pelicaniq -> 59/371, salescanyon -> 63/431", () => {
    expect(dealRule("westpeak")).toContain("(12, stage 55");
    expect(dealRule("pelicaniq")).toContain("(59, stage 371");
    expect(dealRule("salescanyon")).toContain("(63, stage 431");
  });
  it("no workspace's rule ever invites the lane to create a deal", () => {
    for (const ws of [...Object.keys(WORKSPACE_DEAL_TARGET), "mystery"]) {
      const r = dealRule(ws);
      expect(r).toContain("Do NOT create a Pipedrive deal -- ever.");
      expect(r).not.toMatch(/create it yourself|only if there is still no/i);
      expect(r).toContain("orphan check creates any that are still missing");
    }
  });
  it("lookup covers all persons and all owners; AE-owned deal = hands off; no deal = skip", () => {
    const r = dealRule("westpeak");
    expect(r).toContain("ALL persons with that email and ALL owners");
    expect(r).toContain("owned by someone other than Adam Stone, the lead is theirs -- do not reply");
    expect(r).toContain("If no deal exists yet, skip this lead for now; the sweep will bring it back.");
  });
  it("matches the listener DEAL_CONFIG pipelines", () => {
    expect(WORKSPACE_DEAL_TARGET.inlume.pipeline_id).toBe(37);
    expect(WORKSPACE_DEAL_TARGET.westpeak.pipeline_id).toBe(12);
  });
});
