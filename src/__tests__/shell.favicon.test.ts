// QA fix batch 2 (ALERT-E2E-SMOKE-001): Chrome asked for /favicon.ico, the
// Worker answered 404 and the console logged an error on every page (on
// master too). The icon is a data: URL inline in each shell (index.html and
// the auth page), so no request is made and no asset is added. Pinned here
// because headless Chromium in the Playwright suite never fetches favicons
// (the smoke only checks the href).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTENT_SECURITY_POLICY } from "../security";

const INDEX = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
const AUTHPAGE = readFileSync(new URL("../authpage.ts", import.meta.url), "utf8");

describe("SPA shell favicon (QA fix batch 2)", () => {
  it("UX-SHELL-FAVICON index.html declares exactly one inline SVG icon, in <head>, before any script", () => {
    const head = INDEX.slice(INDEX.indexOf("<head>"), INDEX.indexOf("</head>"));
    const icons = INDEX.match(/<link\b[^>]*\brel="(?:shortcut )?icon"[^>]*>/g) ?? [];
    expect(icons).toHaveLength(1);
    const icon = icons[0]!;
    expect(icon).toContain('type="image/svg+xml"');
    expect(icon).toContain('href="data:image/svg+xml,');
    expect(head).toContain(icon);
    expect(INDEX.indexOf(icon)).toBeLessThan(INDEX.indexOf("<script"));
    expect(INDEX).not.toMatch(/favicon\.ico/);
  });

  it("UX-SHELL-FAVICON the auth page declares the same inline SVG icon", () => {
    const icons = AUTHPAGE.match(/<link rel="icon"[^>]*>/g) ?? [];
    expect(icons).toHaveLength(1);
    expect(icons[0]).toContain('type="image/svg+xml"');
    expect(icons[0]).toContain('href="data:image/svg+xml,');
    expect(AUTHPAGE).not.toMatch(/favicon\.ico/);
  });

  it("UX-SHELL-FAVICON the inline SVG icon is the SC logo mark", () => {
    const [, href] = /<link rel="icon"[^>]*href="([^"]*)"/.exec(INDEX) ?? [];
    expect(href).toBeTruthy();
    const svg = decodeURIComponent((href ?? "").replace("data:image/svg+xml,", ""));
    expect(svg).toContain("url(#g)");
    expect(svg).toContain(">OD</text>");
  });

  it("UX-SHELL-FAVICON the CSP lets that data: icon load (img-src allows data:)", () => {
    const img = CONTENT_SECURITY_POLICY.split(";").map((d) => d.trim()).find((d) => d.startsWith("img-src "));
    expect(img?.split(/\s+/)).toContain("data:");
  });
});
