// Customizer 5a -- addLeads() (POST /api/v2/leads/add) and the stub's leads/add
// handler. Test plan: test-plan-czl.md CZL-001 (+ plan section 7 facts).
// No Miniflare: addLeads only needs `fetch`, which stubInstantly replaces.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addLeads, type AddLeadInput } from "../instantly";
import type { Env } from "../types";
import { createdLeads, stubInstantly } from "./helpers/instantlystub";

const KEY = "ixk-SECRET-pelicaniq-77aa";
const CAMP = "0a1b2c3d-0000-4000-8000-00000000c0de";
const E = {} as unknown as Env;
const lead = (i: number, extra: Partial<AddLeadInput> = {}): AddLeadInput => ({
  email: `lead${i}@acme${i}.com`, first_name: `F${i}`, last_name: "", company_name: `Acme ${i}`,
  custom_variables: { ev_status: "valid", ev_checked_at: "2026-11-12", ev_catchall: false }, ...extra,
});
const sentBody = (calls: { body?: string }[], i = 0) => JSON.parse(calls[i].body ?? "{}") as Record<string, unknown>;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("addLeads request + mapping", () => {
  it("CZL-001: one POST /api/v2/leads/add with the documented v2 body only", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    const leads = [lead(0, { phone: "+1 555", website: "acme0.com", personalization: "Hi" }), lead(1)];
    const r = await addLeads(E, KEY, CAMP, leads, "cz-job7-run1-c0");
    expect(r.ok).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.path} ${c.ws}`)).toEqual(["POST /api/v2/leads/add pelicaniq"]);
    expect(sentBody(calls)).toEqual({
      campaign_id: CAMP, skip_if_in_workspace: true, verify_leads_on_import: false, idempotency_key: "cz-job7-run1-c0",
      leads: [
        { email: "lead0@acme0.com", first_name: "F0", company_name: "Acme 0", website: "acme0.com", personalization: "Hi", phone: "+1 555",
          custom_variables: { ev_status: "valid", ev_checked_at: "2026-11-12", ev_catchall: false } },
        { email: "lead1@acme1.com", first_name: "F1", company_name: "Acme 1",
          custom_variables: { ev_status: "valid", ev_checked_at: "2026-11-12", ev_catchall: false } },
      ],
    });
    expect(calls[0].result).toMatchObject({ status: 200, created: ["lead0@acme0.com", "lead1@acme1.com"] });
  });

  it("CZL-001: maps uploaded / skipped (total_sent - uploaded) / created indexes / detail", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: { inWorkspace: { pelicaniq: ["LEAD1@acme1.com"] } } });
    const leads = [lead(0), lead(1), lead(2), lead(0), lead(3, { email: "not-an-email" })];
    const r = await addLeads(E, KEY, CAMP, leads, "k1");
    expect(r.ok && r.data.uploaded).toBe(2);
    expect(r.ok && r.data.skipped).toBe(3);
    expect(r.ok && [...r.data.created].sort()).toEqual([0, 2]);
    expect(r.ok && r.data.detail).toEqual({ skipped_count: 1, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 1, duplicate_email_count: 1, remaining_in_plan: 99_998 });
    expect(createdLeads(calls)).toEqual(["lead0@acme0.com", "lead2@acme2.com"]);
  });

  it("CZL-001: a real-shaped 200 is mapped defensively (bad indexes dropped, missing counts default)", async () => {
    stubInstantly({ workspaces: { [KEY]: "westpeak" }, allowAddLeads: { fault: () => new Response(JSON.stringify({
      status: "success", leads_uploaded: 1, created_leads: [{ index: 1, id: "x" }, { index: 9 }, { index: -1 }, { index: "0" }, null],
    })) } });
    const r = await addLeads(E, KEY, CAMP, [lead(0), lead(1)], "k");
    expect(r).toEqual({ ok: true, data: { uploaded: 1, skipped: 1, created: new Set([1]), detail: {
      skipped_count: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0, remaining_in_plan: null } } });
  });

  it("CZL-001: honours INSTANTLY_API_BASE", async () => {
    const calls = stubInstantly({ origin: "http://127.0.0.1:8799", workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    const r = await addLeads({ INSTANTLY_API_BASE: "http://127.0.0.1:8799" } as unknown as Env, KEY, CAMP, [lead(0)], "k");
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe("idempotency", () => {
  it("CZL-001: a chunk lost after Instantly applied it, resent with the same key, reports the same leads and creates nothing twice", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: { statuses: ["lost"] } });
    const leads = [lead(0), lead(1)];
    expect(await addLeads(E, KEY, CAMP, leads, "cz-j1-r1-c0")).toEqual({ ok: false, status: 504, retryable: true, error: "upstream_error" });
    const again = await addLeads(E, KEY, CAMP, leads, "cz-j1-r1-c0");
    expect(again.ok && again.data.uploaded).toBe(2);
    expect(again.ok && [...again.data.created]).toEqual([0, 1]);
    expect(calls.map((c) => c.result?.replay)).toEqual([false, true]);
    expect(sentBody(calls, 1)).toEqual(sentBody(calls, 0));
    expect(createdLeads(calls)).toEqual(["lead0@acme0.com", "lead1@acme1.com"]);
  });

  it("CZL-001: a new key for the same emails is skipped by skip_if_in_workspace (never double-loaded)", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    await addLeads(E, KEY, CAMP, [lead(0)], "a");
    const r = await addLeads(E, KEY, CAMP, [lead(0), lead(1)], "b");
    expect(r.ok && r.data).toMatchObject({ uploaded: 1, skipped: 1, created: new Set([1]) });
    expect(createdLeads(calls)).toEqual(["lead0@acme0.com", "lead1@acme1.com"]);
  });

  it("IXSTUB-AL-001: the stub refuses a reused key with a different payload (422) and workspaces are separate", async () => {
    const K2 = "ixk-SECRET-westpeak-1";
    stubInstantly({ workspaces: { [KEY]: "pelicaniq", [K2]: "westpeak" }, allowAddLeads: true });
    await addLeads(E, KEY, CAMP, [lead(0)], "same");
    expect(await addLeads(E, KEY, CAMP, [lead(1)], "same")).toMatchObject({ ok: false, status: 422, error: "http_422", retryable: false });
    const other = await addLeads(E, K2, CAMP, [lead(0)], "same");
    expect(other.ok && other.data.uploaded).toBe(1);
  });
});

describe("failures are results, never throws", () => {
  const cases: [string, unknown, Record<string, unknown>][] = [
    ["401", 401, { status: 401, retryable: false, error: "scope_missing" }],
    ["403", 403, { status: 403, retryable: false, error: "scope_missing" }],
    ["402", 402, { status: 402, retryable: false, error: "http_402" }],
    ["404", 404, { status: 404, retryable: false, error: "not_found" }],
    ["400", 400, { status: 400, retryable: false, error: "http_400" }],
    ["429", 429, { status: 429, retryable: true, error: "rate_limited" }],
    ["500", 500, { status: 500, retryable: true, error: "upstream_error" }],
    ["503", 503, { status: 503, retryable: true, error: "upstream_error" }],
    ["network", new TypeError("fetch failed"), { status: 0, retryable: true, error: "network" }],
    ["timeout", "hang", { status: 0, retryable: true, error: "timeout" }],
    ["bad json", new Response("<html>", { status: 200 }), { status: 200, retryable: true, error: "bad_json" }],
    ["no created_leads", new Response(JSON.stringify({ status: "success" })), { status: 200, retryable: true, error: "bad_json" }],
  ];
  for (const [name, fault, want] of cases) {
    it(`CZL-001: ${name} -> {ok:false}`, async () => {
      const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: { fault: () => fault as never } });
      await expect(addLeads(E, KEY, CAMP, [lead(0)], "k", 50)).resolves.toEqual({ ok: false, ...want });
      expect(calls).toHaveLength(1);
    });
  }

  it("CZL-001: statuses[] faults only the listed calls, then answers normally", async () => {
    stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: { statuses: [429, null, 400] } });
    const seq = [];
    for (const k of ["a", "a", "b"]) seq.push(await addLeads(E, KEY, CAMP, [lead(0)], k));
    expect(seq.map((r) => (r.ok ? "ok" : r.error))).toEqual(["rate_limited", "ok", "http_400"]);
  });

  it("CZL-001: an unknown key is scope_missing (stub 401)", async () => {
    stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    expect(await addLeads(E, "ixk-unknown", CAMP, [lead(0)], "k")).toMatchObject({ ok: false, status: 401, error: "scope_missing" });
  });

  it("CZL-001: bad input is refused with bad_input and no call", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    const bad = { ok: false, status: 0, retryable: false, error: "bad_input" };
    const many = Array.from({ length: 1001 }, (_, i) => lead(i));
    expect(await addLeads(E, KEY, CAMP, [], "k")).toEqual(bad);
    expect(await addLeads(E, KEY, CAMP, many, "k")).toEqual(bad);
    expect(await addLeads(E, KEY, CAMP, [lead(0)], "")).toEqual(bad);
    expect(await addLeads(E, KEY, CAMP, [lead(0)], "x".repeat(129))).toEqual(bad);
    expect(await addLeads(E, KEY, "", [lead(0)], "k")).toEqual(bad);
    expect(await addLeads(E, KEY, CAMP, [lead(0, { email: "" })], "k")).toEqual(bad);
    expect(calls).toHaveLength(0);
    expect((await addLeads(E, KEY, CAMP, many.slice(0, 1000), "x".repeat(128))).ok).toBe(true);
  });

  it("CZL-001: no key and no lead email ever reaches a log line", async () => {
    let n = 0;
    const faults = [401, 503, new TypeError(`boom ${KEY}`), "hang"];
    stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: { fault: () => faults[n++ % 4] as never } });
    for (let i = 0; i < 4; i++) await addLeads(E, KEY, CAMP, [lead(i)], `k${i}`, 20);
    expect(logs).toHaveLength(4);
    for (const line of logs) {
      expect(line).toMatch(/^sdr_customizer instantly_write /);
      expect(line).not.toContain("SECRET");
      expect(line).not.toContain("acme");
    }
  });
});

describe("stubInstantly leads/add gate", () => {
  it("IXSTUB-AL-002: without allowAddLeads the write throws (addLeads sees a network error)", async () => {
    const calls = stubInstantly({ workspaces: { [KEY]: "pelicaniq" } });
    expect(await addLeads(E, KEY, CAMP, [lead(0)], "k")).toMatchObject({ ok: false, error: "network" });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/v2/leads/add" });
  });

  it("IXSTUB-AL-003: undocumented lead keys are a 400 (additionalProperties:false)", async () => {
    stubInstantly({ workspaces: { [KEY]: "pelicaniq" }, allowAddLeads: true });
    const r = await fetch("https://api.instantly.ai/api/v2/leads/add", { method: "POST", headers: { Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ campaign_id: CAMP, leads: [{ email: "a@b.co", job_title: "x" }] }) });
    expect(r.status).toBe(400);
  });
});
