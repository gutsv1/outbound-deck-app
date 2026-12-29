// AUD-AUDIT-UI-006 -- The indexer line and error notice render every state.
// QA suite for TASK-005-090 (independent of the shipped sdrops.ui.test.ts),
//.
//
// -- DERIVED AC (original test-builder AC lost in the 2026-10-05 wipe) ------
//
// Sources: test-plan-intent-audit.md (UI-006 title), spec.md 4.1 indexer
// shape + DoD line "shows the mode, the indexer cursor/caught-up state, the
// quota level", spec 7 last_error "never a URL", coverage EC-044 (last_run_at
// null / quota_percent null -> no NaN/undefined), EC-036 (XSS in last_error
// rendered inert), CSR-004 (banner shows last_error -> next tick clears it),
// src/audit.ts handleAuditList (which states the body can actually express).
//
// public/audit.js auBannerHtml(mode, indexer) renders, inside
// <span class="au-banner-detail">:
//   [" Switched by <by>[ at <formatDateTime(at)>]."]   (active + updated_by only)
//   " Last run <N min ago | never>"
//   [" · catching up"]                                   (caught_up === false only)
//   " · cursor <cursor_day | —> @ offset <cursor_offset | —>"
//   " · Pipedrive budget <quota_level | unknown> (<quota_percent% | —>)"
//   [" · <last_error>"]                                  (truthy last_error only)
// Every interpolated server string goes through esc().
//
// Never-run (O1 of TASK-005-118): the server sends caught_up:false with
// last_run_at:null when the live cursor row does not exist, so the line reads
// "Last run never · catching up". EC-044 (the only AC row on that state) asks
// for no NaN/undefined and placeholders, which this suite pins; the
// "catching up" word is NOT asserted either way so the O1 fix does not break it.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const NOW_MS = Date.parse("2026-10-02T15:02:11.000Z");
const ago = (ms: number) => new Date(NOW_MS - ms).toISOString();

function load() {
  const root = { innerHTML: "" };
  const document = {
    querySelector: (sel: string) => (sel === "#audit-root" ? root : null),
    querySelectorAll: () => [],
    addEventListener() {},
    body: {},
  };
  const calls: string[] = [];
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document,
    window: { addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} } },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`Date.now = () => ${NOW_MS}`);
  /** Serve each GET /api/audit from the queue (last one repeats). */
  const serve = (bodies: unknown[]) => {
    (ctx as { fetch: unknown }).fetch = (url: string) => {
      calls.push(url);
      const body = bodies[Math.min(calls.length - 1, bodies.length - 1)];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
  };
  return { run, root, calls, serve };
}

const vmx = load();
const banner = (mode: unknown, indexer: unknown): string =>
  String(vmx.run(`auBannerHtml(${JSON.stringify(mode)}, ${indexer === undefined ? "undefined" : JSON.stringify(indexer)})`));

/** Raw innerHTML of the indexer line span. */
function detailRaw(html: string): string {
  const m = /<span class="au-banner-detail">([\s\S]*?)<\/span><\/div>/.exec(html);
  expect(m, "banner has the au-banner-detail span").not.toBeNull();
  return m![1];
}
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => unescape(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
const line = (mode: unknown, indexer: unknown) => text(detailRaw(banner(mode, indexer)));

const SHADOW = { value: "shadow", updated_by: null, updated_at: null };
const ACTIVE = { value: "active", updated_by: "pedro@westpeak.example", updated_at: "2026-10-02T15:02:11Z" };

/** Indexer exactly as handleAuditList builds it (src/audit.ts:617-629). */
function idx(over: Record<string, unknown> = {}) {
  return {
    cursor_day: "2026-10-02", cursor_offset: 1900, last_note_id: 1061234,
    last_add_time: "2026-10-02T14:31:05Z", last_run_at: ago(2 * 60_000 + 5_000),
    pages_last_run: 1, caught_up: true, last_error: null,
    quota_level: "ok", quota_percent: 71, backfill: null, ...over,
  };
}
/** Fresh deploy: no live cursor row -> every live field null, caught_up false,
 *  no quota cache -> unknown/null, no backfill row. */
const NEVER_RUN = idx({
  cursor_day: null, cursor_offset: null, last_note_id: null, last_add_time: null,
  last_run_at: null, pages_last_run: null, caught_up: false, quota_level: "unknown", quota_percent: null,
});

const BAD = /NaN|undefined|null|\[object|Invalid Date|Infinity/;

describe("AUD-AUDIT-UI-006 indexer line -- verbatim copy per state", () => {
  it("caught-up shadow body: exact span innerHTML", () => {
    expect(detailRaw(banner(SHADOW, idx()))).toBe(
      " Last run 2 min ago · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok (71%)",
    );
  });

  it("never run (fresh deploy, EC-044): 'never' + dash placeholders, no NaN/undefined/null", () => {
    const l = line(SHADOW, NEVER_RUN);
    expect(l.startsWith("Last run never")).toBe(true);
    expect(l).toContain(" · cursor — @ offset — · Pipedrive budget unknown (—)");
    expect(l.endsWith("Pipedrive budget unknown (—)")).toBe(true);
    expect(l).not.toMatch(BAD);
    expect(l).not.toMatch(/min ago/);
  });

  it("catching up: suffix sits between Last run and cursor; caught_up true/absent -> no suffix", () => {
    expect(line(SHADOW, idx({ caught_up: false, cursor_day: "2026-09-30", cursor_offset: 400 })))
      .toBe("Last run 2 min ago · catching up · cursor 2026-09-30 @ offset 400 · Pipedrive budget ok (71%)");
    expect(line(SHADOW, idx({ caught_up: true }))).not.toContain("catching up");
    const { caught_up: _drop, ...noFlag } = idx();
    expect(line(SHADOW, noFlag)).not.toContain("catching up");
  });

  it("last run minutes: floor, clamped at 0 for clock skew", () => {
    const cases: [number, string][] = [
      [0, "0 min ago"], [59_999, "0 min ago"], [60_000, "1 min ago"], [119_999, "1 min ago"],
      [2 * 3600_000, "120 min ago"], [-5 * 60_000, "0 min ago"],
    ];
    for (const [ms, want] of cases) {
      expect(line(SHADOW, idx({ last_run_at: ago(ms) })), `${ms} ms ago`).toMatch(new RegExp(`^Last run ${want} · cursor`));
    }
  });

  it("cursor present/absent: day null/'' -> —; offset 0 stays 0, null/absent -> —", () => {
    expect(line(SHADOW, idx({ cursor_day: null }))).toContain(" · cursor — @ offset 1,900 · ");
    expect(line(SHADOW, idx({ cursor_day: "" }))).toContain(" · cursor — @ offset 1,900 · ");
    expect(line(SHADOW, idx({ cursor_offset: 0 }))).toContain(" · cursor 2026-10-02 @ offset 0 · ");
    expect(line(SHADOW, idx({ cursor_offset: null }))).toContain(" · cursor 2026-10-02 @ offset — · ");
    const { cursor_offset: _o, cursor_day: _d, ...none } = idx();
    expect(line(SHADOW, none)).toContain(" · cursor — @ offset — · ");
  });

  it("Pipedrive budget: every QuotaLevel with known, zero and unknown percent", () => {
    const cases: [unknown, unknown, string][] = [
      ["ok", 71, "ok (71%)"], ["ok", 100, "ok (100%)"], ["amber", 19, "amber (19%)"],
      ["red", 4, "red (4%)"], ["red", 0, "red (0%)"], ["unknown", null, "unknown (—)"],
      [null, null, "unknown (—)"], [undefined, undefined, "unknown (—)"],
    ];
    for (const [level, pct, want] of cases) {
      const i = idx({ quota_level: level, quota_percent: pct });
      if (level === undefined) delete (i as Record<string, unknown>).quota_level;
      if (pct === undefined) delete (i as Record<string, unknown>).quota_percent;
      expect(line(SHADOW, i), `${String(level)}/${String(pct)}`).toMatch(new RegExp(` · Pipedrive budget ${want.replace(/[()]/g, "\\$&")}$`));
    }
  });

  it("last_error set: appended last, after the budget; null/'' -> no trailing segment", () => {
    expect(line(SHADOW, idx({ last_error: "pipedrive_429: Too Many Requests", caught_up: false }))).toBe(
      "Last run 2 min ago · catching up · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok (71%) · pipedrive_429: Too Many Requests",
    );
    for (const cleared of [null, ""]) {
      expect(line(SHADOW, idx({ last_error: cleared }))).toBe("Last run 2 min ago · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok (71%)");
    }
    // last_error with a red budget and never-run placeholders still renders cleanly
    const worst = line(SHADOW, { ...NEVER_RUN, quota_level: "red", quota_percent: 3, last_error: "pipedrive_unreachable: TypeError: fetch failed" });
    expect(worst.endsWith(" · Pipedrive budget red (3%) · pipedrive_unreachable: TypeError: fetch failed")).toBe(true);
    expect(worst).not.toMatch(BAD);
  });

  // Fix round 5b-2 (F97, on purpose): a last_error makes BOTH modes the error
  // notice with its "!" -- active mode used to stay green during an outage.
  it("shadow vs active: same indexer line, active adds the 'Switched by' prefix; an outage is notice-bad in both", () => {
    const sh = banner(SHADOW, idx({ last_error: "pipedrive_500: x" }));
    const ac = banner(ACTIVE, idx({ last_error: "pipedrive_500: x" }));
    expect(sh.startsWith('<div class="notice notice-bad"><span class="notice-ico au-banner-ico" aria-hidden="true">!</span>')).toBe(true);
    expect(ac.startsWith('<div class="notice notice-bad"><span class="notice-ico au-banner-ico" aria-hidden="true">!</span>')).toBe(true);
    expect(banner(SHADOW, idx({})).startsWith('<div class="notice notice-warn">')).toBe(true);
    expect(banner(ACTIVE, idx({})).startsWith('<div class="notice notice-ok">')).toBe(true);
    const at = String(vmx.run(`formatUtc(${JSON.stringify(ACTIVE.updated_at)})`));
    expect(detailRaw(ac)).toBe(" Switched by pedro@westpeak.example at " + at + "." + detailRaw(sh));
    // active without updated_by / updated_at: no dangling words
    expect(detailRaw(banner({ value: "active", updated_by: null, updated_at: null }, idx()))).toBe(detailRaw(banner(SHADOW, idx())));
    expect(detailRaw(banner({ value: "active", updated_by: "a@b.c", updated_at: null }, idx())))
      .toBe(" Switched by a@b.c." + detailRaw(banner(SHADOW, idx())));
    // shadow after a switch back carries updated_by (spec 4.1 example): F112
    // says who switched creation off, and when; the seed row (no author) says nothing
    const back = { value: "shadow", updated_by: "pedro@westpeak.example", updated_at: "2026-10-02T15:02:11Z" };
    const backAt = String(vmx.run(`formatUtc(${JSON.stringify(back.updated_at)})`));
    expect(detailRaw(banner(back, idx())))
      .toBe(" Switched to shadow by pedro@westpeak.example at " + backAt + "." + detailRaw(banner(SHADOW, idx())));
    expect(detailRaw(banner({ value: "shadow", updated_by: null, updated_at: "2026-10-02T00:00:00Z" }, idx())))
      .toBe(detailRaw(banner(SHADOW, idx())));
    // mode null / unknown value fails to shadow
    for (const m of [null, { value: "ACTIVE" }, { value: "" }]) {
      expect(banner(m, idx()).startsWith('<div class="notice notice-warn">')).toBe(true);
    }
  });
});

describe("AUD-AUDIT-UI-006 escaping and placeholders", () => {
  const XSS = `<img src=x onerror="alert(1)">&'`;
  const XSS_ESC = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;";

  it("last_error is escaped exactly", () => {
    expect(detailRaw(banner(SHADOW, idx({ last_error: XSS })))).toBe(
      " Last run 2 min ago · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok (71%) · " + XSS_ESC,
    );
  });

  it("every string field of indexer + mode is escaped, no raw tag survives", () => {
    const html = banner(
      { value: "active", updated_by: XSS, updated_at: "2026-10-02T15:02:11Z" },
      idx({ cursor_day: XSS, cursor_offset: XSS, quota_level: XSS, quota_percent: XSS, last_error: XSS,
        backfill: { status: "paging", day: XSS, pages_total: XSS } }),
    );
    expect(html).not.toMatch(/<img|<script|onerror="/);
    const d = detailRaw(html);
    // A non-numeric offset now reads '—' (F36 formats it with nfmt), so five fields echo the payload.
    expect(d.split(XSS_ESC).length - 1, "updated_by, cursor_day, level, percent(+%), last_error").toBe(5);
    // backfill button label escaped too (same banner)
    expect(html).toContain(`Backfilling ${XSS_ESC} · ${XSS_ESC} pages</button>`);
    // structure intact: still exactly one detail span and one notice
    expect(html.match(/au-banner-detail/g)).toHaveLength(1);
    expect(html.match(/class="notice /g)).toHaveLength(1);
  });

  it("no NaN/undefined/null/[object over the cartesian product of server-expressible states", () => {
    let n = 0;
    for (const mode of [SHADOW, ACTIVE, null])
      for (const last_run_at of [null, ago(0), ago(7 * 60_000)])
        for (const caught_up of [true, false])
          for (const [cursor_day, cursor_offset] of [[null, null], ["2026-10-02", 0], ["2026-10-02", 1900]])
            for (const [quota_level, quota_percent] of [["ok", 71], ["amber", 19], ["red", 0], ["unknown", null]])
              for (const last_error of [null, "pipedrive_429: Too Many Requests"])
                for (const backfill of [null, { status: "paging", day: "2026-09-20", pages_total: 3 }, { status: "done", day: "2026-10-01", pages_total: 40 }]) {
                  const html = banner(mode, idx({ last_run_at, caught_up, cursor_day, cursor_offset, quota_level, quota_percent, last_error, backfill }));
                  const t = text(html);
                  expect(t, JSON.stringify({ mode, last_run_at, caught_up, cursor_day, cursor_offset, quota_level, quota_percent, last_error })).not.toMatch(BAD);
                  expect(t).toMatch(/Last run (never|\d+ min ago)/);
                  expect(t).toMatch(/ · Pipedrive budget (ok|amber|red|unknown) \((\d+%|—)\)/);
                  n++;
                }
    expect(n).toBe(3 * 3 * 2 * 3 * 4 * 2 * 3);
  });

  it("indexer missing / null / {} renders the placeholder line (never throws)", () => {
    for (const i of [undefined, null, {}]) {
      const t = line(SHADOW, i);
      expect(t, JSON.stringify(i)).toBe("Last run never · cursor — @ offset — · Pipedrive budget unknown (—)");
    }
  });
});

describe("AUD-AUDIT-UI-006 through the page (loadAudit + recording fetch)", () => {
  const body = (indexer: unknown, mode: unknown = SHADOW) => ({
    ok: true, mode, indexer,
    counts_24h: { flagged: 0, pending: 0, exists: 0, would_create: 0, created: 0, skipped_closed: 0, skipped_stale: 0, failed: 0 },
    lanes: [{ key: "unmapped", label: "Unmapped" }], rows: [], next_before: null, next_before_note_id: null,
  });

  it("CSR-004 at unit level: error tick shows last_error, next tick clears it, page stays intact", async () => {
    const p = load();
    p.run(`state.mounted = "audit"; state.me = { email: "qa@westpeak.example", role: "admin" }`);
    p.serve([
      body(NEVER_RUN),
      body(idx({ caught_up: false, last_error: "pipedrive_429: <b>slow down</b>", quota_level: "red", quota_percent: 4 })),
      body(idx({ last_error: null })),
    ]);
    const states: string[] = [];
    for (let i = 0; i < 3; i++) { await p.run("loadAudit()"); states.push(String(p.root.innerHTML)); }
    expect(p.calls).toHaveLength(3);
    expect(p.calls.every((u) => u.startsWith("/api/audit?"))).toBe(true);
    const lines = states.map((h) => text(detailRaw(h)));
    expect(lines[0].startsWith("Last run never")).toBe(true);
    expect(lines[0]).toContain("cursor — @ offset — · Pipedrive budget unknown (—)");
    expect(lines[1]).toBe("Last run 2 min ago · catching up · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget red (4%) · pipedrive_429: <b>slow down</b>");
    expect(states[1]).toContain("pipedrive_429: &lt;b&gt;slow down&lt;/b&gt;");
    expect(states[1]).not.toContain("<b>slow");
    expect(lines[2]).toBe("Last run 2 min ago · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok (71%)");
    expect(states[2]).not.toContain("pipedrive_429");
    for (const h of states) {
      expect(text(h)).not.toMatch(BAD);
      expect(h).toContain("au-tiles");
      expect(h).toContain("No flagged replies match these filters.");
    }
  });

  it("active-mode page renders the same indexer line after the Switched-by prefix", async () => {
    const p = load();
    p.run(`state.mounted = "audit"; state.me = { email: "qa@westpeak.example", role: "admin" }`);
    p.serve([body(idx({ last_error: "pipedrive_500: upstream" }), ACTIVE)]);
    await p.run("loadAudit()");
    const t = text(detailRaw(String(p.root.innerHTML)));
    expect(t).toMatch(/^Switched by pedro@westpeak\.example at .+\. Last run 2 min ago · cursor 2026-10-02 @ offset 1,900 · Pipedrive budget ok \(71%\) · pipedrive_500: upstream$/);
  });
});
