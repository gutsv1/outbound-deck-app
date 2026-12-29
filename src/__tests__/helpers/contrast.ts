// WCAG 2.x contrast, computed from the colours app.css actually ships
// (fix round 5b-2: F97, F104, F126). Hex colours and var(--token) only.

import fs from "node:fs";

export const CSS = fs.readFileSync(new URL("../../../public/app.css", import.meta.url), "utf8");

function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const f = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const [r, g, b] = hexRgb(hex).map(f);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A custom property's value from :root (the first definition). */
export function token(name: string): string {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(CSS);
  if (!m) throw new Error(`no --${name} in app.css`);
  return m[1].trim();
}

/** The LAST value of `prop` in a rule whose selector list contains `selector`
 *  exactly (later rules win, as in the cascade at equal specificity). */
export function ruleValue(selector: string, prop: string): string {
  let found: string | null = null;
  for (const m of CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const sels = m[1].replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim());
    if (!sels.includes(selector)) continue;
    const d = new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+)`).exec(m[2]);
    if (d) found = d[1].trim();
  }
  if (found === null) throw new Error(`no ${prop} for ${selector}`);
  return found;
}

/** A colour value resolved to hex (var(--x) is looked up). */
export function hex(value: string): string {
  const v = /var\(--([\w-]+)\)/.exec(value);
  const out = v ? token(v[1]) : value;
  const m = /#[0-9a-fA-F]{3,6}\b/.exec(out);
  if (!m) throw new Error(`not a hex colour: ${value}`);
  return m[0];
}
