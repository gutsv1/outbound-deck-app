// DIR-U-003 (QA) -- validateDirective() names each refusal, and
// POST /api/directives refuses before any D1 write or upstream fetch.
//
// Contract: spec.md section 4.5 table (lines 338-343): every validation refusal
// is HTTP 400 -- bad_json, confirmation_required, directive_empty,
// directive_too_long ({max_bytes:4096, bytes:n}), directive_bad_chars,
// targets_invalid ("targets not 'all' or a non-empty array of ACTIVE lane
// keys"). Acceptance (spec line 1194): all refused "before any D1 write or
// upstream call". AC: targets:['nope'] -> targets_invalid,
// "Each error code as listed with HTTP 400; rows 0; stub.calls === []".
//
// Each route refusal is split into two it()s: (a) code + zero fetch + zero
// rows, (b) the literal HTTP 400. That keeps (a) green at baseline, so the
// mutation check can tell a dropped/reordered refusal from the status defect.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED. Every request is caught
// by origin stubs that record calls; the JetHatch stub throws on any POST unless
// the positive control opts in. Keys below are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";
import { validateDirective } from "../directives";
import { DIRECTIVE_MAX_BYTES, SESSION_COOKIE } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key-168";
const PIPEDRIVE_KEY = "qa-fake-pipedrive-token-168";

const FLEET = [
  { id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi" },
  { id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout" },
  { id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein" },
  { id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi" },
  { id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu" },
  { id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry" },
];

function healthySnapshot(): FleetSnapshot {
  const now = new Date().toISOString();
  return {
    agents: FLEET.map((f) => ({
      agent: {
        id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: "sess-" + f.id.slice(0, 8), agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; path: string; body?: string }

/** By-origin JetHatch stub chained after the Pipedrive stub; records every call. */
function stubJethatch(allowPosts: boolean): { calls: JhCall[] } {
  const calls: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(), path: url.pathname,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method !== "GET") {
      if (!allowPosts) throw new Error(`unexpected ${call.method} to JetHatch: ${call.path}`);
      return new Response(JSON.stringify({ id: "msg-" + calls.length }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [], next_cursor: null }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  });
  return { calls };
}

const OK = { body: "Prioritise replies before new outreach.", targets: "all", confirmed: true } as const;
const TOO_LONG = "a".repeat(DIRECTIVE_MAX_BYTES + 1); // 4,097 bytes
const EURO_OVER = "€".repeat(1366); // 1,366 chars, 4,098 bytes

// Every refusal named by spec section 4.5 / AC, each with every OTHER field valid,
// so exactly one check is responsible for the refusal.
const REFUSALS: Array<{ name: string; input: Record<string, unknown>; error: string; extra?: Record<string, unknown> }> = [
  { name: "confirmed:false", input: { ...OK, confirmed: false }, error: "confirmation_required" },
  { name: "confirmed missing", input: { body: OK.body, targets: "all" }, error: "confirmation_required" },
  { name: "confirmed:'true' (string)", input: { ...OK, confirmed: "true" }, error: "confirmation_required" },
  { name: "confirmed:1", input: { ...OK, confirmed: 1 }, error: "confirmation_required" },
  { name: "body ''", input: { ...OK, body: "" }, error: "directive_empty" },
  { name: "body whitespace only", input: { ...OK, body: "  \n\t\r  " }, error: "directive_empty" },
  { name: "body missing", input: { targets: "all", confirmed: true }, error: "directive_empty" },
  { name: "body non-string (123)", input: { ...OK, body: 123 }, error: "directive_empty" },
  { name: "body 4,097 ASCII bytes", input: { ...OK, body: TOO_LONG }, error: "directive_too_long", extra: { max_bytes: 4096, bytes: 4097 } },
  { name: "body 1,366 euro signs = 4,098 bytes", input: { ...OK, body: EURO_OVER }, error: "directive_too_long", extra: { max_bytes: 4096, bytes: 4098 } },
  { name: "body with \\u0007", input: { ...OK, body: "ring \u0007 bell" }, error: "directive_bad_chars" },
  { name: "body with \\u0000", input: { ...OK, body: "nul \u0000" }, error: "directive_bad_chars" },
  { name: "body with \\u001b (ESC)", input: { ...OK, body: "\u001b[31mred" }, error: "directive_bad_chars" },
  { name: "body with \\u007f (DEL)", input: { ...OK, body: "del \u007f" }, error: "directive_bad_chars" },
  { name: "targets missing", input: { body: OK.body, confirmed: true }, error: "targets_invalid" },
  { name: "targets []", input: { ...OK, targets: [] }, error: "targets_invalid" },
  { name: "targets 'some'", input: { ...OK, targets: "some" }, error: "targets_invalid" },
  { name: "targets [7]", input: { ...OK, targets: [7] }, error: "targets_invalid" },
  { name: "targets ['BAD LANE!']", input: { ...OK, targets: ["BAD LANE!"] }, error: "targets_invalid" },
  { name: "targets null", input: { ...OK, targets: null }, error: "targets_invalid" },
];

// AC literal: targets:['nope'] -> targets_invalid. Well-formed but not an active lane.
const NOPE = { name: "targets ['nope'] (AC)", input: { ...OK, targets: ["nope"] }, error: "targets_invalid" };
const NOPE_MIXED = { name: "targets ['westi','nope']", input: { ...OK, targets: ["westi", "nope"] }, error: "targets_invalid" };

describe("DIR-U-003: validateDirective() direct", () => {
  for (const r of REFUSALS) {
    it(`DIR-U-003: ${r.name} -> ${r.error}`, () => {
      const out = validateDirective(r.input);
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.error).toBe(r.error);
      if (r.extra) expect(out.extra).toEqual(r.extra);
    });
  }

  // Lane membership needs sdr_lanes, so it is the route's check (F48), not
  // this pure function's: ['nope'] is well-formed here. The AC is graded by
  // the route cases below.
  it("DIR-U-003: targets:['nope'] is well-formed for the pure validator (membership is the route's, F48)", () => {
    expect(validateDirective(NOPE.input)).toMatchObject({ ok: true, targets: ["nope"] });
  });

  it("DIR-U-003 controls: 4,096 bytes, \\n \\r \\t, 'all', ['westi'] and ['Westi','westi'] are accepted", () => {
    expect(validateDirective({ ...OK, body: "a".repeat(4096) })).toMatchObject({ ok: true });
    expect(validateDirective({ ...OK, body: "a\nb\r\nc\td" })).toEqual({ ok: true, body: "a\nb\r\nc\td", targets: "all" });
    expect(validateDirective({ ...OK, targets: ["Westi", "westi"] })).toEqual({ ok: true, body: OK.body, targets: ["westi"] });
  });

  it("DIR-U-003: validateDirective is pure -- no fetch, no throw, for every refusal", () => {
    const spy = vi.fn(async () => { throw new Error("fetch from validateDirective"); });
    vi.stubGlobal("fetch", spy);
    for (const r of [...REFUSALS, NOPE]) expect(() => validateDirective(r.input)).not.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});

let h: AuthHarness;
let admin: string;
let pd: AcCall[];

async function directiveRows(): Promise<{ directives: number; deliveries: number }> {
  const a = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
  const b = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first<{ n: number }>();
  return { directives: Number(a?.n ?? -1), deliveries: Number(b?.n ?? -1) };
}

async function post(input: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; cache: string | null }> {
  const res = await h.api("POST", "/api/directives", { cookie: admin, body: input });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: res.status, body, cache: res.headers.get("Cache-Control") };
}

describe("DIR-U-003: POST /api/directives as admin refuses before any write or fetch", () => {
  beforeEach(async () => {
    h = await createAuthHarness();
    h.env.JETHATCH_API_KEY = JETHATCH_KEY;
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_KEY;
    admin = await h.sessionFor(await h.seedUser({ email: "qa-admin-168@westpeak.example", role: "admin", client_id: null }));
    await recordFleet(h.env, healthySnapshot(), new Date());
    pd = stubPipedrive();
  });

  afterEach(async () => {
    await h.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const r of REFUSALS) {
    it(`DIR-U-003 route: ${r.name} -> error ${r.error}, zero fetch, zero rows`, async () => {
      const jh = stubJethatch(false);
      const res = await post(r.input);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toBe(r.error);
      expect(res.cache).toBe("no-store");
      expect(jh.calls).toEqual([]);
      expect(pd).toEqual([]);
      expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
    });

    it(`DIR-U-003 route: ${r.name} -> HTTP 400 (spec 4.5)`, async () => {
      stubJethatch(false);
      expect((await post(r.input)).status).toBe(400);
    });
  }

  it("DIR-U-003 route (F51): too_long carries {max_bytes:4096, bytes:n} top-level", async () => {
    stubJethatch(false);
    const res = await post({ ...OK, body: EURO_OVER });
    expect(res.body).toEqual({ ok: false, error: "directive_too_long", max_bytes: 4096, bytes: 4098 });
  });

  for (const r of [NOPE, NOPE_MIXED]) {
    it(`DIR-U-003 route: ${r.name} -> zero fetch, zero rows`, async () => {
      const jh = stubJethatch(false);
      await post(r.input);
      expect(jh.calls).toEqual([]);
      expect(pd).toEqual([]);
      expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
    });

    it(`DIR-U-003 route (AC): ${r.name} -> 400 targets_invalid`, async () => {
      stubJethatch(false);
      const res = await post(r.input);
      expect({ status: res.status, error: res.body.error }).toEqual({ status: 400, error: "targets_invalid" });
    });
  }

  it("DIR-U-003 route: non-JSON body -> 400 bad_json, zero fetch, zero rows", async () => {
    const jh = stubJethatch(false);
    const res = await h.fetch(new Request("https://outbound-deck.test/api/directives", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${admin}` },
      body: "{not json",
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "bad_json" });
    expect(jh.calls).toEqual([]);
    expect(await directiveRows()).toEqual({ directives: 0, deliveries: 0 });
  });

  it("DIR-U-003 positive control: the same admin + stub with a valid body DOES fetch and write", async () => {
    const jh = stubJethatch(true);
    const res = await post({ ...OK, targets: ["westi"] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, recorded: true, delivered: 1 });
    expect(jh.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(await directiveRows()).toEqual({ directives: 1, deliveries: 1 });
  });
});
