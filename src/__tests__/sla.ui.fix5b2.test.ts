// Fix round 5b-2 -- /sla. Each case failed on origin/master
// 991a40e and passes with the fix:
//   F119a the 7/14 control (and a tab, and Refresh) keep keyboard focus
//         through the re-render (shared helper in app.js).
//   F119b the tab strip is a real tablist: role=tab, aria-selected, one Tab
//         stop, a tabpanel, arrow keys / Home / End.
//   F122  "Index empty -- the audit cron has not run yet" only with no cursor.
// Harness: helpers/spa.ts.

import { describe, expect, it } from "vitest";
import { bootSpa, type Call } from "./helpers/spa";

function slaBody(days: number, over: Record<string, unknown> = {}) {
  return {
    ok: true, days, breach_hours: 4, indexed_to: "2026-10-07T09:00:00Z", complete: true, cursor_exists: true, last_run_at: "2026-10-07T09:10:00Z",
    window: { from: "2026-09-23T00:00:00Z", to: "2026-10-07T10:00:00Z" },
    overall: { inbound: 3, answered: 2, unanswered: 1, p50_hours: 1, p90_hours: 2, breaching: 0, breach_percent: 0 },
    lanes: [], breaches: [], cap_locked: [],
    ...over,
  };
}
const respond = (c: Call) => ({ status: 200, body: slaBody(c.url.endsWith("days=7") ? 7 : 14) });
const boot = (url = "/sla?days=14") => bootSpa(url, ["sla.js"], respond);
const key = (k: string) => ({ key: k });

describe("F119a keep focus through the /sla re-render", () => {
  it("F119a: Enter/Space on '7 days' re-routes and focus is back on the 7 days button", async () => {
    const s = await boot();
    const seven = s.dom.query("[data-sla-days]").find((b) => b.dataset.slaDays === "7")!;
    seven.focus();
    seven.fire("click"); // what Enter/Space on a <button> dispatches
    await s.clock.flush();
    expect(s.location.search).toBe("?days=7");
    expect(s.gets("/api/sla").at(-1)!.url).toBe("/api/sla?days=7");
    expect(seven.isConnected).toBe(false);
    expect(s.active().dataset.slaDays).toBe("7");
    expect(s.active().attrs["aria-pressed"]).toBe("true");
  });

  it("F119a: a tab click keeps focus on the (new) selected tab; Refresh keeps it on Refresh", async () => {
    const s = await boot();
    const tab = s.dom.one("#sla-tab-breaching")!;
    tab.focus();
    tab.fire("click");
    await s.clock.flush();
    expect(s.location.search).toBe("?days=14&tab=breaching");
    expect(s.active().id).toBe("sla-tab-breaching");
    expect(s.active().isConnected).toBe(true);
    const r = s.dom.one(".sla-refresh")!;
    r.focus();
    r.fire("click");
    await s.clock.flush();
    expect(s.active()).not.toBe(r);
    expect(s.active().className).toContain("sla-refresh");
  });
});

describe("F119b the tab strip is a tablist", () => {
  it("F119b: role=tab + aria-selected + one Tab stop on each tab, a labelled tabpanel, no aria-pressed on tabs", async () => {
    const s = await boot("/sla?days=14&tab=caplocked");
    const list = s.dom.one(".sla-tabs")!;
    expect(list.attrs.role).toBe("tablist");
    const tabs = s.dom.query("[data-sla-tab]");
    expect(tabs.map((t) => t.attrs.role)).toEqual(["tab", "tab", "tab"]);
    expect(tabs.map((t) => t.attrs["aria-selected"])).toEqual(["false", "false", "true"]);
    expect(tabs.map((t) => t.attrs.tabindex)).toEqual(["-1", "-1", "0"]);
    expect(tabs.every((t) => t.attrs["aria-pressed"] === undefined && t.attrs["aria-controls"] === "sla-panel")).toBe(true);
    const panel = s.dom.one("#sla-panel")!;
    expect(panel.attrs.role).toBe("tabpanel");
    expect(panel.attrs["aria-labelledby"]).toBe("sla-tab-caplocked");
    expect(panel.innerHTML).toContain("sla-cap-banner");
  });

  it("F119b: ArrowRight / ArrowLeft / Home / End move the selection and focus with it (wrapping)", async () => {
    const s = await boot();
    const press = async (k: string) => { s.dom.one(".sla-tabs")!.fire("keydown", key(k)); await s.clock.flush(); };
    s.dom.one("#sla-tab-overview")!.focus();
    await press("ArrowRight");
    expect(s.location.search).toBe("?days=14&tab=breaching");
    expect(s.active().id).toBe("sla-tab-breaching");
    expect(s.active().attrs["aria-selected"]).toBe("true");
    await press("End");
    expect(s.active().id).toBe("sla-tab-caplocked");
    await press("ArrowRight");
    expect(s.active().id).toBe("sla-tab-overview");
    await press("ArrowLeft");
    expect(s.active().id).toBe("sla-tab-caplocked");
    await press("Home");
    expect(s.active().id).toBe("sla-tab-overview");
    const before = s.gets("/api/sla").length;
    await press("a");
    expect(s.gets("/api/sla")).toHaveLength(before);
  });
});

describe("F122 'Index empty' only when the cron never ran", () => {
  const banner = async (over: Record<string, unknown>) => {
    const s = await boot();
    return s.run(`slaBannerHtml(${JSON.stringify(slaBody(14, over))})`) as string;
  };

  it("F122: a cursor that ran but has no note dated today says when it last ran, not 'has not run yet'", async () => {
    const html = await banner({ indexed_to: null, complete: false, cursor_exists: true, last_run_at: "2026-10-07T09:10:00Z" });
    expect(html).not.toContain("has not run yet");
    expect(html).toBe('<div class="notice notice-info sla-banner"><strong>No notes indexed today yet.</strong><span>Last index run 2026-10-07 09:10Z.</span></div>');
  });

  it("F122: no cursor at all (or an older server without cursor_exists) keeps 'Index empty'", async () => {
    for (const over of [{ indexed_to: null, cursor_exists: false, last_run_at: null }, { indexed_to: null, cursor_exists: undefined }]) {
      expect(await banner(over)).toContain("Index empty — the audit cron has not run yet.");
    }
  });

  it("F122: catching-up copy is unchanged when notes are indexed", async () => {
    expect(await banner({ complete: false })).toContain("Index catching up");
    expect(await banner({})).toBe("");
  });
});
