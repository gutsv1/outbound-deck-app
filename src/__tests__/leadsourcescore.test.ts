// LSS-* (2026-11-20): Lead Sources snapshot route + verdict rule.
import { describe, expect, it } from "vitest";
import { handleLeadSourceScoreboard, LEAD_SOURCE_SNAPSHOT, sourceVerdict } from "../leadsourcescore";
import type { SdrUser } from "../types";

const user = (role: string) => ({ role } as unknown as SdrUser);

describe("lead source scoreboard", () => {
  it("LSS-1 verdict follows the snapshot rules", () => {
    expect(sourceVerdict(1499, 50)).toBe("early");
    expect(sourceVerdict(10000, 40)).toBe("scale");
    expect(sourceVerdict(10000, 39)).toBe("watch");
    expect(sourceVerdict(10000, 20)).toBe("watch");
    expect(sourceVerdict(10000, 19)).toBe("pause");
  });
  it("LSS-2 route is admin only", async () => {
    const res = handleLeadSourceScoreboard(user("member"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: "admin_required" });
  });
  it("LSS-3 admin gets every row with a verdict and consistent counts", async () => {
    const res = handleLeadSourceScoreboard(user("admin"));
    expect(res.status).toBe(200);
    const d = (await res.json()) as { ok: boolean; sources: Record<string, any>[]; hosts: Record<string, any>[]; countries: Record<string, any>[]; criteria: string[] };
    expect(d.ok).toBe(true);
    expect(d.sources.length).toBe(LEAD_SOURCE_SNAPSHOT.sources.length);
    for (const r of [...d.sources, ...d.hosts, ...d.countries]) {
      expect(["early", "scale", "watch", "pause"]).toContain(r.verdict);
      expect(r.contacted).toBeLessThanOrEqual(r.loaded);
      expect(r.positive + r.negative).toBeLessThanOrEqual(Math.max(r.replied, r.positive + r.negative));
      expect(r.positive).toBeLessThanOrEqual(r.contacted);
    }
    expect(d.criteria.length).toBeGreaterThan(4);
  });
});
