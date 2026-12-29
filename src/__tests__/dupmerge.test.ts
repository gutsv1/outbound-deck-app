// Duplicate-deal merge sweep (2026-11-16, Rue: "every reply makes a new
// deal"). Adam's open deals in the last 72 h -> every person with the lead's
// email -> open twins in the same pipeline -> merge Adam's duplicates into the
// survivor (AE-owned deal first, else furthest stage, else oldest). Synthetic
// data only; fetch is stubbed, no request leaves the process. IDs: DUP-U-*.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { clearStageCache, DUP_CHECKS_MAX, DUP_MERGES_MAX, pickSurvivor, runDupMerge } from "../dupmerge";

type Row = Record<string, unknown>;
const SLOW = 30_000;
const NOW = new Date("2026-11-16T12:00:00Z");
const ADAM = 1000107;
const ARA = 22000001;

let h: Harness;
/** Adam's open deals as GET /deals answers them (newest first). */
let owner: Row[];
let persons: Record<string, number[]>;
let deals: Record<number, Row[]>;
let stages: Row[];
let fail: RegExp | null;
let calls: { method: string; path: string; query: Record<string, string>; body: Row | null }[];

const ownerDeal = (id: number, email: string, add: string, o: Row = {}): Row =>
  ({ id, status: "open", user_id: { id: ADAM, name: "Adam Stone" }, pipeline_id: 12, stage_id: 55, add_time: add,
    person_id: { value: 500 + (id % 100), email: [{ value: email, primary: true }] }, ...o });
const personDeal = (id: number, add: string, o: Row = {}): Row =>
  ({ id, status: "open", user_id: { id: ADAM, name: "Adam Stone" }, pipeline_id: 12, stage_id: 55, add_time: add, ...o });

function stub(): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    const path = url.pathname.replace(/^\/v1/, "").replace(/^\/api\/v1/, "");
    calls.push({ method, path, query: Object.fromEntries(url.searchParams), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (fail && fail.test(`${method} ${path}`)) return ok({ success: false, error: "boom" }, 500);
    if (method === "GET" && path === "/deals") {
      const start = Number(url.searchParams.get("start") ?? 0), limit = Number(url.searchParams.get("limit") ?? 100);
      const page = owner.slice(start, start + limit);
      const more = start + limit < owner.length;
      return ok({ success: true, data: page, additional_data: { pagination: { more_items_in_collection: more, next_start: start + limit } } });
    }
    if (path.endsWith("/persons/search")) {
      const ids = persons[(url.searchParams.get("term") ?? "").toLowerCase()] ?? [];
      return ok({ success: true, data: { items: ids.map((id) => ({ item: { id } })) } });
    }
    const pm = /\/persons\/(\d+)\/deals$/.exec(path);
    if (pm) { const l = deals[Number(pm[1])] ?? []; return ok({ success: true, data: l.length ? l : null }); }
    if (path.endsWith("/stages")) return ok({ success: true, data: stages });
    const mm = /\/deals\/(\d+)\/merge$/.exec(path);
    if (mm && method === "PUT") return ok({ success: true, data: { id: calls.at(-1)!.body!.merge_with_id } });
    if (path.endsWith("/notes") && method === "POST") return ok({ success: true, data: { id: 7000 + calls.length } });
    throw new Error(`unexpected Pipedrive call ${method} ${path}`);
  });
}

beforeEach(async () => {
  h = await createHarness(true, true);
  owner = []; persons = {}; deals = {}; fail = null; calls = [];
  stages = [{ id: 55, pipeline_id: 12, order_nr: 1 }, { id: 56, pipeline_id: 12, order_nr: 2 }, { id: 57, pipeline_id: 12, order_nr: 3 }];
  clearStageCache();
  stub();
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const merges = () => calls.filter((c) => c.method === "PUT").map((c) => ({ dup: Number(/\/deals\/(\d+)\/merge/.exec(c.path)![1]), into: c.body!.merge_with_id }));
const notes = () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/notes")).map((c) => c.body!);
const writes = () => calls.filter((c) => c.method !== "GET");

const E = "lead@acme.example";
/** Original Adam deal 802532 (person 501) + lane duplicate 802545 (person 502). */
function pair(dupO: Row = {}, origO: Row = {}): void {
  owner = [
    ownerDeal(802545, E, "2026-11-16 10:00:05", { person_id: { value: 502, email: [{ value: E, primary: true }] }, ...dupO }),
    ownerDeal(802532, E, "2026-11-16 09:59:58", { person_id: { value: 501, email: [{ value: E, primary: true }] }, ...origO }),
  ];
  persons[E] = [501, 502];
  deals[501] = [personDeal(802532, "2026-11-16 09:59:58", origO)];
  deals[502] = [personDeal(802545, "2026-11-16 10:00:05", dupO)];
}

describe("duplicate-deal merge sweep", () => {
  it("DUP-U-001: merges the newer Adam duplicate into the older Adam deal, with a note", async () => {
    pair();
    const r = await runDupMerge(h.env, NOW, true);
    expect(r).toMatchObject({ ran: true, mode: "on", merged: 1, errors: 0, groups: 1 });
    expect(merges()).toEqual([{ dup: 802545, into: 802532 }]);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatchObject({ deal_id: 802532 });
    expect(String(notes()[0]!.content)).toBe("Merged duplicate deal #802545 (created 2026-11-16 10:00:05) into this deal — same lead email lead@acme.example, repeat reply.");
    const list = calls.find((c) => c.method === "GET" && c.path.endsWith("/deals"))!;
    expect(list.query).toMatchObject({ user_id: String(ADAM), status: "open", sort: "add_time DESC" });
  }, SLOW);

  it("DUP-U-002: an AE-owned twin is the survivor and is never merged away", async () => {
    // Original 802389 owned by Ara Preston (not in Adam's list); lane made 802519.
    owner = [ownerDeal(802519, E, "2026-11-16 10:00:00", { person_id: { value: 502, email: [{ value: E, primary: true }] } })];
    persons[E] = [501, 502];
    deals[501] = [personDeal(802389, "2026-11-10 08:00:00", { user_id: { id: ARA, name: "Ara Preston" }, stage_id: 55 })];
    deals[502] = [personDeal(802519, "2026-11-16 10:00:00", { stage_id: 57 })];
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(1);
    expect(merges()).toEqual([{ dup: 802519, into: 802389 }]);
    expect(calls.some((c) => c.path.endsWith("/stages"))).toBe(false);
    expect(calls.some((c) => c.method === "PUT" && c.path.includes("/deals/802389/"))).toBe(false);
  }, SLOW);

  it("DUP-U-003: a twin in a different pipeline is not merged", async () => {
    pair({}, { pipeline_id: 37, stage_id: 183 });
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(0);
    expect(writes()).toEqual([]);
  }, SLOW);

  it("DUP-U-004: lost (and won) twins are ignored", async () => {
    pair();
    owner = [owner[0]!];
    deals[501] = [personDeal(802532, "2026-11-16 09:59:58", { status: "lost" }), personDeal(850000, "2026-10-01 09:00:00", { status: "won" })];
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(0);
    expect(writes()).toEqual([]);
  }, SLOW);

  it("DUP-U-005: the deal furthest along by stage order survives, even if newer", async () => {
    pair({ stage_id: 57 }, { stage_id: 55 });
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(1);
    expect(merges()).toEqual([{ dup: 802532, into: 802545 }]);
  }, SLOW);

  it("DUP-U-006: shadow mode logs and makes no PUT / note", async () => {
    pair();
    (h.env as unknown as Row).DUP_MERGE = "shadow";
    const r = await runDupMerge(h.env, NOW, true);
    expect(r).toMatchObject({ ran: true, mode: "shadow", would_merge: 1, merged: 0 });
    expect(writes()).toEqual([]);
  }, SLOW);

  it("DUP-U-007: off makes no Pipedrive call at all", async () => {
    pair();
    (h.env as unknown as Row).DUP_MERGE = "off";
    const r = await runDupMerge(h.env, NOW, true);
    expect(r).toMatchObject({ ran: false, skipped: "off" });
    expect(calls).toEqual([]);
  }, SLOW);
});

describe("duplicate-deal merge sweep: fail closed, caps, window", () => {
  it("DUP-U-008: a person-deals lookup error skips the deal (no merge)", async () => {
    pair();
    fail = /^GET \/persons\/501\/deals$/;
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(0);
    expect(r.errors).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
  }, SLOW);

  it("DUP-U-009: a person-search error skips the deal; a stage-list error skips an all-Adam group", async () => {
    pair();
    fail = /^GET \/persons\/search$/;
    expect((await runDupMerge(h.env, NOW, true)).merged).toBe(0);
    expect(writes()).toEqual([]);
    fail = /^GET \/stages$/;
    calls = [];
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(0);
    expect(r.errors).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
  }, SLOW);

  it("DUP-U-010: a list error / a thrown fetch never throws out of the tick", async () => {
    pair();
    fail = /^GET \/deals$/;
    expect(await runDupMerge(h.env, NOW, true)).toMatchObject({ merged: 0, errors: 1 });
    vi.stubGlobal("fetch", async () => { throw new Error("socket"); });
    await expect(runDupMerge(h.env, NOW, true)).resolves.toMatchObject({ merged: 0 });
  }, SLOW);

  it("DUP-U-011: merges are capped at DUP_MERGES_MAX per tick", async () => {
    for (let i = 0; i < DUP_MERGES_MAX + 5; i++) {
      const e = `lead${i}@acme.example`;
      const dup = 860000 + i * 2, orig = dup + 1; // ids only; ages decide
      owner.push(ownerDeal(dup, e, `2026-11-16 ${String(11 - Math.floor(i / 60)).padStart(2, "0")}:${String(59 - (i % 60)).padStart(2, "0")}:00`, { person_id: { value: 1000 + i, email: [{ value: e, primary: true }] } }));
      persons[e] = [1000 + i];
      deals[1000 + i] = [personDeal(dup, "2026-11-16 11:00:00"), personDeal(orig, "2026-11-15 11:00:00", { user_id: { id: ARA } })];
    }
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.merged).toBe(DUP_MERGES_MAX);
    expect(merges()).toHaveLength(DUP_MERGES_MAX);
  }, SLOW);

  it("DUP-U-012: lookups are capped at DUP_CHECKS_MAX; deals older than 72 h are not read", async () => {
    for (let i = 0; i < DUP_CHECKS_MAX + 10; i++) {
      const e = `solo${i}@acme.example`;
      owner.push(ownerDeal(870000 - i, e, `2026-11-15 ${String(23 - Math.floor(i / 60)).padStart(2, "0")}:${String(59 - (i % 60)).padStart(2, "0")}:00`, { person_id: { value: 2000 + i, email: [{ value: e, primary: true }] } }));
    }
    const r = await runDupMerge(h.env, NOW, true);
    expect(r.checked).toBe(DUP_CHECKS_MAX);
    expect(calls.filter((c) => c.path.endsWith("/persons/search"))).toHaveLength(DUP_CHECKS_MAX);
    calls = []; owner = [ownerDeal(1, "old@acme.example", "2026-11-12 11:00:00")];
    expect((await runDupMerge(h.env, NOW, true)).checked).toBe(0);
    expect(calls.filter((c) => c.path.endsWith("/persons/search"))).toHaveLength(0);
  }, SLOW);

  it("DUP-U-013: outside the :00/:30 slot the scheduled tick does nothing", async () => {
    pair();
    const r = await runDupMerge(h.env, new Date("2026-11-16T12:15:00Z"));
    expect(r.ran).toBe(false);
    expect(calls).toEqual([]);
  }, SLOW);
});

describe("pickSurvivor", () => {
  const d = (id: number, owner_id: number, stage_id: number, add_time: string) => ({ id, owner_id, pipeline_id: 12, stage_id, add_time });
  const order = new Map([[55, { order_nr: 1 }], [57, { order_nr: 3 }]]);
  it("oldest non-Adam deal wins over stage; all-Adam -> stage, then age; no order -> null", () => {
    expect(pickSurvivor([d(3, ADAM, 57, "2026-11-01 00:00:00"), d(2, ARA, 55, "2026-11-05 00:00:00"), d(1, ARA + 1, 55, "2026-11-03 00:00:00")], order)!.id).toBe(1);
    expect(pickSurvivor([d(1, ADAM, 55, "2026-11-01 00:00:00"), d(2, ADAM, 57, "2026-11-05 00:00:00")], order)!.id).toBe(2);
    expect(pickSurvivor([d(2, ADAM, 55, "2026-11-05 00:00:00"), d(1, ADAM, 55, "2026-11-01 00:00:00")], order)!.id).toBe(1);
    expect(pickSurvivor([d(1, ADAM, 55, "2026-11-01 00:00:00"), d(2, ADAM, 57, "2026-11-05 00:00:00")], null)).toBeNull();
  });
});
