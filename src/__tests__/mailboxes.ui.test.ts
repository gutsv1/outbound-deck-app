// UI-U-* / MH-UI-U-* for TASK-004-015 -- SDR Ops -> Mailboxes, the game view
// (public/mailboxes.js; mockups A, C, G).
//
// The server (src/mailboxes.ts + mbx*.ts) decides every level, badge, stale
// flag, banner, label and "N min ago"; these cases pin that the screen only
// REPEATS them: cards in the server's order, badges from `badges` only, no
// threshold in the source (D2), Refresh on the first scan and no timer (U1),
// every server string escaped. Two harnesses, the bookings.ui pattern: load()
// runs app.js + mailboxes.js in a bare vm for the DOM-free helpers, and
// bootSpa() (helpers/spa.ts) drives the routed screen with a fake DOM + clock.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";
import { SCRIPTS } from "./helpers/scripts";

const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");

/** Bare vm (no DOM); counts DOM lookups so UI-U-006 can prove none at load. */
function load(files = ["app.js", "mailboxes.js"]) {
  let dom = 0;
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => { dom += 1; return null; }, querySelectorAll: () => { dom += 1; return []; }, addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/mailboxes", search: "" } },
  });
  const counts: Record<string, number> = {};
  for (const f of files) {
    const before = dom;
    vm.runInContext(src(f), ctx, { filename: f });
    counts[f] = dom - before;
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { id: 1, email: "pedro@westpeak.example", role: "admin", name: "Pedro", client_id: null }`);
  return { run, counts };
}
const VM = load();
/** A helper call with JSON args, as a string. */
const html = (fn: string, ...args: unknown[]) => String(VM.run(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`));
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]);

// -- Fixtures: shapes as GET /api/mailboxes serves them (handoff TASK-004-014) --
type Row = Record<string, unknown>;
const ws = (workspace: string, lane: string, o: Row = {}): Row => ({ workspace, lane, state: "ok", calls_today: 900,
  last_ok_at: "2026-11-01T14:45:12Z", stale: false, stale_mailboxes: 0, banner: null, ...o });
const BRYT = ws("bryt", "bry", { state: "unconfigured", calls_today: 0, last_ok_at: null, stale: true, banner: { level: "warn",
  text: "bry lane (bryt workspace): no Instantly key, so its mailboxes are not monitored", fix: "Set INSTANTLY_READ_KEY_BRYT (wrangler secret put); see DEPLOY.md." } });
const WORKSPACES = [ws("westpeak", "westi"), ws("salescanyon", "saleout"), ws("pelicaniq", "plqi"), ws("inlume", "inlu"), BRYT];
const sweep = (o: Row = {}): Row => ({ status: "complete", last_status: "complete", ever_completed: true, started_at: "2026-11-01T14:41:00Z",
  completed_at: "2026-11-01T14:45:12Z", ago_text: "6 min ago", time_text: "14:45 UTC", progress: null, workspaces: WORKSPACES,
  workspaces_keyed: 5, workspaces_ok: 5, calls_today: 4812, ...o });
const fleet = (o: Row = {}): Row => ({ hp: 78, mailboxes: 6213, domains: 2094, green: 4810, yellow: 902, red: 141, unrated: 360, stale: 0, last_sweep: sweep(), ...o });
const card = (o: Row = {}): Row => ({ domain: "growthsalescanyonai.example", workspace: "salescanyon", lane: "saleout", score: 31, level: "red",
  mailboxes: 3, rated: 3, badges: ["critical", "shadow_bench"], bench_counts: { would_bench: 1, paused: 0 },
  dns: { spf: "pass", dkim: "pass", dmarc: "pass" }, stale: false, trend_7d: [62, 55, 31], ...o });
const ev = (o: Row = {}): Row => ({ id: 9912, at: "2026-11-01T14:47:00Z", kind: "spam_report", label: "Spam report", severity: "damage",
  hp_delta: -18, workspace: "salescanyon", lane: "saleout", domain: "growthsalescanyonai.example", email: "bettina@growthsalescanyonai.example",
  text: "Lead reports spam folder", shadow: false, ago_text: "4 min ago", ...o });
const CARDS = [card(), card({ domain: "westpeakorder.example", workspace: "westpeak", lane: "westi", score: 39, mailboxes: 4 }),
  card({ domain: "getsalescanyonhq.example", workspace: "salescanyon", score: 44, level: "yellow", badges: ["dmarc_missing"] }),
  card({ domain: "canyonai-mail.example", score: null, level: "unrated", badges: ["unrated"], rated: 0 })];
const summary = (o: Row = {}): Row => ({ ok: true, fleet: fleet(), modes: { guards: "shadow", bench: "shadow" }, filters: {},
  domains: CARDS, total_domains: 2094, feed: [ev()], feed_next_before: null, actions_open: 7, ...o });
/** Mockup C: westpeak read, salescanyon reading, three not started, bryt unkeyed. */
const FIRST = summary({ domains: [], total_domains: 0, feed: [], fleet: fleet({ hp: null, green: 0, yellow: 0, red: 0, unrated: 0,
  last_sweep: sweep({ status: "running", last_status: null, ever_completed: false, completed_at: null, ago_text: null, time_text: null, calls_today: 41,
    progress: { done: 2, total: 5, workspaces: [{ workspace: "westpeak", phase: "done", read: 1402, bar_pct: 100 },
      { workspace: "salescanyon", phase: "accounts", read: 800, bar_pct: 25 },
      { workspace: "pelicaniq", phase: "queued", read: 0, bar_pct: 0 },
      { workspace: "inlume", phase: "queued", read: 0, bar_pct: 0 }, { workspace: "bryt", phase: "stopped", read: 0, bar_pct: 100 }] } }) }) });

describe("render helpers", () => {
  it("UI-U-001 (MH-UI-U-001): mhHpBar is an accessible meter coloured by the server's level; unrated is hatched with no number", () => {
    for (const [n, lvl] of [[31, "red"], [58, "yellow"], [95, "green"]] as const) {
      const bar = html("mhHpBar", n, lvl);
      expect(bar).toContain('role="meter"');
      expect(bar).toContain(`aria-valuenow="${n}"`);
      expect(bar).toContain('aria-valuemin="0" aria-valuemax="100"');
      expect(bar).toContain(`style="width:${n}%"`);
      expect(bar).toContain(`mh-lvl-${lvl}`);
    }
    // The class follows `level`, not the number: a 95 the server calls red paints red.
    expect(html("mhHpBar", 95, "red")).toContain("mh-lvl-red");
    expect(html("mhHpBar", 31, "purple")).toContain("mh-lvl-none");
    const unrated = html("mhHpBar", null, "unrated");
    expect(unrated).toContain("mh-hp-unrated");
    expect(unrated).toContain('aria-valuetext="Unrated"');
    expect(unrated).not.toContain("aria-valuenow");
    expect(text(unrated)).not.toMatch(/\d/);
  });

  it("UI-U-002 (MH-UI-U-002): mhDomainCard shows the server's badges only, links the drill-down, marks stale and escapes", () => {
    const labels = (c: Row) => all(html("mhDomainCard", card(c)), /class="mh-badge [^"]*">([^<]*)</g);
    expect(labels({})).toEqual(["CRITICAL", "SHADOW BENCH"]);
    expect(labels({ badges: [] })).toEqual([]); // a 31 / red card with no badges gets none invented
    expect(labels({ badges: ["unrated"], score: null, level: "unrated" })).toEqual(["UNRATED"]);
    expect(labels({ badges: ["dmarc_missing", "benched"], bench_counts: { would_bench: 0, paused: 1 } })).toEqual(["DMARC MISSING", "BENCHED 1"]);
    expect(labels({ badges: [], stale: true })).toEqual(["STALE"]);
    const c = html("mhDomainCard", card());
    expect(c).toContain('href="/mailboxes/growthsalescanyonai.example"');
    expect(c).toContain('data-domain="growthsalescanyonai.example"');
    expect(text(c)).toBe("growthsalescanyonai.example salescanyon · saleout · 3 mailboxes HP 31 / 100 CRITICAL SHADOW BENCH");
    expect(html("mhDomainCard", card({ stale: true }))).toMatch(/class="mh-card mh-lvl-red is-stale"/);
    expect(text(html("mhDomainCard", card({ score: null, level: "unrated", badges: ["unrated"] })))).toContain("HP —");
    const evil = html("mhDomainCard", card({ domain: "<script>alert(1)</script>", workspace: "<script>x</script>", lane: '"><b>', badges: ["<img src=x>"] }));
    expect(evil).not.toMatch(/<script|<img|"><b>/i);
    expect(evil).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("UI-U-003: mhFleetBar shows HP, the four counts, the server's sweep text and the mode chips", () => {
    const bar = html("mhFleetBar", fleet(), { guards: "shadow", bench: "shadow" });
    const t = text(bar);
    expect(t).toContain("FLEET HP · 6,213 MAILBOXES · 2,094 DOMAINS");
    expect(t).toContain("78 / 100");
    expect(t).toContain("4,810 GREEN 902 YELLOW 141 RED 360 UNRATED");
    expect(t).toContain("Last sweep 6 min ago (14:45 UTC) · complete");
    expect(t).toContain("Instantly calls today 4,812");
    expect(all(bar, /class="mh-chip">([^<]*)</g)).toEqual(["GUARDS SHADOW", "BENCH SHADOW"]);
    expect(bar).toMatch(/role="meter" aria-label="Fleet HP"[^>]*aria-valuenow="78"/);
    // Status and chips are read, not hard-coded.
    const partial = text(html("mhFleetBar", fleet({ last_sweep: sweep({ status: "partial", ago_text: "21 min ago", time_text: "14:30 UTC" }) }), { guards: "active", bench: "shadow" }));
    expect(partial).toContain("Last sweep 21 min ago (14:30 UTC) · partial");
    expect(partial).toContain("GUARDS ACTIVE");
    const running = text(html("mhFleetBar", fleet({ last_sweep: sweep({ status: "running", last_status: "complete" }) }), {}));
    expect(running).toContain("Last sweep 6 min ago (14:45 UTC) · complete · next sweep running");
    // Mockup B/G one-line strip (for the table view).
    const strip = text(html("mhFleetBar", fleet(), { guards: "shadow" }, true));
    expect(strip).toBe("Fleet HP 78 / 100 4,810 902 141 360 unrated Last sweep 6 min ago (14:45 UTC) · complete GUARDS SHADOW");
  });

  it("UI-U-DBL-001: fleet tile DBL LISTED (title = mailboxes + last check), strip count when > 0, SPAMHAUS DBL badge with the code", () => {
    const bar = html("mhFleetBar", fleet({ dbl_listed: 593, dbl_mailboxes: 1712, dbl_checked_text: "04:31 UTC" }), { guards: "shadow" });
    expect(bar).toMatch(/class="mh-tile mh-tile-dbl" data-tile="dbl" title="1,712 mailboxes · checked 04:31 UTC"><i class="mh-dot mh-lvl-red"><\/i><b>593<\/b><span>DBL LISTED<\/span>/);
    expect(text(html("mhFleetBar", fleet({ dbl_listed: 593 }), {}, true))).toContain("DBL listed 593");
    expect(text(html("mhFleetBar", fleet({ dbl_listed: 0 }), {}))).toContain("0 DBL LISTED");
    const c = html("mhDomainCard", card({ badges: ["critical", "dbl_listed"], dbl: { state: "listed", codes: ["127.0.1.2"], code_text: "spam (127.0.1.2)" } }));
    expect(c).toContain('<span class="mh-badge mh-b-dbl">SPAMHAUS DBL 127.0.1.2</span>');
    expect(html("mhDblBadge", { state: "listed", codes: ["127.0.1.2"], code_text: "spam (127.0.1.2)" }))
      .toBe('<span class="mh-badge mh-b-dbl" title="Spamhaus DBL: spam (127.0.1.2)">DBL</span>');
    expect(html("mhDblBadge", { state: "clean", codes: [] })).toBe("");
  });

  it("UI-U-004 (MH-UI-U-004): mhFeed signs the server's hp_delta, colours by severity, escapes, and says when empty", () => {
    const feed = html("mhFeed", [ev(), ev({ id: 2, kind: "healed", severity: "heal", hp_delta: 31, text: "Back to green (84)", email: null, domain: "plqoutreach.example", ago_text: "4 h ago" }),
      ev({ id: 3, kind: "guard_would_block", severity: "info", hp_delta: null, text: "Guard would block: wrong mailbox" }),
      ev({ id: 4, severity: "bogus", hp_delta: -9, text: "<img src=x onerror=alert(1)>", email: "<b>x</b>" })]);
    const items = all(feed, /<li ([^>]*)>/g);
    expect(items.map((a) => /mh-sev-(\w+)/.exec(a)![1])).toEqual(["damage", "heal", "info", "info"]);
    expect(all(feed, /class="mh-delta[^"]*"[^>]*>([^<]*)</g)).toEqual(["−18", "+31", "◆", "−9"]);
    expect(text(feed)).toContain("Lead reports spam folder bettina@growthsalescanyonai.example · 4 min ago");
    expect(text(feed)).toContain("Back to green (84) plqoutreach.example · 4 h ago");
    expect(feed).not.toMatch(/<img|<b>x/);
    expect(feed).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const empty = text(html("mhFeed", []));
    expect(empty).toBe("DAMAGE FEED LAST 24 H No events in the last 24 h");
  });

  it("UI-U-009: one banner per workspace the server gave a banner, error above warn (G1), error vs warn, text and fix escaped", () => {
    const G = [ws("westpeak", "westi"),
      ws("inlume", "inlu", { state: "scope_missing", banner: { level: "error", text: "inlume: key lacks accounts:read",
        fix: "data not refreshed since 31 Oct 22:10 UTC (412 mailboxes shown as stale). An Instantly admin must add the scope or mint a read key; see DEPLOY.md." } }),
      ws("pelicaniq", "plqi", { state: "budget_exhausted", banner: { level: "warn", text: "pelicaniq: daily Instantly call budget reached (3,000)", fix: "Resumes 00:00 UTC. Scores for pelicaniq are from 14:15 UTC." } })];
    const out = html("mhBanners", G);
    expect(all(out, /class="notice ([^"]*)"/g)).toEqual(["notice-bad mh-banner mh-banner-error", "notice-warn mh-banner mh-banner-warn"]);
    expect(all(out, /data-workspace="([^"]*)"/g)).toEqual(["inlume", "pelicaniq"]);
    expect(text(out)).toBe("inlume: key lacks accounts:read — data not refreshed since 31 Oct 22:10 UTC (412 mailboxes shown as stale). An Instantly admin must add the scope or mint a read key; see DEPLOY.md. " +
      "pelicaniq: daily Instantly call budget reached (3,000) — Resumes 00:00 UTC. Scores for pelicaniq are from 14:15 UTC.");
    expect(html("mhBanners", [ws("westpeak", "westi"), ws("inlume", "inlu")])).toBe("");
    const evil = html("mhBanners", [ws("x", "y", { banner: { level: "error", text: "<script>a()</script>", fix: "<img src=x>" } })]);
    expect(evil).not.toMatch(/<script|<img/);
  });

  it("UI-U-010: the first scan shows progress per keyed workspace and six skeletons, no scores", () => {
    const out = html("mhFirstScan", FIRST);
    const t = text(out);
    expect(t).toContain("FIRST SCAN IN PROGRESS");
    expect(t).toContain("Scanning 4 workspaces… 1 of 4 done"); // S2: bryt has no key, so 4; read in parallel (C2)
    expect(t).toContain("Nothing is sent or changed in Instantly.");
    expect(t).toContain("Started 14:41 UTC");
    expect(t).toContain("Instantly calls so far 41");
    const rows = all(out, /<li class="mh-prog[^"]*">([\s\S]*?)<\/li>/g).map(text);
    expect(rows).toEqual(["westpeak done · 1,402 mailboxes read", "salescanyon running · 800 read",
      "pelicaniq queued", "inlume queued"]);
    expect((out.match(/class="mh-card mh-skel"/g) || []).length).toBe(6);
    expect(out).not.toMatch(/\/ 100|aria-valuenow/);
    // QA fix batch 3: each bar is that workspace's server-sent bar_pct.
    const widths = (o: string) => all(o, /<span class="mh-prog-bar"><i style="width:(\d+)%"><\/i><\/span>/g).map(Number);
    expect(widths(out)).toEqual([100, 25, 0, 0]);
    const two = (a: unknown, b: unknown) => html("mhFirstScan", summary({ domains: [], fleet: fleet({ hp: null,
      last_sweep: sweep({ status: "running", last_status: null, ever_completed: false,
        progress: { done: 0, total: 2, workspaces: [{ workspace: "westpeak", phase: "analytics", read: 900, bar_pct: a },
          { workspace: "salescanyon", phase: "analytics", read: 900, bar_pct: b }] } }) }) }));
    expect(widths(two(63, 88))).toEqual([63, 88]); // same phase, same read, own bar
    expect(widths(two(140, -5))).toEqual([100, 0]);
    expect(widths(two("7%;background:red", null))).toEqual([0, 0]);
    expect(widths(two(62.6, undefined))).toEqual([63, 0]);
    // Never swept, no progress yet: waiting copy, no rows, still skeletons, no crash.
    const never = html("mhFirstScan", summary({ domains: [], fleet: fleet({ hp: null, last_sweep: sweep({ status: "never", last_status: null, ever_completed: false, ago_text: null, calls_today: 0 }) }) }));
    expect(text(never)).toContain("Waiting for the first scan");
    expect(text(never)).toContain("press Refresh to check");
    expect(never).not.toContain("mh-prog");
    expect((never.match(/mh-skel/g) || []).length).toBe(6);
  });

  it("UI-U-009b: the lane filter lists workspace lanes plus fleet.lanes (inlu / bry live in westpeak), each once", () => {
    const st = { view: "cards", sort: "worst", dir: "asc", level: "", workspace: "", lane: "", q: "", offset: 0, tab: "" };
    const ws = [{ workspace: "westpeak", lane: "westi" }, { workspace: "pelicaniq", lane: "plqi" }];
    const out = html("mhToolbar", st, ws, ["bry", "inlu", "plqi", "westi"]);
    const lane = out.slice(out.indexOf('id="mh-lane"'));
    expect(all(lane.slice(0, lane.indexOf("</select>")), /<option value="([^"]*)"/g)).toEqual(["", "westi", "plqi", "bry", "inlu"]);
    const wsel = out.slice(out.indexOf('id="mh-ws"'));
    expect(all(wsel.slice(0, wsel.indexOf("</select>")), /<option value="([^"]*)"/g)).toEqual(["", "westpeak", "pelicaniq"]);
    // an older server without fleet.lanes still renders the workspace lanes
    const old = html("mhToolbar", st, ws);
    expect(all(old.slice(old.indexOf('id="mh-lane"')).split("</select>")[0], /<option value="([^"]*)"/g)).toEqual(["", "westi", "plqi"]);
  });

  it("UI-U-011: the cards pager reads 'Showing N of T domains · Show 60 more', shortens the last page and ends", () => {
    expect(text(html("mhCardPager", 60, 2094))).toBe("Showing 60 of 2,094 domains · Show 60 more");
    expect(text(html("mhCardPager", 2080, 2094))).toBe("Showing 2,080 of 2,094 domains · Show 14 more");
    const end = html("mhCardPager", 2094, 2094);
    expect(text(end)).toBe("Showing 2,094 of 2,094 domains");
    expect(end).not.toContain("mh-more");
    expect(text(html("mhCardPager", 1, 1))).toBe("Showing 1 of 1 domain");
  });

  it("UI-U-012: an unavailable screen is the error panel with one Retry and nothing from the game view", () => {
    for (const body of [{ ok: false, error: "mailboxes_unavailable" }, null]) {
      const page = html("mhPageHtml", body, VM.run("MH_DEFAULTS"));
      expect(text(page)).toContain("Mailbox health is unavailable right now");
      expect(all(page, /<button[^>]*>([^<]*)</g)).toEqual(["Refresh", "Retry"]);
      expect(page).not.toMatch(/mh-fleet|mh-card|mh-feed|mh-banner/);
    }
  });
});

describe("URL state and source rules", () => {
  const parse = (q: string) => JSON.parse(String(VM.run(`JSON.stringify(mhParseQuery(${JSON.stringify(q)}))`)));
  const ser = (st: Row) => String(VM.run(`mhQueryString(Object.assign({}, MH_DEFAULTS, ${JSON.stringify(st)}))`));
  const DEF = { view: "cards", sort: "worst", dir: "asc", level: "", workspace: "", lane: "", q: "", offset: 0, tab: "", type: "all", days: "7" };

  it("UI-U-008: the URL state parses, drops junk to defaults and serialises without defaults", () => {
    expect(parse("")).toEqual(DEF);
    expect(ser({})).toBe("");
    expect(parse("?view=bogus&offset=-5&sort=1;drop&level=purple&workspace=%3Cx%3E&lane=a%20b&dir=up&tab=x")).toEqual(DEF);
    expect(parse("?sort=score")).toEqual(DEF); // a table key is junk for the cards view (GAP-UI-6)
    expect(parse("?view=table&sort=worst")).toEqual({ ...DEF, view: "table", sort: "score" });
    const full = { view: "table", sort: "bounce_rate", dir: "desc", level: "red", workspace: "salescanyon", lane: "saleout", q: "a b&c", offset: 200, tab: "actions",
      type: "all", days: "7" };
    const qs = ser(full);
    expect(qs).toBe("view=table&sort=bounce_rate&dir=desc&level=red&workspace=salescanyon&lane=saleout&q=a%20b%26c&offset=200&tab=actions");
    expect(parse("?" + qs)).toEqual(full);
    const cards = { ...DEF, sort: "name", level: "unrated", q: "westpeak" };
    expect(ser(cards)).toBe("sort=name&level=unrated&q=westpeak");
    expect(parse("?" + ser(cards))).toEqual(cards);
    expect(parse("?q=%20%20spaced%20%20").q).toBe("spaced");
    expect(parse("?q=" + "x".repeat(300)).q).toHaveLength(100);
    // The API path carries the cards filters, never view/offset/tab.
    expect(VM.run(`mhApiPath("/api/mailboxes", mhParseQuery("?level=red&offset=60&tab=actions&q=a%20b"))`)).toBe("/api/mailboxes?level=red&q=a%20b");
    expect(VM.run(`mhApiPath("/api/mailboxes/domains", MH_DEFAULTS, "offset=60&limit=60")`)).toBe("/api/mailboxes/domains?offset=60&limit=60");
  });

  it("UI-U-007 (MH-UI-U-007): no health threshold and no timer in mailboxes.js -- levels, badges and times are read from the payload", () => {
    const code = src("mailboxes.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    // The level cut-offs (70 / 69 / 40 / 39), the 20-send rating floor and the 45-min stale age, as comparisons.
    expect(code.match(/[<>]=?\s*\(?\s*(70|69|40|39|20|45)\b|\b(70|69|40|39|20|45)\s*[<>]=?/g)).toBeNull();
    // No time arithmetic: "N min ago" and stale are the server's.
    expect(code).not.toMatch(/Date\.now|new Date|getTime|\b45\b/);
    // The screen never polls (spec 20, U1).
    expect(code).not.toMatch(/setInterval|setTimeout|requestAnimationFrame/);
    // Level classes come from the `level` field; score is only a width.
    expect(code).not.toMatch(/score\s*[<>]/);
  });
});

/** The screen routed at `url`; every GET answers `respond`. */
async function screen(url: string, respond: (c: Call) => Resp | Promise<Resp>) {
  const s = await bootSpa(url, SCRIPTS.slice(1), respond);
  const root = () => s.dom.one("#mh-root")?.innerHTML ?? "";
  const domains = () => s.dom.query(".mh-card").filter((e) => e.dataset.domain).map((e) => e.dataset.domain);
  const click = (sel: string) => s.dom.one(sel)!.fire("click");
  const urls = (prefix: string) => s.gets(prefix).map((c) => c.url);
  return { ...s, root, domains, click, urls };
}
const ok = (body: Row): Resp => ({ status: 200, body });

describe("the /mailboxes screen", () => {
  it("UI-U-006 (MH-UI-U-006): admin rail opens SDR Ops with Mailboxes, members neither see it nor load it, and the script is wired", async () => {
    const { run } = load();
    const admin = String(run(`rail("mailboxes")`));
    const hrefs = all(admin, /href="([^"]+)"/g);
    expect(hrefs.slice(hrefs.indexOf("/deals") + 1, hrefs.indexOf("/ae-load") + 1)).toEqual(["/mailboxes", "/mailbox-performance", "/ae-load"]);
    expect(admin).toMatch(/is-active" href="\/mailboxes"\s+data-nav="mailboxes" aria-current="page"/);
    run(`state.me.role = "member"; state.me.client_id = 583`);
    expect(String(run(`rail("")`))).not.toContain("/mailboxes");

    const s = await screen("/nowhere", () => ok(summary()));
    s.run(`state.me.role = "member"; state.me.client_id = 583`);
    s.run(`navigate("/mailboxes")`);
    await s.clock.flush();
    expect(s.dom.one("main")!.innerHTML).toContain("You don’t have access to Mailboxes");
    expect(s.calls.filter((c) => c.url.startsWith("/api/mailboxes"))).toEqual([]);

    expect(load(SCRIPTS.filter((f) => f !== "mailboxes.js")).run("screensMissing()")).toBe(true);
    const full = load(SCRIPTS);
    expect(full.run("screensMissing()")).toBe(false);
    expect(full.counts["mailboxes.js"]).toBe(0); // declares only: no DOM read at load
    const index = fs.readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
    expect(all(index, /<script [^>]*src="\/([^"]+)"[^>]*><\/script>/g)).toEqual(SCRIPTS);
  });

  it("UI-RENDER-ORDER: cards keep the server's order (worst first, Unrated last) -- the browser never re-sorts", async () => {
    const s = await screen("/mailboxes", () => ok(summary()));
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes"]);
    expect(s.domains()).toEqual(["growthsalescanyonai.example", "westpeakorder.example", "getsalescanyonhq.example", "canyonai-mail.example"]);
    // sort=name: whatever order the server sends is the order drawn, even best-first-looking.
    const byName = [card({ domain: "a.com", score: 95, level: "green", badges: [] }), card({ domain: "b.com" })];
    const n = await screen("/mailboxes?sort=name", () => ok(summary({ domains: byName, total_domains: 2 })));
    expect(n.urls("/api/mailboxes")).toEqual(["/api/mailboxes?sort=name"]);
    expect(n.domains()).toEqual(["a.com", "b.com"]);
    const t = text(s.root());
    expect(t).toContain("78 / 100");
    expect(t).toContain("Showing 4 of 2,094 domains · Show 60 more");
    expect(t).toContain("Lead reports spam folder");
    // bryt's banner is shown, and the full fleet panel stays (mockup A).
    expect(all(s.root(), /data-workspace="([^"]+)"/g)).toEqual(["bryt"]);
    expect(s.root()).not.toContain("mh-fleet-compact");
  });

  it("U1 / UI-E2E-014 unit: the first scan shows Refresh, sets no timer, and Refresh picks up the finished sweep", async () => {
    let body: Row = FIRST;
    const s = await screen("/mailboxes", () => ok(body));
    expect(text(s.root())).toContain("Scanning 4 workspaces… 1 of 4 done");
    expect(s.dom.one(".mh-refresh")).not.toBeNull();
    // Mockup C + the bryt banner; no cards, no feed, no pager yet.
    expect(all(s.root(), /data-workspace="([^"]+)"/g)).toEqual(["bryt"]);
    expect(s.root()).not.toMatch(/mh-feed|mh-pager|aria-valuenow/);
    // An hour passes: nothing is re-fetched by itself.
    await s.clock.advance(60 * 60 * 1000);
    expect(s.clock.live()).toBe(0);
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes"]);
    body = summary();
    s.dom.one(".mh-refresh")!.focus();
    s.click(".mh-refresh");
    await s.clock.flush();
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes", "/api/mailboxes"]);
    expect(s.domains()).toHaveLength(4);
    expect(s.active().dataset.focusKey).toBe("mh-refresh"); // Refresh keeps focus through the repaint
    await s.clock.advance(60 * 60 * 1000);
    expect(s.urls("/api/mailboxes")).toHaveLength(2);
  });

  it("GAP-UI-4: Show 60 more asks /domains for the next page with the same filters, appends, focuses the first new card and ends", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => card({ domain: `d${String(from + i).padStart(3, "0")}.com`, badges: [] }));
    const s = await screen("/mailboxes?level=red&q=d0", (c) => c.url.startsWith("/api/mailboxes/domains")
      ? ok({ ok: true, domains: page(60, 15), total_domains: 75 }) : ok(summary({ domains: page(0, 60), total_domains: 75 })));
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes?level=red&q=d0"]);
    expect(text(s.dom.one("#mh-pager")!.innerHTML)).toBe("Showing 60 of 75 domains · Show 15 more");
    s.dom.one(".mh-more")!.focus();
    s.click(".mh-more");
    await s.clock.flush();
    expect(s.urls("/api/mailboxes/domains")).toEqual(["/api/mailboxes/domains?level=red&q=d0&offset=60&limit=60"]);
    expect(s.domains()).toEqual(page(0, 75).map((d) => d.domain));
    expect(s.active().dataset.domain).toBe("d060.com");
    expect(text(s.dom.one("#mh-pager")!.innerHTML)).toBe("Showing 75 of 75 domains");
    expect(s.dom.one(".mh-more")).toBeNull();
    expect(s.urls("/api/mailboxes?")).toHaveLength(1); // the summary was not re-read
  });

  it("UI-E2E-005 unit: a filter change re-routes into the URL, asks the server, and keeps focus on the control", async () => {
    const s = await screen("/mailboxes", () => ok(summary()));
    const level = s.dom.one("#mh-level")!;
    level.focus();
    level.value = "red";
    level.fire("change");
    await s.clock.flush();
    expect(s.location.pathname + s.location.search).toBe("/mailboxes?level=red");
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes", "/api/mailboxes?level=red"]);
    expect(s.active().id).toBe("mh-level");
    const q = s.dom.one("#mh-q")!;
    q.focus();
    q.value = "  growth  ";
    q.fire("change");
    await s.clock.flush();
    expect(s.location.search).toBe("?level=red&q=growth");
    expect(s.dom.one("#mh-q")!.getAttribute("value")).toBe("growth");
    // Workspace / lane choices are the server's (incl. unkeyed bryt).
    expect(all(s.root(), /<option value="([^"]*)"/g)).toEqual(expect.arrayContaining(["salescanyon", "bryt", "bry", "saleout"]));
  });

  it("UI-E2E-024 unit: filters that match nothing say so and offer a way back", async () => {
    const s = await screen("/mailboxes?level=green&q=zzz", () => ok(summary({ domains: [], total_domains: 0 })));
    expect(text(s.root())).toContain("No domains match these filters Clear filters");
    expect(s.root()).toContain('<button type="button" class="btn-link mh-clear" data-focus-key="mh-clear">Clear filters</button>');
    expect(s.dom.one("#mh-pager")!.innerHTML).toBe("");
  });

  it("Y3 unit: Cards Clear filters drops the four filters, keeps the sort, and leaves focus on the Level filter", async () => {
    const s = await screen("/mailboxes?sort=name&level=green&workspace=westpeak&q=zzz", (c) =>
      ok(c.url.includes("q=") ? summary({ domains: [], total_domains: 0 }) : summary()));
    const clear = s.dom.one(".mh-clear")!;
    clear.focus();
    clear.fire("click");
    await s.clock.flush();
    expect(s.location.pathname + s.location.search).toBe("/mailboxes?sort=name");
    expect(s.urls("/api/mailboxes").at(-1)).toBe("/api/mailboxes?sort=name");
    expect(s.domains().length).toBeGreaterThan(0);
    expect(s.dom.one(".mh-clear")).toBeNull();
    expect(s.active().id).toBe("mh-level");
    expect(s.active().isConnected).toBe(true);
  });

  it("UI-E2E-021 unit: a 503 is the unavailable panel; Retry reloads and the game view comes back", async () => {
    let down = true;
    const s = await screen("/mailboxes", () => (down ? { status: 503, body: { ok: false, error: "mailboxes_unavailable" } } : ok(summary())));
    expect(s.root()).toContain('data-error="mailboxes_unavailable"');
    expect(text(s.root())).toContain("Mailbox health is unavailable right now");
    expect(s.root()).not.toMatch(/mh-fleet|mh-card|mh-feed/);
    down = false;
    s.click(".mh-retry");
    await s.clock.flush();
    expect(s.domains()).toHaveLength(4);
    expect(s.clock.live()).toBe(0);
  });

  it("a network failure is the same panel; a 401 goes to sign-in with the deep link; a server 403 draws Forbidden", async () => {
    const s = await screen("/mailboxes?level=red", () => Promise.reject(new TypeError("Failed to fetch")));
    expect(text(s.root())).toContain("Mailbox health is unavailable right now");
    s.respond(() => ({ status: 401, body: { ok: false, error: "unauthenticated" } }));
    s.click(".mh-refresh");
    await s.clock.flush();
    expect(s.replaced).toEqual(["/signin?next=%2Fmailboxes%3Flevel%3Dred"]);
    const f = await screen("/mailboxes", () => ({ status: 403, body: { ok: false, error: "admin_required" } }));
    expect(f.dom.one("main")!.innerHTML).toContain("You don’t have access to Mailboxes");
  });

  it("UI-E2E-023 unit: hostile text from any server field is shown as text, never as markup", async () => {
    const X = '<img src=x onerror="alert(1)">';
    const evilWs = [ws(X, X, { banner: { level: "error", text: X, fix: X } })];
    const body = summary({ fleet: fleet({ last_sweep: sweep({ ago_text: X, time_text: X, status: X, workspaces: evilWs }) }), modes: { guards: X, bench: X },
      domains: [card({ domain: X, workspace: X, lane: X, level: X, badges: [X] })], feed: [ev({ text: X, email: X, ago_text: X, kind: X, severity: X })] });
    const s = await screen("/mailboxes", () => ok(body));
    expect(s.root()).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(s.root()).not.toMatch(/<img/i);
    const first = await screen("/mailboxes", () => ok({ ...FIRST, fleet: fleet({ last_sweep: sweep({ status: "running", ever_completed: false, workspaces: evilWs,
      progress: { done: 0, total: 1, workspaces: [{ workspace: X, phase: X, read: 1 }] } }) }) }));
    expect(first.root()).toContain("&lt;img");
    expect(first.root()).not.toMatch(/<img/i);
  });

  it("UI-E2E-027 unit: junk in the URL falls back to defaults and the address is cleaned, never an error", async () => {
    const s = await screen("/mailboxes?sort=1;drop&level=purple&offset=-5&view=bogus&workspace=%3Cx%3E", () => ok(summary()));
    expect(s.location.pathname + s.location.search).toBe("/mailboxes");
    expect(s.urls("/api/mailboxes")).toEqual(["/api/mailboxes"]);
    expect(s.domains()).toHaveLength(4);
  });
});
