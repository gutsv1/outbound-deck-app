// SLA-UI-002 -- the Reply SLA screen's two index-state banners,
// as public/sla.js actually draws them.
//
// ── WHY THIS FILE EXISTS ──────────────────────────────────────────────────
//
// GET /api/sla (src/sla.ts) owns the `complete` / `indexed_to` verdict
// (SLA-U-006 pinned that side). This file pins that the browser REPEATS the
// verdict faithfully: complete:false with an indexed_to renders the
// "catching up" banner and still shows the data; an empty index renders the
// "index empty" copy on every tab with no NaN / undefined; complete:true
// renders no banner at all. Both strings are HTML-escaped. A screen that gets
// this wrong reports partial numbers as whole, or hides the data behind a
// banner that says there is none.
//
// ── HOW IT RUNS THE BROWSER CODE ──────────────────────────────────────────
//
// The agents.ui.test.ts / sdrops.ui.test.ts pattern: public/sla.js is a plain
// script in a shared global scope, so it is loaded into a node:vm context
// with app.js beneath it. THE REAL HELPERS COME WITH IT -- esc() and
// formatDateTime() are the shipped implementations. boot() parks on a fetch
// that never settles. The render functions build HTML STRINGS and take no DOM.
// slaUi.data / slaUi.tab are set exactly the way loadSla() + slaReadQuery()
// set them before slaPageHtml() runs, because slaTilesHtml reads slaUi.data.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Tab = "overview" | "breaching" | "caplocked";
const TABS: Tab[] = ["overview", "breaching", "caplocked"];

/** app.js + sla.js in one vm context; counts DOM lookups at load. */
function load(): { run: (expr: string) => unknown; domCalls: () => number } {
  let dom = 0;
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: {
      readyState: "complete",
      querySelector: () => { dom += 1; return null; },
      querySelectorAll: () => { dom += 1; return []; },
      addEventListener() {},
      body: {},
    },
    window: { addEventListener() {}, location: { pathname: "/sla", search: "" } },
  });
  for (const file of ["app.js", "sla.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, {
      filename: file,
    });
  }
  return { run: (expr: string) => vm.runInContext(expr, ctx), domCalls: () => dom };
}

/** The page the way loadSla() paints it for one tab: slaUi.data = body, then slaPageHtml. */
function page(data: unknown, tab: Tab = "overview", days: 7 | 14 = 14): string {
  const { run } = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`slaUi.days = ${days}; slaUi.tab = ${JSON.stringify(tab)}; slaUi.data = ${JSON.stringify(data)}`);
  return String(run(`slaPageHtml(slaUi.data)`));
}

/** slaBannerHtml alone, same context. */
function banner(data: unknown): string {
  const { run } = load();
  return String(run(`slaBannerHtml(${JSON.stringify(data)})`));
}

// ── The copy, verbatim (public/sla.js:36 and :38) ─────────────────────────

const CATCHING_UP = "<strong>Index catching up — numbers cover the indexed part only.</strong>";
const CATCHING_UP_OPEN = '<div class="notice notice-warn sla-banner">' + CATCHING_UP + "<span>Indexed to ";
const EMPTY_BANNER =
  '<div class="notice notice-warn sla-banner"><strong>Index empty — the audit cron has not run yet.</strong>' +
  "<span>Metrics will appear after the first note index.</span></div>";

const INDEXED_TO = "2026-10-02T14:31:05Z";
/** Shipped formatDateTime renders in the host zone; this is its output for INDEXED_TO. */
function expectedIndexedTo(run: (e: string) => unknown): string {
  return String(run(`formatUtc(${JSON.stringify(INDEXED_TO)})`));
}

// ── Fixtures: the shapes GET /api/sla answers (spec §4.3) ─────────────────

const LANE_KEYS: Array<[string, string]> = [
  ["westi", "Westi"], ["saleout", "Saleout"], ["salein", "Salein"], ["plqi", "plqi"], ["inlu", "Inlu"], ["bry", "Bry"], ["unmapped", "Unmapped"],
];
const zeroLane = ([lane, label]: [string, string]) => ({ lane, label, inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0 });

/** EC-003 / spec §4.3 "Index empty (cron never ran)": complete:false, zero counts, indexed_to:null, p50/p90 null. */
const EMPTY_INDEX = {
  ok: true, days: 14, breach_hours: 4, indexed_to: null, complete: false,
  window: { from: "2026-09-21T14:40:02.000Z", to: "2026-10-05T14:40:02.000Z" },
  overall: { inbound: 0, answered: 0, unanswered: 0, p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null },
  lanes: LANE_KEYS.map(zeroLane),
  breaches: [],
  cap_locked: [],
};

/** Populated body with the index still catching up (EC-004 / ST-002). */
const CATCHING_UP_WITH_ROWS = {
  ok: true, days: 14, breach_hours: 4, indexed_to: INDEXED_TO, complete: false,
  window: { from: "2026-09-21T14:40:02.000Z", to: "2026-10-05T14:40:02.000Z" },
  overall: { inbound: 771, answered: 724, unanswered: 47, p50_hours: 0.5, p90_hours: 4.3, breaching: 73, breach_percent: 10.1 },
  lanes: [
    { lane: "westi", label: "Westi", inbound: 412, answered: 391, unanswered: 21, p50_hours: 0.4, p90_hours: 3.9, breaching: 31 },
    { lane: "saleout", label: "Saleout", inbound: 84, answered: 79, unanswered: 5, p50_hours: 0.6, p90_hours: 4.6, breaching: 12 },
    { lane: "unmapped", label: "Unmapped", inbound: 19, answered: 15, unanswered: 4, p50_hours: 0.9, p90_hours: 6.2, breaching: 4 },
  ],
  breaches: [
    { deal_id: 801466, lane: "westi", inbound_at: "2026-10-01T06:12:00Z", first_reply_at: "2026-10-03T18:05:00Z", latency_hours: 59.9, reply_head: "Scenario E (r331-P1-B6): Recent contact. Prospect replied…", pipedrive_url: "https://example-co.pipedrive.com/deal/801466" },
    { deal_id: 801609, lane: "plqi", inbound_at: "2026-10-02T05:00:00Z", first_reply_at: null, latency_hours: null, open_hours: 9.7, reply_head: null, pipedrive_url: "https://example-co.pipedrive.com/deal/801609" },
  ],
  cap_locked: [
    { deal_id: 800218, lane: "westi", cap_at: "2026-09-20T01:54:01Z", cap_head: "FU#5 cap-final sent 2026-09-20 UTC. Thread: Rapune (ASA Rotu Ubum)…", inbound_after_cap_at: "2026-09-23T20:31:00Z", gap_hours: 90.6, reply_after_cap_at: "2026-09-23T20:31:00Z", reply_after_cap_head: "Scenario E reply · Follow up #1 due +7d" },
  ],
};

const COMPLETE = { ...CATCHING_UP_WITH_ROWS, complete: true };

const BAD = /NaN|undefined|\[object Object\]/;

// ── Tests ──────────────────────────────────────────────────────────────────

describe("SLA-UI-002: complete:false renders the catching-up banner; empty index renders the empty state", () => {
  it("SLA-UI-002 A: complete:false + indexed_to -> the catching-up banner, copy verbatim, with the indexed-to date", () => {
    const { run } = load();
    const html = String(run(`slaBannerHtml(${JSON.stringify({ complete: false, indexed_to: INDEXED_TO })})`));
    const when = expectedIndexedTo(run);
    // Pin the shipped copy byte for byte (public/sla.js:36).
    expect(html).toBe(CATCHING_UP_OPEN + when + ".</span></div>");
    expect(html).toContain("Index catching up — numbers cover the indexed part only.");
    expect(html).toContain("notice notice-warn sla-banner");
    // The date is a real rendering of indexed_to, not the raw ISO and not a dash.
    expect(when).toMatch(/^2026-\d{2}-\d{2} \d{2}:\d{2}Z$/); // F41: UTC, every zone
    expect(html).not.toContain(INDEXED_TO);
    expect(html).not.toContain("Indexed to —");
    // In UTC that is the spec example's timestamp, written the way app.js writes dates.
    if (new Date(INDEXED_TO).getTimezoneOffset() === 0) expect(when).toBe("2026-10-02 14:31Z");
    // Never the other banner.
    expect(html).not.toContain("Index empty");
    expect(html).not.toContain("has not run yet");
    expect(html).not.toMatch(BAD);
  });

  it("SLA-UI-002 B: complete:true -> no banner at all; only a literal false counts as incomplete", () => {
    expect(banner({ complete: true, indexed_to: INDEXED_TO })).toBe("");
    expect(page(COMPLETE, "overview")).not.toContain("sla-banner");
    expect(page(COMPLETE, "breaching")).not.toContain("sla-banner");
    expect(page(COMPLETE, "caplocked")).not.toContain("sla-banner");
    for (const tab of TABS) {
      const html = page(COMPLETE, tab);
      expect(html).not.toContain("Index catching up");
      expect(html).not.toContain("Index empty");
      expect(html).not.toMatch(BAD);
    }
    // Pinned current behaviour: the check is `complete !== false`, so a body
    // with no `complete` key (or a non-boolean) renders no banner. The API
    // always sends the boolean (SLA-U-006 / SLA-U-014), so this is only
    // reachable with a malformed body.
    expect(banner({ indexed_to: INDEXED_TO })).toBe("");
    expect(banner({ complete: 0, indexed_to: INDEXED_TO })).toBe("");
    expect(banner({ complete: "false", indexed_to: INDEXED_TO })).toBe("");
  });

  it("SLA-UI-002 C: empty index (indexed_to null, zero counts) -> the empty-state copy on every tab, no NaN", () => {
    expect(banner(EMPTY_INDEX)).toBe(EMPTY_BANNER);
    for (const tab of TABS) {
      for (const days of [7, 14] as const) {
        const html = page(EMPTY_INDEX, tab, days);
        expect(html).toContain(EMPTY_BANNER);
        expect(html).toContain("Index empty — the audit cron has not run yet.");
        expect(html).toContain("Metrics will appear after the first note index.");
        expect(html).not.toContain("Index catching up");
        expect(html).not.toContain("Indexed to");
        // Exactly one banner, and it sits between the tabs and the body.
        expect(html.split("sla-banner").length - 1).toBe(1);
        expect(html.indexOf("sla-banner")).toBeGreaterThan(html.indexOf("sla-tabs"));
        expect(html).not.toMatch(BAD);
        // Tab counts read 0, not blank.
        expect(html).toContain("Breaching 4h · 0");
        expect(html).toContain("Cap-locked replies · 0");
        expect(html).toContain(`data-sla-days="${days}" aria-pressed="true"`);
      }
    }
    // Overview: the four tiles exist and read dashes / zeros rather than NaN.
    const overview = page(EMPTY_INDEX, "overview");
    expect(overview).toContain("<b>—</b><span>Inbound → first AI reply · P50</span><small>0 inbound replies, 0 answered</small>");
    expect(overview).toContain("<b>—</b><span>P90</span><small>target ≤ 4h · within target</small>");
    expect(overview).toContain("<b>0</b><span>Breaching 4h</span><small>0% of answered · 0 still unanswered</small>");
    expect(overview).toContain("<b>0</b><span>Replies on cap-locked threads</span><small>lower bound · see tab</small>");
    expect(overview).not.toContain("sla-bad");
    expect(overview.indexOf("sla-banner")).toBeLessThan(overview.indexOf("sla-tiles"));
    // The seven zero lanes render as rows with dashes and 0% bars.
    expect((overview.match(/<tr><td><span class="pill dl-lane">/g) ?? []).length).toBe(7);
    expect(overview).toContain("Unmapped");
    expect((overview.match(/<td>—<\/td><td class="">—<\/td>/g) ?? []).length).toBe(7);
    expect((overview.match(/style="width:0%"/g) ?? []).length).toBe(7);
    expect(overview).not.toContain("sla-p90-bad");
    // With lanes:[] (a body with no lane rows at all) the overview says so instead.
    const noLanes = page({ ...EMPTY_INDEX, lanes: [] }, "overview");
    expect(noLanes).toContain(EMPTY_BANNER);
    expect(noLanes).toContain("<strong>No lane metrics in this window.</strong>");
    expect(noLanes).toContain("Try another window or return after the note indexer has caught up.");
    expect(noLanes).not.toMatch(BAD);
    // Breaching and cap-locked tabs: banner plus their own empty copy.
    const breaching = page(EMPTY_INDEX, "breaching");
    expect(breaching).toContain("<strong>No deals are breaching the 4-hour target.</strong>");
    expect(breaching).not.toContain("<table");
    const caplocked = page(EMPTY_INDEX, "caplocked");
    expect(caplocked).toContain("<strong>No cap-locked replies detected.</strong>");
    expect(caplocked).toContain("sla-cap-banner");
    expect(caplocked).toContain("How this is detected.");
    expect(caplocked).not.toContain("<table");
    // A body that drops optional keys entirely still renders clean (defensive path).
    const bare = page({ ok: true, days: 14, breach_hours: 4, indexed_to: null, complete: false }, "overview");
    expect(bare).toContain(EMPTY_BANNER);
    expect(bare).toContain("<b>—</b><span>P90</span>");
    expect(bare).toContain("No lane metrics in this window.");
    expect(bare).not.toMatch(BAD);
    expect(page({ ok: true, days: 14, breach_hours: 4, indexed_to: null, complete: false }, "breaching")).not.toMatch(BAD);
    expect(page({ ok: true, days: 14, breach_hours: 4, indexed_to: null, complete: false }, "caplocked")).not.toMatch(BAD);
  });

  it("SLA-UI-002 D: complete:false with rows -> the catching-up banner AND the data, on every tab", () => {
    const { run } = load();
    const when = expectedIndexedTo(run);
    const overview = page(CATCHING_UP_WITH_ROWS, "overview");
    expect(overview).toContain(CATCHING_UP_OPEN + when + ".</span></div>");
    expect(overview).not.toContain("Index empty");
    expect(overview.split("sla-banner").length - 1).toBe(1);
    // Head, then banner, then body.
    expect(overview.indexOf("sla-banner")).toBeGreaterThan(overview.indexOf("sla-tabs"));
    expect(overview.indexOf("sla-banner")).toBeLessThan(overview.indexOf("sla-tiles"));
    // The numbers are still there, exactly as the body says.
    expect(overview).toContain("<b>0.5h</b><span>Inbound → first AI reply · P50</span><small>771 inbound replies, 724 answered</small>");
    // Fix round 5 (F36, on purpose): only 'above target' is wrapped in red.
    expect(overview).toContain('<b>4.3h</b><span>P90</span><small>target ≤ 4h · <span class="sla-over">above target</span></small>');
    expect(overview).toContain("<b>73</b><span>Breaching 4h</span><small>10.1% of answered · 47 still unanswered</small>");
    expect(overview).toContain("<b>1</b><span>Replies on cap-locked threads</span>");
    expect(overview).toContain("Breaching 4h · 2");
    expect(overview).toContain("Cap-locked replies · 1");
    expect(overview).toContain("Westi");
    expect(overview).toContain("Saleout");
    expect(overview).toContain("Unmapped");
    expect(overview).toContain('class="sla-p90-bad">4.6h');
    expect(overview).not.toMatch(BAD);

    const breaching = page(CATCHING_UP_WITH_ROWS, "breaching");
    expect(breaching).toContain(CATCHING_UP_OPEN + when + ".</span></div>");
    expect(breaching.indexOf("sla-banner")).toBeLessThan(breaching.indexOf("sla-list-panel"));
    expect(breaching).toContain(">801466</a>");
    expect(breaching).toContain(">801609</a>");
    expect(breaching).toContain('class="sla-latency">59.9h');
    expect(breaching).toContain('class="sla-latency">open 9.7h');
    expect(breaching).not.toContain("No deals are breaching");
    expect(breaching).not.toMatch(BAD);

    const caplocked = page(CATCHING_UP_WITH_ROWS, "caplocked");
    expect(caplocked).toContain(CATCHING_UP_OPEN + when + ".</span></div>");
    expect(caplocked.indexOf("sla-banner")).toBeLessThan(caplocked.indexOf("sla-cap-banner"));
    // The spec §4.3 cap_locked example carries no pipedrive_url, so the deal id
    // is plain text here (slaLink); the breach rows above carry one and link.
    expect(caplocked).toContain("<td>800218</td>");
    expect(caplocked).not.toContain(">800218</a>");
    expect(caplocked).toContain("3.8d"); // GAP-5: 90.6h
    expect(caplocked).toContain("Scenario E reply · Follow up #1 due +7d");
    expect(caplocked).not.toContain("No cap-locked replies detected");
    expect(caplocked).not.toMatch(BAD);

    // Same body with complete:true loses the banner and nothing else.
    const done = page(COMPLETE, "overview");
    expect(done).not.toContain("sla-banner");
    expect(done.replace(CATCHING_UP_OPEN + when + ".</span></div>", "")).toBe(overview.replace(CATCHING_UP_OPEN + when + ".</span></div>", ""));
  });

  it("SLA-UI-002 E: the banner's indexed_to and the empty copy helper are HTML-escaped", () => {
    // An indexed_to that is not a date falls through formatDateTime (null) to
    // the raw value -- and that raw value is escaped, so nothing executes.
    const hostile = '<img src=x onerror="alert(1)">';
    const html = banner({ complete: false, indexed_to: hostile });
    expect(html).toContain("Index catching up — numbers cover the indexed part only.");
    expect(html).not.toContain("<img");
    expect(html).toContain("Indexed to &lt;img src=x onerror=&quot;alert(1)&quot;&gt;.");
    expect(html).not.toMatch(BAD);
    const quoted = banner({ complete: false, indexed_to: `2026-10-02T14:31:05Z"><script>x</script>` });
    expect(quoted).not.toContain("<script");
    expect(quoted).toContain("&lt;script&gt;");
    // The static copy carries no markup beyond its own tags, and the empty
    // helper escapes whatever copy it is handed.
    expect(EMPTY_BANNER).not.toMatch(/<(?!\/?(div|strong|span)\b)/);
    const { run } = load();
    expect(String(run(`slaEmpty("<b>x</b> & 'y'")`))).toContain("<strong>&lt;b&gt;x&lt;/b&gt; &amp; &#39;y&#39;</strong>");
    // The whole empty page carries nothing but the shipped markup: every `<`
    // opens a known tag.
    const full = page(EMPTY_INDEX, "overview");
    expect(full).toMatch(/^(<\/?(div|strong|span|b|small|button|h1|p|table|thead|tbody|tr|th|td|i|a)\b[^<>]*>|[^<>])*$/);
  });

  it("SLA-UI-002 F (observation, F30): complete:false + indexed_to:null + zero rows from a CAUGHT-UP index renders the 'cron has not run yet' copy", () => {
    // SLA-U-006 observation 1 (F30): src/sla.ts:168-169 gate indexed_to and
    // complete on rows in the window, so a caught-up live cursor over a quiet
    // window answers exactly the empty-index shape. The SPA cannot tell the
    // two apart and says the cron has not run. Pinned as CURRENT behaviour;
    // this case flips when F30 lands (then the body would carry indexed_to
    // and the screen would show no banner, or the catching-up one).
    const quietButCaughtUp = { ...EMPTY_INDEX, window: { from: "2026-09-28T14:40:02.000Z", to: "2026-10-05T14:40:02.000Z" }, days: 7 };
    for (const tab of TABS) {
      const html = page(quietButCaughtUp, tab, 7);
      expect(html).toContain("Index empty — the audit cron has not run yet.");
      expect(html).not.toContain("Index catching up");
      expect(html).not.toMatch(BAD);
    }
    expect(banner(quietButCaughtUp)).toBe(EMPTY_BANNER);
  });

  it("SLA-UI-002 G: indexed_to decides which banner; complete:true with indexed_to:null still reads 'Index empty'", () => {
    // Pinned current behaviour of the branch order in slaBannerHtml: the
    // empty copy is chosen by indexed_to being null, before complete is read.
    // The API only answers complete:true with rows, which implies the live
    // cursor has a last_add_time, so this shape is not produced today.
    expect(banner({ complete: true, indexed_to: null })).toBe(EMPTY_BANNER);
    expect(banner({ complete: false, indexed_to: "" })).toBe(EMPTY_BANNER);
    expect(banner(null)).toBe(EMPTY_BANNER);
    expect(banner({})).toBe(EMPTY_BANNER);
  });

  it("SLA-UI-002 H: sla.js loads under app.js with a parked boot() and touches no DOM at load", () => {
    const { run, domCalls } = load();
    expect(domCalls()).toBe(0);
    expect(typeof run(`viewSla`)).toBe("function");
    expect(typeof run(`slaBannerHtml`)).toBe("function");
    expect(run(`slaUi.tab`)).toBe("overview");
    expect(run(`slaUi.days`)).toBe(14);
    expect(run(`slaUi.data`)).toBeNull();
  });
});
