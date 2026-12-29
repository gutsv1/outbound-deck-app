// DIR-U-027 (QA) -- non-JSON bodies and malformed targets are
// refused with nothing written and nothing fetched (spec §4.5, EC-005, EC-009).
//
// Landed in fix round 4 with F48/F51/F60 fixed, so the
// as-shipped "pinned" block (422s, the null-body throw, the silent drop of an
// unknown lane) was removed and the spec block is the suite:
//   "spec"     -- spec 4.5 read literally: Non-JSON or a non-object body ->
//                 400 bad_json; targets not "all" or a non-empty array of
//                 ACTIVE lane keys -> 400 targets_invalid; nothing written,
//                 nothing sent (zero JetHatch/Pipedrive calls, both directives
//                 tables and the AUTOINCREMENT sequence byte-identical).
//   "accepted" -- the spec-consistent non-refusals (dedupe, mixed case per
//                 DIR-U-025, text/plain) and recovery: the corrected request
//                 then sends.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED. JetHatch is a
// by-origin stub (same shape as TASK-005-164's) that records every call and
// throws on a POST unless the case opts in. Keys are FAKE.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";
import { SESSION_COOKIE } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key-005-170";
const PIPEDRIVE_KEY = "qa-fake-pipedrive-token-005-170";
const ORIGIN = "https://outbound-deck.test";

const FLEET = [
  { id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi" },
  { id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout" },
  { id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein" },
  { id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi" },
  { id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu" },
  { id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry" },
];
const sessOf = (name: string) => "sess-" + FLEET.find((f) => f.name === name)!.id.slice(0, 8);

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
      session_error: null,
      metrics: null,
      message: null,
    })),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; path: string; body?: string }

function stubJethatch(allowPosts: boolean): { calls: JhCall[]; posts: JhCall[] } {
  const calls: JhCall[] = [];
  const posts: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const call: JhCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    if (call.method !== "GET") {
      posts.push(call);
      if (!allowPosts) throw new Error(`unexpected ${call.method} to JetHatch: ${call.path}`);
      return new Response(JSON.stringify({ id: "msg-" + posts.length }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [], next_cursor: null }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  });
  return { calls, posts };
}

let h: AuthHarness;
let admin: string;
let pd: AcCall[];

/** Prior history so "unchanged" is a byte comparison of non-empty tables. */
async function seedHistory(): Promise<void> {
  const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await h.env.DB.prepare(
    "INSERT INTO sdr_directives (id, author, created_at, target_mode, targets_json, body, message, delivered, failed, skipped) VALUES (7, 'qa-admin@westpeak.example', ?, 'selected', '[\"westi\"]', 'old rule', '[Outbound Deck directive #D-7] old rule', 1, 0, 0)",
  ).bind(old).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (7, ?, 'Westi', 'westi', ?, 1, 0, NULL, 'msg-old', ?)",
  ).bind(FLEET[0].id, sessOf("Westi"), old).run();
}

async function tables(): Promise<string> {
  const d = await h.env.DB.prepare("SELECT * FROM sdr_directives ORDER BY id").all();
  const dd = await h.env.DB.prepare("SELECT * FROM sdr_directive_deliveries ORDER BY directive_id, agent_id").all();
  const seq = await h.env.DB.prepare("SELECT name, seq FROM sqlite_sequence WHERE name = 'sdr_directives'").all();
  return JSON.stringify({ d: d.results, dd: dd.results, seq: seq.results });
}

async function counts(): Promise<{ directives: number; deliveries: number }> {
  const a = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directives").first<{ n: number }>();
  const b = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_directive_deliveries").first<{ n: number }>();
  return { directives: Number(a?.n ?? -1), deliveries: Number(b?.n ?? -1) };
}

/** Raw POST: exact bytes and exact Content-Type (null = header omitted). */
function post(body: string | undefined, contentType: string | null = "application/json"): Promise<Response> {
  const headers: Record<string, string> = { Cookie: `${SESSION_COOKIE}=${admin}` };
  if (contentType !== null) headers["Content-Type"] = contentType;
  return h.fetch(new Request(`${ORIGIN}/api/directives`, { method: "POST", headers, body }));
}
const postJson = (value: unknown) => post(JSON.stringify(value));
const withTargets = (targets: unknown) => ({ body: "x", targets, confirmed: true });
const OMIT = Symbol("omit");

type Case = {
  id: string;
  label: string;
  send: () => Promise<Response>;
  /** first version observed status + error (status 0 = worker.fetch rejected). */
  pinned: { status: number; error: string };
  /** spec §4.5 literal: always 400; allowed error codes. */
  spec: string[];
  /** Pre-step (e.g. deactivate a lane). */
  setup?: () => Promise<void>;
  /** Finding this case is graded under. */
  ref?: string;
};

const NON_JSON: Case[] = [
  { id: "N1", label: "plain text 'not json' (application/json)", send: () => post("not json"),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N2", label: "truncated JSON", send: () => post('{"body":"x","targets":"all","confirmed":tr'),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N3", label: "empty string body", send: () => post(""),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N4", label: "no body at all", send: () => post(undefined),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N5", label: "text/plain 'not json'", send: () => post("not json", "text/plain"),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N6", label: "form-encoded body=x&targets=all&confirmed=true",
    send: () => post("body=x&targets=all&confirmed=true", "application/x-www-form-urlencoded"),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N7", label: "valid object + trailing garbage",
    send: () => post('{"body":"x","targets":"all","confirmed":true}garbage'),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N8", label: "single-quoted pseudo-JSON", send: () => post("{'body':'x','targets':'all','confirmed':true}"),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  { id: "N9", label: "no Content-Type header, 'not json'", send: () => post("not json", null),
    pinned: { status: 400, error: "bad_json" }, spec: ["bad_json"] },
  // Valid JSON that is not an object. Spec has no explicit row; the nearest
  // are "Non-JSON body" (bad_json) and confirmed !== true (confirmation_required).
  { id: "T1", label: "top-level JSON array wrapping a valid request", send: () => postJson([withTargets("all")]),
    pinned: { status: 400, error: "confirmation_required" }, spec: ["bad_json", "confirmation_required"] },
  { id: "T2", label: "top-level JSON number", send: () => post("42"),
    pinned: { status: 400, error: "confirmation_required" }, spec: ["bad_json", "confirmation_required"] },
  { id: "T3", label: "top-level JSON string", send: () => post('"{\\"body\\":\\"x\\",\\"targets\\":\\"all\\",\\"confirmed\\":true}"'),
    pinned: { status: 400, error: "confirmation_required" }, spec: ["bad_json", "confirmation_required"] },
  { id: "T4", label: "top-level JSON true", send: () => post("true"),
    pinned: { status: 400, error: "confirmation_required" }, spec: ["bad_json", "confirmation_required"] },
  { id: "T5", label: "top-level JSON null", send: () => post("null"),
    // first version: validateDirective(null) dereferences .confirmed -> TypeError; the
    // un-awaited `return apiRouter(...)` (index.ts L131) lets it escape the
    // Worker's try/catch, so worker.fetch REJECTS (production: CF 1101 page).
    pinned: { status: 0, error: "threw: TypeError: Cannot read properties of null (reading 'confirmed')" },
    spec: ["bad_json", "confirmation_required"], ref: "NEW (null deref)" },
];

const T = (id: string, label: string, targets: unknown, pinned: Case["pinned"], ref?: string, setup?: () => Promise<void>): Case => ({
  id, label, pinned, spec: ["targets_invalid"], ref, setup,
  send: () => postJson(targets === OMIT ? { body: "x", confirmed: true } : withTargets(targets)),
});
const T422 = { status: 422, error: "targets_invalid" };
const T409 = { status: 409, error: "no_targets_available" };

const TARGETS: Case[] = [
  T("G1", "targets:[] (AC)", [], T422, "F52"),
  T("G2", "targets:'some' (AC)", "some", T422, "F52"),
  T("G3", "targets: number 5", 5, T422, "F52"),
  T("G4", "targets: number 0", 0, T422, "F52"),
  T("G5", "targets: object {}", {}, T422, "F52"),
  T("G6", "targets: array-like object {0:'westi',length:1}", { 0: "westi", length: 1 }, T422, "F52"),
  T("G7", "targets: nested array [['westi']]", [["westi"]], T422, "F52"),
  T("G8", "targets: [[]]", [[]], T422, "F52"),
  T("G9", "targets: ['westi', 1] (non-string item)", ["westi", 1], T422, "F52"),
  T("G10", "targets: [null]", [null], T422, "F52"),
  T("G11", "targets: [true]", [true], T422, "F52"),
  T("G12", "targets: [{}]", [{}], T422, "F52"),
  T("G13", "targets: [' westi'] (leading space)", [" westi"], T422, "F52"),
  T("G14", "targets: ['westi '] (trailing space)", ["westi "], T422, "F52"),
  T("G15", "targets: ['westi\\n']", ["westi\n"], T422, "F52"),
  T("G16", "targets: [''] (empty key)", [""], T422, "F52"),
  T("G17", "targets: ['wi shi']", ["wi shi"], T422, "F52"),
  T("G18", "targets: 41-char key", ["a".repeat(41)], T422, "F52"),
  T("G19", "targets: 'ALL' (upper-case sentinel)", "ALL", T422, "F52"),
  T("G20", "targets: 'All'", "All", T422, "F52"),
  T("G21", "targets: ' all' (whitespace sentinel)", " all", T422, "F52"),
  T("G22", "targets: '' (empty string)", "", T422, "F52"),
  T("G23", "targets: null", null, T422, "F52"),
  T("G24", "targets: true", true, T422, "F52"),
  T("G25", "targets omitted", OMIT, T422, "F52"),
  T("G26", "targets: ['all'] (sentinel inside an array)", ["all"], T409, "F48"),
  T("G27", "targets: ['nope-lane'] (unknown lane)", ["nope-lane"], T409, "F48"),
  T("G28", "targets: ['nope-a','nope-b'] (all unknown)", ["nope-a", "nope-b"], T409, "F48"),
  T("G29", "targets: ['bry'] with bry deactivated (sdr_lanes.active=0)", ["bry"], T409, "F48",
    async () => { await h.env.DB.prepare("UPDATE sdr_lanes SET active = 0 WHERE key = 'bry'").run(); }),
];

const ALL_REFUSALS = [...NON_JSON, ...TARGETS];

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  await recordFleet(h.env, healthySnapshot(), new Date());
  await seedHistory();
  pd = stubPipedrive();
});

afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DIR-U-027 spec §4.5 literal: 400 with the spec code, nothing written, nothing sent", () => {
  it.each(ALL_REFUSALS.map((c) => [`${c.id} ${c.label}${c.ref ? ` [${c.ref}]` : ""}`, c] as const))(
    "DIR-U-027 spec %s",
    async (_name, c) => {
      if (c.setup) await c.setup();
      const jh = stubJethatch(false);
      const before = await tables();
      let res: Response;
      try { res = await c.send(); } catch (err) { throw new Error(`expected 400 ${c.spec.join("|")}, handler threw: ${String(err)}`); }
      const out = (await res.json()) as { ok: boolean; error: string };
      expect(jh.calls).toEqual([]);
      expect(pd).toEqual([]);
      expect(await tables()).toBe(before);
      expect(await counts()).toEqual({ directives: 1, deliveries: 1 });
      expect(res.status).toBe(400);
      expect(out.ok).toBe(false);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(c.spec).toContain(out.error);
    },
  );

  it("DIR-U-027 spec F48: ['westi','nope-lane'] -> 400 targets_invalid, nothing sent or written", async () => {
    const jh = stubJethatch(true);
    const before = await tables();
    const res = await postJson(withTargets(["westi", "nope-lane"]));
    const out = (await res.json()) as { error?: string };
    expect({ status: res.status, error: out.error, posts: jh.posts.length, unchanged: (await tables()) === before })
      .toEqual({ status: 400, error: "targets_invalid", posts: 0, unchanged: true });
  }, 20_000);
});

describe("DIR-U-027 accepted controls and recovery", () => {
  it("DIR-U-027 control: valid JSON sent as text/plain is accepted (spec silent; cookie is SameSite=Lax)", async () => {
    const jh = stubJethatch(true);
    const res = await post(JSON.stringify(withTargets(["westi"])), "text/plain");
    expect(res.status).toBe(200);
    expect(jh.posts).toHaveLength(1);
  }, 20_000);

  it("DIR-U-027 control: ['westi','westi'] dedupes to one post (DIR-U-025)", async () => {
    const jh = stubJethatch(true);
    const res = await postJson(withTargets(["westi", "westi"]));
    expect(res.status).toBe(200);
    expect(jh.posts.map((p) => p.path)).toEqual([`/api/v1/chat/sessions/${sessOf("Westi")}/messages`]);
    expect(await counts()).toEqual({ directives: 2, deliveries: 2 });
    const row = await h.env.DB.prepare("SELECT targets_json FROM sdr_directives ORDER BY id DESC LIMIT 1").first<{ targets_json: string }>();
    expect(row?.targets_json).toBe('["westi"]');
  }, 20_000);

  it("DIR-U-027 control: ['WESTI'] is the westi lane; ['Plqi','plqi','PLQI'] dedupes to one plqi post (mixed case accepted)", async () => {
    const jh = stubJethatch(true);
    expect((await postJson(withTargets(["WESTI"]))).status).toBe(200);
    expect(jh.posts).toHaveLength(1);
    expect(jh.posts[0].path).toBe(`/api/v1/chat/sessions/${sessOf("Westi")}/messages`);
    // A second send to westi would hit the 10-min cooldown; the dedupe half uses another lane.
    expect((await postJson(withTargets(["Plqi", "plqi", "PLQI"]))).status).toBe(200);
    expect(jh.posts).toHaveLength(2);
    expect(jh.posts[1].path).toBe(`/api/v1/chat/sessions/${sessOf("plqi")}/messages`);
    const row = await h.env.DB.prepare("SELECT targets_json FROM sdr_directives ORDER BY id DESC LIMIT 1").first<{ targets_json: string }>();
    expect(row?.targets_json).toBe('["plqi"]');
  }, 20_000);

  it("DIR-U-027 recovery: refusals in a row, then the corrected request sends to all six", async () => {
    const jh = stubJethatch(true);
    for (const send of [() => post("not json"), () => postJson(withTargets([])), () => postJson(withTargets("some")), () => postJson(withTargets(["nope-lane"]))]) {
      const res = await send();
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(jh.calls).toEqual([]);
    }
    expect(await counts()).toEqual({ directives: 1, deliveries: 1 });
    const ok = await postJson(withTargets("all"));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, recorded: true, delivered: 6, directive_id: 8 });
    expect(jh.posts).toHaveLength(6);
    expect(await counts()).toEqual({ directives: 2, deliveries: 7 });
    expect(pd).toEqual([]);
  }, 20_000);
});
