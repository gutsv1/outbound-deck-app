// CL-U-* Customizer "Clean a list" (clean-only, 2026-11-16): public/czclean.js
// is a DOM-free port of the validated clean.py, loaded in a bare node:vm
// context (the abtests.ui pattern). Synthetic data in Rue's sheet shape.
import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function load() {
  const ctx = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(new URL("../../public/czclean.js", import.meta.url), "utf8"), ctx, { filename: "czclean.js" });
  // JSON round-trip: plain values out of the other realm.
  return (expr: string) => JSON.parse(vm.runInContext("JSON.stringify(" + expr + ")", ctx));
}
const run = load();
const csv = (rows: string[][]) => rows.map((r) => r.join(",")).join("\r\n") + "\r\n";
const A = "Ask for Decision maker";
// Email column shifted 2 rows down against company/website/phone (Rue's sheets).
const SHIFTED = csv([
  ["", "company name", "", "", "email", "website"],
  [A, "Acme Rings", "C Suite", "(415) 555-0100", "", "https://www.acmerings.com"],
  [A, "Birch Supply", "C Suite", "", "", "birchsupply.com"],
  [A, "Cedar Labs", "C Suite", "+44 20 7946 0958", "Sales@AcmeRings.com", "https://cedarlabs.io/about"],
  [A, "Dovetail", "C Suite", "", "birchsupply.orders@gmail.com", "http://dovetail.co"],
  [A, "Elm Studio", "C Suite", "555-0100", "maya@cedarlabs.io", "www.elmstudio.com"],
  [A, "Fern Works", "C Suite", "", "ops@shop.dovetail.co", "fernworks.com"],
  [A, "Gale Goods", "C Suite", "", "random@unrelated.biz", "galegoods.com"],
  [A, "Hollow Pine", "C Suite", "(212) 555-0199", "info@elmstudio.com", "hollowpine.com"],
  [A, "Ivy Lane", "C Suite", "", "info@elmstudio.com", "ivylane.com"],
]);
const clean = (text: string) => run(`clCleanCsv(${JSON.stringify(text)})`);
const byDomain = (res: { cleaned: string[][] }) => Object.fromEntries(res.cleaned.map((r) => [r[2], r]));

describe("CL-U-001 column detection", () => {
  it("names the blank header cells of Rue's layout from their values", () => {
    const res = clean(SHIFTED);
    expect(res.columns).toMatchObject({ contact_name: 0, company: 1, title: 2, phones: [3], email: 4, website: 5 });
    expect(res.rejectedHeader).toEqual(["contact_name", "company name", "title", "phone", "email", "website", "reason"]);
  });
  it("uses header aliases in any order", () => {
    const cols = run(`clDetectColumns(["Phone 1","Website URL","Company_Name","E-mail","First Name","Job Title"], [])`);
    expect(cols).toMatchObject({ company: 2, email: 3, website: 1, contact_name: 4, title: 5, phones: [0] });
  });
  it("refuses a file with no email or phone column, and an empty file", () => {
    expect(clean("company,website\r\nAcme,acme.com\r\n")).toMatchObject({ ok: false, error: "missing_columns" });
    expect(clean("email\r\n")).toMatchObject({ ok: false, error: "empty_file" });
  });
});

describe("CL-U-002 email re-pairing on a shifted list", () => {
  const res = clean(SHIFTED);
  const d = byDomain(res);
  it("detects the shift and counts each rule", () => {
    expect(res.stats.shifted).toBe(true);
    expect(res.stats.repair).toEqual({ by_domain: 4, by_parent_domain: 1, personal_by_name: 1, in_place: 0, unmatched_email: 1 });
  });
  it("pairs by domain and parent domain; phones stay on their row", () => {
    expect(d["acmerings.com"].slice(0, 8)).toEqual(["Acme Rings", "https://acmerings.com", "acmerings.com", "sales@acmerings.com",
      "business", "yes", "+14155550100", "NANP"]);
    expect(d["cedarlabs.io"].slice(3, 8)).toEqual(["maya@cedarlabs.io", "business", "yes", "+442079460958", "intl"]);
    expect(d["dovetail.co"].slice(3, 6)).toEqual(["ops@shop.dovetail.co", "business", "yes"]);
  });
  it("pairs a personal email only when its local part names the website (rows i-2..i+1)", () => {
    expect(d["birchsupply.com"].slice(3, 6)).toEqual(["birchsupply.orders@gmail.com", "personal", "n/a"]);
  });
  it("blanks placeholder contacts, keeps the title", () => {
    expect(d["acmerings.com"].slice(8)).toEqual(["", "C Suite"]);
  });
});

describe("CL-U-003 rejected reasons + phone-only rows", () => {
  const res = clean(SHIFTED);
  const reasons = res.rejected.map((r: string[]) => r[1] + ":" + r[6]);
  it("keeps 6 companies, one per domain, phone-only rows included", () => {
    expect(res.cleaned.map((r: string[]) => r[2])).toEqual(["acmerings.com", "birchsupply.com", "cedarlabs.io", "dovetail.co",
      "elmstudio.com", "hollowpine.com"]);
    expect(byDomain(res)["hollowpine.com"].slice(3, 8)).toEqual(["", "", "", "+12125550199", "NANP"]);
    expect(res.stats).toMatchObject({ input_rows: 9, records: 10, cleaned: 6, phone_invalid_blanked: 1 });
  });
  it("writes every dropped row with its reason, unmatched emails first", () => {
    expect(reasons).toEqual(["Gale Goods:unmatched_email", "Elm Studio:duplicate_email", "Fern Works:no_email", "Gale Goods:no_email",
      "Ivy Lane:no_email"]);
    expect(res.rejected[0][4]).toBe("random@unrelated.biz");
    expect(res.stats.rejected).toEqual({ unmatched_email: 1, no_email: 3, bad_email: 0, duplicate_email: 1, duplicate_domain: 0 });
  });
  it("junk phone blanked, row kept", () => {
    expect(byDomain(res)["elmstudio.com"].slice(3, 8)).toEqual(["info@elmstudio.com", "business", "yes", "", ""]);
  });
});

describe("CL-U-004 aligned lists keep emails in place", () => {
  const res = clean(csv([
    ["Company", "Email", "Website", "Phone Number", "First Name"],
    ["Acme Rings", "jo.smith@gmail.com", "acmerings.com", "", "Jo"],
    ["Birch Supply", "info@birchsupply.com", "birchsupply.com", "", "Owner"],
    ["Cedar Labs", "hello@cedar-mail.com", "cedarlabs.io", "", "Sam"],
  ]));
  it("no re-pairing, nothing dropped as unmatched", () => {
    expect(res.stats.shifted).toBe(false);
    expect(res.stats.repair.in_place).toBe(3);
    expect(res.cleaned.map((r: string[]) => [r[3], r[5], r[8]])).toEqual([["jo.smith@gmail.com", "n/a", "Jo"],
      ["info@birchsupply.com", "yes", ""], ["hello@cedar-mail.com", "no", "Sam"]]);
  });
});

describe("CL-U-005 dedupe", () => {
  const res = clean(csv([
    ["company", "email", "website", "phone"],
    ["Acme", "a@acme.com", "acme.com", ""],
    ["Acme West", "b@acme.com", "https://acme.com/west", "4155550100"],
    ["Acme Again", "c@acme.com", "acme.com", ""],
    ["Birch", "A@acme.com", "birch.com", ""],
    ["Phone A", "", "", "(415) 555-0123"],
    ["Phone B", "", "", "(415) 555-0124"],
  ]));
  it("one row per domain preferring a phone, dup email dropped, phone-only rows not collapsed", () => {
    expect(res.cleaned.map((r: string[]) => r[0])).toEqual(["Acme West", "Phone A", "Phone B"]);
    expect(res.rejected.map((r: string[]) => r[0] + ":" + r[4])).toEqual(["Acme:duplicate_domain", "Acme Again:duplicate_domain",
      "Birch:duplicate_email"]);
  });
});

describe("CL-U-006 phone normalization (clean.py rules)", () => {
  it.each([
    ["(415) 555-0100", "+14155550100", "NANP"], ["415.555.0100 ext 12", "+14155550100", "NANP"], ["1-415-555-0100", "+14155550100", "NANP"],
    ["+1 555 43 33 30", "", "invalid"], ["+86 769 5550 0109", "+8676955500109", "intl"], ["0044 20 7946 0958", "+442079460958", "intl"],
    ["(015) 555-0100", "", "invalid"], ["415 155 0100", "", "invalid"], ["222-222-2222", "", "invalid"], ["12345", "", "invalid"],
    ["+12", "", "invalid"], ["", "", ""],
  ])("%j -> %j %j", (raw, phone, type) => {
    expect(run(`clPhone(${JSON.stringify(raw)})`)).toEqual([phone, type]);
  });
});

describe("CL-U-007 email junk + CSV round trip", () => {
  it.each(["noreply@acme.com", "test@acme.com", "logo@2x.png", "user@example.com", "x@sentry.io", "a@b", "x@wixpress.com"])("%s is bad", (e) => {
    expect(run(`clBadEmail(${JSON.stringify(e)})`)).toBe(true);
  });
  it("good email passes, mailto/case/punctuation stripped", () => {
    expect(run(`clEmail(" MailTo:Jo.O'Neil@Acme.COM; ")`)).toBe("jo.o'neil@acme.com");
    expect(run(`clBadEmail("jo.o'neil@acme.com")`)).toBe(false);
  });
  it("parses BOM, CRLF, quotes, embedded newlines, ; files and writes them back", () => {
    const rows = run(`clParseCsv("\\ufeffa,b,c\\r\\n\\"x, y\\",\\"say \\"\\"hi\\"\\"\\",\\"l1\\nl2\\"\\r\\n\\r\\n1,,\\n")`);
    expect(rows).toEqual([["a", "b", "c"], ["x, y", 'say "hi"', "l1\nl2"], ["1", "", ""]]);
    expect(run(`clParseCsv("a;b\\n1;2")`)).toEqual([["a", "b"], ["1", "2"]]);
    expect(run(`clToCsv(["a","b"], [["x, y", 'say "hi"']])`)).toBe('a,b\r\n"x, y","say ""hi"""\r\n');
  });
});

describe("CL-UI-001 Clean a list panel (customizer.js)", () => {
  function loadUi() {
    const ctx = vm.createContext({
      console, setTimeout, clearTimeout, URL, URLSearchParams, fetch: () => new Promise(() => {}),
      document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
      window: { addEventListener() {}, location: { pathname: "/customizer", search: "" } },
    });
    for (const f of ["app.js", "customizer.js", "czclean.js"]) {
      vm.runInContext(fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8"), ctx, { filename: f });
    }
    return (expr: string) => vm.runInContext(expr, ctx);
  }
  it("idle panel: separate card, helper text, file input, no downloads", () => {
    const ui = loadUi();
    const html = String(ui("clPanelHtml()"));
    expect(html).toContain("CLEAN A LIST");
    expect(html).toContain("In Google Sheets: File &gt; Download &gt; CSV, then drop it here.");
    expect(html).toMatch(/id="cl-file" accept="\.csv,text\/csv"/);
    expect(html).not.toContain("cl-dl");
  });
  it("result: counts, reasons, phones and the two named downloads", () => {
    const ui = loadUi();
    ui(`clUi.name = "Rue May list.csv"; clUi.res = clCleanCsv(${JSON.stringify(SHIFTED)});`);
    const text = String(ui("clPanelHtml()")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("9 Input rows 6 Cleaned rows 6 Emails re-paired 5 Rejected");
    expect(text).toContain("1 Email matched no company");
    expect(text).toContain("Phones: 2 US/CA · 1 international · 3 without a phone · 1 junk numbers blanked");
    expect(text).toContain("Download Rue May list-cleaned.csv");
    expect(text).toContain("Download Rue May list-rejected.csv");
  });
  it("viewCustomizer mounts the panel; index.html loads czclean.js (customizer.js still after directives.js)", () => {
    const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
    expect(src("customizer.js")).toMatch(/'<div id="cl-box">' \+ clPanelHtml\(\)/);
    const scripts = [...src("index.html").matchAll(/src="\/([a-z]+\.js)"/g)].map((m) => m[1]);
    expect(scripts).toContain("czclean.js");
    expect(scripts.indexOf("customizer.js")).toBe(scripts.indexOf("directives.js") + 1);
  });
});
