// Customizer 2026-11-13: per-profile template variables (legacy_load.py
// VARS/REQ/BAD/PERSONAL), the Inlume -> westpeak workspace fix, and the host
// `import` route for already-personalized legacy batches.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CZ_PROFILES, leadVars, loadable } from "../czcore";
import { czLead } from "../czload";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CZ_TOKEN, GOOD_EXAMPLES, host, hostRow, json } from "./helpers/czfx";

const INV_RAW = { ai_subject: "patients", explanation: "I work at Inlume.", customers: "patients", business_type: "clinics", city: "Austin" };
const base = { email: "dr@clinic.com", services: "physio", examples: GOOD_EXAMPLES, elv_result: "ok" };

describe("loadable with a profile", () => {
  it("Inlume needs ai_subject + explanation", () => {
    expect(loadable({ ...base, profile: "inlume", raw: INV_RAW })).toEqual({ loadable: true, exclude_reason: null });
    expect(loadable({ ...base, profile: "inlume", raw: { ...INV_RAW, ai_subject: " " } }).exclude_reason).toBe("missing_vars");
    expect(loadable({ ...base, profile: "inlume", raw: { explanation: "x" } }).exclude_reason).toBe("missing_vars");
  });
  it("Westpeak needs explanation; header names are normalized", () => {
    expect(loadable({ ...base, profile: "westpeak", raw: {} }).exclude_reason).toBe("missing_vars");
    expect(loadable({ ...base, profile: "westpeak", raw: { " Explanation ": "ok text" } }).loadable).toBe(true);
  });
  it("bad copy in any template variable excludes the row", () => {
    expect(loadable({ ...base, profile: "inlume", raw: { ...INV_RAW, explanation: "Here is the {updated} text" } }).exclude_reason).toBe("bad_copy");
    expect(loadable({ ...base, profile: "inlume", raw: { ...INV_RAW, city: "a ".repeat(71) } }).exclude_reason).toBe("bad_copy");
  });
  it("personal mailboxes are excluded (legacy rule)", () => {
    expect(loadable({ ...base, email: "dr@gmail.com", profile: "inlume", raw: INV_RAW }).exclude_reason).toBe("personal_email");
    expect(loadable({ ...base, email: "dr@gmailclinic.com", profile: "inlume", raw: INV_RAW }).loadable).toBe(true);
  });
  it("PLQ and Bryt need nothing extra; no profile keeps the old rules", () => {
    expect(loadable({ ...base, profile: "plq", raw: {} }).loadable).toBe(true);
    expect(loadable({ ...base, profile: "bryt" }).loadable).toBe(true);
    expect(loadable({ ...base, email: "x@gmail.com" }).loadable).toBe(true);
  });
});

describe("lead payload", () => {
  it("Inlume leads carry the campaign's variables plus the ev_* tags", () => {
    const row = { id: 1, email: "dr@clinic.com", first_name: "Ann", company: "Clinic", website: "clinic.com",
      services: "physio", examples: GOOD_EXAMPLES, raw_json: JSON.stringify({ ...INV_RAW, crawler_text: "long" }) };
    const lead = czLead(row, "2026-11-13", "inlume");
    expect(lead.custom_variables).toEqual({ ...INV_RAW, services: "physio", examples: GOOD_EXAMPLES,
      ev_status: "ok", ev_date: "2026-11-13", ev_ok: 1, ev_catchall: 0, ev_block: 0 });
    expect(czLead(row, "2026-11-13").custom_variables).not.toHaveProperty("ai_subject");
  });
  it("leadVars keeps only the profile's non-empty vars", () => {
    expect(leadVars("westpeak", { explanation: "e", explanation2: "", business_type: "spas", city: "x" }))
      .toEqual({ explanation: "e", business_type: "spas" });
    expect(CZ_PROFILES.inlume.workspace).toBe("westpeak");
  });
});

describe("POST /api/ingest/customizer/import", () => {
  let h: AuthHarness;
  beforeEach(async () => {
    h = await createAuthHarness();
    h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.dispose();
  });

  it("needs the bearer and a valid profile + row count", async () => {
    expect((await host(h, "POST", "import", { profile: "inlume", rows: 2 }, null)).status).toBe(403);
    expect((await host(h, "POST", "import", { profile: "x", rows: 2 })).status).toBe(400);
    expect((await host(h, "POST", "import", { profile: "bryt", rows: 2 })).status).toBe(400); // retired 2026-11-13
    expect((await host(h, "POST", "import", { profile: "inlume", rows: 0 })).status).toBe(400);
    expect((await host(h, "POST", "import", { profile: "inlume", rows: 20001 })).status).toBe(400);
    expect((await host(h, "GET", "import")).status).toBe(405);
  });

  it("creates a running westpeak job; rows + complete make it ready with the normal rules", async () => {
    const res = await host(h, "POST", "import", { profile: "inlume", rows: 4, filename: "/x/352.Inlume_personalized.csv", host: "lg" });
    expect(res.status).toBe(201);
    const { job } = await json<{ job: { id: string; source: string; filename_token: string } }>(res);
    expect(job).toMatchObject({ source: "cleaned", filename_token: "_patients_builtwith_inlume_inlume_" });
    const row = await h.env.DB.prepare("SELECT state, workspace, filename, created_by, input_rows FROM lg_cz_jobs WHERE id = ?").bind(job.id).first();
    expect(row).toEqual({ state: "running", workspace: "westpeak", filename: "352.Inlume_personalized.csv", created_by: "host-import:lg", input_rows: 4 });
    // The claim queue is untouched: nothing to claim.
    expect((await json<{ job: unknown }>(await host(h, "POST", "claim", { host: "lg", running: 0 }))).job).toBeNull();
    const rows = [hostRow(0, { raw: INV_RAW }), hostRow(1, { raw: { explanation: "x" } }),
      hostRow(2, { raw: INV_RAW, email: "a@gmail.com" }), hostRow(3, { raw: INV_RAW, website: "shop0.com" })];
    expect((await host(h, "POST", `jobs/${job.id}/rows`, { seq: 0, rows })).status).toBe(200);
    const done = await json<{ state: string; loadable: number }>(await host(h, "POST", `jobs/${job.id}/complete`, { ok: true, rows: 4, chunks: 1 }));
    expect(done).toMatchObject({ state: "ready", loadable: 1 });
    const why = await h.env.DB.prepare("SELECT idx, exclude_reason FROM lg_cz_rows WHERE job_id = ? ORDER BY idx").bind(job.id).all();
    expect(why.results.map((r) => r.exclude_reason)).toEqual([null, "missing_vars", "personal_email", "duplicate_domain"]);
    const kinds = await h.env.DB.prepare("SELECT kind, actor FROM lg_cz_events WHERE job_id = ? ORDER BY id").bind(job.id).all();
    expect(kinds.results.map((k) => k.kind)).toEqual(["uploaded", "claimed", "ready"]);
  });
});
