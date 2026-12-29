// Outbound Deck Customizer upload, POST /api/customizer/jobs (spec 4.1): CZ-U-006.
// Auth, validation, the 20,000 boundary and 413 are in customizer.czh-i001.test.ts.
// Real router, Miniflare D1 + R2, real migrations incl. 0048.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czInputKey } from "../czcore";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { bwCsv, json, SL_HEADER, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

const jobs = async () => (await h.env.DB.prepare("SELECT * FROM lg_cz_jobs").all()).results as Record<string, unknown>[];

describe("POST /api/customizer/jobs", () => {
  it("CZ-U-006 admin upload: 201, R2 object at czInputKey, job queued, event uploaded with actor", async () => {
    const csv = bwCsv(3);
    const res = await upload(h, admin, csv, "plq", "dir/bw_shopify_us.csv");
    expect(res.status).toBe(201);
    const body = await json<{ ok: boolean; job: { id: string; state: string; source: string; input_rows: number; filename: string } }>(res);
    expect(body.job).toMatchObject({ state: "queued", profile: "plq", source: "builtwith", input_rows: 3, filename: "bw_shopify_us.csv" });
    const obj = await h.env.MEDIA.get(czInputKey(body.job.id));
    expect(await obj?.text()).toBe(csv);
    const [job] = await jobs();
    expect(job).toMatchObject({ id: body.job.id, state: "queued", workspace: "pelicaniq", created_by: "pedro@westpeak.example", input_rows: 3 });
    const ev = await h.env.DB.prepare("SELECT kind, actor, detail_json FROM lg_cz_events WHERE job_id = ?").bind(body.job.id).all();
    expect(ev.results).toEqual([expect.objectContaining({ kind: "uploaded", actor: "pedro@westpeak.example" })]);
  });

  it("CZ-U-006 StoreLeads + inlume maps to the westpeak workspace; bryt is retired", async () => {
    const csv = `${SL_HEADER}shop.com,,,,,,,,a@shop.com\n`;
    const res = await upload(h, admin, csv, "inlume");
    expect(res.status).toBe(201);
    expect((await jobs())[0]).toMatchObject({ source: "storeleads", profile: "inlume", workspace: "westpeak" });
    const bryt = await upload(h, admin, csv, "bryt");
    expect(bryt.status).toBe(400);
    expect((await jobs()).length).toBe(1);
  });
});
