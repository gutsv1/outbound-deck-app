// CZ-U-018 (job-card part) + rail/route/script wiring: public/customizer.js
// draws what the server decided. Bare node:vm load (the abtests.ui pattern).
import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const src = (f: string) => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8");
function load() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, URL, URLSearchParams, fetch: () => new Promise(() => {}),
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/customizer", search: "" } },
  });
  for (const f of ["app.js", "customizer.js"]) vm.runInContext(src(f), ctx, { filename: f });
  return (expr: string) => vm.runInContext(expr, ctx);
}
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const NOW = Date.parse("2026-11-12T10:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const job = (o: Record<string, unknown> = {}) => ({
  id: "cz_01JCZ0000000000000000000AB", filename: "bw_shopify_us_nov.csv", profile: "plq", source: "builtwith", state: "running",
  stage: "personalizing", progress: { done: 1870, total: 4512 }, input_rows: 4512, counts: { rows: 0, loadable: 0, approved: 0, rejected: 0, loaded: 0 },
  created_by: "pedro@westpeak.example", created_at: ago(60), claimed_at: ago(50), heartbeat_at: ago(2), load_state: null, stale: false, error: null, ...o,
});
const card = (run: (e: string) => unknown, o: Record<string, unknown> = {}) => String(run(`czJobCard(${JSON.stringify(job(o))}, ${NOW})`));

describe("CZ-U-018 job cards", () => {
  it("stepper uses the real pipeline order and marks the current stage", () => {
    const run = load();
    const html = card(run);
    const labels = [...html.matchAll(/class="cz-step-l">([^<]+)</g)].map((m) => m[1]);
    expect(labels).toEqual(["Queued", "Crawling", "Verifying", "Customizing", "Personalizing", "Importing", "Ready"]);
    expect(html).toMatch(/cz-step cz-step-on" aria-current="step"><span class="cz-bar"><i style="width:41%"><\/i><\/span><span class="cz-step-l">Personalizing/);
    expect([...html.matchAll(/width:(\d+)%/g)].map((m) => Number(m[1]))).toEqual([100, 100, 100, 100, 41, 0, 0]);
    expect(text(html)).toContain("Running");
    expect(text(html)).toContain("Personalizing 1,870 / 4,512 · heartbeat 2 min ago");
    expect(html).toContain('data-act="cancel"');
    expect(html).not.toContain('data-act="requeue"');
  });

  it("stale running job: Stalled chip, host-silent line, Cancel + Requeue", () => {
    const run = load();
    const html = card(run, { stale: true, stage: "crawling", progress: { done: 3200, total: 9100 }, heartbeat_at: ago(34) });
    expect(text(html)).toContain("Stalled");
    expect(text(html)).toContain("Host silent for 34 min (last: Crawling 3,200 / 9,100)");
    expect(html).toContain('data-act="cancel"');
    expect(html).toContain('data-act="requeue"');
  });

  it("queued, ready, failed, cancelled cards: chip, meta and buttons", () => {
    const run = load();
    const q = card(run, { state: "queued", stage: null, input_rows: 1200 });
    expect(text(q)).toContain("Queued PLQ · BuiltWith · 1,200 rows · waiting for a free host slot");
    expect(q).toContain('data-act="cancel"');
    expect(q).not.toContain("cz-steps");
    const r = card(run, { state: "ready", profile: "bryt", source: "storeleads", input_rows: 6000, counts: { rows: 6000, loadable: 2214, approved: 0 } });
    expect(text(r)).toContain("Ready for review Bryt · StoreLeads · 6,000 rows → 2,214 loadable · 0 approved");
    expect(r).toContain('href="/customizer/cz_01JCZ0000000000000000000AB">Review<');
    expect(r).not.toContain("data-act=");
    const f = card(run, { state: "failed", error: "ELV credits exhausted" });
    expect(text(f)).toContain("Failed");
    expect(text(f)).toContain("ELV credits exhausted");
    expect(f).toContain('data-act="requeue"');
    const c = card(run, { state: "cancelled" });
    expect(c).not.toContain("<button");
    expect(text(card(run, { state: "ready", load_state: "running" }))).toContain("Loading");
  });

  it("strings are escaped (<script> in filename and error)", () => {
    const run = load();
    const html = card(run, { state: "failed", filename: "<script>alert(1)</script>.csv", error: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
  });

  it("upload errors read as the mockup's inline messages; host line", () => {
    const run = load();
    expect(run(`czUploadError({ error: "too_many_rows", rows: 20001, max: 20000 })`)).toBe("File has 20,001 rows — max 20,000.");
    expect(run(`czUploadError({ error: "unknown_source", hint: "export as comma CSV", header: [] })`)).toContain("comma CSV");
    expect(text(String(run(`czHostLine({ last_seen_at: "${new Date(NOW - 40_000).toISOString()}", busy: 2, slots: 2 }, ${NOW})`))))
      .toBe("Host last seen 40 s ago · 2 of 2 slots busy.");
    expect(run("czHostLine({ last_seen_at: null })")).toContain("not checked in");
  });
});

describe("wiring", () => {
  it("upload chips offer PLQ, Westpeak, Inlume only; legacy bryt jobs keep their label (2026-11-13)", () => {
    const run = load();
    const html = String(run("czUploadHtml()"));
    expect([...html.matchAll(/data-profile="([a-z]+)"/g)].map((m) => m[1])).toEqual(["plq", "westpeak", "inlume"]);
    expect(html).not.toMatch(/bryt/i);
    expect(run('czProfileLabel("bryt")')).toBe("Bryt");
    expect(run('czProfileLabel("inlume")')).toBe("Inlume");
  });
  it("rail item right after Directives (Leadgen removed), admin routes, index.html order, boot retry list", () => {
    const app = src("app.js");
    expect(app).not.toContain('key: "leadgen"');
    // Directives and Bookings left the rail on 2026-12-04; Customizer stays, in SDR Ops.
    expect(app).toContain('railItem({ key: "customizer", label: "Customizer", href: "/customizer"');
    expect(app).toMatch(/const sdropsAny =[\s\S]{0,300}"customizer"\]\.some\(canOpen\)/);
    expect(app).toMatch(/path === "\/customizer"\)[\s\S]{0,120}viewForbidden\("Customizer"/);
    expect(app).toMatch(/customizer\\\/\(cz_[\s\S]{0,160}viewForbidden\("Customizer"[\s\S]{0,60}viewCustomizerJob\(/);
    expect(app).toMatch(/typeof viewCustomizer,/);
    const scripts = [...src("index.html").matchAll(/src="\/([a-z]+\.js)"/g)].map((m) => m[1]);
    expect(scripts).not.toContain("leadgen.js");
    expect(scripts.indexOf("customizer.js")).toBe(scripts.indexOf("directives.js") + 1);
  });
});

// CZ-U-018 (review-row part, task 4): mockup B rows.
const GOOD = "We recently worked with Acme Rings";
const rrow = (o: Record<string, unknown> = {}) => ({
  id: 812, company: "Lumen Candle Co", website: "lumencandle.com", email: "maya@lumencandle.com", first_name: "Maya",
  services: "hand-poured soy candles", examples: GOOD, elv_result: "ok", loadable: true, exclude_reason: null, review: "pending",
  edited: false, load_status: null, loaded_at: null, preview: { subject: "s", body: "Hi Maya, saw Lumen Candle Co does hand-poured soy candles" }, ...o,
});
const UI = "({ reviewable: true, sel: new Set([812]), saved: new Set() })";
const rowHtml = (run: (e: string) => unknown, o: Record<string, unknown> = {}, ui = UI) => String(run(`czRowHtml(${JSON.stringify(rrow(o))}, ${ui})`));

describe("CZ-U-018 review rows", () => {
  it("loadable row: checkbox, editors, preview, ok chip, Reject", () => {
    const run = load();
    const html = rowHtml(run);
    expect(html).toContain('class="cz-sel" data-row="812"');
    expect(html).toContain(" checked>");
    expect(html).toMatch(/<textarea class="cz-ed"[^>]*data-field="services"[^>]*>hand-poured soy candles<\/textarea>/);
    expect(html).toMatch(/data-field="examples"[^>]*>We recently worked with Acme Rings</);
    expect(text(html)).toContain("Hi Maya, saw Lumen Candle Co does hand-poured soy candles");
    expect(text(html)).toContain("Pending");
    expect(html).toContain('data-review="rejected">Reject<');
    expect(html).not.toContain("cz-row-off");
  });

  it("excluded row is greyed with a reason chip and no checkbox; fixable reasons keep editors", () => {
    const run = load();
    const catchAll = rowHtml(run, { loadable: false, exclude_reason: "elv_catch_all", elv_result: "ok_for_all" });
    expect(catchAll).toContain("cz-row cz-row-off");
    expect(catchAll).not.toContain('type="checkbox"');
    expect(catchAll).not.toContain("<textarea");
    expect(catchAll).not.toContain("Reject");
    expect(text(catchAll)).toContain("Catch-all");
    const empty = rowHtml(run, { loadable: false, exclude_reason: "nothing_extracted", services: "" });
    expect(empty).not.toContain('type="checkbox"');
    expect(empty).toContain('data-field="services"');
    expect(text(empty)).toContain("Nothing extracted");
  });

  it("strings are escaped (<script> in company, services and preview)", () => {
    const run = load();
    const html = rowHtml(run, { company: "<script>alert(1)</script>", services: "<img src=x onerror=alert(1)>", preview: { subject: "", body: "<b>x</b>" } });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("review chips: approved+edited, rejected -> Undo, loaded rows are locked", () => {
    const run = load();
    const ae = text(rowHtml(run, { review: "approved", edited: true }));
    expect(ae).toContain("Approved");
    expect(ae).toContain("Edited");
    expect(text(rowHtml(run, { edited: true }))).toContain("Edited");
    const rej = rowHtml(run, { review: "rejected" });
    expect(text(rej)).toContain("Rejected");
    expect(rej).toContain('data-review="pending">Undo<');
    const loaded = rowHtml(run, { review: "approved", load_status: "uploaded" });
    expect(text(loaded)).toContain("Loaded");
    expect(loaded).not.toContain("<textarea");
    expect(loaded).not.toContain('type="checkbox"');
    expect(rowHtml(run, {}, "({ reviewable: false, sel: new Set(), saved: new Set() })")).not.toContain("<textarea");
  });

  it("tabs, counts strip, pager, bulk bar and URL state", () => {
    const run = load();
    const counts = { all: 6000, loadable: 2214, excluded: 3786, approved: 1240, rejected: 12, edited: 31, loaded: 0 };
    expect(text(String(run(`czTabsHtml(${JSON.stringify(counts)}, "loadable")`)))).toBe("All Loadable 2,214 Excluded 3,786 Approved 1,240 Rejected 12 Edited 31");
    expect(String(run(`czTabsHtml({}, "loadable")`))).toContain('cz-tab cz-tab-on" data-filter="loadable"');
    expect(text(String(run(`czCountsHtml(${JSON.stringify(counts)})`)))).toContain("6,000 Rows 2,214 Loadable (ELV ok) 3,786 Excluded");
    const page = { ok: true, page: 1, pages: 23, per_page: 100, approvable: 963, rows: [rrow()] };
    const tbl = text(String(run(`czTableHtml(${JSON.stringify(page)}, ${UI})`)));
    expect(tbl).toContain("Page 1 of 23 · 100 rows per page");
    const bar = text(String(run(`czBulkHtml(${JSON.stringify(page)}, ${UI})`)));
    expect(bar).toContain("1 selected · 963 loadable rows in this filter not yet approved");
    expect(bar).toContain("Approve all loadable (963)");
    expect(run(`czRvQuery({ filter: "loadable", page: 3, q: "acme co" })`)).toBe("?filter=loadable&page=3&q=acme+co");
    expect(run(`czRvQuery({ filter: "all", page: 1, q: "" })`)).toBe("");
  });

  it("CZR-E2E-003 Back: tabs/pager push history, search replaces, popstate re-reads the URL", () => {
    const run = load();
    run(`globalThis.__h = []; window.location.pathname = "/customizer/cz_X"; window.history = {
      pushState: (_s, _t, h) => { __h.push(["push", String(h)]); const u = new URL(h, "http://x"); window.location.pathname = u.pathname; window.location.search = u.search; },
      replaceState: (_s, _t, h) => { __h.push(["replace", String(h)]); const u = new URL(h, "http://x"); window.location.pathname = u.pathname; window.location.search = u.search; } };
      czRv.id = "cz_X";`);
    run(`czRv.filter = "excluded"; czRvSyncUrl(true); czRv.filter = "loadable"; czRvSyncUrl(true); czRvSyncUrl(true);
      czRv.q = "acme"; czRvSyncUrl(false);`);
    expect(run("JSON.stringify(__h)")).toBe(JSON.stringify([
      ["push", "/customizer/cz_X?filter=excluded"], ["push", "/customizer/cz_X?filter=loadable"], ["replace", "/customizer/cz_X?filter=loadable&q=acme"],
    ]));
    // Back to ?filter=excluded: state comes from the URL, selection is dropped.
    run(`window.location.search = "?filter=excluded&page=2"; czRv.sel.add(5); czRvFromHistory();`);
    expect(run("JSON.stringify([czRv.filter, czRv.page, czRv.q, czRv.sel.size])")).toBe(JSON.stringify(["excluded", 2, "", 0]));
    expect(run("__h.length")).toBe(3);
  });

  it("editors start at 3 lines; a failed rows load keeps the asked-for tab and says so", () => {
    const run = load();
    expect(rowHtml(run)).toContain('<textarea class="cz-ed" rows="3"');
    expect(text(String(run(`czTableHtml({ ok: false, error: "The rows could not be loaded. Pick the tab again or reload to retry." }, ${UI})`))))
      .toBe("The rows could not be loaded. Pick the tab again or reload to retry.");
  });
});

describe("CZL load dialog + banner (mockup C, DOM-free)", () => {
  const ld = (o: Record<string, unknown>) => job({ state: "loaded", workspace: "pelicaniq", load_state: "done", ...o, load: {
    run: 1, campaign_id: "c1", campaign_name: "PLQ · BuiltWith · Nov", requested_by: "pedro@westpeak.example", requested_at: ago(4),
    finished_at: ago(0), uploaded: 1612, skipped: 48, failed: 0, ...(o.load as object | undefined) } });
  it("banner: loaded / partial / loading / failed, campaign name escaped", () => {
    const run = load();
    const b = (o: Record<string, unknown>) => String(run(`czLoadBanner(${JSON.stringify(ld(o))}, ${NOW})`));
    expect(text(b({}))).toMatch(/^Loaded 1,612 into “PLQ · BuiltWith · Nov” · skipped 48 already in pelicaniq · 0 failed Requested by pedro@ .* · finished /);
    expect(b({})).toContain("cz-banner-ok");
    expect(b({ load_state: "partial", load: { failed: 500 } })).toContain("cz-banner-warn");
    expect(text(b({ load_state: "partial", load: { failed: 500 } }))).toContain("500 failed — Load again retries them");
    expect(text(b({ load_state: "queued" }))).toMatch(/^Loading into “PLQ · BuiltWith · Nov”…/);
    expect(text(b({ load_state: "failed", error: "instantly_scope_missing" }))).toContain("leads:create scope");
    expect(b({ load: { campaign_name: "<img src=x onerror=alert(1)>" } })).not.toContain("<img");
    expect(run(`czLoadBanner(${JSON.stringify(job({ load_state: null }))}, ${NOW})`)).toBe("");
  });

  it("dialog: workspace line, campaigns with chips, preview, count, confirm gated on a pick", () => {
    const run = load();
    const data = { ok: true, workspace: "pelicaniq", profile_label: "PLQ", to_send: 1660, campaigns: [
      { id: "c1", name: "PLQ · BuiltWith · Nov", status: 1, status_label: "Active" }, { id: "c2", name: "PLQ <b>x</b>", status: 0, status_label: "Draft" }] };
    const dlg = (o: Record<string, unknown>) => String(run(`czLoadDialogHtml(${JSON.stringify({ data, search: "", sel: null, preview: null, err: "", ...o })}, ${JSON.stringify(job())})`));
    const none = dlg({});
    expect(text(none)).toContain("Workspace pelicaniq (from profile PLQ). Emails already in this workspace are skipped.");
    expect(text(none)).toContain("1,660 approved, loadable leads will be sent. Catch-all and unverified rows are never loaded.");
    expect(none).toMatch(/cz-load-go" type="button" disabled>Load 1,660 leads/);
    expect(none).toContain("PLQ &lt;b&gt;x&lt;/b&gt;");
    expect(text(none)).toContain("Active");
    expect(text(none)).toContain("Draft");
    const picked = dlg({ sel: "c1", preview: { subject: "quick idea for Acme Co", body: "Hi Jane,\nsaw Acme" } });
    expect(picked).toMatch(/cz-load-go" type="button">Load 1,660 leads/);
    expect(picked).toContain('aria-selected="true" data-camp="c1"');
    expect(text(picked)).toContain("Subject: quick idea for Acme Co Hi Jane, saw Acme");
    expect(text(dlg({ data: null, listErr: "instantly_unavailable" }))).toContain("Instantly didn&#39;t answer");
    // Campaign list down: the server still sends to_send, so the count is real.
    const down = dlg({ data: null, listErr: "instantly_unavailable", toSend: 501 });
    expect(text(down)).toContain("501 approved, loadable leads will be sent.");
    expect(down).toMatch(/cz-load-go" type="button" disabled>Load 501 leads/);
  });

  it("bulk bar: Load to Instantly… only with approved rows and no running load", () => {
    const run = load();
    const page = { ok: true, approvable: 0, counts: { approved: 3 }, rows: [] };
    const bar = (j: Record<string, unknown>, c = page) => String(run(`czBulkHtml(${JSON.stringify(c)}, ({ reviewable: true, sel: new Set(), job: ${JSON.stringify(j)} }))`));
    expect(bar(job({ state: "ready" }))).toMatch(/cz-load-open">Load to Instantly…/);
    expect(bar(job({ state: "ready", load_state: "running" }))).toMatch(/cz-load-open" disabled>Loading…/);
    expect(bar(job({ state: "ready" }), { ...page, counts: { approved: 0 } })).toMatch(/cz-load-open" disabled>/);
  });
});
