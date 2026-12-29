// A lead whose campaign is gone (or cannot be read) must still be answerable
// from the mailbox they wrote to: the sender list falls back to the workspace.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleLeadSenders } from "../leaddashboard";
import type { Env, SdrUser } from "../types";

const admin = { id: 1, email: "a@b.example", role: "admin", app_role: null, client_id: null, status: "active" } as unknown as SdrUser;
const row = { workspace: "westpeak", lead_email: "lead@shop.example", email_id: "em-1", eaccount: "Sam@send.example" };
const env = {
  INSTANTLY_KEY_WESTPEAK: "k",
  INSTANTLY_API_BASE: "https://instantly.test",
  DB: { prepare: () => ({ bind: () => ({ first: async () => row, all: async () => ({ results: [] }) }) }) },
} as unknown as Env;
const account = { email: "sam@send.example", first_name: "Sam", last_name: "Hill", status: 1, setup_pending: false };

function api(campaign: Record<string, unknown> | null, campaignId: string | null) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const p = new URL(String(input)).pathname;
    if (p === "/api/v2/accounts") return Response.json({ items: [account] });
    if (p === "/api/v2/emails") return Response.json({ items: campaignId ? [{ campaign_id: campaignId }] : [] });
    if (p.startsWith("/api/v2/campaigns/") && campaign) return Response.json(campaign);
    return Response.json({ error: "not_found" }, { status: 404 });
  });
}
const call = async () =>
  (await handleLeadSenders(env, admin, new URL("https://app.test/api/leaddashboard/senders?row_id=5"))).json();

describe("handleLeadSenders without a usable campaign", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers the lead's own mailbox when the campaign was deleted", async () => {
    api(null, "c-1");
    expect(await call()).toMatchObject({
      ok: true, source: "workspace", campaign: { id: "c-1", name: null },
      original: { email: "sam@send.example", name: "Sam Hill", active: true },
    });
  });
  it("does the same when no campaign is known for the lead", async () => {
    api(null, null);
    expect(await call()).toMatchObject({ ok: true, source: "workspace", campaign: null, original: { active: true } });
  });
});
