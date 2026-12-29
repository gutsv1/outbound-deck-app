// AID-U-067 (finding h): asking a seed script what it does must
// not write anything. `--help` used to fall through to the generator and
// create seed-aidrafts.sql in the working tree.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("scripts/seed-aidrafts.mjs --help", () => {
  it("prints its usage to stdout and writes no file, in any directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidraft-help-"));
    try {
      const out = execFileSync(process.execPath, ["scripts/seed-aidrafts.mjs", "--help", `--out=${dir}`], {
        encoding: "utf8",
      });
      expect(out).toContain("Usage: node scripts/seed-aidrafts.mjs");
      for (const flag of ["--demo", "--empty-start", "--kb-only", "--on", "--token"]) expect(out).toContain(flag);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
