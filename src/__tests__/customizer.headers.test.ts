// Customizer hotfix 2026-11-13: cleaned-list header names are normalized and
// common aliases accepted. Julio's Inlume_StoreLeads_Health_Batch_01.csv
// ("website, company name, email, industry, linkedin_url, facebook_url, ...")
// was rejected as unknown_source because 'company name' != 'company_name'.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanHeaderName, findColumns, parseCsv, sniffSource } from "../czcore";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { BW_HEADER, CZ_TOKEN, SL_HEADER, host, json, upload } from "./helpers/czfx";

const INLUME = "website, company name, email, industry, linkedin_url, facebook_url, city, state, country, phone, notes";
const hdr = (h: string) => parseCsv(h, 1).header;

describe("cleaned header normalization + aliases", () => {
  it("accepts the exact header from the rejected Inlume upload (with BOM too)", () => {
    for (const h of [INLUME, `﻿${INLUME}`]) {
      expect(sniffSource(hdr(h))).toBe("cleaned");
      expect(findColumns("cleaned", hdr(h))).toEqual([]);
    }
  });

  it.each([
    "Website,Company Name,Email",
    "WEBSITE , company-name , E-mail",
    "domain,company,email_address",
    "url,CompanyName,email",
    "Website URL,Business Name,Email Address",
    "site,organization,e-mail,linkedin_profile,facebook",
    "Segment,ELV Result,Employee Linkedin,Company URL,First Name,Last Name,Title,Email,Company Name,phone",
    "company_website,company,email",
  ])("%s -> cleaned", (h) => {
    expect(sniffSource(hdr(h))).toBe("cleaned");
    expect(findColumns("cleaned", hdr(h))).toEqual([]);
  });

  it("normalizes names: trim, BOM, lowercase, spaces/dashes -> _", () => {
    expect(cleanHeaderName("﻿ Company  Name ")).toBe("company_name");
    expect(cleanHeaderName("e-mail")).toBe("e_mail");
    expect(cleanHeaderName("linkedin_url")).toBe("linkedin_url");
  });

  it("raw BuiltWith / StoreLeads detection is unchanged and still wins", () => {
    expect(sniffSource(hdr(BW_HEADER.trim()))).toBe("builtwith");
    expect(sniffSource(hdr(SL_HEADER.trim()))).toBe("storeleads");
  });

  it("still needs all three: missing ones are named canonically", () => {
    expect(sniffSource(hdr("website,email,industry"))).toBeNull();
    expect(sniffSource(hdr("company name,email,industry"))).toBeNull();
    expect(findColumns("cleaned", hdr("Website,E-mail"))).toEqual(["company_name"]);
  });
});

describe("upload of the Inlume header", () => {
  let h: AuthHarness;
  let admin: string;
  beforeEach(async () => {
    h = await createAuthHarness();
    h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.dispose();
  });

  it("is accepted as cleaned (201) and the claim carries the Inlume token", async () => {
    const row = (i: number) => `clinic${i}.example,Clinic ${i},a${i}@clinic${i}.example,Health,,,Austin,TX,US,,`;
    const csv = `${INLUME}\r\n${[0, 1, 2].map(row).join("\r\n")}\r\n`;
    const res = await upload(h, admin, csv, "inlume", "Inlume_StoreLeads_Health_Batch_01.csv");
    expect(res.status).toBe(201);
    expect((await json<{ job: Record<string, unknown> }>(res)).job).toMatchObject({ source: "cleaned", input_rows: 3 });
    const c = await json<{ job: Record<string, unknown> }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
    expect(c.job).toMatchObject({ source: "cleaned", filename_token: "_patients_builtwith_inlume_inlume_" });
  });
});
