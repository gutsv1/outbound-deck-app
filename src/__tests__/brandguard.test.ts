// Brand guard (2026-11-16, Abe/Kit: Inlume replies answered with SalesCanyon
// slots and booked on the SalesCanyon calendar). Synthetic data. IDs: BRAND-*.
import { beforeEach, describe, expect, it, vi } from "vitest";

const pipelines: Record<number, number | "err"> = {};
vi.mock("../pipedrive", () => ({
  getDealLite: async (_env: unknown, id: number) => {
    const p = pipelines[id];
    if (p === "err" || p === undefined) return { ok: false, detail: "boom", retryable: true };
    return { ok: true, data: { id, pipeline_id: p, stage_id: 1 } };
  },
}));
import { checkBookBrand, checkSendBrand } from "../brandguard";

let lastWs: string | null = null;
let allow: number[] = [];
const env = { DB: { prepare: (sql: string) => ({ bind: () => ({ first: async () =>
  sql.includes("sdr_settings") ? (allow.length ? { value: JSON.stringify(allow) } : null) : (lastWs ? { workspace: lastWs } : null) }) }) } } as never;

beforeEach(() => { for (const k of Object.keys(pipelines)) delete pipelines[Number(k)]; lastWs = null; allow = []; });

describe("checkSendBrand", () => {
  it("BRAND-001 SalesCanyon workspace is never refused", async () => {
    pipelines[1] = 63;
    expect((await checkSendBrand(env, { workspace: "salescanyon", dealId: 1, body: "SalesCanyon demo" })).refuse).toBeNull();
    expect((await checkSendBrand(env, { workspace: "salescanyon_ws2", dealId: 1, body: "x" })).refuse).toBeNull();
  });
  it("BRAND-002 Westpeak-workspace draft naming SalesCanyon is refused", async () => {
    const r = await checkSendBrand(env, { workspace: "westpeak", dealId: null, body: "Book here https://calendly.com/salescanyon-ai/x" });
    expect(r.refuse?.action).toBe("wrong_brand");
    expect(r.refuse?.reason).toBe("salescanyon_offer_outside_salescanyon_workspace");
    for (const body of ["Would a SalesCanyon demo help?", "Our Sales Canyon agent can call them"]) {
      expect((await checkSendBrand(env, { workspace: "westpeak", dealId: null, body })).refuse?.action, body).toBe("wrong_brand");
    }
  });
  it("BRAND-003 Westpeak-workspace send on a pipeline-63 deal is refused", async () => {
    pipelines[802506] = 63;
    const r = await checkSendBrand(env, { workspace: "westpeak", dealId: 802506, body: "Inlume helps clinics. Tue 8 AM PT?" });
    expect(r.refuse?.reason).toBe("salescanyon_deal_outside_salescanyon_workspace");
  });
  it("BRAND-004 Inlume deal (37) in Westpeak workspace passes", async () => {
    pipelines[802415] = 37;
    const r = await checkSendBrand(env, { workspace: "westpeak", dealId: 802415, body: "Inlume helps clinics." });
    expect(r.refuse).toBeNull(); expect(r.warning).toBeNull();
  });
  it("BRAND-005 pipeline lookup failure fails open with a warning", async () => {
    pipelines[5] = "err";
    const r = await checkSendBrand(env, { workspace: "pelicaniq", dealId: 5, body: "hi" });
    expect(r.refuse).toBeNull(); expect(r.warning).toBe("brand_pipeline_lookup_failed");
  });
});

describe("checkBookBrand", () => {
  it("BRAND-010 non-SalesCanyon org is not checked", async () => {
    pipelines[1] = 37;
    expect((await checkBookBrand(env, { org: "inlume", dealId: 1 })).refuse).toBeNull();
  });
  it("BRAND-011 SalesCanyon org refused when the conversation is in the Westpeak workspace (Kiss My ALs)", async () => {
    pipelines[802493] = 63; lastWs = "westpeak";
    const r = await checkBookBrand(env, { org: "salescanyon-ai", dealId: 802493 });
    expect(r.refuse?.reason).toBe("salescanyon_booking_for_non_salescanyon_thread");
  });
  it("BRAND-012 SalesCanyon org refused for a non-SalesCanyon pipeline deal", async () => {
    pipelines[2] = 37;
    expect((await checkBookBrand(env, { org: "salescanyon-ai", dealId: 2 })).refuse?.reason).toBe("salescanyon_booking_for_non_salescanyon_deal");
  });
  it("BRAND-013 SalesCanyon org on a SalesCanyon deal + thread passes", async () => {
    pipelines[3] = 63; lastWs = "salescanyon";
    expect((await checkBookBrand(env, { org: "salescanyon-ai", dealId: 3 })).refuse).toBeNull();
  });
});

describe("allow-list", () => {
  it("BRAND-020 an allow-listed legacy SalesCanyon deal may send and book from the Westpeak workspace", async () => {
    pipelines[900001] = 63; lastWs = "westpeak"; allow = [900001];
    const s = await checkSendBrand(env, { workspace: "westpeak", dealId: 900001, body: "SalesCanyon demo Tue?" });
    expect(s.refuse).toBeNull(); expect(s.warning).toBe("brand_allowlisted");
    expect((await checkBookBrand(env, { org: "salescanyon-ai", dealId: 900001 })).refuse).toBeNull();
  });
  it("BRAND-021 a deal not on the list is still refused", async () => {
    pipelines[900002] = 63; allow = [900001];
    expect((await checkSendBrand(env, { workspace: "westpeak", dealId: 900002, body: "hi" })).refuse?.action).toBe("wrong_brand");
  });
});
