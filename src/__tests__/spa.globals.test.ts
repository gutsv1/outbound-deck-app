// Every public/*.js is a classic <script>: they all share ONE global scope.
// A top-level const/let/class/function name declared in two files makes the
// later file throw "Identifier has already been declared" at load, so none of
// its functions exist, and screensMissing() then holds the whole SPA on the
// boot screen. That shipped once (2026-12-11, aereminders.js vs
// airesponder.js: arUi/arPaint/arLoad/arBind) and blanked every page until
// rolled back. This pins: no top-level name is declared by two scripts, and
// every script index.html loads is checked.

import { describe, expect, it } from "vitest";
import fs from "node:fs";

const PUBLIC = new URL("../../public/", import.meta.url);
const DECL = /^(?:async\s+function\s*\*?|function\s*\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;

function topLevelNames(src: string): string[] {
  // Column-0 declarations are top level in this codebase (2-space indented
  // bodies everywhere). Block comments are skipped.
  const out: string[] = [];
  let inComment = false;
  for (const line of src.split("\n")) {
    if (inComment) { if (line.includes("*/")) inComment = false; continue; }
    if (line.startsWith("/*") && !line.includes("*/")) { inComment = true; continue; }
    const m = DECL.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

describe("SPA global scope", () => {
  it("no top-level name is declared by two scripts that index.html loads", () => {
    const index = fs.readFileSync(new URL("index.html", PUBLIC), "utf8");
    const files = [...index.matchAll(/<script [^>]*src="\/([^"]+\.js)"/g)].map((m) => m[1]);
    expect(files).toContain("app.js");
    expect(files).toContain("aereminders.js");
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const f of files) {
      const names = topLevelNames(fs.readFileSync(new URL(f, PUBLIC), "utf8"));
      for (const n of new Set(names)) {
        const prev = owner.get(n);
        if (prev && prev !== f) clashes.push(`${n}: ${prev} and ${f}`);
        else owner.set(n, f);
      }
    }
    expect(clashes).toEqual([]);
  });
});
