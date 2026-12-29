// DIR-UI-008 -- The result panel shows what was sent, per-agent chips,
// recorded:false, and every error notice. .  node:vm only, no browser: app.js, status.js,
// directives.js are loaded into one context (loader from TASK-005-203's
// DIR-UI-006 suite) with a tiny fake DOM (#dir-root records innerHTML) and a
// fetch responder that answers POST and GET /api/directives per test.
// Mockup G: chips "Westi" (delivered, green), "Bry · session closed upstream" (in words since 5b-4, F135)
// (failed, red), "Saleout · cooldown" (muted); "5 delivered · 1 failed".
//
// -- WHAT IS PINNED ------------------------------------------------------
// AC (pure dirResultHtml): resp.message in a <pre> (escaped), one chip per
//   delivery -- delivered = name only + dl-ok, failed = "<name> · <error>" +
//   dl-dead, cooldown = "<name> · cooldown" + dl-muted, skipped = "<name> ·
//   <reason>" + dl-muted; the count line; the recorded:false warning; a
//   .notice with human copy for directive_daily_cap, no_targets_available,
//   jethatch_unconfigured, directives_unavailable.
// REAL shapes through the real sendDirective(): the POST answers COUNTS ONLY
//   (bodies copied from TASK-005-185 DIR-U-008 and TASK-005-189 DIR-U-013);
//   loadDirectives() re-reads GET /api/directives and dirMergeResult() takes
//   message + deliveries from the history row with the same id (spec §4.5
//   "As shipped").  Every error the server can return (400 family, 403, 404,
//   409, 429, 500, 503 x2, non-JSON body, network failure, 401) ends in a
//   readable notice -- never raw JSON, never "undefined".
// Was OBSERVED and pinned with it.fails; fixed in round 5b-1 (F107), so the
// expected side is asserted with it:
//   R1 POST ok, then the GET re-read fails (503 / network) -> the page goes to
//      "Fleet Directives unavailable" and the SENT panel is never drawn; for
//      recorded:false (D1 down is exactly when that happens, DIR-U-013 A3)
//      the "Delivered but not fully recorded" warning is never seen either.
//      The degraded page prints the raw code "directives_unavailable".
//   Known, not re-filed: F90 (recorded:false -> "0 delivered", empty chips),
//   F76/F77 (chip colours vs mockup G), F102a (plain-object lookups).

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { frameDirective } from "../directives";

type Resp = { status: number; body?: unknown; raw?: string } | "network";
type Fetch = { path: string; init: Record<string, unknown> | undefined };

function load() {
  const fetches: Fetch[] = [];
  let responder: (path: string, init?: Record<string, unknown>) => Resp | null = () => null;
  const root = { innerHTML: "", addEventListener() {} };
  const dialog = { innerHTML: "", addEventListener() {} };
  const review = { disabled: false, textContent: "", focus() {}, setAttribute() {} };
  const els: Record<string, unknown> = { "#dir-root": root, "#dir-dialog": dialog, "#dir-review": review };
  const nav: string[] = [];
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder,
    fetch: (path: string, init?: Record<string, unknown>) => {
      fetches.push({ path, init });
      const r = responder(path, init);
      if (!r) return new Promise(() => {});
      if (r === "network") return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve({
        status: r.status,
        json: async () => (r.raw !== undefined ? JSON.parse(r.raw) : JSON.parse(JSON.stringify(r.body))),
      });
    },
    document: { querySelector: (sel: string) => els[sel] ?? null, querySelectorAll: () => [], addEventListener() {}, body: { style: {}, classList: { add() {}, remove() {}, toggle() {} } }, documentElement: { style: {}, classList: { add() {}, remove() {}, toggle() {} } } },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "", replace: (u: string) => nav.push(u) } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  const set = (name: string, v: unknown) => { (ctx as Record<string, unknown>).__v = v; vm.runInContext(`${name} = __v`, ctx); };
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  return { run, set, fetches, root, nav, respond: (fn: typeof responder) => { responder = fn; } };
}

// ---- fixtures in the server's exact shapes --------------------------------
const LIMITS = { cooldown_minutes: 10, daily_cap: 20, sent_today: 3, max_bytes: 4096 };
const LANES = ["westi", "saleout", "salein", "bry", "inlu", "plqi"];
const cap = (l: string) => l[0].toUpperCase() + l.slice(1);
const target = (lane: string, over: Record<string, unknown> = {}) => ({
  lane, label: cap(lane),
  agent: { id: `agent-${lane}`, name: cap(lane), status: "running" },
  session: { id: `sess-${lane}`, updated_at: new Date(Date.now() - 3 * 60000).toISOString() },
  available: true, blocked: null, cooldown_minutes: null, last: null, ...over,
});
const blockedT = (lane: string, blocked: string, over: Record<string, unknown> = {}) =>
  target(lane, { available: false, blocked, ...(blocked === "no_orchestrator_session" ? { session: null } : {}), ...over });
const AUTHOR = "pedro@westpeak.example";
const ISO = "2026-10-02T15:10:00.000Z";
const BODY = "## Inbound-reply handling\n1. **A prospect reply always resets cadence gates.** Never apply the FU cap (5/5) <b>.";
/** A sdr_directive_deliveries row exactly as handleDirectivesList returns it (D1 ints). */
const dRow = (id: number, lane: string, ok: 0 | 1, skipped: 0 | 1, error: string | null, i = 0) => ({
  directive_id: id, agent_id: `agent-${lane}`, agent_name: cap(lane), lane,
  session_id: ok || (!skipped && error) ? `sess-${lane}` : null, ok, skipped, error,
  message_id: ok ? `m-${lane}` : null, sent_at: new Date(Date.parse(ISO) + i * 300).toISOString(),
});
/** A history row exactly as handleDirectivesList returns it. Deliveries ORDER BY agent_name. */
function hRow(id: number, deliveries: ReturnType<typeof dRow>[], counts: { delivered: number | null; failed: number | null; skipped: number | null }) {
  return {
    id, author: AUTHOR, created_at: ISO, target_mode: "all", targets: "all", body: BODY,
    message: frameDirective(id, AUTHOR, ISO, BODY), excerpt: BODY.slice(0, 160), bytes: new TextEncoder().encode(BODY).length,
    ...counts, deliveries: [...deliveries].sort((a, b) => a.agent_name.localeCompare(b.agent_name)),
  };
}
const page = (history: unknown[] = [], targets: unknown[] = LANES.map((l) => target(l))) => ({
  ok: true, snapshot: { configured: true, stale: false, age_minutes: 2 }, limits: LIMITS, targets, history,
});

// POST bodies captured by the server suites as shipped (verbatim).
const POST_PARTIAL = { ok: true, recorded: true, directive_id: 1, delivered: 5, failed: 1, skipped: 0 }; // TASK-005-185 checkPartial([bry])
const POST_SKIPS = { ok: true, recorded: true, directive_id: 2, delivered: 1, failed: 0, skipped: 5 }; // TASK-005-185 L260
const POST_UNRECORDED = { ok: true, recorded: false, directive_id: 1 }; // TASK-005-189 DIR-U-013 A1..E1

const HIST_PARTIAL = hRow(1, LANES.map((l, i) => dRow(1, l, l === "bry" ? 0 : 1, 0, l === "bry" ? "jethatch_session_not_found" : null, i)), { delivered: 5, failed: 1, skipped: 0 });
const HIST_SKIPS = hRow(2, [
  dRow(2, "westi", 1, 0, null, 0), dRow(2, "saleout", 0, 1, "cooldown", 1), dRow(2, "salein", 0, 1, "no_orchestrator_session", 2),
  dRow(2, "bry", 0, 1, "agent_not_running", 3), dRow(2, "inlu", 0, 1, "agent_not_in_snapshot", 4), dRow(2, "plqi", 0, 1, "daily_cap", 5),
], { delivered: 1, failed: 0, skipped: 5 });
// DIR-U-013: the header row exists with its message; the delivery INSERT failed, counts never written.
const HIST_UNRECORDED = hRow(1, [], { delivered: null, failed: null, skipped: null });

// ---- HTML readers ------------------------------------------------------
const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const text = (html: string) => decode(html.replace(/<[^>]+>/g, ""));
const chips = (html: string) => [...html.matchAll(/<span class="pill dir-chip ([a-z-]+)">(.*?)<\/span>/g)].map((m) => ({ cls: m[1], text: decode(m[2]) }));
const resultPanel = (html: string) => /<div class="panel dir-result".*?(?=<div class="panel dir-history"|$)/s.exec(html)?.[0] ?? "";
const resultPre = (html: string) => { const m = /What was actually sent<\/div><pre class="dir-pre">(.*?)<\/pre>/s.exec(html); return m ? decode(m[1]) : null; };
const countNote = (html: string) => text(/<div class="panel-label">SENT · [^<]*<\/div><div class="panel-note">(.*?)<\/div>/.exec(html)?.[1] ?? "");
const notices = (html: string) => [...html.matchAll(/<div class="notice (notice-[a-z]+) dir-notice"[^>]*><div>(.*?)<\/div><\/div>/gs)].map((m) => ({ cls: m[1], text: text(m[2]) }));
/** Notices that belong to the send result (the page's own notices are absent: fleet is fresh, no blocks). */
const sendNotice = (html: string) => notices(html).filter((n) => n.cls === "notice-bad")[0] ?? null;

function noRawJunk(s: string) {
  expect(s).not.toMatch(/undefined|null|\[object Object\]|NaN/);
  expect(s).not.toMatch(/[{}]|"ok"|"error"|ok:\s*false/);
}

// ---- driving the real POST path ---------------------------------------
/** Mount like loadDirectives() does, then click Send through sendDirective(). */
async function send(post: Resp, get: Resp = { status: 200, body: page() }, sel = { all: true, lanes: [] as string[] }) {
  const l = load();
  l.set("dirUi.data", page());
  l.set("dirUi.all", sel.all);
  l.set("dirUi.lanes", sel.lanes);
  l.set("dirUi.draft", BODY);
  l.run(`state.mounted = "directives"`);
  l.run("paintDirectives()");
  l.respond((path, init) => (path === "/api/directives" && init && init.method === "POST" ? post : path === "/api/directives" ? get : null));
  await l.run("sendDirective()");
  const posts = l.fetches.filter((f) => f.init && f.init.method === "POST");
  return { l, html: l.root.innerHTML, posts, result: l.run("dirUi.result"), busy: l.run("dirUi.busy") };
}

// =========================================================================
describe("DIR-UI-008 AC: dirResultHtml with message + deliveries (spec §11 shape)", () => {
  const r = load();
  const merged = { ...POST_PARTIAL, message: HIST_PARTIAL.message, deliveries: HIST_PARTIAL.deliveries };

  it("DIR-UI-008 the server's message is shown verbatim in a <pre>, escaped", () => {
    const html = String(r.run(`dirResultHtml(${JSON.stringify(merged)})`));
    expect(resultPre(html)).toBe(frameDirective(1, AUTHOR, ISO, BODY));
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).toMatch(/^<div class="panel dir-result" role="status">/);
    expect(html).toContain('<div class="panel-label">SENT · D-0001</div>');
  });

  it("DIR-UI-008 chips: delivered = name only (green), failed = name · error (red), mockup G 5 delivered · 1 failed", () => {
    const html = String(r.run(`dirResultHtml(${JSON.stringify(merged)})`));
    expect(chips(html)).toEqual([
      { cls: "dl-dead", text: "Bry · session closed upstream" },
      { cls: "dl-ok", text: "Inlu" }, { cls: "dl-ok", text: "Plqi" }, { cls: "dl-ok", text: "Salein" },
      { cls: "dl-ok", text: "Saleout" }, { cls: "dl-ok", text: "Westi" },
    ]);
    expect(countNote(html)).toBe("5 delivered · 1 failed");
    // The stale-session hint and Resend for the failed agent ride in the panel too.
    expect(text(html)).toContain("Bry: the cached session id was stale (closed upstream). Refresh the fleet snapshot and resend to Bry only.");
    expect(html).toContain('data-dir-resend="1" data-dir-resend-lane="bry">Resend to Bry</button>');
    expect(notices(html)).toEqual([]); // recorded:true -> no warning
  });

  it("DIR-UI-008 chips: cooldown = name · cooldown (muted); every other skip shows its reason (muted)", () => {
    const html = String(r.run(`dirResultHtml(${JSON.stringify({ ...POST_SKIPS, message: HIST_SKIPS.message, deliveries: HIST_SKIPS.deliveries })})`));
    expect(chips(html)).toEqual([
      { cls: "dl-muted", text: "Bry · agent not running" },
      { cls: "dl-muted", text: "Inlu · not in the fleet snapshot" },
      { cls: "dl-muted", text: "Plqi · daily cap reached" },
      { cls: "dl-muted", text: "Salein · no orchestrator session" },
      { cls: "dl-muted", text: "Saleout · cooldown" },
      { cls: "dl-ok", text: "Westi" },
    ]);
    expect(countNote(html)).toBe("1 delivered · 1 cooldown · 4 skipped");
    expect(html).not.toContain("Resend to"); // a skip is not a failure
  });

  it("DIR-UI-008 a failed delivery with no error text reads 'failed'; a skip with none reads 'skipped'; upstream text is escaped", () => {
    const d = [
      { agent_name: "Bry", lane: "bry", ok: 0, skipped: 0, error: null },
      { agent_name: "Inlu", lane: "inlu", ok: 0, skipped: 1, error: null },
      { agent_name: null, lane: "plqi", ok: 0, skipped: 0, error: "<img src=x onerror=alert(1)>" },
    ];
    const html = String(r.run(`dirResultHtml(${JSON.stringify({ ...POST_PARTIAL, deliveries: d })})`));
    expect(chips(html)).toEqual([
      { cls: "dl-dead", text: "Bry · failed" },
      { cls: "dl-muted", text: "Inlu · skipped" },
      { cls: "dl-dead", text: "plqi · <img src=x onerror=alert(1)>" },
    ]);
    expect(html).not.toContain("<img");
  });

  it("DIR-UI-008 recorded:false -> a warning notice naming the directive, inside the SENT panel", () => {
    const html = String(r.run(`dirResultHtml(${JSON.stringify({ ...POST_UNRECORDED, message: HIST_UNRECORDED.message, deliveries: [] })})`));
    expect(notices(html)).toEqual([{
      cls: "notice-warn",
      // Round 5b-1: a claimed delivery keeps its cooldown, so no "may not apply".
      text: "Delivered but not fully recorded. Outbound Deck’s database failed during the send, so the ledger for D-0001 is incomplete.",
    }]);
    expect(html.indexOf("Delivered but not fully recorded")).toBeGreaterThan(html.indexOf("SENT · D-0001"));
    expect(resultPre(html)).toBe(HIST_UNRECORDED.message);
  });

  const AC_ERRORS: [string, Record<string, unknown>, string][] = [
    ["directive_daily_cap", { sent_today: 20 }, "The fleet-wide daily cap is used up. Nothing was sent. Try again after 00:00 UTC.20 delivered today"],
    ["no_targets_available", { targets: [blockedT("westi", "cooldown", { cooldown_minutes: 6 }), blockedT("saleout", "no_orchestrator_session")] },
      "No agent can receive this right now — every target is blocked. Nothing was sent.Westi: cooldown · 6 min left · Saleout: no orchestrator session"],
    ["jethatch_unconfigured", {}, "JetHatch key not configured on the Worker. Nothing was sent."],
    ["directives_unavailable", {}, "Outbound Deck’s own database didn’t answer. Nothing was sent."],
  ];
  for (const [code, extra, copy] of AC_ERRORS) {
    it(`DIR-UI-008 AC error ${code} renders a .notice with human text`, () => {
      const html = String(r.run(`dirResultHtml(${JSON.stringify({ ok: false, error: code, ...extra })})`));
      expect(html).toMatch(/^<div class="notice notice-bad dir-notice" role="status">/);
      expect(notices(html)).toEqual([{ cls: "notice-bad", text: copy }]);
      expect(html).not.toContain(code);
      expect(html).not.toContain("dir-result"); // no SENT panel on a refusal
    });
  }
});

// =========================================================================
describe("DIR-UI-008 real server shapes through sendDirective() (POST = counts only)", () => {
  it("DIR-UI-008 R-POST: one POST, confirmed:true, the kept draft, targets 'all'", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 200, body: page([HIST_PARTIAL]) });
    expect(s.posts).toHaveLength(1);
    expect(JSON.parse(String(s.posts[0].init!.body))).toEqual({ body: BODY, targets: "all", confirmed: true });
    expect(s.busy).toBe(false);
  });

  it("DIR-UI-008 R-MERGE partial (185 body): message + chips come from the history row with the same id", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 200, body: page([HIST_PARTIAL]) });
    const panel = resultPanel(s.html);
    expect(panel).not.toBe("");
    expect(resultPre(panel)).toBe(HIST_PARTIAL.message);
    expect(chips(panel).map((c) => `${c.cls}:${c.text}`)).toEqual([
      "dl-dead:Bry · session closed upstream", "dl-ok:Inlu", "dl-ok:Plqi", "dl-ok:Salein", "dl-ok:Saleout", "dl-ok:Westi",
    ]);
    expect(countNote(panel)).toBe("5 delivered · 1 failed");
    expect(notices(panel)).toEqual([]);
    // The result panel sits between the composer grid and the history (mockup E/G order).
    expect(s.html.indexOf("dir-result")).toBeGreaterThan(s.html.indexOf("dir-grid"));
    expect(s.html.indexOf("dir-result")).toBeLessThan(s.html.indexOf("dir-history"));
  });

  it("DIR-UI-008 R-MERGE skips (185 body): cooldown and skip-reason chips from history", async () => {
    const s = await send({ status: 200, body: POST_SKIPS }, { status: 200, body: page([HIST_SKIPS, HIST_PARTIAL]) });
    const panel = resultPanel(s.html);
    expect(panel).toContain("SENT · D-0002");
    expect(chips(panel).map((c) => c.text)).toEqual([
      "Bry · agent not running", "Inlu · not in the fleet snapshot", "Plqi · daily cap reached", "Salein · no orchestrator session", "Saleout · cooldown", "Westi",
    ]);
    expect(countNote(panel)).toBe("1 delivered · 1 cooldown · 4 skipped");
    expect(resultPre(panel)).toBe(HIST_SKIPS.message);
  });

  it("DIR-UI-008 R-NOROW: the id is not in history -> counts-only panel, no chips, no <pre>, nothing invented", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 200, body: page([]) });
    const panel = resultPanel(s.html);
    expect(panel).toContain("SENT · D-0001");
    expect(countNote(panel)).toBe("5 delivered · 1 failed");
    expect(chips(panel)).toEqual([]);
    expect(resultPre(panel)).toBeNull();
    noRawJunk(text(panel));
  });

  it("DIR-UI-008 R-UNREC (189 body, F90 known): warning shown; message from history; '0 delivered' and no chip", async () => {
    const s = await send({ status: 200, body: POST_UNRECORDED }, { status: 200, body: page([HIST_UNRECORDED]) });
    const panel = resultPanel(s.html);
    expect(notices(panel).map((n) => n.cls)).toEqual(["notice-warn"]);
    expect(text(panel)).toContain("Delivered but not fully recorded.");
    expect(text(panel)).toContain("the ledger for D-0001 is incomplete");
    expect(resultPre(panel)).toBe(HIST_UNRECORDED.message);
    // F90 (known): the counts-only body + an empty ledger say "0 delivered", no chip names the agent that got it.
    expect(countNote(panel)).toBe("0 delivered");
    expect(chips(panel)).toEqual([]);
    noRawJunk(text(panel));
  });

  it("DIR-UI-008 R-UNREC-PARTIAL (DIR-U-013 C2 shape): the one recorded row is a chip, the warning still shows", async () => {
    const hist = hRow(1, [dRow(1, "westi", 1, 0, null, 0)], { delivered: null, failed: null, skipped: null });
    const s = await send({ status: 200, body: POST_UNRECORDED }, { status: 200, body: page([hist]) }, { all: false, lanes: ["westi", "saleout"] });
    const panel = resultPanel(s.html);
    expect(JSON.parse(String(s.posts[0].init!.body)).targets).toEqual(["westi", "saleout"]);
    expect(chips(panel)).toEqual([{ cls: "dl-ok", text: "Westi" }]);
    expect(countNote(panel)).toBe("1 delivered");
    expect(text(panel)).toContain("Delivered but not fully recorded.");
  });

  it("DIR-UI-008 R-POLL: a later poll keeps the merged result (no flicker back to counts-only)", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 200, body: page([HIST_PARTIAL]) });
    await s.l.run("loadDirectives()");
    const panel = resultPanel(s.l.root.innerHTML);
    expect(chips(panel)).toHaveLength(6);
    expect(resultPre(panel)).toBe(HIST_PARTIAL.message);
  });

  // ---- R1: the re-read fails after a successful send ----------------------
  it("DIR-UI-008 R1 expected: after a successful POST the SENT panel survives a failed re-read", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 503, body: { ok: false, error: "directives_unavailable" } });
    expect(s.html).toContain("SENT · D-0001");
    expect(countNote(resultPanel(s.html))).toBe("5 delivered · 1 failed");
  });
  it("DIR-UI-008 R1b expected: the recorded:false warning is shown even when the re-read fails", async () => {
    const s = await send({ status: 200, body: POST_UNRECORDED }, { status: 503, body: { ok: false, error: "directives_unavailable" } });
    expect(s.html).toContain("Delivered but not fully recorded");
  });
  it("DIR-UI-008 F90: the round-5b-1 POST body (deliveries[], message) draws chips and per-agent notes even when the re-read fails", async () => {
    const at = "2026-10-02T15:10:00.000Z";
    const body = {
      ok: true, recorded: false, directive_id: 1, delivered: 1, failed: 0, skipped: 1, message: HIST_UNRECORDED.message,
      deliveries: [
        { lane: "westi", agent_id: "a-1", agent_name: "Westi", session_id: "s-1", ok: true, skipped: false, error: null, message_id: "m-1", sent_at: at, recorded: false },
        { lane: "saleout", agent_id: "a-2", agent_name: "Saleout", session_id: null, ok: false, skipped: true, error: "ledger_unavailable", message_id: null, sent_at: at, recorded: false },
      ],
      not_attempted: ["saleout"],
    };
    const s = await send({ status: 200, body }, { status: 503, body: { ok: false, error: "directives_unavailable" } }, { all: false, lanes: ["westi", "saleout"] });
    const panel = resultPanel(s.html);
    expect(chips(panel)).toEqual([{ cls: "dl-ok", text: "Westi" }, { cls: "dl-dead", text: "Saleout · not sent" }]);
    expect(text(panel)).toContain("Delivered but not fully recorded.");
    expect(text(panel)).toContain("Westi received it. Its cooldown still holds; don’t resend to Westi.");
    expect(text(panel)).toContain("Saleout was not sent: it could not be reserved in the ledger.");
    expect(resultPre(panel)).toBe(HIST_UNRECORDED.message);
    noRawJunk(text(panel));
  });
  it("DIR-UI-008 R1c expected: the degraded page explains itself in words, not the code 'directives_unavailable'", async () => {
    const s = await send({ status: 200, body: POST_PARTIAL }, { status: 503, body: { ok: false, error: "directives_unavailable" } });
    expect(s.html).not.toContain("<p>directives_unavailable</p>");
  });
});

// =========================================================================
// Every refusal the server can answer to POST /api/directives as shipped
// (src/directives.ts handleDirectiveSend + src/index.ts), plus transport failures.
const ERRORS: { name: string; post: Resp; copy: string }[] = [
  { name: "400 bad_json", post: { status: 400, body: { ok: false, error: "bad_json" } }, copy: "Send refused (bad json). Nothing was sent." },
  { name: "400 confirmation_required", post: { status: 400, body: { ok: false, error: "confirmation_required" } }, copy: "The send was not confirmed. Nothing was sent." },
  { name: "400 directive_empty", post: { status: 400, body: { ok: false, error: "directive_empty" } }, copy: "The directive is empty. Nothing was sent." },
  { name: "400 directive_too_long", post: { status: 400, body: { ok: false, error: "directive_too_long", max_bytes: 4096, bytes: 5000 } }, copy: "The directive is over the byte limit. Nothing was sent.5,000 bytes, max 4,096" },
  { name: "400 directive_bad_chars", post: { status: 400, body: { ok: false, error: "directive_bad_chars" } }, copy: "The directive contains control characters. Nothing was sent." },
  { name: "400 targets_invalid", post: { status: 400, body: { ok: false, error: "targets_invalid" } }, copy: "The selected targets are not active lanes. Nothing was sent." },
  { name: "403 admin_required", post: { status: 403, body: { ok: false, error: "admin_required" } }, copy: "This screen is for administrators. Nothing was sent." },
  { name: "404 not_found", post: { status: 404, body: { ok: false, error: "not_found" } }, copy: "Send refused (not found). Nothing was sent." },
  { name: "409 no_targets_available", post: { status: 409, body: { ok: false, error: "no_targets_available", targets: LANES.map((l) => blockedT(l, l === "westi" ? "cooldown" : "agent_not_running", { cooldown_minutes: l === "westi" ? 6 : null })) } },
    copy: "No agent can receive this right now — every target is blocked. Nothing was sent.Westi: cooldown · 6 min left · Saleout: agent not running · Salein: agent not running · Bry: agent not running · Inlu: agent not running · Plqi: agent not running" },
  { name: "409 directive_cooldown (brief's name; the server never sends it)", post: { status: 409, body: { ok: false, error: "directive_cooldown" } }, copy: "Send refused (directive cooldown). Nothing was sent." },
  { name: "429 directive_daily_cap", post: { status: 429, body: { ok: false, error: "directive_daily_cap", sent_today: 20 } }, copy: "The fleet-wide daily cap is used up. Nothing was sent. Try again after 00:00 UTC.20 delivered today" },
  { name: "500 server_error", post: { status: 500, body: { ok: false, error: "server_error", detail: "Error: D1_ERROR: no such table: sdr_directives" } }, copy: "Send failed (server error). We couldn’t confirm what was sent — check the history below before resending." },
  { name: "503 jethatch_unconfigured", post: { status: 503, body: { ok: false, error: "jethatch_unconfigured" } }, copy: "JetHatch key not configured on the Worker. Nothing was sent." },
  { name: "503 directives_unavailable", post: { status: 503, body: { ok: false, error: "directives_unavailable" } }, copy: "Outbound Deck’s own database didn’t answer. Nothing was sent." },
  { name: "502 non-JSON (Cloudflare HTML page)", post: { status: 502, raw: "<!DOCTYPE html><title>502 Bad Gateway</title>" }, copy: "We couldn’t confirm what was sent — Outbound Deck stopped answering during the send. Check the history below before resending." },
  { name: "network failure", post: "network", copy: "We couldn’t confirm what was sent — Outbound Deck stopped answering during the send. Check the history below before resending." },
  { name: "ok:false with no error field", post: { status: 500, body: { ok: false } }, copy: "Send failed (unknown error). We couldn’t confirm what was sent — check the history below before resending." },
];

describe("DIR-UI-008 every error the server can return -> a readable notice (real sendDirective path)", () => {
  for (const e of ERRORS) {
    it(`DIR-UI-008 ${e.name}`, async () => {
      const s = await send(e.post);
      const n = sendNotice(s.html);
      expect(n).not.toBeNull();
      expect(n!.text).toBe(e.copy);
      noRawJunk(n!.text);
      expect(s.html).not.toContain("dir-result");
      expect(s.html).not.toContain("D1_ERROR"); // server_error.detail is never echoed
      expect(s.busy).toBe(false);
      // The draft is kept so the admin can fix and resend.
      expect(s.l.run("dirUi.draft")).toBe(BODY);
      // Exactly one POST; no retry on any refusal.
      expect(s.posts).toHaveLength(1);
    });
  }

  it("DIR-UI-008 401 -> straight to /signin, no notice, not busy", async () => {
    const s = await send({ status: 401, body: { ok: false, error: "unauthenticated" } });
    expect(s.l.nav).toEqual(["/signin?next=%2Fdirectives"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(sendNotice(s.html)).toBeNull();
    expect(s.busy).toBe(false);
  });

  it("DIR-UI-008 every DIR_ERRORS code has its own copy (no code reaches the 'Send failed: <code>' fallback)", () => {
    const r = load();
    const codes = Object.keys(r.run("DIR_ERRORS") as Record<string, string>);
    for (const c of codes) {
      const html = String(r.run(`dirResultHtml({ ok: false, error: ${JSON.stringify(c)} })`));
      expect(html).not.toContain("Send failed:");
      // F134 (5b-4): a dead request is the one code that cannot say it.
      if (c === "outbound_deck_unreachable") expect(text(html)).not.toContain("Nothing was sent");
      else expect(text(html)).toMatch(/Nothing was sent\./);
    }
  });

  it("DIR-UI-008 an unknown code is escaped inside the fallback sentence", () => {
    const r = load();
    const html = String(r.run(`dirResultHtml({ ok: false, error: "<script>x</script>" })`));
    expect(html).not.toContain("<script>");
    expect(text(html)).toBe("Send failed (<script>x</script>). We couldn’t confirm what was sent — check the history below before resending.");
  });

  it("DIR-UI-008 an error notice is replaced by the SENT panel on the next successful send", async () => {
    const s = await send({ status: 429, body: { ok: false, error: "directive_daily_cap", sent_today: 20 } }, { status: 200, body: page([HIST_PARTIAL]) });
    expect(sendNotice(s.html)!.text).toContain("daily cap");
    s.l.respond((path, init) => (init && init.method === "POST" ? { status: 200, body: POST_PARTIAL } : { status: 200, body: page([HIST_PARTIAL]) }));
    await s.l.run("sendDirective()");
    const html = s.l.root.innerHTML;
    expect(sendNotice(html)).toBeNull();
    expect(resultPanel(html)).toContain("SENT · D-0001");
  });
});

// =========================================================================
describe("DIR-UI-008 chip colours vs mockup G (F76/F77 known -- pinned as shipped)", () => {
  const css = fs.readFileSync(new URL("../../public/app.css", import.meta.url), "utf8");
  const v = (name: string) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`).exec(css)?.[1];
  it("DIR-UI-008 delivered chip = --ok-bg #e8f7ef, the mockup's rgb(232,247,239)", () => {
    expect(css).toContain(".pill.dl-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-line); }");
    expect(v("ok-bg")).toBe("#e8f7ef");
  });
  it("DIR-UI-008 failed chip = --dead-bg #f4eeee / #975252 (mockup #fdecec / #b42323: F76a, known)", () => {
    expect(css).toContain(".pill.dl-dead { background: var(--dead-bg); color: var(--dead-fg); border-color: var(--dead-line); }");
    expect([v("dead-bg"), v("dead-fg")]).toEqual(["#f4eeee", "#975252"]);
  });
  it("DIR-UI-008 cooldown/skip chip = --surface-2 #f9fbfe / --muted #79849c (mockup #f1f4f9 / rgb(70,80,106): F77, known)", () => {
    expect(css).toContain(".pill.dl-muted { background: var(--surface-2); color: var(--muted); border-color: var(--line); }");
    expect([v("surface-2"), v("muted")]).toEqual(["#f9fbfe", "#79849c"]);
  });
});
