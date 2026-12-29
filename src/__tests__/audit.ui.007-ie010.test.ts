// AUD-AUDIT-UI-007 / matrix IE-010 "Row Activity id link / —" (mockup A:
// '#9120331' drawn as a blue link with a muted 'by Adam Stone'). Kept apart
// from the render-contract suite because it FAILS as shipped: public/audit.js
// renders the id as plain muted text in td.au-activity (app.css .au-activity
// colour: var(--muted)), not an anchor.
//
// Accepts any anchor whose text is '#<id>' and whose href is token-free and
// points at example-co.pipedrive.com (the deal page or an activity page): the
// spec/plan never name the activity URL, so the target is a developer choice.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { pipedriveDealUrl } from "../pipedrive";

function rowsHtml(rows: unknown[]): string {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/audit", search: "" } },
  });
  for (const f of ["app.js", "audit.js"]) vm.runInContext(fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8"), ctx);
  (ctx as { __r: unknown }).__r = JSON.parse(JSON.stringify(rows));
  return String(vm.runInContext("auRowsHtml(__r)", ctx));
}

const base = { deal_id: 801596, intent: "AVAILABILITY", lane: "plqi", detected_at: "2026-10-02T14:28:00Z", verbatim: "Monday 12pm", ac_reply_status: "sent", pipedrive_url: pipedriveDealUrl(801596), last_error: null };

describe("AUD-AUDIT-UI-007 IE-010 activity id is a link", () => {
  for (const [label, r] of [
    ["existing", { ...base, action: "exists", existing_activity_id: 9120331, created_activity_id: null }],
    ["created", { ...base, action: "created", created_activity_id: 9120402, existing_activity_id: null }],
  ] as const) {
    it(`AUD-AUDIT-UI-007 IE-010 ${label} activity id renders as a token-free Pipedrive link`, () => {
      const id = r.created_activity_id ?? r.existing_activity_id;
      const cell = rowsHtml([r]).match(/<td class="au-activity">([\s\S]*?)<\/td>/)![1];
      const a = cell.match(/<a\b[^>]*href="([^"]+)"[^>]*>\s*#(\d+)\s*<\/a>/);
      expect(a, `activity cell was: ${cell}`).not.toBeNull();
      expect(a![2]).toBe(String(id));
      expect(a![1]).toMatch(/^https:\/\/example-co\.pipedrive\.com\//);
      expect(a![1]).not.toMatch(/api_token/);
    });
  }
  it("AUD-AUDIT-UI-007 IE-010 no id -> '—' and no anchor", () => {
    const cell = rowsHtml([{ ...base, action: "would_create", created_activity_id: null, existing_activity_id: null }]).match(/<td class="au-activity">([\s\S]*?)<\/td>/)![1];
    expect(cell).toBe("—");
  });
  it("AUD-AUDIT-UI-007 IE-010 a non-https pipedrive_url never becomes an href (plain '#id')", () => {
    for (const url of ["javascript:alert(1)", "http://example-co.pipedrive.com/deal/1", "", null]) {
      const cell = rowsHtml([{ ...base, pipedrive_url: url, action: "exists", existing_activity_id: 77, created_activity_id: null }]).match(/<td class="au-activity">([\s\S]*?)<\/td>/)![1];
      expect(cell, String(url)).toBe("#77");
    }
  });
});
