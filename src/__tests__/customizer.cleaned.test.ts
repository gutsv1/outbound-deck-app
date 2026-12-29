// Customizer hotfix 2026-11-12: cleaned lists (the team's prepared CSVs,
// header from Julio's real test50.csv) and the Inlume profile.
// Real router, Miniflare D1 + R2 for the upload/claim half.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CZ_PROFILES, findColumns, hostFilename, hostFilenameToken, parseCsv, sniffSource } from "../czcore";
import { instantlyKey, instantlyReadKey } from "../instantly";
import type { Env } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { BW_HEADER, CZ_TOKEN, host, json, upload } from "./helpers/czfx";

const JULIO = "website,category,tech_spend,monthly_revenue,company_name,email,industry,headcount,facebook_url,linkedin,city,state,country,customers";
const LEGACY_PREP = "website,email,first_name,last_name,company_name,title,phone,industry,country,city,state,headcount,revenue,instagram,facebook_url,twitter,linkedin_url,category";
const julioCsv = (n: number) => `${JULIO}\r\n${Array.from({ length: n }, (_, i) =>
  `shop${i}.example,cart functionality new sites,,,Shop ${i},a${i}@shop${i}.example,Pets,,,,Franklin,TN,US,customers`).join("\r\n")}\r\n`;

describe("sniffSource: cleaned lists", () => {
  it("Julio's real header and the 18-col legacy_prep layout are 'cleaned' with nothing missing", () => {
    for (const h of [JULIO, LEGACY_PREP, `﻿${JULIO}`]) {
      const { header } = parseCsv(h, 1);
      expect(sniffSource(header)).toBe("cleaned");
      expect(findColumns("cleaned", header)).toEqual([]);
    }
  });
  it("raw exports still win, and website + email alone stay unknown", () => {
    expect(sniffSource(parseCsv(`${BW_HEADER.trim()},website,company_name,email`, 1).header)).toBe("builtwith");
    expect(sniffSource(["website", "email", "first_name"])).toBeNull();
    expect(findColumns("cleaned", ["website", "email"])).toEqual(["company_name"]);
  });
  it("cleaned files reach the pipeline under the 'builtwith' source token", () => {
    expect(hostFilenameToken("westpeak", "cleaned")).toBe("_customers_builtwith_westpeak_wp-general_");
    expect(hostFilenameToken("westpeak", "storeleads")).toBe("_customers_storeleads_westpeak_wp-general_");
  });
});

describe("Inlume profile", () => {
  it("uses the legacy Inlume tokens and the westpeak workspace (its LEGACY campaigns live there)", () => {
    expect(CZ_PROFILES.inlume).toMatchObject({ label: "Inlume", workspace: "westpeak", company: "inlume", template: "inlume" });
    expect(hostFilename("x", "inlume", "cleaned", 9801)).toBe("x_patients_builtwith_inlume_inlume_9801.csv");
    expect(CZ_PROFILES.westpeak).toMatchObject({ label: "Westpeak / CloudPeak", customer: "customers", company: "westpeak", template: "wp-general" });
  });
  it("loads with the WESTPEAK keys; no INSTANTLY_*_INLUME secret is needed", () => {
    const env = { INSTANTLY_KEY_WESTPEAK: "w", INSTANTLY_READ_KEY_WESTPEAK: "r" } as unknown as Env;
    expect(instantlyKey(env, CZ_PROFILES.inlume.workspace)).toBe("w");
    expect(instantlyReadKey(env, CZ_PROFILES.inlume.workspace)).toBe("r");
  });
});

describe("upload + claim of a cleaned list", () => {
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

  it("accepts Julio's CRLF file as cleaned and the host claim carries source + token", async () => {
    const res = await upload(h, admin, julioCsv(50), "westpeak", "test50.csv");
    expect(res.status).toBe(201);
    expect((await json<{ job: Record<string, unknown> }>(res)).job).toMatchObject({ source: "cleaned", input_rows: 50 });
    const c = await json<{ job: Record<string, unknown> }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
    expect(c.job).toMatchObject({ source: "cleaned", filename_token: "_customers_builtwith_westpeak_wp-general_" });
  });

  it("an Inlume upload is scoped to the westpeak workspace", async () => {
    expect((await upload(h, admin, julioCsv(2), "inlume")).status).toBe(201);
    const job = await h.env.DB.prepare("SELECT profile, source, workspace FROM lg_cz_jobs").first();
    expect(job).toEqual({ profile: "inlume", source: "cleaned", workspace: "westpeak" });
  });
});
