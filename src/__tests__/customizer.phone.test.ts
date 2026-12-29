// SDR lead lists (2026-11-16): Rue's sheet shape ("", company name, "", "",
// email, website) sniffs as a cleaned list, its unnamed columns are named
// from their values, phones normalize to E.164 (shared vectors with
// cznorm.py) and placeholder contacts never become a first_name. Synthetic data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanedColumns, columnLetter, findColumns, parseCsv, sniffSource, unnamedColumns } from "../czcore";
import { normalizeHostRow } from "../czingest";
import { bestPhone, isNamePlaceholder, isNanpE164, normalizePhone, unnamedRole } from "../czphone";
import { GOOD_EXAMPLES, hostRow, RUE_CSV } from "./helpers/czfx";

const VECTORS = (JSON.parse(readFileSync(join(__dirname, "..", "..", "scripts", "customizer", "fixtures", "phone_vectors.json"), "utf8")) as {
  cases: [string, string, string, string | null][];
}).cases;

describe("normalizePhone (shared vectors with cznorm.py)", () => {
  it.each(VECTORS)("%j (%s) -> %j %j", (raw, country, phone, flag) => {
    expect(normalizePhone(raw, country)).toEqual({ phone, flag });
  });
  it("bestPhone takes the first usable candidate", () => {
    expect(bestPhone(["junk 12", "(415) 555-0100"])).toEqual({ phone: "+14155550100", flag: null });
    expect(bestPhone(["", " "])).toEqual({ phone: "", flag: null });
    expect(bestPhone(["12"])).toEqual({ phone: "", flag: "invalid" });
  });
  it("isNanpE164", () => {
    expect(isNanpE164("+14155550100")).toBe(true);
    expect(isNanpE164("+8676955500109")).toBe(false);
    expect(isNanpE164("+12115550100")).toBe(false);
  });
});

describe("Rue's sheet shape", () => {
  const { header, rows } = parseCsv(RUE_CSV);
  it("sniffs as a cleaned list with nothing missing", () => {
    expect(header).toEqual(["", "company name", "", "", "email", "website"]);
    expect(sniffSource(header)).toBe("cleaned");
    expect(findColumns("cleaned", header)).toEqual([]);
  });
  it("names the unnamed columns from their values", () => {
    expect(unnamedColumns(header, rows)).toEqual([
      { column: "A", index: 0, role: "contact_name" },
      { column: "C", index: 2, role: "title" },
      { column: "D", index: 3, role: "phone" },
    ]);
  });
  it("does not assign a role the header already names", () => {
    expect(unnamedColumns(["phone", "", "email", "website", "company"], [["+14155550100", "+14155550101", "a@b.co", "b.co", "B"]])).toEqual([]);
  });
  it("unnamedRole thresholds", () => {
    expect(unnamedRole(["+1 415 555 0100", "", "n/a", "(416) 555-0101"])).toBe("phone");
    expect(unnamedRole(["Retail", "Food"])).toBeNull();
    expect(unnamedRole([])).toBeNull();
    expect(columnLetter(0)).toBe("A");
    expect(columnLetter(27)).toBe("AB");
  });
  it("accepts the phone aliases", () => {
    for (const h of ["Phone Number", "telephone", "Mobile", "Phone 1"]) {
      expect(cleanedColumns(["website", "company", "email", h]).has("phone")).toBe(true);
    }
  });
});

describe("normalizeHostRow phones + placeholders", () => {
  it("normalizes a top-level phone and keeps the row loadable", () => {
    const r = normalizeHostRow(hostRow(0, { phone: "(415) 555-0100" }))!;
    expect(r).toMatchObject({ phone: "+14155550100", phone_flag: null, loadable: 1 });
    expect(String(r.examples)).toBe(GOOD_EXAMPLES);
  });
  it("falls back to raw Phone 1/2 columns, using the row country", () => {
    const r = normalizeHostRow(hostRow(1, { raw: { "Phone 1": "n/a", "Phone 2": "020 7946 0958", Country: "GB" } }))!;
    expect(r).toMatchObject({ phone: "+442079460958", phone_flag: null });
  });
  it("flags junk, and a row without a phone still flows for email", () => {
    expect(normalizeHostRow(hostRow(2, { phone: "+1 555 43 33 30" }))).toMatchObject({ phone: "", phone_flag: "invalid", loadable: 1 });
    expect(normalizeHostRow(hostRow(3))).toMatchObject({ phone: "", phone_flag: null, loadable: 1 });
    expect(normalizeHostRow(hostRow(4, { phone: "", raw: { phone_flag: "invalid" } }))).toMatchObject({ phone_flag: "invalid" });
  });
  it("moves a placeholder first_name to contact_name", () => {
    const r = normalizeHostRow(hostRow(5, { first_name: "Ask for Decision maker" }))!;
    expect(r.first_name).toBe("");
    expect(JSON.parse(String(r.raw_json)).contact_name).toBe("Ask for Decision maker");
    expect(isNamePlaceholder("Maria")).toBe(false);
  });
});
