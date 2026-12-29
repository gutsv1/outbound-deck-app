// AUD-AUDIT-UI-007 -- Rows render every action, both activity ids, and the
// intent/lane labels.  QA suite for TASK-005-091 (independent of the shipped
// sdrops.ui.test.ts, which has no auRowsHtml case).
//
// -- WHAT IS PINNED -------------------------------------------------------
//
// public/audit.js auRowsHtml(rows) -> <table class="tbl au-table">, one <tr>
// per row in input order, 8 cells:
//   DETECTED  esc(formatDateTime(detected_at) || "—")     (format: F36/F41, referenced)
//   DEAL      pipedrive_url ? <a class="dl-deal" href=esc(url) target="_blank"
//             rel="noreferrer">esc(deal_id)</a> : esc(deal_id)
//   LANE      <span class="pill dl-lane">esc(lane || "unmapped")</span>
//   INTENT    auditIntent: PHONE_REQUEST -> "Phone request", AVAILABILITY ->
//             "Availability", other -> raw, empty -> "—"
//   VERBATIM  '"' + esc(String(verbatim || "").slice(0, 300)) + '"'   (UTF-16 slice: F27, referenced)
//   AC REPLY  esc(ac_reply_status || "none")
//   ACTION    auditAction(action, last_error): pill label + class per the
//             AuditAction union (src/types.ts:492), raw/"Unknown" fallback,
//             optional <div class="au-error">esc(last_error)</div>
//   ACTIVITY  created_activity_id || existing_activity_id ? "#" + id : "—"
// Empty / missing rows -> the "No flagged replies match these filters." block.
//
// The ACTIVITY-as-link contract (matrix IE-010, mockup A) lives in the sibling
// file audit.ui.aud-audit-ui-007.ie010.test.ts -- it fails as shipped.
//
// -- HOW IT RUNS THE BROWSER CODE -----------------------------------------
//
// agents.ui / sdrops.ui / TASK-005-088 pattern: public/app.js + public/audit.js
// share one global scope in a node:vm context; fetch never settles so boot()
// parks. The real esc() and formatDateTime() come with app.js. Run with TZ=UTC.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { pipedriveDealUrl } from "../pipedrive";
import type { AuditAction } from "../types";

function load() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} } },
  });
  for (const file of ["app.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  return (expr: string) => vm.runInContext(expr, ctx);
}

/** Calls a shipped render helper with JSON-cloned args (undefined preserved). */
function call(fn: string, ...args: unknown[]): string {
  const run = load();
  run(`globalThis.__a = ${JSON.stringify(args.map((a) => (a === undefined ? "__U__" : a)))}.map((v) => v === "__U__" ? undefined : v)`);
  return String(run(`${fn}(...__a)`));
}

/** One row exactly as handleAuditList serves it: the D1 row + pipedrive_url
 *  built by the SERVER's own pipedriveDealUrl (src/audit.ts:599). */
function row(over: Record<string, unknown> = {}) {
  const dealId = (over.deal_id as number) ?? 801531;
  return {
    deal_id: dealId, intent: "PHONE_REQUEST", note_id: 1061201, person_id: 77, lane: "westi",
    note_add_time: "2026-10-02T14:31:05.000Z", detected_at: "2026-10-02T14:31:40.000Z",
    check_after: "2026-10-02T15:01:05.000Z", checked_at: "2026-10-02T15:10:00.000Z",
    action: "would_create", created_activity_id: null, existing_activity_id: null,
    ac_reply_status: "none", verbatim: "Call me at 555-0134 — mornings are best. Dan",
    attempts: 0, last_error: null, pipedrive_url: pipedriveDealUrl(dealId),
    ...over,
  };
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => unescape(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());

/** Table -> rows of raw cell HTML. Cells never nest <td>. */
function cells(html: string): string[][] {
  const body = html.split("<tbody>")[1]?.split("</tbody>")[0] ?? "";
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]));
}
/** F42 (fix round 4): the id is a link to the deal; compare its text. */
const linkText = (cell: string) => cell.replace(/^<a class="au-activity-link" href="https:\/\/example-co\.pipedrive\.com\/deal\/\d+" target="_blank" rel="noreferrer" title="Open deal \d+ in Pipedrive">([\s\S]*)<\/a>$/, "$1");
const COL = { detected: 0, deal: 1, lane: 2, intent: 3, verbatim: 4, ac: 5, action: 6, activity: 7 } as const;
const one = (r: Record<string, unknown>) => cells(call("auRowsHtml", [r]))[0];

/** The AuditAction union (src/types.ts) and src/audit.ts AUDIT_ACTIONS agree;
 *  this table is the expected pill per value. The `satisfies` keeps it total
 *  against the TS union under tsc. */
const PILLS = {
  pending: ["Awaiting check", "pill-pending"],
  exists: ["Task existed", "pill-ready"],
  would_create: ["Would create", "pill-pending"],
  created: ["Created", "pill-ready"],
  skipped_closed: ["Skipped · deal closed", "pill-muted"],
  skipped_stale: ["Skipped · stale", "pill-muted"],
  failed: ["Failed", "pill-dead"],
} satisfies Record<AuditAction, [string, string]>;

/** Realistic per-action rows, as settle()/the failure path leave them. */
function realistic(action: AuditAction, i: number) {
  return row({
    deal_id: 801479 + i, note_id: 1061100 + i, action,
    existing_activity_id: action === "exists" ? 9120331 : null,
    created_activity_id: action === "created" ? 9120402 : null,
    ac_reply_status: action === "pending" ? null : i % 2 ? "sent" : "none",
    attempts: action === "failed" ? 3 : 0,
    last_error: action === "failed" ? "pipedrive_400: user_id invalid" : null,
  });
}

const ALL_ACTIONS = Object.keys(PILLS) as AuditAction[];
const LANES = ["westi", "saleout", "salein", "bry", "inlu", "plqi", "unmapped"];

describe("AUD-AUDIT-UI-007 rows: every action", () => {
  it("AUD-AUDIT-UI-007 the pill table covers the server's action enum exactly (src/audit.ts AUDIT_ACTIONS)", () => {
    const src = fs.readFileSync(new URL("../audit.ts", import.meta.url), "utf8");
    const m = src.match(/const AUDIT_ACTIONS: AuditAction\[\] = \[([^\]]+)\]/);
    expect(m).not.toBeNull();
    const server = [...m![1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]).sort();
    expect(server).toEqual([...ALL_ACTIONS].sort());
    // and the UI's action <select> offers the same set
    const ui = fs.readFileSync(new URL("../../public/audit.js", import.meta.url), "utf8");
    // Fix round 4: the select is built from AUDIT_ACTION_LABELS, the same table as the pills.
    const sel = ui.match(/const AUDIT_ACTION_LABELS = \{([\s\S]*?)\};/);
    expect([...sel![1].matchAll(/^\s*([a-z_]+):/gm)].map((x) => x[1]).sort()).toEqual([...ALL_ACTIONS].sort());
  });

  for (const action of ALL_ACTIONS) {
    it(`AUD-AUDIT-UI-007 action=${action} renders "${PILLS[action][0]}" as ${PILLS[action][1]} (verbatim wording)`, () => {
      const c = one(realistic(action, 1));
      expect(c[COL.action].startsWith(`<span class="pill ${PILLS[action][1]}">${PILLS[action][0]}</span>`)).toBe(true);
      expect(text(c[COL.action]).startsWith(PILLS[action][0])).toBe(true);
    });
  }

  it("AUD-AUDIT-UI-007 one table with all seven actions keeps input order, 8 cells each, distinct pills", () => {
    const rows = ALL_ACTIONS.map(realistic);
    const html = call("auRowsHtml", rows);
    expect(html.match(/<table class="tbl au-table">/g)).toHaveLength(1);
    expect(html).toContain("<thead><tr><th>DETECTED</th><th>DEAL</th><th>LANE</th><th>INTENT</th><th>VERBATIM (FIRST 300 CHARS)</th><th>AC REPLY</th><th>ACTION</th><th>ACTIVITY</th></tr></thead>");
    const t = cells(html);
    expect(t).toHaveLength(7);
    t.forEach((c, i) => {
      expect(c).toHaveLength(8);
      expect(text(c[COL.deal])).toBe(String(801479 + i));
      expect(text(c[COL.action]).split(" ")[0]).toBe(PILLS[ALL_ACTIONS[i]][0].split(" ")[0]);
    });
  });

  it("AUD-AUDIT-UI-007 failed shows last_error under the pill (escaped); clean rows have no error line", () => {
    const f = one(realistic("failed", 1));
    expect(f[COL.action]).toBe('<span class="pill pill-dead">Failed</span><div class="au-error">pipedrive_400: user_id invalid</div>');
    const x = one(row({ action: "failed", last_error: '<img src=x onerror=alert(1)> & "q"' }));
    expect(x[COL.action]).toContain('<div class="au-error">&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;</div>');
    expect(x[COL.action]).not.toContain("<img");
    // a retrying row (pending + last_error, attempts < 3) shows the error too
    const p = one(row({ action: "pending", attempts: 1, last_error: "pipedrive_429" }));
    expect(p[COL.action]).toBe('<span class="pill pill-pending">Awaiting check</span><div class="au-error">pipedrive_429</div>');
    for (const a of ALL_ACTIONS.filter((a) => a !== "failed")) expect(one(realistic(a, 2))[COL.action]).not.toContain("au-error");
  });

  it("AUD-AUDIT-UI-007 unknown / missing action degrades to a muted pill (raw value or 'Unknown'), escaped", () => {
    expect(one(row({ action: "skipped_future" }))[COL.action]).toBe('<span class="pill pill-muted">skipped_future</span>');
    expect(one(row({ action: '<b>x</b>' }))[COL.action]).toBe('<span class="pill pill-muted">&lt;b&gt;x&lt;/b&gt;</span>');
    for (const v of [null, undefined, ""]) expect(one(row({ action: v }))[COL.action]).toBe('<span class="pill pill-muted">Unknown</span>');
    // (a prototype key such as "toString" renders class="pill undefined" -- unreachable:
    //  migration 0015 CHECKs action; recorded as observation O1, not asserted)
  });
});

describe("AUD-AUDIT-UI-007 rows: both activity ids", () => {
  it("AUD-AUDIT-UI-007 exists + existing_activity_id -> '#<existing>'", () => {
    expect(linkText(one(realistic("exists", 1))[COL.activity])).toBe("#9120331");
  });
  it("AUD-AUDIT-UI-007 created + created_activity_id -> '#<created>'", () => {
    expect(linkText(one(realistic("created", 1))[COL.activity])).toBe("#9120402");
  });
  it("AUD-AUDIT-UI-007 every action without an id -> '—' (never '#null'/'#undefined'/'#0'-ish)", () => {
    for (const a of ["pending", "would_create", "skipped_closed", "skipped_stale", "failed"] as AuditAction[]) {
      expect(linkText(one(realistic(a, 1))[COL.activity])).toBe("—");
    }
    expect(linkText(one(row({ created_activity_id: undefined, existing_activity_id: undefined }))[COL.activity])).toBe("—");
  });
  it("AUD-AUDIT-UI-007 each id alone renders regardless of which field carries it; created wins when both are set", () => {
    expect(linkText(one(row({ action: "exists", existing_activity_id: 1, created_activity_id: null }))[COL.activity])).toBe("#1");
    expect(linkText(one(row({ action: "created", created_activity_id: 2, existing_activity_id: null }))[COL.activity])).toBe("#2");
    // not reachable through settle() (it writes exactly one), pinned so a swap is visible
    expect(linkText(one(row({ action: "created", created_activity_id: 9120402, existing_activity_id: 9120331 }))[COL.activity])).toBe("#9120402");
  });
  it("AUD-AUDIT-UI-007 the ACTIVITY cell is td.au-activity and the id is escaped", () => {
    const html = call("auRowsHtml", [realistic("exists", 1)]);
    expect(html).toMatch(/<td class="au-activity"><a class="au-activity-link" href="https:\/\/example-co\.pipedrive\.com\/deal\/\d+"[^>]*>#9120331<\/a><\/td>/);
    expect(linkText(one(row({ existing_activity_id: "<i>9</i>" }))[COL.activity])).toBe("#&lt;i&gt;9&lt;/i&gt;");
  });
});

describe("AUD-AUDIT-UI-007 rows: intent and lane labels", () => {
  it("AUD-AUDIT-UI-007 both intents render their human label verbatim", () => {
    expect(text(one(row({ intent: "PHONE_REQUEST" }))[COL.intent])).toBe("Phone request");
    expect(text(one(row({ intent: "AVAILABILITY" }))[COL.intent])).toBe("Availability");
    expect(call("auditIntent", "PHONE_REQUEST")).toBe("Phone request");
    expect(call("auditIntent", "AVAILABILITY")).toBe("Availability");
  });
  it("AUD-AUDIT-UI-007 intent fallback: unknown value raw + escaped, missing -> '—'", () => {
    expect(one(row({ intent: "OTHER" }))[COL.intent]).toBe("OTHER");
    expect(one(row({ intent: "<x>" }))[COL.intent]).toBe("&lt;x&gt;");
    for (const v of [null, undefined, ""]) expect(one(row({ intent: v }))[COL.intent]).toBe("—");
  });
  for (const lane of LANES) {
    it(`AUD-AUDIT-UI-007 lane '${lane}' renders as the pill.dl-lane text`, () => {
      expect(one(row({ lane }))[COL.lane]).toBe(`<span class="pill dl-lane">${lane}</span>`);
    });
  }
  it("AUD-AUDIT-UI-007 missing lane falls back to 'unmapped'; unknown key is shown raw and escaped", () => {
    for (const v of [null, undefined, ""]) expect(one(row({ lane: v }))[COL.lane]).toBe('<span class="pill dl-lane">unmapped</span>');
    expect(one(row({ lane: "retired_lane" }))[COL.lane]).toBe('<span class="pill dl-lane">retired_lane</span>');
    expect(one(row({ lane: '"><script>' }))[COL.lane]).toBe('<span class="pill dl-lane">&quot;&gt;&lt;script&gt;</span>');
  });
});

describe("AUD-AUDIT-UI-007 rows: deal link, verbatim, detected, AC reply, hygiene", () => {
  it("AUD-AUDIT-UI-007 deal links to the server's token-free Pipedrive URL in a new tab", () => {
    const url = pipedriveDealUrl(801531);
    expect(url).toBe("https://example-co.pipedrive.com/deal/801531");
    expect(url).not.toMatch(/api_token|\/api\/v1/);
    expect(one(row())[COL.deal]).toBe('<a class="dl-deal" href="https://example-co.pipedrive.com/deal/801531" target="_blank" rel="noreferrer">801531</a>');
  });
  it("AUD-AUDIT-UI-007 no pipedrive_url -> plain deal id, no anchor; hostile url is attribute-escaped", () => {
    expect(one(row({ pipedrive_url: null }))[COL.deal]).toBe("801531");
    expect(one(row({ pipedrive_url: undefined }))[COL.deal]).toBe("801531");
    const c = one(row({ pipedrive_url: 'https://x/"onmouseover="alert(1)' }))[COL.deal];
    expect(c).toContain('href="https://x/&quot;onmouseover=&quot;alert(1)"');
    expect(c).not.toMatch(/"onmouseover=/);
  });
  it("AUD-AUDIT-UI-007 verbatim is quoted, escaped, capped at 300 (BMP text; astral case is F27)", () => {
    expect(one(row())[COL.verbatim]).toBe('"Call me at 555-0134 — mornings are best. Dan"');
    expect(call("auRowsHtml", [row()])).toContain('<td class="au-verbatim">');
    const long = "a".repeat(299) + "bcd";
    expect(one(row({ verbatim: long }))[COL.verbatim]).toBe('"' + "a".repeat(299) + 'b"');
    expect(one(row({ verbatim: "<img src=x onerror=1> & 'q'" }))[COL.verbatim]).toBe('"&lt;img src=x onerror=1&gt; &amp; &#39;q&#39;"');
    for (const v of [null, undefined, ""]) expect(one(row({ verbatim: v }))[COL.verbatim]).toBe('""');
  });
  it("AUD-AUDIT-UI-007 DETECTED is UTC 'YYYY-MM-DD HH:MMZ' via app formatUtc (F41, fix round 4) and '—' when missing/invalid", () => {
    // UTC whatever the host zone (F41): no TZ=UTC precondition any more.
    expect(one(row())[COL.detected]).toBe("2026-10-02 14:31Z");
    for (const v of [null, undefined, "", "not-a-date"]) expect(one(row({ detected_at: v }))[COL.detected]).toBe("—");
    expect(call("auRowsHtml", [row()])).toContain('<td class="au-time">');
  });
  it("AUD-AUDIT-UI-007 AC reply: 'sent' / 'none' verbatim, missing -> 'none'", () => {
    expect(one(row({ ac_reply_status: "sent" }))[COL.ac]).toBe("sent");
    expect(one(row({ ac_reply_status: "none" }))[COL.ac]).toBe("none");
    for (const v of [null, undefined, ""]) expect(one(row({ ac_reply_status: v }))[COL.ac]).toBe("none");
  });
  it("AUD-AUDIT-UI-007 no NaN / undefined / null / [object Object] in any rendered row (realistic and sparse)", () => {
    const sparse = { deal_id: 845000, action: "pending" }; // everything else absent
    const nulls = Object.fromEntries(Object.keys(row()).map((k) => [k, k === "deal_id" ? 801297 : null]));
    const html = call("auRowsHtml", [...ALL_ACTIONS.map(realistic), sparse, nulls]);
    const t = text(html);
    for (const bad of ["NaN", "undefined", "null", "[object Object]", "#0"]) expect(t).not.toContain(bad);
    const sp = cells(html)[7];
    expect(sp.map(text)).toEqual(["—", "845000", "unmapped", "—", '""', "none", "Awaiting check", "—"]);
    expect(cells(html)[8].map(text)).toEqual(["—", "801297", "unmapped", "—", '""', "none", "Unknown", "—"]);
  });
  it("AUD-AUDIT-UI-007 empty / missing rows -> the empty state, no table", () => {
    for (const v of [[], null, undefined]) {
      const h = call("auRowsHtml", v);
      expect(h).toContain("No flagged replies match these filters.");
      expect(h).not.toContain("<table");
    }
  });
  it("AUD-AUDIT-UI-007 auditPageHtml paints the same rows from a full GET /api/audit body", () => {
    const rows = ALL_ACTIONS.map(realistic);
    const body = {
      ok: true, mode: { value: "shadow", updated_by: null, updated_at: null },
      indexer: { cursor_day: "2026-10-02", cursor_offset: 0, last_run_at: null, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 50, backfill: null },
      counts_24h: { flagged: 7, pending: 1, exists: 1, would_create: 1, created: 1, skipped_closed: 1, skipped_stale: 1, failed: 1 },
      lanes: [{ key: "westi", label: "westi" }, { key: "unmapped", label: "Unmapped" }],
      rows, next_before: null, next_before_note_id: null,
    };
    const page = call("auditPageHtml", body);
    expect(page).toContain(call("auRowsHtml", rows));
    expect(text(page)).toContain("Showing 7 of 7");
  });
});
