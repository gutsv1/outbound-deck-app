// Full Funnel Demos Booked sync: BOOKED-SYNC-001..004, stubbed Pipedrive, real D1.
// 2026-11-26: LITERAL filter counts -- one shadow-filter query per (brand, day).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFunnelSync } from "../funnelsync";
import { createHarness, type Harness } from "./helpers/harness";

const SLOW = 30_000;
const NOW = new Date("2026-11-25T20:00:00Z"); // window 2026-11-05 .. 2026-11-25 PT
let h: Harness;
let calls: { method: string; path: string; body: any; query: Record<string, string> }[];
let filters: Record<number, unknown>;
let shadows: Map<number, unknown>;
let nextShadow: number;
let flows: Record<number, [string, number | null, number | null][]>;
let rue: Record<number, unknown>;
let tzMe: string | null;

const ok = (data: unknown, more = false) => new Response(JSON.stringify({ success: true, data,
  additional_data: { pagination: { more_items_in_collection: more } } }), { status: 200, headers: { "Content-Type": "application/json" } });
const cond = (field_id: string, operator: string, value: unknown, extra_value: unknown = null) => ({ object: "deal", field_id, operator, value, extra_value });
const riaFilter = (stage: string) => ({ glue: "and", conditions: [{ glue: "and", conditions: [
  cond("entered_stage", ">=", "2026-11-24", stage), cond("entered_stage", "<=", "2026-11-24", stage), cond("12661", "=", "833,834")] },
{ glue: "or", conditions: [] }] });
const SRC = "0616e11dc049b092423791b9925ed2f05d3ae80d";
const deal = (id: number, stage: number, sct: string | null, src: string, add = "2026-11-01 10:00:00") =>
  ({ id, stage_id: stage, pipeline_id: 12, add_time: add, stage_change_time: sct, status: "open", [SRC]: src });
// Members of each shadow filter, keyed "<stage>|<day>" from its conditions.
let members: Record<string, unknown[]>;

beforeEach(async () => {
  h = await createHarness(true, true);
  calls = []; shadows = new Map(); nextShadow = 900; tzMe = "America/Sao_Paulo";
  filters = {};
  rue = { 305451: riaFilter("54"), 305492: riaFilter("372"), 305491: riaFilter("184") };
  members = {
    // NOW = 2026-11-25 17:00 Sao Paulo: today 11-25, yesterday 11-24.
    "54|2026-11-25": [deal(1, 54, null, "834"), deal(2, 79, null, "833"), deal(5, 54, null, "836")],
    "54|2026-11-24": [deal(1, 54, null, "834"), deal(3, 54, null, "834")], // deal 1 on both days: literal, counted twice
    "54|2026-11-05": [deal(4, 54, null, "833")],
    "372|2026-11-25": [deal(6, 372, null, "833")],
  };
  flows = {};
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (!u.hostname.endsWith("pipedrive.com")) throw new Error("unexpected " + u.hostname);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const path = u.pathname.replace(/^\/api\/v1/, "").replace(/^\/v1/, "");
    calls.push({ method, path, body, query: Object.fromEntries(u.searchParams) });
    let m;
    // Paged like the real account (~240 stages > one page): Inlume's stage is on page 2.
    if (path === "/stages" && u.searchParams.get("start") === "0") return ok([[52, 1], [55, 2], [54, 3], [79, 4]].map(([id, o]) => ({ id, order_nr: o, pipeline_id: 12 }))
      .concat([{ id: 372, order_nr: 3, pipeline_id: 59 }]), true);
    if (path === "/stages") return ok([{ id: 184, order_nr: 3, pipeline_id: 37 }]);
    if (path === "/users/me") return ok({ id: 1, timezone_name: tzMe });
    if ((m = path.match(/^\/filters\/(\d+)$/))) {
      const id = Number(m[1]);
      if (method === "GET") return rue[id] ? ok({ id, conditions: rue[id] }) : new Response("{}", { status: 404 });
      if (method === "PUT") {
        if (!shadows.has(id)) return new Response(JSON.stringify({ success: false, error: "Filter not found" }), { status: 404 });
        shadows.set(id, body.conditions); return ok({ id });
      }
    }
    if (path === "/filters" && method === "POST") { const id = nextShadow++; shadows.set(id, body.conditions); return ok({ id, name: body.name }); }
    if (path === "/deals" && u.searchParams.get("filter_id")) {
      const c = shadows.get(Number(u.searchParams.get("filter_id"))) as any;
      const k = c.conditions[0].conditions[0];
      return ok(members[`${k.extra_value}|${k.value}`] ?? []);
    }
    if ((m = path.match(/^\/deals\/(\d+)\/flow$/))) {
      return ok((flows[Number(m[1])] ?? []).map(([t, o, n]) => ({ object: "dealChange", timestamp: t, data: { field_key: "stage_id", old_value: o, new_value: n, log_time: t } })));
    }
    if (path.endsWith("/deals/timeline")) return ok([]);
    if (path.endsWith("/activities")) return ok([]);
    throw new Error("unexpected " + method + " " + path);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });

const rows = async () => (await h.env.DB.prepare("SELECT day, brand, metric, n FROM sdr_funnel_booked ORDER BY brand, day, metric").all()).results;
const dealRows = async () => (await h.env.DB.prepare("SELECT brand, deal_id, day, source FROM sdr_funnel_booked_deals ORDER BY brand, deal_id").all()).results;
const writes = () => calls.filter((c) => c.method !== "GET");

describe("BOOKED-SYNC-001 literal filter counts per (brand, day)", () => {
  it("runs Rue's stage + Deal Source for ONE day at a time on Outbound Deck's shadows; counts what Pipedrive returns", async () => {
    const r = await runFunnelSync(h.env, NOW, true);
    expect(r).toMatchObject({ ran: true, booked_complete: true });
    expect(r.booked?.westpeak).toMatchObject({ status: "ok", filter: 305451, shadow: 900, stage: 54, deals: 6, other_source: 1 });
    // today + yesterday (Sao Paulo) + 2 rotating older window days.
    const sh = calls.filter((c) => c.method !== "GET" && c.path.startsWith("/filters") && c.body?.conditions?.conditions[0].conditions[0].extra_value === "54");
    expect(sh.map((c) => c.body.conditions.conditions[0].conditions[0].value)).toEqual(["2026-11-25", "2026-11-24", "2026-11-05", "2026-11-06"]);
    expect(sh[0].body.conditions.conditions[0].conditions).toEqual([
      { object: "deal", field_id: "entered_stage", operator: ">=", extra_value: "54", value: "2026-11-25" },
      { object: "deal", field_id: "entered_stage", operator: "<=", extra_value: "54", value: "2026-11-25" },
      { object: "deal", field_id: "12661", operator: "=", value: "833,834", extra_value: null }]);
    // Rue's own filters are only read, never written.
    expect(writes().some((c) => ["/filters/305451", "/filters/305492", "/filters/305491"].includes(c.path))).toBe(false);
    expect(await rows()).toEqual([
      { day: "2026-11-25", brand: "plq", metric: "booked_email", n: 1 },
      { day: "2026-11-05", brand: "westpeak", metric: "booked_email", n: 1 },
      { day: "2026-11-24", brand: "westpeak", metric: "booked_call", n: 2 },
      { day: "2026-11-25", brand: "westpeak", metric: "booked_call", n: 1 },
      { day: "2026-11-25", brand: "westpeak", metric: "booked_email", n: 1 },
    ]);
  }, SLOW);

  it("BOOKED-SYNC-002 next run: rotation moves on, older rows stay; a deleted shadow is re-created", async () => {
    await runFunnelSync(h.env, NOW, true);
    calls = [];
    shadows.delete(901);
    members["54|2026-11-25"] = [deal(1, 54, null, "834")];
    const r = await runFunnelSync(h.env, new Date(NOW.getTime() + 3_600_000), true);
    expect(r.booked?.plq).toMatchObject({ status: "ok", shadow: 903 });
    const days = calls.filter((c) => c.path === "/filters/900").map((c) => c.body.conditions.conditions[0].conditions[0].value);
    expect(days).toEqual(["2026-11-25", "2026-11-24", "2026-11-07", "2026-11-08"]);
    const w = (await rows()).filter((x: any) => x.brand === "westpeak");
    expect(w).toContainEqual({ day: "2026-11-05", brand: "westpeak", metric: "booked_email", n: 1 }); // not re-counted, kept
    expect(w).toContainEqual({ day: "2026-11-25", brand: "westpeak", metric: "booked_call", n: 1 });
    expect(w.some((x: any) => x.day === "2026-11-25" && x.metric === "booked_email")).toBe(false);
  }, SLOW);
});

describe("BOOKED-SYNC-003 an unexpected filter keeps that brand's previous rows", () => {
  it("logs the shape, keeps the rows, other brands still sync, rotation does not advance", async () => {
    await runFunnelSync(h.env, NOW, true);
    const before = (await rows()).filter((x: any) => x.brand === "westpeak");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    rue[305451] = { glue: "and", conditions: [{ glue: "and", conditions: [cond("12661", "=", "833")] }, { glue: "or", conditions: [] }] };
    calls = [];
    const r = await runFunnelSync(h.env, new Date(NOW.getTime() + 3_600_000), true);
    expect(r.booked?.westpeak?.status).toBe("unexpected_filter: stage_range_missing");
    expect(r.booked?.plq?.status).toBe("ok");
    expect(r.booked_complete).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).startsWith("sdr_funnel_booked unexpected_filter"))).toBe(true);
    expect((await rows()).filter((x: any) => x.brand === "westpeak")).toEqual(before);
    expect(writes().some((c) => c.path === "/filters/900")).toBe(false);
    const rot = await h.env.DB.prepare("SELECT value FROM sdr_settings WHERE key = 'funnel_booked.rotate'").first<{ value: string }>();
    expect(rot?.value).toBe("2");
    warn.mockRestore();
  }, SLOW);
});

describe("BOOKED-SYNC-004 filter days follow the Pipedrive user's timezone", () => {
  it("Vancouver user: 03:30Z Nov 26 is still Nov 25 there; an invalid zone falls back to Sao Paulo", async () => {
    tzMe = "America/Vancouver";
    const at = new Date("2026-11-26T03:30:00Z");
    const r = await runFunnelSync(h.env, at, true);
    expect(r.booked_tz).toBe("America/Vancouver");
    const days = calls.filter((c) => c.method !== "GET" && c.body?.conditions?.conditions[0].conditions[0].extra_value === "54")
      .map((c) => c.body.conditions.conditions[0].conditions[0].value);
    expect(days.slice(0, 2)).toEqual(["2026-11-25", "2026-11-24"]);
    tzMe = "Not/AZone"; calls = [];
    const r2 = await runFunnelSync(h.env, new Date(at.getTime() + 3_600_000), true);
    expect(r2.booked_tz).toBe("America/Sao_Paulo");
    const d2 = calls.filter((c) => c.path === "/filters/900").map((c) => c.body.conditions.conditions[0].conditions[0].value);
    expect(d2[0]).toBe("2026-11-26");
  }, SLOW);
});
