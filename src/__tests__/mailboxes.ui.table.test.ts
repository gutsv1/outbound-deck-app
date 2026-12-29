// UI-U-005 / UI-U-011 (table half) / UI-E2E-006..009, 012, 013, 024, 027, 028
// unit halves for TASK-004-016 -- the Cards | Table | Would-have-acted toggle
// and the mailbox table (public/mailboxes.js; mockups B and G).
//
// The server sorts, filters and pages (GET /api/mailboxes/table); these cases
// pin that the screen only ASKS for it: every sort reaches the server as
// sort/dir (headers and dropdown are one setting, GAP-UI-3), the four filters
// are shared with Cards while each view keeps its own sort (GAP-UI-6), any
// change but a page step goes back to page 1, the URL round-trips, focus
// survives repaints and a double-click on Refresh is one load. Same two
// harnesses as mailboxes.ui.test.ts: a bare vm for helpers, bootSpa() for
// the routed screen.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const SCRIPTS = ["invites.js", "status.js", "agents.js", "deals.js", "audit.js", "sla.js", "directives.js", "customizer.js", "bookings.js", "mailboxes.js", "mailboxactions.js", "mailboxdomain.js", "outbound.js", "outboundlists.js", "aeload.js"];
const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");

const ctx = vm.createContext({ console, URL, URLSearchParams, fetch: () => new Promise(() => {}),
  document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
  window: { addEventListener() {}, location: { pathname: "/mailboxes", search: "" } } });
for (const f of ["app.js", "mailboxes.js"]) vm.runInContext(src(f), ctx, { filename: f });
const html = (fn: string, ...args: unknown[]) => String(vm.runInContext(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`, ctx));
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]);
const ST = (o: Row = {}) => ({ view: "table", sort: "score", dir: "asc", level: "", workspace: "", lane: "", q: "", offset: 0, tab: "", ...o });

type Row = Record<string, unknown>;
const ws = (workspace: string, lane: string): Row => ({ workspace, lane, state: "ok", calls_today: 900, last_ok_at: "2026-11-01T14:45:12Z",
  stale: false, stale_mailboxes: 0, banner: null });
const WS = [ws("westpeak", "westi"), ws("salescanyon", "saleout"), ws("inlume", "inlu")];
const summary = (o: Row = {}): Row => ({ ok: true, modes: { guards: "shadow", bench: "shadow" }, filters: {}, total_domains: 1,
  fleet: { hp: 78, mailboxes: 6213, domains: 2094, green: 4810, yellow: 902, red: 141, unrated: 360, stale: 0,
    last_sweep: { status: "complete", last_status: "complete", ever_completed: true, ago_text: "6 min ago", time_text: "14:45 UTC",
      progress: null, workspaces: WS, workspaces_keyed: 3, workspaces_ok: 3, calls_today: 4812 } },
  domains: [{ domain: "westpeakorder.example", workspace: "westpeak", lane: "westi", score: 30, level: "red", mailboxes: 4, rated: 4,
    badges: [], bench_counts: { would_bench: 0, paused: 0 }, stale: false }], feed: [], feed_next_before: null, actions_open: 7, ...o });
const mbx = (o: Row = {}): Row => ({ email: "landon.rhodes@westpeakorder.example", domain: "westpeakorder.example", workspace: "westpeak",
  lane: "westi", score: 30, level: "red", sent_7d: 184, bounced_7d: 9, bounce_rate: 0.049, spam_14d: 2, warmup_score: 45,
  status: "active", warmup_status: "active", bench: "would_bench", updated_at: "2026-11-01T14:45:12Z", stale: false, ...o });
const table = (rows: Row[], total = 6213): Row => ({ ok: true, filters: {}, total, rows });
const ok = (body: Row): Resp => ({ status: 200, body });
/** 100 rows for any page that exists, [] past the end. */
const page = (url: string, total = 6213): Row => {
  const off = Number(new URL(url, "https://x").searchParams.get("offset") || 0);
  const n = Math.max(0, Math.min(100, total - off));
  return table(Array.from({ length: n }, (_v, i) => mbx({ email: `m${off + i}@westpeakorder.example` })), total);
};
const fleetResp = (c: Call): Resp => ok(c.url.startsWith("/api/mailboxes/table") ? page(c.url) : summary());

describe("table render helpers", () => {
  it("UI-U-005: mhTable draws mockup B's 11 headers, aria-sort on the active one only, dashes, 4.9%, bench badges, stale", () => {
    const rows = [mbx(), mbx({ email: "olivia.hart@inlumereach.example", sent_7d: 0, bounce_rate: null, warmup_score: null, status: "sending_error",
      bench: "paused", stale: true, level: "yellow", score: 42 }), mbx({ email: "jack.moss@canyonai-mail.example", score: null, level: "unrated", bench: "none" })];
    const t = html("mhTable", rows, ST({ sort: "bounce_rate", dir: "desc" }));
    expect(all(t, /<th scope="col"[^>]*>(?:<button[^>]*>)?([A-Z0-9 ]+)/g)).toEqual(["MAILBOX", "WORKSPACE", "LANE", "HP", "LEVEL",
      "SENDS 7D", "BOUNCE", "SPAM 14D", "WARMUP", "STATUS", "BENCH"]);
    expect(all(t, /data-sort="([a-z_0-9]+)"/g)).toEqual(["email", "workspace", "lane", "score", "sent_7d", "bounce_rate", "spam_14d", "warmup"]);
    expect(all(t, /aria-sort="(\w+)"/g)).toEqual(["descending"]);
    expect(t).toMatch(/aria-sort="descending"><button[^>]*data-sort="bounce_rate"/);
    expect(html("mhTable", [], ST())).toMatch(/aria-sort="ascending"><button[^>]*data-sort="score"[^>]*>HP<span class="mh-arrow" aria-hidden="true">▲/);
    const body = all(t, /<tr class="mh-row ([^"]*)"/g);
    expect(body).toEqual(["mh-lvl-red", "mh-lvl-yellow is-stale", "mh-lvl-unrated"]);
    const r = t.split(/<tr class="mh-row[^"]*">/).slice(1).map(text);
    expect(r[0]).toBe("landon.rhodes@westpeakorder.example westpeak westi 30 RED 184 4.9% 2 45 Active SHADOW BENCH");
    expect(r[1]).toBe("olivia.hart@inlumereach.example STALE westpeak westi 42 YELLOW 0 — 2 — Sending error BENCHED");
    expect(r[2]).toBe("jack.moss@canyonai-mail.example westpeak westi — UNRATED 184 4.9% 2 45 Active");
    expect(t).toContain('aria-valuetext="Unrated"');
  });

  it("UI-U-005: the table only repeats the server -- unknown level / bench paint neutral, every field escaped", () => {
    const X = '<img src=x onerror="alert(1)">';
    const t = html("mhTable", [mbx({ email: X, workspace: X, lane: X, level: X, status: X, bench: X, score: X, sent_7d: X, bounce_rate: X })], ST());
    expect(t).not.toMatch(/<img/i);
    expect(t).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(t).toContain("mh-lvl-none");
    expect(t).toContain('class="mh-badge mh-b-other"');
  });

  it("UI-U-011 (table half): '1–100 of 6,213 mailboxes', 'Page 1 of 63', Prev off on page 1, Next off on the last page", () => {
    const p1 = html("mhTablePager", 0, 100, 6213);
    expect(text(p1)).toBe("1–100 of 6,213 mailboxes ← Prev · Page 1 of 63 · Next →");
    expect(p1).toMatch(/mh-prev" data-focus-key="mh-prev" data-offset="0" disabled/);
    expect(p1).toMatch(/mh-next" data-focus-key="mh-next" data-offset="100">/);
    const last = html("mhTablePager", 6200, 13, 6213);
    expect(text(last)).toBe("6,201–6,213 of 6,213 mailboxes ← Prev · Page 63 of 63 · Next →");
    expect(last).toMatch(/data-offset="6100">/);
    expect(last).toMatch(/mh-next[^>]*disabled/);
    // Past the end: an empty page whose Prev goes to the last real page.
    const past = html("mhTablePager", 999999, 0, 6213);
    expect(text(past)).toContain("No mailboxes on this page");
    expect(past).toMatch(/mh-prev" data-focus-key="mh-prev" data-offset="6200">/);
    expect(text(html("mhTablePager", 0, 1, 1))).toBe("1–1 of 1 mailbox ← Prev · Page 1 of 1 · Next →");
  });
});

async function screen(url: string, respond: (c: Call) => Resp | Promise<Resp> = fleetResp) {
  const s = await bootSpa(url, SCRIPTS, respond);
  const root = () => s.dom.one("#mh-root")?.innerHTML ?? "";
  const click = async (sel: string) => { const el = s.dom.one(sel)!; el.focus(); el.fire("click"); await s.clock.flush(); };
  const pick = async (id: string, value: string) => { const el = s.dom.one(id)!; el.focus(); el.value = value; el.fire("change"); await s.clock.flush(); };
  const tables = () => s.gets("/api/mailboxes/table").map((c) => c.url);
  const summaries = () => s.gets("/api/mailboxes").filter((c) => !c.url.startsWith("/api/mailboxes/")).map((c) => c.url);
  const here = () => s.location.pathname + s.location.search;
  const pressed = () => s.dom.query(".mh-view").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.view);
  const emails = () => all(root(), /<td class="mh-td-email">(?:<span[^>]*>)?([^< ]*)/g);
  /** Back / Forward: the browser moved the URL, popstate runs route(). */
  const pop = async (u: string) => { const x = new URL(u, "https://outbound-deck.test"); s.location.pathname = x.pathname; s.location.search = x.search; s.run("route()"); await s.clock.flush(); };
  /** The fake DOM has no [attr=value] selectors: find the toggle by dataset. */
  const view = async (v: string) => { const b = s.dom.query(".mh-view").find((e) => e.dataset.view === v)!; b.focus(); b.fire("click"); await s.clock.flush(); };
  const th = async (k: string) => { const b = s.dom.query(".mh-th").find((e) => e.dataset.sort === k)!; b.focus(); b.fire("click"); await s.clock.flush(); };
  return { ...s, root, click, pick, view, th, tables, summaries, here, pressed, emails, pop };
}
const T0 = "/api/mailboxes/table?sort=score&dir=asc&limit=100";

describe("the table view", () => {
  it("UI-E2E-006 unit: the toggle switches to Table, keeps it in the URL, asks /table once and draws mockup B's strip", async () => {
    const s = await screen("/mailboxes");
    expect(s.pressed()).toEqual(["cards"]);
    expect(text(s.root())).toContain("Would have acted · 7");
    await s.view("table");
    expect(s.here()).toBe("/mailboxes?view=table");
    expect(s.tables()).toEqual([T0]);
    expect(s.summaries()).toEqual(["/api/mailboxes"]); // the cards summary is reused for the strip
    expect(s.pressed()).toEqual(["table"]);
    expect(s.root()).toContain("mh-fleet-compact");
    expect(s.root()).not.toContain("mh-tiles");
    expect(s.root()).not.toMatch(/mh-card|mh-feed/);
    expect(s.emails()).toHaveLength(100);
    expect(text(s.dom.one(".mh-tpager")!.innerHTML)).toBe("1–100 of 6,213 mailboxes ← Prev · Page 1 of 63 · Next →");
    await s.view("cards");
    expect(s.here()).toBe("/mailboxes");
    expect(s.pressed()).toEqual(["cards"]);
    expect(s.dom.query(".mh-card")).toHaveLength(1);
  });

  it("UI-E2E-007 unit: every server sort key, both directions, reaches /table as sort+dir; dropdown and headers are ONE setting (GAP-UI-3)", async () => {
    const KEYS = ["score", "bounce_rate", "sent_7d", "spam_14d", "warmup", "email", "domain", "workspace", "lane", "updated"];
    const s = await screen("/mailboxes?view=table");
    const opts = all(s.root(), /<option value="([a-z_0-9]+:(?:asc|desc))"/g);
    expect(opts).toEqual(KEYS.flatMap((k) => [k + ":asc", k + ":desc"]));
    expect(s.root()).toMatch(/<option value="score:asc" selected>Sort: worst first</);
    for (const k of KEYS) for (const d of ["asc", "desc"]) {
      await s.pick("#mh-tsort", `${k}:${d}`);
      const want = `/api/mailboxes/table?sort=${k}&dir=${d}&limit=100`;
      expect(s.tables().at(-1)).toBe(want);
      expect(new URLSearchParams(s.location.search).get("sort") ?? "score").toBe(k);
      expect(new URLSearchParams(s.location.search).get("dir") ?? "asc").toBe(d);
      // The dropdown shows the same setting the headers do.
      expect(s.root()).toContain(`<option value="${k}:${d}" selected>`);
      const active = all(s.root(), /aria-sort="(\w+)"><button[^>]*data-sort="(?:\w+)"/g);
      expect(active).toEqual(["email", "workspace", "lane", "score", "sent_7d", "bounce_rate", "spam_14d", "warmup"].includes(k)
        ? [d === "desc" ? "descending" : "ascending"] : []);
    }
    // score:asc is where the screen starts, so picking it again asks nothing.
    expect(s.tables()).toHaveLength(KEYS.length * 2);
  });

  it("UI-E2E-007 unit: a header click sorts asc, again desc, again asc; aria-sort moves; the dropdown follows", async () => {
    const s = await screen("/mailboxes?view=table");
    for (const k of ["email", "workspace", "lane", "score", "sent_7d", "bounce_rate", "spam_14d", "warmup"]) {
      await s.th(k);
      const first = "asc"; // another column was active: a new column starts ascending
      expect(s.tables().at(-1)).toBe(`/api/mailboxes/table?sort=${k}&dir=${first}&limit=100`);
      await s.th(k);
      const second = first === "asc" ? "desc" : "asc";
      expect(s.tables().at(-1)).toBe(`/api/mailboxes/table?sort=${k}&dir=${second}&limit=100`);
      expect(s.root()).toMatch(new RegExp(`aria-sort="${second}ending"><button[^>]*data-sort="${k}"`));
      expect(all(s.root(), /aria-sort="(\w+)"/g)).toHaveLength(1);
      expect(s.root()).toContain(`<option value="${k}:${second}" selected>`);
    }
    // HP (score asc) is the default sort, so its first click flips it to best first.
    const d = await screen("/mailboxes?view=table");
    await d.th("score");
    expect(d.here()).toBe("/mailboxes?view=table&dir=desc");
    expect(d.root()).toMatch(/<option value="score:desc" selected>Sort: best first</);
    await s.th("bounce_rate");
    expect(s.here()).toBe("/mailboxes?view=table&sort=bounce_rate");
    await s.th("bounce_rate");
    expect(s.here()).toBe("/mailboxes?view=table&sort=bounce_rate&dir=desc");
  });

  it("GAP-UI-6: each view keeps its own sort across the toggle; neither leaks into the other", async () => {
    const s = await screen("/mailboxes?sort=name");
    await s.view("table");
    expect(s.here()).toBe("/mailboxes?view=table");
    expect(s.tables().at(-1)).toBe(T0);
    await s.pick("#mh-tsort", "email:desc");
    await s.view("cards");
    expect(s.here()).toBe("/mailboxes?sort=name");
    expect(s.summaries().at(-1)).toBe("/api/mailboxes?sort=name");
    await s.pick("#mh-sort", "best");
    await s.view("table");
    expect(s.here()).toBe("/mailboxes?view=table&sort=email&dir=desc");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=email&dir=desc&limit=100");
    await s.view("cards");
    expect(s.here()).toBe("/mailboxes?sort=best");
  });

  it("GAP-UI-6 / UI-E2E-008 unit: level, workspace, lane and search are shared with Cards both ways", async () => {
    const s = await screen("/mailboxes");
    await s.pick("#mh-level", "red");
    await s.pick("#mh-ws", "westpeak");
    await s.view("table");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=score&dir=asc&level=red&workspace=westpeak&limit=100");
    expect(s.root()).toMatch(/<option value="red" selected>/);
    await s.pick("#mh-lane", "westi");
    await s.pick("#mh-q", "  landon ");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=score&dir=asc&level=red&workspace=westpeak&lane=westi&q=landon&limit=100");
    expect(s.dom.one("#mh-q")!.getAttribute("placeholder")).toBe("Search mailbox or domain…");
    await s.view("cards");
    expect(s.here()).toBe("/mailboxes?level=red&workspace=westpeak&lane=westi&q=landon");
    expect(s.summaries().at(-1)).toBe("/api/mailboxes?level=red&workspace=westpeak&lane=westi&q=landon");
  });

  it("UI-E2E-009 unit: Next / Prev page through /table; a filter, sort or view change goes back to page 1", async () => {
    const s = await screen("/mailboxes?view=table");
    await s.click(".mh-next");
    expect(s.here()).toBe("/mailboxes?view=table&offset=100");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=score&dir=asc&offset=100&limit=100");
    expect(s.emails()[0]).toBe("m100@westpeakorder.example");
    await s.click(".mh-next");
    expect(text(s.dom.one(".mh-tpager")!.innerHTML)).toContain("201–300 of 6,213 mailboxes ← Prev · Page 3 of 63");
    await s.click(".mh-prev");
    expect(s.here()).toBe("/mailboxes?view=table&offset=100");
    await s.click(".mh-next");
    await s.pick("#mh-level", "yellow");
    expect(s.here()).toBe("/mailboxes?view=table&level=yellow");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=score&dir=asc&level=yellow&limit=100");
    await s.click(".mh-next");
    await s.pick("#mh-q", "growth");
    expect(s.here()).toBe("/mailboxes?view=table&level=yellow&q=growth");
    await s.click(".mh-next");
    await s.th("spam_14d");
    expect(s.here()).toBe("/mailboxes?view=table&sort=spam_14d&level=yellow&q=growth");
    await s.click(".mh-next");
    await s.pick("#mh-tsort", "lane:desc");
    expect(s.location.search).not.toContain("offset");
    await s.click(".mh-next");
    await s.view("cards");
    await s.view("table");
    expect(s.location.search).not.toContain("offset");
  });

  it("UI-E2E-010 / UI-E2E-011 unit: a shared link restores everything; Back / Forward restore views, filters, sort and page", async () => {
    const link = "/mailboxes?view=table&sort=bounce_rate&dir=desc&level=red&workspace=westpeak&lane=westi&q=landon&offset=200";
    const s = await screen(link);
    expect(s.here()).toBe(link);
    expect(s.tables()).toEqual(["/api/mailboxes/table?sort=bounce_rate&dir=desc&level=red&workspace=westpeak&lane=westi&q=landon&offset=200&limit=100"]);
    expect(s.summaries()).toEqual(["/api/mailboxes?limit=1"]);
    expect(s.root()).toContain('<option value="bounce_rate:desc" selected>');
    expect(s.root()).toMatch(/<option value="westi" selected>/);
    expect(s.dom.one("#mh-q")!.getAttribute("value")).toBe("landon");
    expect(text(s.dom.one(".mh-tpager")!.innerHTML)).toContain("Page 3 of 63");
    await s.pop("/mailboxes?level=red");
    expect(s.pressed()).toEqual(["cards"]);
    expect(s.summaries().at(-1)).toBe("/api/mailboxes?level=red");
    await s.pop(link);
    expect(s.pressed()).toEqual(["table"]);
    expect(s.tables().at(-1)).toBe(s.tables()[0]);
    expect(s.root()).toContain('<option value="bounce_rate:desc" selected>');
    expect(s.summaries()).toHaveLength(2); // Back to the table reuses the summary it holds
  });

  it("UI-E2E-027 unit: junk in a table URL falls back to defaults and is cleaned; an offset past the end is an empty page with a working Prev", async () => {
    const s = await screen("/mailboxes?view=table&sort=x;drop&dir=up&offset=-5&level=purple&workspace=%3Cx%3E&tab=nope");
    expect(s.here()).toBe("/mailboxes?view=table");
    expect(s.tables()).toEqual([T0]);
    expect(s.root()).not.toContain("mh-error");
    const far = await screen("/mailboxes?view=table&offset=999999");
    expect(far.tables()).toEqual(["/api/mailboxes/table?sort=score&dir=asc&offset=999999&limit=100"]);
    expect(far.emails()).toEqual([]);
    expect(text(far.dom.one(".mh-tpager")!.innerHTML)).toContain("No mailboxes on this page");
    await far.click(".mh-prev");
    expect(far.here()).toBe("/mailboxes?view=table&offset=6200");
    expect(far.emails()).toHaveLength(13);
  });

  it("UI-E2E-012 unit: repaints keep keyboard focus on the header, toggle, pager and filter that was used", async () => {
    const s = await screen("/mailboxes?view=table");
    await s.th("bounce_rate");
    expect(s.active().dataset.focusKey).toBe("mh-th:bounce_rate");
    expect(s.active().isConnected).toBe(true);
    await s.click(".mh-next");
    expect(s.active().dataset.focusKey).toBe("mh-next");
    await s.pick("#mh-level", "red");
    expect(s.active().id).toBe("mh-level");
    await s.pick("#mh-tsort", "email:asc");
    expect(s.active().id).toBe("mh-tsort");
    await s.view("cards");
    expect(s.active().dataset.focusKey).toBe("mh-view:cards");
    await s.view("table");
    expect(s.active().dataset.focusKey).toBe("mh-view:table");
    // Next on the last page turns disabled: focus goes to Prev, never <body>.
    const last = await screen("/mailboxes?view=table&offset=6100");
    await last.click(".mh-next");
    expect(last.here()).toBe("/mailboxes?view=table&offset=6200");
    expect(last.active().dataset.focusKey).toBe("mh-prev");
  });

  it("UI-E2E-013 unit: Refresh reloads in place; a double-click is ONE load; nothing polls", async () => {
    const held: (() => void)[] = [];
    const s = await screen("/mailboxes?view=table&level=red&offset=100");
    s.respond((c) => new Promise((r) => held.push(() => r(fleetResp(c)))));
    const [t0, m0] = [s.tables().length, s.summaries().length];
    s.dom.one(".mh-refresh")!.focus();
    s.dom.one(".mh-refresh")!.fire("click");
    s.dom.one(".mh-refresh")!.fire("click");
    await s.clock.flush();
    expect(s.tables().length - t0).toBe(1);
    expect(s.summaries().length - m0).toBe(1); // Refresh re-reads the fleet strip too
    held.splice(0).forEach((f) => f());
    await s.clock.flush();
    expect(s.here()).toBe("/mailboxes?view=table&level=red&offset=100");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=score&dir=asc&level=red&offset=100&limit=100");
    expect(s.active().dataset.focusKey).toBe("mh-refresh");
    s.dom.one(".mh-refresh")!.fire("click");
    await s.clock.flush();
    expect(s.tables().length - t0).toBe(2);
    held.splice(0).forEach((f) => f());
    await s.clock.advance(3_600_000);
    expect(s.tables().length - t0).toBe(2);
    expect(s.clock.live()).toBe(0);
    // Cards view: a double-click is one summary GET as well.
    const c = await screen("/mailboxes");
    c.dom.one(".mh-refresh")!.fire("click");
    c.dom.one(".mh-refresh")!.fire("click");
    await c.clock.flush();
    expect(c.summaries()).toEqual(["/api/mailboxes", "/api/mailboxes"]);
  });

  it("UI-E2E-024 unit: no matching mailboxes says so, hides the pager, and Clear filters keeps the view and its sort", async () => {
    const empty = (c: Call): Resp => ok(c.url.startsWith("/api/mailboxes/table") ? table([], 0) : summary());
    const s = await screen("/mailboxes?view=table&sort=email&level=green&q=zzzz", empty);
    expect(text(s.root())).toContain("No mailboxes match Clear filters");
    expect(s.root()).toContain('<button type="button" class="btn-link mh-clear" data-focus-key="mh-clear">Clear filters</button>');
    expect(s.dom.one(".mh-tpager")).toBeNull();
    expect(s.dom.one(".mh-table")).toBeNull();
    s.respond(fleetResp);
    await s.click(".mh-clear");
    expect(s.here()).toBe("/mailboxes?view=table&sort=email");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=email&dir=asc&limit=100");
    expect(s.emails()).toHaveLength(100);
    // Y3: Clear is gone after the repaint; focus is on the Level filter, not <body>
    expect(s.dom.one(".mh-clear")).toBeNull();
    expect(s.active().id).toBe("mh-level");
    expect(s.active().isConnected).toBe(true);
    const none = await screen("/mailboxes?view=table", empty);
    expect(text(none.root())).toContain("No mailboxes in the last sweep");
    expect(none.root()).not.toContain("Clear filters");
  });

  it("UI-E2E-023 unit: hostile text in table rows is shown as text on the routed screen", async () => {
    const X = '<img src=x onerror="alert(1)">';
    const s = await screen("/mailboxes?view=table", (c) => ok(c.url.startsWith("/api/mailboxes/table")
      ? table([mbx({ email: X, workspace: X, lane: X, level: X, status: X, bench: X })], 1) : summary({ actions_open: X })));
    expect(s.root()).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(s.root()).not.toMatch(/<img/i);
    expect(text(s.root())).toContain("Would have acted"); // a non-number count is not drawn
  });

  it("UI-E2E-028 unit: quick successive choices end on the last one; a late answer never paints over it", async () => {
    const held: { url: string; go: () => void }[] = [];
    const s = await screen("/mailboxes?view=table");
    s.respond((c) => new Promise((r) => held.push({ url: c.url, go: () => r(ok(c.url.startsWith("/api/mailboxes/table")
      ? table([mbx({ email: "lvl-" + new URL(c.url, "https://x").searchParams.get("level") + "@x.co" })], 1) : summary())) })));
    for (const l of ["red", "yellow", "green"]) await s.pick("#mh-level", l);
    held.slice().reverse().forEach((h) => h.go()); // green answers first, red last
    await s.clock.flush();
    expect(s.emails()).toEqual(["lvl-green@x.co"]);
    expect(s.root()).toMatch(/<option value="green" selected>/);
    expect(s.here()).toBe("/mailboxes?view=table&level=green");
  });

  it("?tab=actions: the third toggle asks /actions, never /table; back to Table restores it", async () => {
    const s = await screen("/mailboxes?view=table&sort=email&level=red");
    await s.view("actions");
    expect(s.here()).toBe("/mailboxes?view=table&sort=email&level=red&tab=actions");
    expect(s.pressed()).toEqual(["actions"]);
    expect(s.dom.one("#mh-actions")).not.toBeNull();
    expect(s.tables()).toHaveLength(1);
    expect(s.gets("/api/mailboxes/actions").map((c) => c.url)).toEqual(["/api/mailboxes/actions?type=all&days=7&limit=50"]);
    await s.view("table");
    expect(s.here()).toBe("/mailboxes?view=table&sort=email&level=red");
    expect(s.tables().at(-1)).toBe("/api/mailboxes/table?sort=email&dir=asc&level=red&limit=100");
  });

  it("a /table 503 is the unavailable panel (Retry re-reads both); a /table 403 is Forbidden", async () => {
    let down = true;
    const s = await screen("/mailboxes?view=table", (c) => (c.url.startsWith("/api/mailboxes/table") && down
      ? { status: 503, body: { ok: false, error: "mailboxes_unavailable" } } : fleetResp(c)));
    expect(text(s.root())).toContain("Mailbox health is unavailable right now");
    expect(s.root()).not.toMatch(/mh-table|mh-fleet/);
    down = false;
    await s.click(".mh-retry");
    expect(s.emails()).toHaveLength(100);
    expect(s.summaries()).toHaveLength(2);
    const f = await screen("/mailboxes?view=table", (c) => (c.url.startsWith("/api/mailboxes/table")
      ? { status: 403, body: { ok: false, error: "admin_required" } } : fleetResp(c)));
    expect(f.dom.one("main")!.innerHTML).toContain("You don’t have access to Mailboxes");
  });
});
