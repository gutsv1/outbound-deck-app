// DIR-U-018 -- The 4 KB cap is measured in UTF-8 bytes: 4,096 accepted, 4,097
// and multi-byte overflow rejected.  QA suite for TASK-005-169 (independent of
// the shipped directives.test.ts and sdrops.ui.test.ts).
// Matrix: EC-007 (4,096 accepted; 4,097 and multi-byte overflow rejected;
//         directive_too_long {max_bytes, bytes}; trim), EC-008 (\n \r \t allowed).
//
// -- WHAT IS PINNED ------------------------------------------------------
// Server (src/directives.ts)
//   validateDirective(): every body below is built with TextEncoder, and the
//   UTF-16 .length is asserted next to the UTF-8 byte count, so each case says
//   which measure it separates. <= 4,096 bytes -> ok. > 4,096 -> directive_too_long
//   with the exact byte count. Bodies whose .length is <= 4,096 but whose bytes
//   are over (e, CJK, emoji, surrogate pairs, ZWJ sequences, combining marks,
//   a lone surrogate) are rejected. Bodies of exactly 4,096 bytes that END in a
//   multi-byte char are accepted. Leading/trailing whitespace is NOT trimmed
//   before measuring.
//   POST /api/directives (admin): the accepted bodies make exactly one
//   upstream POST whose framed message ends with the body byte-for-byte. The
//   rejected bodies make zero JetHatch requests and leave every D1 table
//   byte-identical.
//   Spec 4.5 wire contract: 400 directive_too_long {max_bytes:4096, bytes:n}.
//   The "SPEC WIRE" tests assert that literally. QA_SKIP_SPEC=1 drops them, so
//   the mutation driver runs on the green subset.
// Client (public/directives.js, all nine SPA scripts in node:vm)
//   utf8Bytes() equals the server's count for every body; the counter reads
//   "n / 4,096 bytes" and goes over at 4,097; "Review and send..." is enabled
//   at 4,096 and disabled at 4,097, including the char/byte split cases, and
//   that holds through the live typing path (dirSyncDraft) and a full repaint.
//   A 4,096-byte multi-byte body typed in the page is sent and accepted end to end.
//
// THE REAL JETHATCH API IS NEVER CALLED.  globalThis.fetch is replaced for
// *.jethatch.example only; every call is recorded.  Keys are fakes.

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { validateDirective } from "../directives";
import { DIRECTIVE_MAX_BYTES } from "../types";
import { SCRIPTS } from "./helpers/scripts";

const FAKE_KEY = "qa-fake-jethatch-key-005-169";
const MINUTE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MINUTE).toISOString();
const SPEC = !process.env.QA_SKIP_SPEC;

const FLEET = [
  { id: "c0ffee00-0000-4000-8000-000000000001", name: "Westi", lane: "westi" },
  { id: "c0ffee00-0000-4000-8000-000000000002", name: "Saleout", lane: "saleout" },
  { id: "c0ffee00-0000-4000-8000-000000000003", name: "Salein", lane: "salein" },
  { id: "c0ffee00-0000-4000-8000-000000000004", name: "plqi", lane: "plqi" },
  { id: "c0ffee00-0000-4000-8000-000000000005", name: "Inlu", lane: "inlu" },
  { id: "c0ffee00-0000-4000-8000-000000000006", name: "Bry", lane: "bry" },
];
const sessionIdOf = (id: string) => "sess-" + id.slice(-4);

// ── Bodies ─────────────────────────────────────────────────────────────────
const u8 = (s: string) => new TextEncoder().encode(s).byteLength;
const a = (n: number) => "a".repeat(n);
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}"; // man ZWJ woman ZWJ girl: 18 bytes, 8 UTF-16 units
const FLAG = "\u{1F1E8}\u{1F1E6}"; // regional-indicator pair (CA flag): 8 bytes, 4 units
const E_COMBINING = "é"; // e + COMBINING ACUTE: 3 bytes, 2 units (not normalised)

interface Case { name: string; body: string; bytes: number; length: number }
const ACCEPT: Case[] = [
  { name: "4,096 ASCII bytes", body: a(4096), bytes: 4096, length: 4096 },
  { name: "4,094 ASCII + 'é' (ends in a 2-byte char)", body: a(4094) + "é", bytes: 4096, length: 4095 },
  { name: "4,093 ASCII + '中' (ends in a 3-byte char)", body: a(4093) + "中", bytes: 4096, length: 4094 },
  { name: "4,092 ASCII + '😀' (ends in a surrogate pair)", body: a(4092) + "😀", bytes: 4096, length: 4094 },
  { name: "4,078 ASCII + ZWJ family (ends in an 18-byte ZWJ sequence)", body: a(4078) + FAMILY, bytes: 4096, length: 4086 },
  { name: "2,048 × 'é' (all 2-byte)", body: "é".repeat(2048), bytes: 4096, length: 2048 },
  { name: "1,024 × '😀' (all surrogate pairs)", body: "😀".repeat(1024), bytes: 4096, length: 2048 },
  { name: "1,365 × '€' + 'a' (euro 3-byte)", body: "€".repeat(1365) + "a", bytes: 4096, length: 1366 },
  { name: "4,096 bytes of markdown with \\n \\r \\t", body: ("## Rule\r\n\t- reply within 4h\n").repeat(146) + a(8), bytes: 4096, length: 4096 },
];
const REJECT: Case[] = [
  { name: "4,097 ASCII bytes", body: a(4097), bytes: 4097, length: 4097 },
  { name: "1,366 × '€' (AC: 1,366 chars, 4,098 bytes)", body: "€".repeat(1366), bytes: 4098, length: 1366 },
  { name: "4,095 ASCII + 'é' (.length 4,096, 4,097 bytes)", body: a(4095) + "é", bytes: 4097, length: 4096 },
  { name: "4,094 ASCII + '中' (.length 4,095, 4,097 bytes)", body: a(4094) + "中", bytes: 4097, length: 4095 },
  { name: "4,093 ASCII + '😀' (.length 4,095, 4,097 bytes)", body: a(4093) + "😀", bytes: 4097, length: 4095 },
  { name: "2,049 × 'é'", body: "é".repeat(2049), bytes: 4098, length: 2049 },
  { name: "1,366 × '中'", body: "中".repeat(1366), bytes: 4098, length: 1366 },
  { name: "1,025 × '😀' (surrogate pairs)", body: "😀".repeat(1025), bytes: 4100, length: 2050 },
  { name: "228 × ZWJ family", body: FAMILY.repeat(228), bytes: 4104, length: 1824 },
  { name: "4,079 ASCII + ZWJ family (1 over)", body: a(4079) + FAMILY, bytes: 4097, length: 4087 },
  { name: "512 × flag + 'a' (regional indicators)", body: FLAG.repeat(512) + "a", bytes: 4097, length: 2049 },
  { name: "1,366 × e+U+0301 (combining, not normalised)", body: E_COMBINING.repeat(1366), bytes: 4098, length: 2732 },
  { name: "4,094 ASCII + lone high surrogate (encoded as U+FFFD, 3 bytes)", body: a(4094) + "\uD800", bytes: 4097, length: 4095 },
  { name: "4,096 ASCII + one trailing space (no trim before measuring)", body: a(4096) + " ", bytes: 4097, length: 4097 },
  { name: "leading '\\n' + 4,096 ASCII (no trim before measuring)", body: "\n" + a(4096), bytes: 4097, length: 4097 },
];

// ── Server plumbing (TASK-005-164/165 pattern) ────────────────────────────────
const page = (data: unknown[]) =>
  new Response(JSON.stringify({ data, next_cursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });

function stubJethatch() {
  const calls: { method: string; path: string }[] = [];
  const posts: { session: string; content: string }[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: url.pathname });
    const msg = url.pathname.match(/\/chat\/sessions\/([^/]+)\/messages$/);
    if (method === "POST" && msg) {
      posts.push({ session: decodeURIComponent(msg[1]), content: (JSON.parse(String(init?.body)) as { content: string }).content });
      return new Response(JSON.stringify({ id: "msg-" + posts.length }), { status: 201, headers: { "Content-Type": "application/json" } });
    }
    if (method !== "GET") throw new Error(`unexpected ${method} to JetHatch: ${url.pathname}`);
    if (url.pathname.endsWith("/agents")) {
      return page(FLEET.map((f) => ({
        id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: minutesAgo(9000), created_at: minutesAgo(9000), updated_at: minutesAgo(2),
      })));
    }
    if (/\/agents\/[^/]+\/metrics$/.test(url.pathname)) {
      return new Response(JSON.stringify({ cpu_usage: 10, cpu_cores_used: 0.4, memory_percent: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (msg) return page([]);
    const f = FLEET.find((x) => x.id === url.searchParams.get("agent_id"));
    return page(f ? [{
      id: sessionIdOf(f.id), agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
      token_used: 1000, token_max: 200000, tool_call_count: 3, active_orchestrator_skill_id: "skill-sdr",
      created_at: minutesAgo(600), updated_at: minutesAgo(2),
    }] : []);
  });
  return { calls, posts };
}

async function d1Fingerprint(h: AuthHarness): Promise<string> {
  const tables = await h.env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();
  const out: Record<string, unknown> = {};
  for (const { name } of tables.results ?? []) {
    out[name] = (await h.env.DB.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()).results;
  }
  return JSON.stringify(out);
}

let h: AuthHarness;
let admin: string;
let stub: ReturnType<typeof stubJethatch>;

async function setup() {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "qa-admin@westpeak.example", role: "admin", client_id: null }));
  stub = stubJethatch();
  h.env.JETHATCH_API_KEY = FAKE_KEY;
  expect((await h.api("GET", "/api/agents", { cookie: admin })).status).toBe(200);
  stub.calls.length = 0;
}
const post = (body: string, targets: unknown = ["westi"]) =>
  h.api("POST", "/api/directives", { cookie: admin, body: { body, targets, confirmed: true } });

// ── 0. The bodies are what they claim to be ───────────────────────────────────

describe("DIR-U-018 fixtures: every body's UTF-8 and UTF-16 sizes, from TextEncoder", () => {
  it("DIR-U-018: DIRECTIVE_MAX_BYTES is 4096 and each body has the stated bytes and .length", () => {
    expect(DIRECTIVE_MAX_BYTES).toBe(4096);
    for (const c of [...ACCEPT, ...REJECT]) {
      expect([u8(c.body), c.body.length], c.name).toEqual([c.bytes, c.length]);
    }
    // The cases that a .length measure would get wrong exist (rejected, .length <= 4096).
    expect(REJECT.filter((c) => c.length <= 4096).length).toBeGreaterThanOrEqual(12);
  });
});

// ── 1. validateDirective() ────────────────────────────────────────────────────

describe("DIR-U-018 validateDirective(): the cap is UTF-8 bytes", () => {
  for (const c of ACCEPT) {
    it(`DIR-U-018: accept ${c.name} -- ${c.bytes} bytes / ${c.length} chars`, () => {
      expect(validateDirective({ body: c.body, targets: "all", confirmed: true })).toEqual({ ok: true, body: c.body, targets: "all" });
    });
  }
  for (const c of REJECT) {
    it(`DIR-U-018: reject ${c.name} -- ${c.bytes} bytes / ${c.length} chars -> directive_too_long {max_bytes:4096, bytes:${c.bytes}}`, () => {
      expect(validateDirective({ body: c.body, targets: "all", confirmed: true }))
        .toEqual({ ok: false, error: "directive_too_long", extra: { max_bytes: 4096, bytes: c.bytes } });
    });
  }
  it("DIR-U-018: '\\n', '\\r', '\\t' with text are not directive_bad_chars; '\\u0007' is (contrast)", () => {
    const body = "Line one\nLine two\r\n\tindented\rend";
    expect(validateDirective({ body, targets: "all", confirmed: true })).toEqual({ ok: true, body, targets: "all" });
    expect(validateDirective({ body: "ding\u0007", targets: "all", confirmed: true })).toEqual({ ok: false, error: "directive_bad_chars" });
  });
  it("DIR-U-018: whitespace is not trimmed before measuring, and the body is kept verbatim", () => {
    const padded = "  " + a(4092) + "\n\t";
    expect(u8(padded)).toBe(4096);
    expect(validateDirective({ body: padded, targets: "all", confirmed: true })).toEqual({ ok: true, body: padded, targets: "all" });
    // Trimmed it would be 4,096 bytes; untrimmed it is 4,098 bytes -> rejected.
    expect(validateDirective({ body: " " + a(4096) + " ", targets: "all", confirmed: true }))
      .toEqual({ ok: false, error: "directive_too_long", extra: { max_bytes: 4096, bytes: 4098 } });
  });
  it("DIR-U-018: the size check runs before the control-char check (a 4,097-byte body with \\u0007 is too_long)", () => {
    expect(validateDirective({ body: a(4096) + "\u0007", targets: "all", confirmed: true }))
      .toMatchObject({ ok: false, error: "directive_too_long" });
  });
});

// ── 2. POST /api/directives ─────────────────────────────────────────────────────

describe("DIR-U-018 route: accepted bodies go out verbatim, rejected ones touch nothing", () => {
  beforeEach(setup);
  afterEach(async () => { await h.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("DIR-U-018: every 4,096-byte body (ASCII and ending in a 2/3/4/18-byte char) -> 200, one POST each, body byte-exact in the message and the ledger", async () => {
    const bodies = ACCEPT.slice(0, 5); // the ASCII + "ends in a multi-byte char" set
    for (let i = 0; i < bodies.length; i++) {
      const c = bodies[i];
      // A different lane each time so the 10-minute per-agent cooldown never applies.
      const lane = FLEET[i].lane;
      const res = await post(c.body, [lane]);
      expect(res.status, c.name).toBe(200);
      expect(await res.json(), c.name).toMatchObject({ ok: true, recorded: true, delivered: 1, failed: 0, skipped: 0 });
      const sent = stub.posts[i];
      expect(sent.session, c.name).toBe(sessionIdOf(FLEET[i].id));
      expect(sent.content.endsWith("\n—\n" + c.body), c.name).toBe(true);
      expect(u8(sent.content.slice(sent.content.length - c.body.length)), c.name).toBe(4096);
    }
    expect(stub.posts).toHaveLength(bodies.length);
    const rows = (await h.env.DB.prepare("SELECT body FROM sdr_directives ORDER BY id").all<{ body: string }>()).results;
    expect(rows.map((r) => r.body)).toEqual(bodies.map((c) => c.body));
    // The history reports the same byte count the cap uses.
    const list = (await (await h.api("GET", "/api/directives", { cookie: admin })).json()) as { history: { bytes: number }[] };
    expect(list.history.map((x) => x.bytes)).toEqual(bodies.map(() => 4096));
  }, 60_000);

  it("DIR-U-018: a padded 4,096-byte body is stored and sent verbatim (no trim, no normalisation)", async () => {
    const padded = "  " + E_COMBINING + a(4089) + "\n\t";
    expect(u8(padded)).toBe(4096);
    const res = await post(padded);
    expect(res.status).toBe(200);
    expect(stub.posts[0].content.endsWith("\n—\n" + padded)).toBe(true);
    expect((await h.env.DB.prepare("SELECT body FROM sdr_directives").first<{ body: string }>())!.body).toBe(padded);
  }, 30_000);

  it("DIR-U-018: every over-cap body -> directive_too_long with the exact byte count, zero JetHatch requests, D1 byte-identical", async () => {
    const before = await d1Fingerprint(h);
    for (const c of REJECT) {
      for (const targets of ["all", ["westi"]] as unknown[]) {
        const res = await post(c.body, targets);
        const body = await res.json() as Record<string, unknown>;
        expect([400, 422], c.name).toContain(res.status); // the exact code is graded in SPEC WIRE
        expect(res.headers.get("Cache-Control"), c.name).toBe("no-store");
        expect(body.ok, c.name).toBe(false);
        expect(body.error, c.name).toBe("directive_too_long");
        const counts = (body.extra ?? body) as Record<string, unknown>;
        expect({ max_bytes: counts.max_bytes, bytes: counts.bytes }, c.name).toEqual({ max_bytes: 4096, bytes: c.bytes });
      }
    }
    expect(stub.calls).toEqual([]);
    expect(stub.posts).toEqual([]);
    expect(await d1Fingerprint(h)).toBe(before);
  }, 60_000);

  it("F51: over-cap -> 400 {ok:false, error, max_bytes, bytes} with the counts top-level (no `extra`)", async () => {
    const res = await post(a(4097));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "directive_too_long", max_bytes: 4096, bytes: 4097 });
  }, 30_000);

  it("DIR-U-018 recovery: rejected at 4,097 bytes -> drop one byte -> the same request is accepted", async () => {
    const over = a(4095) + "é";
    expect((await post(over)).status).not.toBe(200);
    expect(stub.posts).toEqual([]);
    const res = await post(over.slice(0, -1) + "e");
    expect(res.status).toBe(200);
    expect(stub.posts).toHaveLength(1);
  }, 30_000);

  it.runIf(SPEC)("DIR-U-018 SPEC WIRE (spec 4.5): 4,097 bytes -> 400 directive_too_long with top-level {max_bytes:4096, bytes:4097}", async () => {
    const res = await post(a(4097));
    const body = await res.json() as Record<string, unknown>;
    expect({ status: res.status, max_bytes: body.max_bytes, bytes: body.bytes })
      .toEqual({ status: 400, max_bytes: 4096, bytes: 4097 });
  }, 30_000);

  it.runIf(SPEC)("DIR-U-018 SPEC WIRE (spec 4.5): multi-byte overflow (1,366 × '€') -> 400 with top-level bytes:4098", async () => {
    const res = await post("€".repeat(1366));
    const body = await res.json() as Record<string, unknown>;
    expect({ status: res.status, max_bytes: body.max_bytes, bytes: body.bytes })
      .toEqual({ status: 400, max_bytes: 4096, bytes: 4098 });
  }, 30_000);
});

// ── 3. CLIENT ──────────────────────────────────────────────────────────────────
// All nine index.html scripts in one node:vm context (TASK-005-165 harness).
// /api/directives and /api/agents are forwarded into the Miniflare Worker.
// #dir-count records what dirSyncDraft() writes, so the live counter is visible.

const ADMIN_ME = { id: 1, email: "qa-admin@westpeak.example", name: "QA Admin", role: "admin", client_id: null, client_name: null };

type Listeners = Record<string, Array<(ev: unknown) => unknown>>;
function host() {
  const listeners: Listeners = {};
  return {
    _html: "", listeners,
    get innerHTML() { return this._html; }, set innerHTML(v: string) { this._html = v; },
    addEventListener(type: string, fn: (ev: unknown) => unknown) { (listeners[type] ||= []).push(fn); },
  };
}
function inert(): Record<string, unknown> {
  return {
    value: "", textContent: "", innerHTML: "", outerHTML: "", className: "", disabled: false, style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, getAttribute: () => null,
    focus() {}, scrollIntoView() {}, closest: () => null, querySelector: () => inert(), querySelectorAll: () => [],
  };
}

function bootSpa(path: string) {
  const fetches: { method: string; url: string; body?: string }[] = [];
  const pending = new Set<Promise<unknown>>();
  const app = { className: "", _html: "", get innerHTML() { return this._html; }, set innerHTML(v: string) { this._html = v; } };
  const root = host();
  const dialog = host();
  // setAttribute: the round-4 client marks the button aria-busy while sending.
  const review = { disabled: false, textContent: "", focus() {}, setAttribute() {} };
  const counter = { outerHTML: "" };
  const loc = { pathname: path, search: "", origin: "https://outbound-deck.test", href: "https://outbound-deck.test" + path, replace() {} };
  const forward = async (url: string, init?: { method?: string; body?: string }) => {
    const p = url.split("?")[0];
    if (p === "/api/me") return new Response(JSON.stringify({ ok: true, user: ADMIN_ME }), { status: 200 });
    if (p === "/api/directives" || p === "/api/agents") {
      const body = init?.body === undefined ? undefined : JSON.parse(init.body);
      return h.api(init?.method ?? "GET", url, { cookie: admin, body });
    }
    if (p === "/api/clients") return new Response(JSON.stringify({ ok: true, clients: [{ id: 583, name: "Westpeak" }] }), { status: 200 });
    return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Promise,
    setInterval: () => 1, clearInterval: () => {},
    fetch: (url: string, init?: { method?: string; body?: string }) => {
      fetches.push({ method: (init?.method ?? "GET").toUpperCase(), url: String(url), body: init?.body });
      const pr = forward(String(url), init);
      pending.add(pr);
      pr.finally(() => pending.delete(pr));
      return pr;
    },
    document: {
      readyState: "complete", activeElement: null,
      querySelector: (sel: string) => {
        if (sel === "#app") return app;
        if (sel === "#dir-root") return app._html.includes('id="dir-root"') ? root : null;
        if (sel === "#dir-dialog") return app._html.includes('id="dir-dialog"') ? dialog : null;
        if (sel === "#dir-review") return root._html.includes('id="dir-review"') ? review : null;
        if (sel === "#dir-count") return root._html.includes('id="dir-count"') ? counter : null;
        if (sel === "[data-dir-send]") return dialog._html.includes("data-dir-send") ? { focus() {} } : null;
        return inert();
      },
      querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, createElement: () => inert(), body: inert(),
    },
    window: { addEventListener() {}, removeEventListener() {}, location: loc, history: { pushState() {}, replaceState() {} } },
  });
  for (const file of SCRIPTS) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const flush = async () => {
    for (let i = 0; i < 50; i++) {
      await Promise.allSettled([...pending]);
      for (let j = 0; j < 5; j++) await new Promise((r) => setTimeout(r, 0));
      if (pending.size === 0) { await new Promise((r) => setTimeout(r, 5)); if (pending.size === 0) return; }
    }
  };
  const click = async (on: ReturnType<typeof host>, attr: string) => {
    const el = { getAttribute: () => null };
    for (const fn of on.listeners.click || []) await fn({ target: { closest: (s: string) => (s === `[${attr}]` ? el : null) } });
    await flush();
  };
  const type = async (value: string) => {
    for (const fn of root.listeners.input || []) fn({ target: { id: "dir-body", value } });
    await flush();
  };
  const run = (expr: string): unknown => vm.runInContext(expr, ctx);
  return { fetches, root, dialog, review, counter, flush, click, type, run, ctx };
}

const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
const reviewTag = (html: string) => (html.match(/<button[^>]*id="dir-review"[^>]*>/) || [""])[0];
const counterText = (html: string) => {
  const m = html.match(/<span class="dir-count[^"]*" id="dir-count">([^<]*)(?:<span class="dir-count-help">([^<]*)<\/span>)?<\/span>/);
  return m ? m[1] + (m[2] ?? "") : "";
};
const isOver = (html: string) => /class="dir-count is-over"/.test(html);
const fmt = (n: number) => n.toLocaleString("en-US");

describe("DIR-U-018 client: the counter is UTF-8 bytes and agrees with the server at the boundary", () => {
  beforeEach(setup);
  afterEach(async () => { await h.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("DIR-U-018: utf8Bytes() equals the server's count for every body, and dirCanReview() matches validateDirective()", async () => {
    const spa = bootSpa("/directives");
    await spa.flush();
    const limits = { max_bytes: 4096 };
    for (const c of [...ACCEPT, ...REJECT]) {
      (spa.ctx as Record<string, unknown>).__qa = c.body;
      expect(spa.run("utf8Bytes(__qa)"), c.name).toBe(c.bytes);
      const clientOk = spa.run(`dirCanReview(utf8Bytes(__qa), ${JSON.stringify(limits)}, 1)`);
      const serverOk = validateDirective({ body: c.body, targets: "all", confirmed: true }).ok;
      expect([clientOk, serverOk], c.name).toEqual([ACCEPT.includes(c), ACCEPT.includes(c)]);
    }
  }, 30_000);

  it("DIR-U-018: typing walks 4,096 -> 4,097 -> multi-byte 4,097 -> multi-byte 4,096: counter and Review follow the bytes; a 4,096-byte body ending in an emoji is sent and accepted", async () => {
    const spa = bootSpa("/directives");
    await spa.flush();
    // Start: empty draft, Review disabled, counter "0 / 4,096 bytes".
    expect(counterText(spa.root.innerHTML)).toBe("0 / 4,096 bytes");
    expect(reviewTag(spa.root.innerHTML)).toContain(" disabled");

    const steps: [string, string, boolean][] = [
      // [draft, expected counter text, Review disabled?]
      [a(4096), "4,096 / 4,096 bytes", false],
      [a(4097), "4,097 / 4,096 bytes" + "Over the 4,096-byte limit by 1 bytes — trim before sending.", true],
      [a(4095) + "é", "4,097 / 4,096 bytes" + "Over the 4,096-byte limit by 1 bytes — trim before sending.", true], // .length is 4,096
      [a(4093) + "😀", "4,097 / 4,096 bytes" + "Over the 4,096-byte limit by 1 bytes — trim before sending.", true],
      [FAMILY.repeat(228), "4,104 / 4,096 bytes" + "Over the 4,096-byte limit by 8 bytes — trim before sending.", true],
      [a(4092) + "😀", "4,096 / 4,096 bytes", false],
    ];
    for (const [draft, counter, disabled] of steps) {
      await spa.type(draft);
      expect(counterText(spa.counter.outerHTML), `${draft.length} chars`).toBe(counter);
      expect(isOver(spa.counter.outerHTML), `${draft.length} chars`).toBe(disabled);
      expect(spa.review.disabled, `${draft.length} chars`).toBe(disabled);
    }
    // A full repaint (Refresh) agrees with the live sync, for an over-cap draft as well.
    await spa.type(a(4095) + "é");
    await spa.click(spa.root, "data-dir-refresh");
    expect(counterText(spa.root.innerHTML)).toBe("4,097 / 4,096 bytes" + "Over the 4,096-byte limit by 1 bytes — trim before sending.");
    expect(reviewTag(spa.root.innerHTML)).toContain(" disabled");
    // A forced click on the disabled button opens nothing and posts nothing.
    await spa.click(spa.root, "data-dir-review");
    expect(spa.dialog.innerHTML).toBe("");
    expect(spa.fetches.filter((f) => f.method === "POST")).toEqual([]);

    // Trim one char back to exactly 4,096 bytes (ends in a surrogate pair) -> Review -> Send.
    const exact = a(4092) + "😀";
    await spa.type(exact);
    await spa.click(spa.root, "data-dir-refresh");
    expect(counterText(spa.root.innerHTML)).toBe("4,096 / 4,096 bytes");
    expect(reviewTag(spa.root.innerHTML)).not.toContain(" disabled");
    await spa.click(spa.root, "data-dir-review");
    expect(spa.dialog.innerHTML).toContain("(4,096 BYTES + HEADER)");
    await spa.click(spa.dialog, "data-dir-send");
    const posts = spa.fetches.filter((f) => f.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body!)).toMatchObject({ body: exact, confirmed: true });
    expect(stub.posts).toHaveLength(6);
    for (const p of stub.posts) expect(p.content.endsWith("\n—\n" + exact)).toBe(true);
    expect(text(spa.root.innerHTML)).toContain("6 delivered");
  }, 60_000);

  it("DIR-U-018: the counter formats by bytes, not chars (1,366 '€' = 4,098 bytes; 5,000 ASCII over by 904)", async () => {
    const spa = bootSpa("/directives");
    await spa.flush();
    await spa.type("€".repeat(1366));
    expect(counterText(spa.counter.outerHTML)).toBe("4,098 / 4,096 bytes" + "Over the 4,096-byte limit by 2 bytes — trim before sending.");
    expect(spa.review.disabled).toBe(true);
    await spa.type(a(5000));
    expect(counterText(spa.counter.outerHTML)).toBe(`${fmt(5000)} / 4,096 bytes` + "Over the 4,096-byte limit by 904 bytes — trim before sending.");
    await spa.type("€".repeat(1365) + "a");
    expect(counterText(spa.counter.outerHTML)).toBe("4,096 / 4,096 bytes");
    expect(spa.review.disabled).toBe(false);
  }, 30_000);

  it.runIf(SPEC)("DIR-U-018 SPEC WIRE: the server's real too_long body renders the byte detail ('4,097 bytes, max 4,096')", async () => {
    const res = await post(a(4097));
    const resp = await res.json();
    const spa = bootSpa("/directives");
    await spa.flush();
    (spa.ctx as Record<string, unknown>).__qa = resp;
    const html = spa.run("dirResultHtml(__qa)") as string;
    console.log("QA-OBSERVED too_long notice:", text(html));
    expect(text(html)).toContain("The directive is over the byte limit. Nothing was sent.");
    expect(text(html)).toContain("4,097 bytes, max 4,096");
  }, 30_000);
});
