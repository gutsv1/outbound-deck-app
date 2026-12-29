import { describe, expect, it } from "vitest";
import { rankRows, rate } from "../mbxperf";

const r = (email: string, sent: number, pos: number, rep: number) => ({ email, sent, positive_rate: rate(pos, sent), reply_rate: rate(rep, sent) });

describe("mailbox performance ranking", () => {
  it("ranks by positive rate, then reply rate, then volume; non-senders last", () => {
    const out = rankRows([r("idle@x", 0, 0, 0), r("a@x", 100, 1, 2), r("b@x", 100, 1, 5), r("c@x", 100, 3, 1), r("d@x", 200, 2, 10)]);
    expect(out.map((x) => x.email)).toEqual(["c@x", "d@x", "b@x", "a@x", "idle@x"]);
  });
  it("rate is a percent with 3 decimals, null without sends", () => {
    expect(rate(1, 300)).toBe(0.333);
    expect(rate(1, 0)).toBeNull();
  });
});
