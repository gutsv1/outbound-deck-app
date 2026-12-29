import { describe, expect, it } from "vitest";
import { prioritize } from "../dupmerge";
import type { OwnerOpenDeal } from "../pipedrive";

const deal = (id: number, email: string | null, pipeline: number | null = 37): OwnerOpenDeal => ({
  id, owner_id: 1000107, pipeline_id: pipeline, stage_id: 183, add_time: "2026-11-16 20:00:00", person_id: id, person_email: email,
});

describe("dupmerge prioritize", () => {
  it("puts same-email same-pipeline twins first, even past the newest-20 slice", () => {
    const list = Array.from({ length: 60 }, (_, i) => deal(1000 - i, `l${i}@x.com`));
    list.push(deal(500, "twin@x.com"), deal(499, "twin@x.com"));
    const out = prioritize(list, new Date("2026-11-16T22:30:00Z"));
    expect(out.slice(0, 2).map((d) => d.id)).toEqual([500, 499]);
    expect(out).toHaveLength(62);
  });
  it("same email in different pipelines or without email is not a twin", () => {
    const list = [deal(3, "a@x.com", 12), deal(2, "a@x.com", 37), deal(1, null), deal(0, null)];
    const out = prioritize(list, new Date("2026-11-16T22:30:00Z"));
    expect(out.map((d) => d.id)).toEqual([3, 2, 1, 0]);
  });
});
