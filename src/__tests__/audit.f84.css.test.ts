// F130 / F131 (fix round 5b-3 follow-up) -- the F84 block's
// CSS, read from public/app.css. F130: Retry failed inherited .btn-primary's
// width:100% and crushed the notice's text to 60 px (a 505 px tall tile row).
// F131: the notice detail, the Failed tile label and its last-retry line were
// 3.27 / 3.5 / 2.33:1. The browser measurement is in the handoff note.

import fs from "node:fs";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The last value `prop` gets in a rule whose selector list holds `sel`. */
function decl(sel: string, prop: string): string | null {
  let out: string | null = null;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(",").map((s) => s.trim()).includes(sel)) continue;
    for (const d of m[2].split(";")) {
      const [k, ...v] = d.split(":");
      if (k.trim() === prop) out = v.join(":").trim();
    }
  }
  return out;
}
const hex = (v: string): string => {
  const m = /^var\((--[\w-]+)\)$/.exec(v);
  return m ? hex(decl(":root", m[1])!) : v;
};
function lum(h: string): number {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a: string, b: string) => {
  const [lo, hi] = [lum(hex(a)), lum(hex(b))].sort((x, y) => x - y);
  return (hi + 0.05) / (lo + 0.05);
};

describe("F130: Retry failed is not a full-width button", () => {
  it("F130-1 a scoped rule beats .btn-primary's width:100%: auto width, no flex, one line", () => {
    expect(decl(".btn-primary", "width")).toBe("100%"); // the F68 root, untouched
    expect(decl(".au-failed-notice .au-retry-failed", "width")).toBe("auto");
    expect(decl(".au-failed-notice .au-retry-failed", "flex")).toBe("none");
    expect(decl(".au-failed-notice .au-retry-failed", "white-space")).toBe("nowrap");
  });
});

describe("F131: the F84 block's small text is >= 4.5:1", () => {
  it("F131-1 notice detail on the red notice", () => {
    const fg = decl(".au-failed-notice .au-banner-detail", "color");
    expect(fg).toBe("inherit"); // the notice's own ink
    expect(ratio(decl(".notice-bad", "color")!, decl(".notice-bad", "background")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("F131-2 the Failed tile label, its sub-line and the last-retry line on the page canvas", () => {
    for (const sel of [".au-failed-tile span", ".au-failed-tile small", ".au-failed-last"]) {
      expect(ratio(decl(sel, "color")!, "var(--canvas)"), sel).toBeGreaterThanOrEqual(4.5);
    }
  });
});
