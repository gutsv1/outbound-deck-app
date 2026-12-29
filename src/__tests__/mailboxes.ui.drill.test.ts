// DRILL-U-001..015 + the DRILL-E2E unit halves (test-plan-drilldown.md) for
// TASK-004-017: the domain drill-down (public/mailboxdomain.js, mockup D)
// and the Would-have-acted tab (public/mailboxactions.js, mockup E).
//
// What is pinned: both screens only DRAW the server's judgement (component
// colours from component_levels, D2; "Would block"/"Blocked" and "What
// happened" from the row, G6/T3; times and "today" from the server); the
// trend is drawn from the server's points; the breadcrumb brings the list
// back with its filters and scroll (GAP-D8); members are refused; the lane
// filter goes to the server (D1); paging passes the cursor back verbatim
// and identifies rows by key, never id (V2, D3); empty, no-match, error +
// Retry; every server string escaped; deep links and Back. Same harnesses
// as mailboxes.ui*.test.ts: a bare vm for helpers, bootSpa() for screens.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const SCRIPTS = ["invites.js", "status.js", "agents.js", "deals.js", "audit.js", "sla.js", "directives.js", "customizer.js",
  "bookings.js", "mailboxes.js", "mailboxactions.js", "mailboxdomain.js", "outbound.js", "outboundlists.js", "aeload.js"];
const MINE = ["mailboxes.js", "mailboxactions.js", "mailboxdomain.js"];
const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");

const ctx = vm.createContext({ console, URL, URLSearchParams, fetch: () => new Promise(() => {}),
  document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
  window: { addEventListener() {}, location: { pathname: "/mailboxes", search: "" } } });
for (const f of ["app.js", ...MINE]) vm.runInContext(src(f), ctx, { filename: f });
const html = (fn: string, ...args: unknown[]) => String(vm.runInContext(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`, ctx));
// <wbr> (break chances inside addresses, visual fix batch) is not a space.
const text = (s: string) => s.replace(/<wbr>/g, "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]);
const X = '<img src=x onerror="alert(1)">';
const XE = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;";

type Row = Record<string, unknown>;
const ST = (o: Row = {}) => ({ view: "cards", sort: "worst", dir: "asc", level: "", workspace: "", lane: "", q: "", offset: 0, tab: "actions",
  type: "all", days: "7", ...o });

const D = "westpeakorder.example";
const LV = (b: string, s: string, w: string, d: string, t: string) => ({ bounces: b, spam: s, warmup: w, dns: d, dead_threads: t });
const C = (b: number | null, s: number | null, w: number | null, d: number | null, t: number | null) =>
  ({ bounces: b, spam: s, warmup: w, dns: d, dead_threads: t });
const mbx = (o: Row = {}): Row => ({ email: `landon.rhodes@${D}`, first_name: "Landon", workspace: "westpeak", lane: "westi", score: 30,
  level: "red", components: C(0.03, 0, 0.45, 0.67, 1), component_levels: LV("red", "red", "yellow", "yellow", "green"),
  unrated_components: [], sent_7d: 184, bounced_7d: 9, bounce_rate: 0.049, spam_14d: 2, threads_gone_7d: 0, status: "active",
  warmup_status: "active", bench: "would_bench", rate_note: null, stale: false, history_30d: [], ...o });
const ELLA = mbx({ email: `ella.ward@${D}`, first_name: "Ella", score: null, level: "unrated", components: C(null, null, null, null, null),
  component_levels: LV("unrated", "unrated", "unrated", "unrated", "unrated"),
  unrated_components: ["bounces", "spam", "warmup", "dns", "dead_threads"], sent_7d: 12, bounce_rate: null, spam_14d: 0,
  bench: "none", rate_note: "needs 20 to rate" });
const hist = [{ day: "2026-10-03", score: 84 }, { day: "2026-10-15", score: 70 }, { day: "2026-10-16", score: null },
  { day: "2026-10-20", score: 55 }, { day: "2026-11-01", score: 39 }];
const drill = (o: Row = {}, d: Row = {}): Row => ({ ok: true, today: "2026-11-01",
  domain: { domain: D, workspace: "westpeak", lane: "westi", score: 39, level: "red", badges: ["critical", "shadow_bench"],
    bench_counts: { would_bench: 2, paused: 0 }, dns: { spf: "pass", dkim: "unknown", dmarc: "fail", checked_at: "2026-11-01T03:10:00Z",
      checked_text: "03:10 UTC", detail: "DKIM selector unknown for this provider: shown, not penalised." },
    mailboxes: 4, rated: 3, mailboxes_shown: 4, capped: false, stale: false, history_30d: hist, ...d },
  mailboxes: [mbx(), mbx({ email: `grace.miller@${D}`, first_name: "Grace", score: 42, level: "yellow", threads_gone_7d: 1, spam_14d: 0,
    components: C(0.2, 0.7, 0.4, 0.67, 0), component_levels: LV("red", "yellow", "yellow", "yellow", "red") }), ELLA],
  events: [{ id: 9, kind: "level_red", label: "Turned red", severity: "damage", hp_delta: -25, domain: D, email: null,
    text: "Domain turned red (39)", ago_text: "6 min ago" }], ...o });

const act = (o: Row = {}): Row => ({ id: 311, source: "guard", key: "g:311", at: "2026-11-01T13:02:40Z", time_text: "13:02 UTC",
  type: "right_mailbox", decision: "would_block", decision_label: "Would block", lane: "bry", agent: "bry", deal_id: 88123,
  workspace: "westpeak", eaccount: "igor.v@westpeak.example", domain: "westpeak.example", expected: "mark.sutton@brytservices.example",
  reason: "Expected mark.sutton@brytservices.example (the lead wrote to it)", reason_code: "wrong_mailbox", sent: true,
  what_happened: "Sent anyway (shadow)", ...o });
const BENCH = act({ id: 12, source: "bench", key: "e:12", time_text: "14:45 UTC", type: "bench", decision: "would_bench",
  decision_label: "Would bench", lane: "westi", agent: null, deal_id: null, eaccount: `landon.rhodes@${D}`, domain: D, expected: null,
  reason: "Red on 2 sweeps (HP 30) · 2 spam reports", sent: null, what_happened: "Not paused (shadow)" });
const actions = (rows: Row[], o: Row = {}): Row => ({ ok: true, modes: { guards: "shadow", bench: "shadow" },
  filters: { type: "all", days: 7, lane: null, limit: 50 }, counts: { bench: 4, right_mailbox: 2, persona_name: 1, passed: 312 },
  rows, next_before: null, ...o });

describe("drill-down render helpers (mockup D)", () => {
  it("DRILL-U-001: five component bars per mailbox, widths = the server's value, colours = the server's component level (D2)", () => {
    const m = html("mdMailbox", mbx());
    expect(all(m, /data-comp="(\w+)"/g)).toEqual(["bounces", "spam", "warmup", "dns", "dead_threads"]);
    expect(all(m, /<i style="width:(\d+)%"><\/i><\/span><span class="md-comp-val">/g)).toEqual(["3", "0", "45", "67", "100"]);
    expect(all(m, /class="md-comp ([\w-]+)"/g)).toEqual(["mh-lvl-red", "mh-lvl-red", "mh-lvl-yellow", "mh-lvl-yellow", "mh-lvl-green"]);
    expect(text(m)).toContain("Bounces 3% Spam 0% Warmup 45% DNS 67% Dead threads 100%");
  });

  it("server levels only: a high value the server calls red paints red, a low one it calls green paints green; unknown = neutral", () => {
    const m = html("mdMailbox", mbx({ components: C(0.99, 0.01, 0.5, 0.5, 0.5),
      component_levels: LV("red", "green", "purple", "yellow", "yellow") }));
    expect(all(m, /class="md-comp ([\w-]+)"/g)).toEqual(["mh-lvl-red", "mh-lvl-green", "mh-lvl-none", "mh-lvl-yellow", "mh-lvl-yellow"]);
  });

  it("DRILL-U-002: unrated components are hatched and say unrated, never 0%; the HP is a dash", () => {
    const m = html("mdMailbox", ELLA);
    expect(all(m, /class="md-comp (is-unrated)"/g)).toHaveLength(5);
    expect(m.match(/mh-hp-unrated/g)!.length).toBe(6); // HP + five bars
    expect(m).not.toMatch(/>0%</);
    expect(text(m)).toBe(`ella.ward@${D} Persona: Ella · 12 sends · needs 20 to rate UNRATED HP — ` +
      "Bounces unrated Spam unrated Warmup unrated DNS unrated Dead threads unrated");
    const one = html("mdMailbox", mbx({ components: C(0.03, null, 0.45, 0.67, 1), unrated_components: ["spam"] }));
    expect(all(one, /class="md-comp ([\w-]+)" data-comp=/g)).toEqual(["mh-lvl-red", "is-unrated", "mh-lvl-yellow", "mh-lvl-yellow", "mh-lvl-green"]);
    expect(text(one)).toContain("Spam unrated");
  });

  it("DRILL-U-006: a row shows persona, sends, bounce, spam, threads gone and the bench badge from the server", () => {
    expect(text(html("mdMailbox", mbx()))).toMatch(/^landon\.rhodes@westpeakorder\.example Persona: Landon · 184 sends · 4\.9% bounce · 2 spam reports SHADOW BENCH HP 30 \/ 100/);
    const g = text(html("mdMailbox", (drill().mailboxes as Row[])[1]));
    expect(g).toContain("Persona: Grace · 184 sends · 4.9% bounce · 1 thread gone SHADOW BENCH HP 42 / 100");
    expect(html("mdMailbox", mbx({ bench: "paused", stale: true }))).toMatch(/class="md-mbx mh-lvl-red is-stale"[\s\S]*STALE[\s\S]*BENCHED/);
  });

  it("DRILL-U-005: DNS chips -- pass green, fail red 'missing', unknown grey 'not verifiable'; junk is unknown", () => {
    const h = html("mdHeader", drill().domain, "2026-11-01");
    // + the Spamhaus DBL chip (2026-11-02): no dbl on the fixture = grey "not checked".
    expect(all(h, /class="md-dns md-dns-(\w+)" data-dns="(?:\w+)">/g)).toEqual(["pass", "unknown", "fail", "unknown"]);
    expect(all(h, /data-dns="\w+">([^<]+)</g)).toEqual(["SPF ✓", "DKIM not verifiable", "DMARC ✗ missing", "Spamhaus DBL not checked"]);
    expect(text(h)).toContain("DNS · CHECKED 03:10 UTC");
    expect(text(h)).toContain("DKIM selector unknown for this provider: shown, not penalised.");
    const j = html("mdHeader", { ...(drill().domain as Row), dns: { spf: "maybe", dkim: null, dmarc: "pass", checked_text: null } }, "x");
    expect(all(j, /class="md-dns md-dns-(\w+)"/g)).toEqual(["unknown", "unknown", "pass", "unknown"]);
    expect(text(j)).toContain("DNS · NOT CHECKED YET");
    // Spamhaus DBL listed: red chip, note with the code, listing time and last check.
    const l = html("mdHeader", { ...(drill().domain as Row), dbl: { state: "listed", codes: ["127.0.1.2"], code_text: "spam (127.0.1.2)",
      listed_text: "2 Nov 04:31 UTC", checked_text: "04:31 UTC", error: null } }, "x");
    expect(l).toContain('<span class="md-dns md-dns-fail" data-dns="dbl">Spamhaus DBL ✗ listed</span>');
    expect(text(l)).toContain("Spamhaus DBL: spam (127.0.1.2) · listed since 2 Nov 04:31 UTC · checked 04:31 UTC");
  });

  it("DRILL-U-007: breadcrumb, subtitle, domain HP and badges (with the live bench count)", () => {
    const p = html("mdPageHtml", drill(), D, { qs: "sort=name&level=red", y: 0, prev: true });
    expect(p).toContain('<a class="md-back" href="/mailboxes?sort=name&amp;level=red" data-focus-key="md-back">Mailboxes</a>');
    expect(text(p)).toMatch(/^Mailboxes \/ westpeakorder\.example westpeakorder\.example westpeak workspace · westi lane · 4 mailboxes \(3 rated\) DOMAIN HP 39 \/ 100 CRITICAL 2 SHADOW BENCH/);
    expect(p).toMatch(/<section class="panel md-domain mh-lvl-red"/);
    expect(p).toContain('aria-label="Domain HP" aria-valuemin="0" aria-valuemax="100" aria-valuenow="39"');
    expect(text(p)).toContain("MAILBOXES (WORST FIRST)");
    expect(all(p, /class="md-mbx [^"]*" data-email="([^"]+)"/g)).toEqual([`landon.rhodes@${D}`, `grace.miller@${D}`, `ella.ward@${D}`]);
    // The domain is implied on its own page (visual fix batch, M2).
    expect(text(p)).toContain("DAMAGE FEED LAST 24 H −25 Domain turned red (39) 6 min ago");
    expect(html("mdPageHtml", drill(), D, null)).toContain('href="/mailboxes" data-focus-key="md-back"');
    const stale = html("mdPageHtml", drill({}, { stale: true, capped: true, mailboxes: 612, mailboxes_shown: 500 }), D, null);
    expect(text(stale)).toContain("Data may be out of date.");
    expect(stale).toMatch(/STALE<\/span><span class="mh-badge mh-b-crit">/);
    expect(text(stale)).toContain("Showing 500 of 612 mailboxes · open the table for the rest");
    expect(stale).toContain('href="/mailboxes?view=table&amp;q=westpeakorder.example"');
  });

  it("DRILL-U-003: the trend is drawn from the server's points -- a null breaks the line, a lone point is a dot, any shape is safe", () => {
    const t = html("mdTrend", hist, "2026-11-01");
    expect(all(t, /<polyline class="md-trend-line" points="([^"]+)"/g)).toEqual(["0,9 70,16.8", "210,25.2 280,34.2"]);
    expect(t).not.toMatch(/<circle/);
    expect(t).toMatch(/^<svg class="md-trend" [^>]*role="img" aria-label="30-day trend: Oct 3 · 84 to today · 39">/);
    expect(html("mdTrend", [{ day: "2026-11-01", score: 39 }], "2026-11-01")).toContain('<circle class="md-trend-dot" cx="280" cy="34.2" r="2.5"/>');
    expect(html("mdTrend", [{ day: "2026-10-31", score: 84 }, { day: "2026-11-01", score: null }], "2026-11-01"))
      .toMatch(/<circle class="md-trend-dot" cx="0" cy="9" r="2.5"\/><\/svg>/);
    for (const junk of [[], null, "x", [null, { score: 5 }, 7]]) expect(html("mdTrend", junk, "2026-11-01")).toContain("No history yet");
    const wild = html("mdTrend", [{ day: "2026-10-30", score: 150 }, { day: "2026-10-31", score: -20 }, { day: "2026-11-01", score: "abc" }], "2026-11-01");
    expect(all(wild, /points="([^"]+)"/g)).toEqual(["0,0 140,56"]);
    expect(wild).not.toMatch(/NaN|Infinity/);
  });

  it("DRILL-U-004: labels are the first day and the last point, 'today' only when the server's today is that day (UTC strings)", () => {
    expect(all(html("mdTrend", hist, "2026-11-01"), /<span>([^<]+)<\/span>/g)).toEqual(["Oct 3 · 84", "today · 39"]);
    expect(all(html("mdTrend", hist, "2026-11-02"), /<span>([^<]+)<\/span>/g)).toEqual(["Oct 3 · 84", "Nov 1 · 39"]);
    expect(all(html("mdTrend", [{ day: "2026-10-31", score: 84 }, { day: "2026-11-01", score: null }], "2026-11-01"),
      /<span>([^<]+)<\/span>/g)).toEqual(["Oct 31 · 84", "today · —"]);
  });

  it("DRILL-U-008: hostile text anywhere in the drill-down is shown as text", () => {
    const p = html("mdPageHtml", drill({ mailboxes: [mbx({ email: X, first_name: X, rate_note: X, bench: X, level: X,
      component_levels: LV(X, X, X, X, X) })], events: [{ id: 1, kind: X, severity: X, text: X, email: X, ago_text: X }] },
    { domain: X, workspace: X, lane: X, badges: [X], dns: { spf: X, dkim: X, dmarc: X, checked_text: X, detail: X },
      history_30d: [{ day: X, score: 5 }] }), X, { qs: X, y: 0, prev: true });
    expect(p).not.toMatch(/<img/i);
    expect(p).toContain(XE);
    expect(html("mdPageHtml", null, X, null)).not.toMatch(/<img/i);
    expect(html("mdPageHtml", { ok: false, error: X }, D, null)).not.toMatch(/<img/i);
  });

  it("DRILL-U-015: no scoring threshold, clock or timer in the drill-down and actions files", () => {
    for (const f of MINE) {
      const code = src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code.match(/[<>]=?\s*\(?\s*(70|69|40|39|20|45)\b|\b(70|69|40|39|20|45)\s*[<>]=?/g), f).toBeNull();
      expect(code, f).not.toMatch(/Date\.now|new Date|getTime|Date\.UTC|\b45\b/);
      expect(code, f).not.toMatch(/setInterval|setTimeout|requestAnimationFrame/);
      expect(code, f).not.toMatch(/(score|value|\bv)\s*[<>]=?\s*[\d.]/);
    }
  });
});

const SUMMARY: Row = { ok: true, modes: { guards: "shadow", bench: "shadow" }, actions_open: 7, total_domains: 1, filters: {},
  fleet: { hp: 78, mailboxes: 6213, domains: 2094, green: 4810, yellow: 902, red: 141, unrated: 360, stale: 0,
    last_sweep: { status: "complete", last_status: "complete", ever_completed: true, ago_text: "6 min ago", time_text: "14:45 UTC",
      progress: null, calls_today: 4812, workspaces: [["westpeak", "westi"], ["salescanyon", "saleout"], ["inlume", "inlu"], ["bryt", "bry"]]
        .map(([workspace, lane]) => ({ workspace, lane, state: "ok", banner: null, stale: false })) } },
  domains: [{ domain: D, workspace: "westpeak", lane: "westi", score: 39, level: "red", mailboxes: 4, rated: 3, badges: [], stale: false }],
  feed: [] };
const view = (body: Row | null, st: Row = ST(), extra: Row = {}) => html("mhActionsView", SUMMARY, st,
  { body, rows: body && Array.isArray(body.rows) ? body.rows : [], next: body ? body.next_before : null, moreErr: false, ...extra });

describe("Would-have-acted render helpers (mockup E)", () => {
  it("DRILL-U-009: rows show time, type, lane, deal, mailbox (linked to its drill-down), reason and what happened", () => {
    const v = view(actions([BENCH, act()]));
    const rows = all(v, /<tr class="ma-row"([\s\S]*?)<\/tr>/g).map((r) => text("<x" + r));
    expect(rows[0]).toBe(`14:45 WOULD BENCH westi — landon.rhodes@${D} Red on 2 sweeps (HP 30) · 2 spam reports Not paused (shadow)`);
    expect(rows[1]).toBe("13:02 WRONG MAILBOX Would block bry 88123 igor.v@westpeak.example Expected mark.sutton@brytservices.example " +
      "(the lead wrote to it) Sent anyway (shadow)");
    expect(all(v, /<a class="ma-mbx" href="([^"]+)"/g)).toEqual([`/mailboxes/${D}`, "/mailboxes/westpeak.example"]);
    expect(all(v, /<th scope="col"[^>]*>([^<]+)</g)).toEqual(["TIME (UTC)", "TYPE", "LANE", "DEAL", "MAILBOX", "REASON", "WHAT HAPPENED"]);
    expect(text(view(actions([act({ time_text: "31 Oct 22:10 UTC" })])))).toContain("31 Oct 22:10 WRONG MAILBOX");
  });

  it("G6 + T3: 'Blocked' and the real send outcome come from the row, never inferred from the mode", () => {
    const v = view(actions([act({ key: "g:1", decision: "blocked", decision_label: "Blocked", sent: false, what_happened: "Blocked (not sent)" }),
      act({ key: "g:2", type: "persona_name", sent: false, what_happened: "Not sent (refused by another guard)" })]));
    const rows = v.split(/<tr class="ma-row"/).slice(1);
    expect(rows[0]).toMatch(/WRONG MAILBOX<\/span> <span class="ma-decision ma-dec-blocked">Blocked<\/span>/);
    expect(rows[0]).toMatch(/class="ma-what ma-sent-no">Blocked \(not sent\)</);
    expect(rows[1]).toMatch(/PERSONA NAME<\/span> <span class="ma-decision ma-dec-would">Would block</);
    expect(rows[1]).toContain("Not sent (refused by another guard)");
    expect(v).not.toContain("Sent anyway");
  });

  it("V2: rows are identified by key -- the same id from the two sources is two rows", () => {
    const v = view(actions([BENCH, act({ id: 12, key: "g:12" })]));
    expect(all(v, /<tr class="ma-row" data-key="([^"]+)"/g)).toEqual(["e:12", "g:12"]);
    vm.runInContext(`maReset(${JSON.stringify(actions([BENCH, act({ id: 12, key: "g:12" }), BENCH]))})`, ctx);
    expect(vm.runInContext("maUi.rows.map((r) => r.key)", ctx)).toEqual(["e:12", "g:12"]);
  });

  it("DRILL-U-010: the notice and subtitle read the server's modes -- shadow says nothing was blocked, active says Blocked was real", () => {
    const sh = view(actions([act()]));
    expect(text(sh)).toContain("Shadow mode. Guards ( MH_GUARD_MODE ) and bench ( MH_BENCH_MODE ) only log. Going live is a config change in wrangler.toml reviewed in a PR, not a button.");
    expect(html("mhActionsSub", { guards: "shadow", bench: "shadow" })).toContain("Nothing here was blocked or paused.");
    const live = view(actions([act()], { modes: { guards: "active", bench: "shadow" } }));
    expect(live).toContain('data-mode="active"');
    expect(text(live)).toContain("Guards are active: a decision marked Blocked refused the send.");
    expect(live).not.toContain("Shadow mode.");
    expect(html("mhActionsSub", { guards: "active", bench: "shadow" })).not.toContain("Nothing here was blocked");
  });

  it("DRILL-U-011: the four tiles are the server's window totals, labelled with the server's window", () => {
    expect(all(view(actions([act()])), /data-count="\w+"><b>([^<]+)<\/b><span>([^<]+)</g)).toEqual(["4", "2", "1", "312"]);
    expect(text(view(actions([act()])))).toContain("4 Would bench · 7 days 2 Wrong mailbox · 7 days 1 Persona name · 7 days 312 Guard checks passed · 7 days");
    const day = view(actions([], { filters: { type: "all", days: 1 }, counts: { bench: 0, right_mailbox: 0, persona_name: 0, passed: 9 } }));
    expect(text(day)).toContain("0 Would bench · 24 h");
  });

  it("DRILL-U-012: no rows explains itself; a filtered no-match offers Clear filters; a failed read offers Retry", () => {
    const none = view(actions([]));
    expect(text(none)).toContain("Nothing to show yet No would-have-acted decisions in the last 7 days.");
    expect(none).not.toMatch(/<table|ma-clear/);
    const nomatch = view(actions([], { filters: { days: 30 } }), ST({ type: "persona_name", days: "30" }));
    expect(text(nomatch)).toContain("No decisions match these filters Nothing of this type or lane in the last 30 days.");
    expect(nomatch).toContain('class="btn-link ma-clear"');
    expect(view(actions([]), ST({ lane: "bry" }))).toContain("ma-clear");
    const err = view({ ok: false, error: "mailboxes_unavailable" });
    expect(text(err)).toContain("Couldn’t load the decisions");
    expect(err).toContain('class="btn-ghost ma-retry"');
    expect(err).toMatch(/id="ma-type"/); // filters stay usable
    expect(err).not.toMatch(/ma-tiles|<table/);
  });

  it("DRILL-U-014: type and days round-trip through the URL on the tab only; junk falls back to the defaults", () => {
    const qs = html("mhQueryString", ST({ type: "right_mailbox", days: "30", lane: "bry" }));
    expect(qs).toBe("lane=bry&tab=actions&type=right_mailbox&days=30");
    expect(vm.runInContext(`mhParseQuery("?${qs}")`, ctx)).toMatchObject({ tab: "actions", type: "right_mailbox", days: "30", lane: "bry" });
    expect(html("mhQueryString", ST({ tab: "", type: "bench", days: "1" }))).toBe("");
    expect(vm.runInContext(`mhParseQuery("?tab=actions&type=drop&days=365")`, ctx)).toMatchObject({ type: "all", days: "7" });
    expect(html("maPath", ST({ type: "bench", days: "1", lane: "westi" }), "abc+/=")).toBe(
      "/api/mailboxes/actions?type=bench&days=1&lane=westi&limit=50&before=abc%2B%2F%3D");
  });

  it("escaping: hostile text in every actions field is text", () => {
    const v = view(actions([act({ key: X, time_text: X, type: X, decision_label: X, lane: X, deal_id: X, eaccount: X, domain: X,
      reason: X, what_happened: X })], { counts: { bench: X }, filters: { days: X } }), ST({ lane: X }));
    expect(v).not.toMatch(/<img/i);
    expect(v).toContain(XE);
  });
});

const ok = (body: Row): Resp => ({ status: 200, body });
const answer = (c: Call): Resp => c.url.startsWith("/api/mailboxes/domains/") ? ok(drill())
  : c.url.startsWith("/api/mailboxes/actions") ? ok(actions([BENCH, act()])) : ok(SUMMARY);

/** A routed screen with history/scroll spies installed after boot. */
async function screen(url: string, respond: (c: Call) => Resp | Promise<Resp> = answer) {
  const s = await bootSpa(url, SCRIPTS, respond);
  s.run(`var spy = { push: [], repl: [], scroll: [], backs: 0 };
    window.history.pushState = ((f) => function (a, b, u) { spy.push.push(String(u)); return f(a, b, u); })(window.history.pushState);
    window.history.replaceState = ((f) => function (a, b, u) { spy.repl.push(String(u)); return f(a, b, u); })(window.history.replaceState);
    window.scrollTo = function (x, y) { spy.scroll.push(y); };`);
  const md = () => s.dom.one("#md-root")?.innerHTML ?? "";
  const mh = () => s.dom.one("#mh-root")?.innerHTML ?? "";
  const here = () => s.location.pathname + s.location.search;
  const spy = () => s.run("JSON.parse(JSON.stringify(spy))") as { push: string[]; repl: string[]; scroll: number[]; backs: number };
  const path = (u: string) => { const x = new URL(u, "https://outbound-deck.test"); return x.pathname + x.search; };
  const urls = (prefix: string) => s.gets(prefix).map((c) => c.url);
  const click = async (sel: string) => { const el = s.dom.one(sel)!; el.focus(); el.fire("click"); await s.clock.flush(); };
  const pick = async (id: string, value: string) => { const el = s.dom.one(id)!; el.focus(); el.value = value; el.fire("change"); await s.clock.flush(); };
  const go = async (u: string) => { s.run(`navigate(${JSON.stringify(u)})`); await s.clock.flush(); };
  /** Back / Forward: the browser moved the URL, popstate runs route(). */
  const pop = async (u: string) => { const x = new URL(u, "https://outbound-deck.test"); s.location.pathname = x.pathname; s.location.search = x.search;
    s.run("route()"); await s.clock.flush(); };
  const keys = () => all(mh(), /<tr class="ma-row" data-key="([^"]+)"/g);
  const app = () => s.dom.one("#app")!.innerHTML;
  return { ...s, md, mh, here, spy, path, urls, click, pick, go, pop, keys, app };
}

describe("the /mailboxes/:domain screen", () => {
  it("DRILL-U-013 / DRILL-E2E-006: a shared link in any case or with a trailing slash opens the drill-down, canonical URL, one GET", async () => {
    const s = await screen("/mailboxes/WestpeakOrder.example/");
    expect(s.urls("/api/mailboxes")).toEqual([`/api/mailboxes/domains/${D}`]);
    expect(s.here()).toBe(`/mailboxes/${D}`);
    expect(s.md()).toMatch(/<h1 class="page-title">westpeakorder\.example<\/h1>/);
    expect(s.md()).toContain("md-mbx");
    expect(s.app()).toMatch(/<a class="rail-item is-active" href="\/mailboxes"/);
    await s.pop("/mailboxes/a.com/b");
    expect(text(s.app())).toContain("No such page");
    await s.pop("/mailboxes/bad_domain!");
    expect(text(s.md())).toContain("No domain called “bad_domain!”");
    expect(s.urls("/api/mailboxes/domains/")).toHaveLength(1); // nothing asked for an impossible name
  });

  it("DRILL-E2E-023: a member following a drill-down or actions link gets the refusal and no request", async () => {
    const s = await screen(`/mailboxes/${D}`);
    s.run('state.me.role = "member"');
    for (const u of ["/mailboxes/other.com", "/mailboxes?tab=actions&type=bench", "/mailboxes/"]) {
      await s.pop(u);
      expect(text(s.app()), u).toContain("You don’t have access to Mailboxes");
      expect(s.app(), u).not.toMatch(/md-root|mh-root/);
    }
    expect(s.urls("/api/mailboxes")).toEqual([`/api/mailboxes/domains/${D}`]);
  });

  it("DRILL-E2E-007 / DRILL-E2E-008: 404 is a friendly not-found with a way back; 503 / network is Retry that brings it back; 403 is Forbidden", async () => {
    let mode = "404";
    const s = await screen("/mailboxes/nope.example", (c) => mode === "404" ? { status: 404, body: { ok: false, error: "not_found" } }
      : mode === "503" ? { status: 503, body: { ok: false, error: "mailboxes_unavailable" } }
        : mode === "net" ? Promise.reject(new Error("offline")) : mode === "403" ? { status: 403, body: { ok: false, error: "admin_required" } }
          : answer(c));
    expect(text(s.md())).toContain("No domain called “nope.example”");
    expect(s.md()).toContain('<a href="/mailboxes">Back to Mailboxes</a>');
    mode = "503";
    await s.pop(`/mailboxes/${D}`);
    expect(text(s.md())).toContain("This domain’s health is unavailable right now");
    mode = "ok";
    await s.click(".md-retry");
    expect(s.md()).toContain("md-mbx");
    expect(s.urls("/api/mailboxes/domains/")).toHaveLength(3);
    mode = "net";
    await s.pop("/mailboxes/other.com");
    expect(s.md()).toContain("md-retry");
    mode = "403";
    await s.click(".md-retry");
    expect(text(s.app())).toContain("You don’t have access to Mailboxes");
  });

  it("GAP-D8 / DRILL-E2E-003 / DRILL-E2E-005: the breadcrumb is Back to the list with its filters, and the list comes back at its scroll", async () => {
    const s = await screen("/mailboxes?sort=name&level=red");
    s.run("window.scrollY = 640; window.history.back = function () { spy.backs++; }");
    await s.go(`/mailboxes/${D}`);
    expect(s.spy().scroll).toEqual([0]); // the drill-down opens at the top
    expect(s.md()).toContain('href="/mailboxes?sort=name&amp;level=red"');
    const pushes = s.spy().push.length;
    await s.click(".md-back");
    expect(s.spy().backs).toBe(1);
    expect(s.spy().push).toHaveLength(pushes); // Back, not a second entry
    await s.pop("/mailboxes?sort=name&level=red"); // what history.back() does
    expect(s.urls("/api/mailboxes?").at(-1)).toBe("/api/mailboxes?sort=name&level=red");
    expect(s.mh()).toMatch(/<option value="red" selected>/);
    expect(s.spy().scroll).toEqual([0, 640]);
    await s.pop("/mailboxes?sort=name"); // a later visit does not jump
    expect(s.spy().scroll).toEqual([0, 640]);
  });

  it("GAP-D8: opened from a shared link (no list behind it) the breadcrumb opens a fresh /mailboxes", async () => {
    const s = await screen(`/mailboxes/${D}`);
    s.run("window.history.back = function () { spy.backs++; }");
    expect(s.md()).toContain('class="md-back" href="/mailboxes"');
    await s.click(".md-back");
    expect(s.spy().backs).toBe(0);
    expect(s.here()).toBe("/mailboxes");
    expect(s.mh()).toContain("mh-card");
  });

  it("DRILL-E2E-004: Back/Forward between two domains always shows the domain in the URL; a late answer never paints", async () => {
    const pending: ((r: Resp) => void)[] = [];
    const s = await screen("/mailboxes?level=red", (c) => c.url === `/api/mailboxes/domains/${D}`
      ? new Promise<Resp>((r) => pending.push(r)) : c.url.startsWith("/api/mailboxes/domains/")
        ? ok(drill({}, { domain: "other.com", workspace: "inlume" })) : answer(c));
    await s.go(`/mailboxes/${D}`);
    await s.go("/mailboxes/other.com");
    pending.forEach((r) => r(ok(drill())));
    await s.clock.flush();
    expect(s.md()).toMatch(/<h1 class="page-title">other\.com<\/h1>/);
    expect(s.md()).toContain('href="/mailboxes?level=red"'); // still the list it came from
    await s.pop(`/mailboxes/${D}`);
    expect(s.here()).toBe(`/mailboxes/${D}`);
    expect(s.urls("/api/mailboxes/domains/")).toEqual([`/api/mailboxes/domains/${D}`, "/api/mailboxes/domains/other.com",
      `/api/mailboxes/domains/${D}`]);
    pending.at(-1)!(ok(drill()));
    await s.clock.flush();
    expect(s.md()).toMatch(/<h1 class="page-title">westpeakorder\.example<\/h1>/);
  });
});

describe("the ?tab=actions screen", () => {
  it("DRILL-E2E-012: a deep link opens the tab with its filters, one /actions GET carrying them, mockup E's parts in order", async () => {
    const blocked = act({ key: "g:9", decision: "blocked", decision_label: "Blocked", sent: false, what_happened: "Blocked (not sent)" });
    const s = await screen("/mailboxes?tab=actions&lane=westi&type=bench&days=30", (c) => c.url.startsWith("/api/mailboxes/actions")
      ? ok(actions([BENCH, blocked])) : answer(c));
    expect(s.urls("/api/mailboxes/actions")).toEqual(["/api/mailboxes/actions?type=bench&days=30&lane=westi&limit=50"]);
    expect(s.urls("/api/mailboxes?")).toEqual(["/api/mailboxes?limit=1"]);
    expect(s.dom.query(".mh-view").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.view)).toEqual(["actions"]);
    const order = ["mh-fleet-compact", "ma-shadow", "ma-tiles", "ma-tools", "ma-table"].map((c) => s.mh().indexOf(c));
    expect(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(s.keys()).toEqual(["e:12", "g:9"]);
    expect(text(s.mh())).toContain("WRONG MAILBOX Blocked");
    expect(s.mh()).toMatch(/<select id="ma-type"[\s\S]*?<option value="bench" selected>/);
    expect(s.mh()).toMatch(/<select id="ma-days"[\s\S]*?<option value="30" selected>/);
    expect(s.mh()).toMatch(/<select id="ma-lane"[\s\S]*?<option value="westi" selected>/);
    expect(text(s.mh())).toContain("Would have acted · 7");
  });

  it("D1 / DRILL-E2E-013: the lane filter goes to the SERVER (counts and rows follow), filters replace the history entry (GAP-D12)", async () => {
    const s = await screen("/mailboxes?tab=actions", (c) => {
      if (!c.url.startsWith("/api/mailboxes/actions")) return answer(c);
      const lane = new URL(c.url, "https://x").searchParams.get("lane");
      return ok(lane === "saleout" ? actions([act({ key: "g:77", lane: "saleout" })], { counts: { bench: 0, right_mailbox: 1, persona_name: 0, passed: 40 } })
        : actions([BENCH, act()]));
    });
    const pushes = s.spy().push.length;
    await s.pick("#ma-lane", "saleout");
    expect(s.urls("/api/mailboxes/actions").at(-1)).toBe("/api/mailboxes/actions?type=all&days=7&lane=saleout&limit=50");
    expect(s.here()).toBe("/mailboxes?lane=saleout&tab=actions");
    expect(s.spy().push).toHaveLength(pushes);
    expect(s.spy().repl.map(s.path).at(-1)).toBe("/mailboxes?lane=saleout&tab=actions");
    expect(s.keys()).toEqual(["g:77"]);
    expect(all(s.mh(), /data-count="\w+"><b>([^<]+)</g)).toEqual(["0", "1", "0", "40"]);
    expect(s.active().id).toBe("ma-lane"); // focus stays on the control
    await s.pick("#ma-type", "persona_name");
    await s.pick("#ma-days", "1");
    expect(s.urls("/api/mailboxes/actions").at(-1)).toBe("/api/mailboxes/actions?type=persona_name&days=1&lane=saleout&limit=50");
    expect(s.here()).toBe("/mailboxes?lane=saleout&tab=actions&type=persona_name&days=1");
    expect(s.spy().push).toHaveLength(pushes);
  });

  it("D3 / V2 / DRILL-E2E-016: Load more passes the cursor back verbatim, appends by key (same ids, other source kept; repeats dropped)", async () => {
    const g = (i: number) => act({ id: i, key: `g:${i}` });
    const e = (i: number) => ({ ...BENCH, id: i, key: `e:${i}` });
    let fail = false;
    const s = await screen("/mailboxes?tab=actions", (c) => {
      if (!c.url.startsWith("/api/mailboxes/actions")) return answer(c);
      const before = new URL(c.url, "https://x").searchParams.get("before");
      if (!before) return ok(actions(Array.from({ length: 50 }, (_v, i) => g(i + 1)), { next_before: "MjAyNi0xMS0wMXxnfDE=+/" }));
      if (fail) return { status: 503, body: { ok: false, error: "mailboxes_unavailable" } };
      return ok(actions([g(50), ...Array.from({ length: 20 }, (_v, i) => e(i + 1))], { next_before: null }));
    });
    expect(s.keys()).toHaveLength(50);
    expect(text(s.mh())).toContain("Showing 50 decisions · Load 50 more");
    fail = true;
    await s.click(".ma-more");
    expect(text(s.mh())).toContain("Couldn’t load more decisions. Try again.");
    expect(s.keys()).toHaveLength(50);
    expect(s.active().dataset.focusKey).toBe("ma-more");
    fail = false;
    await s.click(".ma-more");
    expect(s.urls("/api/mailboxes/actions").at(-1)).toBe("/api/mailboxes/actions?type=all&days=7&limit=50&before=MjAyNi0xMS0wMXxnfDE%3D%2B%2F");
    const keys = s.keys();
    expect(keys).toHaveLength(70);
    expect(new Set(keys).size).toBe(70);
    expect(keys.slice(49, 52)).toEqual(["g:50", "e:1", "e:2"]);
    expect(s.mh()).not.toContain("ma-more");
    expect(text(s.mh())).toContain("Showing all 70 decisions");
    expect(s.active().dataset.focusKey).toBe("ma-row:e:1");
    expect(s.here()).toBe("/mailboxes?tab=actions"); // the cursor is not URL state
  });

  it("DRILL-E2E-015 / DRILL-E2E-017: empty explains itself; a 503 is Retry that brings rows back; a filtered no-match has Clear filters", async () => {
    let mode = "503";
    const s = await screen("/mailboxes?tab=actions&type=bench", (c) => !c.url.startsWith("/api/mailboxes/actions") ? answer(c)
      : mode === "503" ? { status: 503, body: { ok: false, error: "mailboxes_unavailable" } } : mode === "empty" ? ok(actions([])) : ok(actions([BENCH])));
    expect(text(s.mh())).toContain("Couldn’t load the decisions");
    expect(s.mh()).toContain("mh-fleet-compact"); // the strip and toggle stay
    mode = "ok";
    await s.click(".ma-retry");
    expect(s.keys()).toEqual(["e:12"]);
    expect(s.urls("/api/mailboxes?")).toEqual(["/api/mailboxes?limit=1"]); // Retry re-reads the decisions, not the fleet
    mode = "empty";
    await s.click(".mh-refresh");
    expect(text(s.mh())).toContain("No decisions match these filters");
    await s.click(".ma-clear");
    expect(s.here()).toBe("/mailboxes?tab=actions");
    expect(s.urls("/api/mailboxes/actions").at(-1)).toBe("/api/mailboxes/actions?type=all&days=7&limit=50");
    expect(text(s.mh())).toContain("Nothing to show yet");
    expect(s.active().id).toBe("ma-type");
  });

  it("DRILL-E2E-019: deep link + Back -- the toggle pushes, Back brings the tab and its filters again", async () => {
    const s = await screen("/mailboxes?tab=actions&type=bench&lane=bry");
    const b = s.dom.query(".mh-view").find((x) => x.dataset.view === "cards")!;
    b.focus(); b.fire("click"); await s.clock.flush();
    expect(s.here()).toBe("/mailboxes?lane=bry");
    expect(s.spy().push.map(s.path).at(-1)).toBe("/mailboxes?lane=bry");
    await s.pop("/mailboxes?tab=actions&type=bench&lane=bry");
    expect(s.urls("/api/mailboxes/actions")).toEqual(["/api/mailboxes/actions?type=bench&days=7&lane=bry&limit=50",
      "/api/mailboxes/actions?type=bench&days=7&lane=bry&limit=50"]);
    expect(s.mh()).toMatch(/<option value="bench" selected>/);
    await s.pop("/mailboxes?tab=actions&type=junk&days=99");
    expect(s.here()).toBe("/mailboxes?tab=actions"); // DRILL-E2E-018
  });
});
