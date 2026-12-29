// UX-* for TASK-004-008 -- SDR Ops -> Bookings, public/bookings.js, as drawn.
//
// The server (src/bookingsadmin.ts) decides every state, label, PT time and
// the steps a retry still runs; these cases pin that the screen REPEATS
// them: pills from `state` only, the never-delivered guidance only when
// `ever_received` is false, the Retry dialog listing exactly
// `steps.unfinished`, both 409s in plain words, one 60 s timer.
//
// Two harnesses, the sdrops.ui pattern: load() runs app.js + bookings.js in
// a bare node:vm context for the DOM-free render helpers, and bootSpa()
// (helpers/spa.ts) drives the routed screen with a fake DOM and clock.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";
import { SCRIPTS } from "./helpers/scripts";


/** Bare vm (no DOM): counts lookups so UX-SHELL-003 can prove none at load. */
function load(files = ["app.js", "bookings.js"]) {
  let dom = 0;
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: { querySelector: () => { dom += 1; return null; }, querySelectorAll: () => { dom += 1; return []; }, addEventListener() {}, body: {} },
    window: { addEventListener() {}, location: { pathname: "/bookings", search: "" } },
  });
  const counts: Record<string, number> = {};
  for (const f of files) {
    const before = dom;
    vm.runInContext(fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8"), ctx, { filename: f });
    counts[f] = dom - before;
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { id: 1, email: "pedro@westpeak.example", role: "admin", name: "Pedro", client_id: null }`);
  return { run, counts };
}

/** A helper call with JSON args, as a string. */
function html(fn: string, ...args: unknown[]): string {
  return String(load().run(`${fn}(${args.map((a) => JSON.stringify(a)).join(", ")})`));
}
const text = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1").trim();

type Row = Record<string, unknown>;
const steps = (o: Row = {}) => ({ stage: null, stage_label: "Qualified", owner: null, activity: null, note: null, slack: null, unfinished: [], ...o });
/** A row as GET /api/bookings serves it (handoff 007 contract). */
const row = (o: Row = {}): Row => ({
  id: 412, kind: "created", kind_detail: "self", state: "done", settling: false,
  received_at: "2026-10-30T16:58:02.000Z", received_pt: "Oct 30, 9:58 AM", processed_at: null, next_attempt_at: null, next_attempt_pt: null,
  route: "outbound", route_label: "Outbound", source: "self", event_name: "Outbound demo", start_time: "2026-11-05T17:00:00Z",
  start_pt: "Thu Nov 5, 9:00 AM PT", lead: { name: "Dana Whitfield", email: "dana@harborbakeryco.com" },
  deal: { id: 802246, url: "https://example-co.pipedrive.com/deal/802246", match: "email", match_label: "email match" },
  no_deal_label: null, candidate_deal_ids: [], ae: { email: "mark.ratner@westpeak.example", known: true, name: "Mark Rattée" },
  steps: steps({ stage: "moved", owner: "set", activity: "created", slack: "posted" }),
  slack_channel: "C0EXAMPL013", slack_label: "#sdr-westpeak-client-demo-bookings", cancel: null,
  attempts: 1, last_error: null, warnings: [], retry_blocked: null, ...o,
});
const config = (slack: Record<string, boolean> = {}, o: Row = {}) => {
  const s = { outbound: true, plq: true, inlume: true, no_deal: true, ...slack };
  const label: Record<string, string> = { outbound: "Outbound", plq: "PLQ", inlume: "Inlume", no_deal: "No-deal" };
  const missing = Object.keys(s).filter((k) => !s[k as keyof typeof s]);
  return { signing_key: true, calendly_token: true, pipedrive_token: true, slack: s,
    slack_missing: missing.map((k) => ({ key: k, label: label[k], secret: `SLACK_WEBHOOK_BOOKINGS_${k.toUpperCase()}` })), ...o };
};
const page = (o: Row = {}): Row => ({
  ok: true, generated_at: "2026-10-30T17:04:11.000Z", last_received_at: "2026-10-30T17:01:11.000Z", last_received_pt: "Oct 30, 10:01 AM",
  ever_received: true, filters: { status: "all", days: 7, route: "all", limit: 100 }, max_attempts: 6, config: config(),
  counts: { done: 9, no_deal: 2, ignored: 31, pending: 0, failed: 0 },
  counts_window: { done: "24h", no_deal: "24h", ignored: "24h", pending: "open", failed: "open" }, more: false, rows: [row()], ...o,
});
const EMPTY = page({ last_received_at: null, last_received_pt: null, ever_received: false, rows: [], counts: { done: 0, no_deal: 0, ignored: 0, pending: 0, failed: 0 } });
const FAILED = row({ id: 77, state: "failed", attempts: 3, lead: { name: "Olivia Grant", email: "olivia@grantco.com" },
  deal: { id: 802220, url: "https://example-co.pipedrive.com/deal/802220", match: "email", match_label: "email match" },
  steps: steps({ stage: "moved", owner: "set", unfinished: ["activity", "slack"] }), last_error: "pipedrive_400: due_date invalid (terminal)" });

/** A list answer whose `filters` echo the request, as the server's do. */
const echo = (o: Row = {}) => (c: Call): Resp => {
  const q = new URL(c.url, "https://x").searchParams;
  return { status: 200, body: page({ filters: { status: q.get("status"), days: Number(q.get("days")), route: q.get("route"), limit: 100 }, ...o }) };
};

/** The screen routed at `url`; every /api/bookings GET answers `list()`. */
async function screen(url: string, list: (c: Call) => Resp, post: (c: Call) => Resp = () => ({ status: 200, body: { ok: true, id: 77, state: "pending" } })) {
  const s = await bootSpa(url, SCRIPTS.slice(1), (c) => (c.method === "POST" ? post(c) : list(c)));
  // The fake DOM keeps each container's own markup, so read the three regions.
  const root = () => ["#bk-top", "#bk-filters", "#bk-body"].map((sel) => s.dom.one(sel)?.innerHTML ?? "").join("");
  const seg = (key: string) => s.dom.query("[data-bk-status]").find((b) => b.dataset.bkStatus === key)!;
  const dialog = () => s.dom.one("#bk-dialog")!.innerHTML;
  return { ...s, root, seg, dialog, bookingGets: () => s.gets("/api/bookings"), posts: () => s.calls.filter((c) => c.method === "POST") };
}

describe("UX-SHELL: rail, route and load", () => {
  it("UX-SHELL-001 (BKUI-U-001): Bookings opens by link and is in nobody's rail", () => {
    const { run } = load();
    const admin = String(run(`rail("bookings")`));
    const hrefs = [...admin.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toContain("/mailboxes");
    expect(hrefs).not.toContain("/bookings");
    run(`state.me.role = "member"; state.me.client_id = 583`);
    expect(String(run(`rail("")`))).not.toContain("/bookings");
  });

  it("UX-SHELL-002 (BKUI-U-002): a member on /bookings gets Forbidden and no data is requested", async () => {
    const s = await screen("/nowhere", () => ({ status: 200, body: page() }));
    s.run(`state.me.role = "member"; state.me.client_id = 583`);
    s.run(`navigate("/bookings")`);
    await s.clock.flush();
    const main = s.dom.one("main")!.innerHTML;
    expect(main).toContain("Not authorized");
    expect(main).toContain("You don’t have access to Bookings");
    expect(s.bookingGets()).toEqual([]);
    expect(s.clock.live()).toBe(0);
  });

  it("UX-SHELL-003 (BKUI-U-009): wired into screensMissing(), index.html and routeNow(); bookings.js touches no DOM at load", () => {
    const without = load(SCRIPTS.filter((f) => f !== "bookings.js"));
    expect(without.run("screensMissing()")).toBe(true);
    const all = load(SCRIPTS);
    expect(all.run("screensMissing()")).toBe(false);
    expect(all.counts["bookings.js"]).toBe(0);
    const index = fs.readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
    const tags = [...index.matchAll(/<script ([^>]*)><\/script>/g)].map((m) => (m[1].match(/src="\/([^"]+)"/) || [])[1]);
    expect(tags).toEqual(SCRIPTS);
    expect(index).toMatch(/<script defer src="\/bookings.js"><\/script>/);
  });
});

describe("UX-A: empty first load (mockup A)", () => {
  it("UX-A-001/003 (BKUI-U-005): 'Last event received: never', 'Refreshes every 60 s', five tiles at 0, filters on All / All / 7 days", async () => {
    const s = await screen("/bookings", () => ({ status: 200, body: EMPTY }));
    const t = text(s.root());
    expect(t).toContain("Calendly Bookings");
    expect(s.root()).toContain('Last event received: <b class="bk-never">never</b>');
    expect(t).toContain("Refreshes every 60 s");
    const tiles = [...s.root().matchAll(/<div class="bk-tile bk-tile-\w+"><b>([^<]*)<\/b><span>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);
    expect(tiles).toEqual([["0", "Done · 24 h"], ["0", "No deal · 24 h"], ["0", "Pending / retrying"], ["0", "Failed"], ["0", "Ignored (not a demo page)"]]);
    expect(s.seg("all").getAttribute("aria-pressed")).toBe("true");
    expect(s.dom.query("[aria-pressed]").filter((b) => b.getAttribute("aria-pressed") === "true")).toHaveLength(1);
    expect(s.root()).toMatch(/<select id="bk-route"><option value="all" selected>All<\/option>/);
    expect(s.root()).toMatch(/<option value="7" selected>7 days<\/option>/);
    expect(s.bookingGets().map((c) => c.url)).toEqual(["/api/bookings?status=all&days=7&route=all"]);
  });

  it("UX-A-002: with every secret set the six chips are green and there is no warning strip", () => {
    const out = html("bkConfigHtml", config()) + html("bkSlackStripHtml", config());
    expect(text(out)).toBe("Signing key set Calendly token set Slack · Outbound Slack · PLQ Slack · Inlume Slack · No-deal");
    expect(out).not.toContain("is-missing");
    expect(out).not.toContain("Pipedrive token");
  });

  it("UX-A-004 (BKUI-U-005): the empty card explains the test booking and the subscription check", async () => {
    const s = await screen("/bookings", () => ({ status: 200, body: EMPTY }));
    const t = text(s.root());
    expect(t).toContain("No booking events in the last 7 days");
    expect(t).toContain("Calendly has not delivered any event yet.");
    expect(t).toContain("calendly.com/demos-example");
    expect(t).toContain("GET /webhook_subscriptions (DEPLOY.md)");
    expect(text(html("bkEmptyHtml", EMPTY, { status: "all", days: 1, route: "all" }))).toContain("No booking events in the last 24 hours");
  });

  it("UX-A-005 (GAP-ADM-2): a filter that hides every row never claims Calendly never delivered", async () => {
    const s = await screen("/bookings?status=failed", () => ({ status: 200, body: page({ rows: [], filters: { status: "failed", days: 7, route: "all" } }) }));
    const t = text(s.root());
    expect(t).toContain("No events match these filters");
    expect(t).not.toContain("Calendly has not delivered");
    expect(t).not.toContain("never");
  });
});

describe("UX-C: pending and retrying rows (mockup C)", () => {
  it("UX-C-001 (BKUI-U-003): a row in its settle window reads 'matching…' and 'Waiting out the 60 s settle window'", () => {
    const r = row({ state: "pending", settling: true, attempts: 0, deal: null, ae: null, steps: steps({ unfinished: ["match", "stage", "owner", "activity", "slack"] }) });
    const out = html("bkRow", r, 6);
    expect(text(out)).toContain("matching…");
    expect(text(out)).toContain("Waiting out the 60 s settle window");
    expect(out).toContain('<span class="pill pill-pending" data-state="pending">pending</span>');
    expect(out).not.toContain("bk-retry");
  });

  it("UX-C-002/003 (BKUI-U-010, BKUI-U-012): a retrying row shows the error, attempt n of 6 and the server's next try; the 429 tooltip explains the ladder; agent chip + booking row", () => {
    const r = row({ state: "retrying", kind_detail: "agent", attempts: 2, last_error: "pipedrive_429", next_attempt_pt: "2:33 PM",
      deal: { id: 802181, url: "https://example-co.pipedrive.com/deal/802181", match: "booking_row", match_label: "booking row" },
      steps: steps({ unfinished: ["stage", "owner", "activity", "slack"] }) });
    const out = html("bkRow", r, 6);
    expect(out).toContain(">pipedrive_429 · attempt 2 of 6 · next try 2:33 PM</div>");
    expect(out).toMatch(/title="Pipedrive&#39;s daily budget is spent\. The row retries on the 1-5-15-60-360 min ladder\. Nothing is written twice\."/);
    expect(text(out)).toContain("stage … · owner … · activity …");
    expect(text(out)).toContain("created · agent");
    expect(text(out)).toContain("802181 ↗ booking row");
    expect(out).toContain("pill-pending");
  });

  it("UX-C-004 (EC-18): 'Last event received: 40 s ago' is server time, whatever the browser clock says; Pending is the lit filter", async () => {
    const body = page({ generated_at: "2026-10-30T21:41:40.000Z", last_received_at: "2026-10-30T21:41:00.000Z", filters: { status: "pending", days: 7, route: "all" } });
    const s = await screen("/bookings?status=pending", () => ({ status: 200, body }));
    s.run("Date.now = () => 0");
    await s.clock.advance(60000);
    expect(text(s.root())).toContain("Last event received: 40 s ago");
    expect(s.seg("pending").getAttribute("aria-pressed")).toBe("true");
    expect(s.bookingGets()[0].url).toBe("/api/bookings?status=pending&days=7&route=all");
  });
});

describe("UX-D: the audit list (mockup D)", () => {
  it("UX-D-001: a done booking shows received time, lead, company, demo time, deal link, AE, steps, Slack and a green pill", () => {
    const out = html("bkRow", row(), 6);
    const cells = [...out.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => text(m[1]));
    expect(cells).toEqual(["Oct 30, 9:58 AM created · self", "Dana Whitfield dana@harborbakeryco.com", "Outbound", "Thu Nov 5, 9:00 AM",
      "802246 ↗ email match", "Mark Rattée", "stage → Qualified · owner set · VIP DEMO created", "posted #sdr-westpeak-client-demo-bookings", "done"]);
    expect(out).toContain('<a class="bk-deal" href="https://example-co.pipedrive.com/deal/802246" target="_blank" rel="noopener noreferrer">');
    expect(out).toContain("pill-ready");
  });

  it("UX-D-002: match labels come from the server; a no-deal row names the pipeline and says nothing was written", () => {
    for (const label of ["domain match", "booking row", "from booking"]) {
      expect(text(html("bkDealCell", row({ deal: { id: 1, url: "https://example-co.pipedrive.com/deal/1", match_label: label } })))).toBe("1 ↗ " + label);
    }
    const nd = html("bkRow", row({ state: "no_deal", deal: null, no_deal_label: "no open deal in PLQ Outbound", route_label: "PLQ Outbound", steps: steps({ slack: "posted" }) }), 6);
    expect(text(nd)).toContain("no open deal in PLQ Outbound");
    expect(text(nd)).toContain("nothing written");
    expect(nd).toContain('<span class="pill pill-pending" data-state="no_deal">no deal</span>');
  });

  it("UX-D-003: an unknown AE and an unchanged owner are amber; Inlume reads 'Qualified 20%'", () => {
    const out = html("bkRow", row({ ae: { email: "ana.p@westpeak.example", known: false, name: "Ana P" },
      steps: steps({ stage: "moved", stage_label: "Qualified 20%", owner: "skipped_unknown_ae", activity: "created", slack: "posted" }) }), 6);
    expect(out).toContain('<span class="bk-amber">unknown</span><div class="bk-sub">ana.p@westpeak.example</div>');
    expect(out).toContain('owner <b class="bk-warn">unchanged</b>');
    expect(text(out)).toContain("stage → Qualified 20%");
  });

  it("UX-D-004: a cancellation row shows the canceled chip, who cancelled and 'VIP DEMO done · note added'", () => {
    const out = html("bkRow", row({ kind: "canceled", kind_detail: "invitee", steps: steps({ activity: "marked_done", note: "added", slack: "posted" }) }), 6);
    expect(out).toContain('<span class="bk-kind bk-kind-canceled">canceled</span>');
    expect(text(out)).toContain("canceled · invitee");
    expect(text(out)).toContain("VIP DEMO done · note added");
  });
});

describe("UX-D: URL filters, escaping, pills, polling", () => {
  it("UX-D-005 (IE-11, EC-04): filters live in the URL; a deep link reaches the API, a click pushes a new URL, bad values fall back", async () => {
    const s = await screen("/bookings?status=failed&days=30&route=plq", echo());
    expect(s.bookingGets().map((c) => c.url)).toEqual(["/api/bookings?status=failed&days=30&route=plq"]);
    expect(s.root()).toMatch(/<option value="plq" selected>/);
    expect(s.root()).toMatch(/<option value="30" selected>/);
    s.seg("done").fire("click");
    await s.clock.flush();
    expect(s.location.pathname + s.location.search).toBe("/bookings?status=done&days=30&route=plq");
    const days = s.dom.one("#bk-days")!;
    days.value = "7";
    days.fire("change");
    await s.clock.flush();
    expect(s.location.search).toBe("?status=done&route=plq");
    expect(s.bookingGets().map((c) => c.url).slice(1)).toEqual(["/api/bookings?status=done&days=30&route=plq", "/api/bookings?status=done&days=7&route=plq"]);
    expect(s.clock.live()).toBe(1);

    const bad = await screen("/bookings?status=bogus&days=9&route=%3Cx%3E", echo());
    expect(bad.location.pathname + bad.location.search).toBe("/bookings");
    expect(bad.bookingGets()[0].url).toBe("/api/bookings?status=all&days=7&route=all");
  });

  it("UX-D-005: the server's applied filters correct a stale URL (handoff 007 `filters`)", async () => {
    const s = await screen("/bookings?status=ignored", () => ({ status: 200, body: page({ filters: { status: "all", days: 7, route: "all" } }) }));
    expect(s.location.pathname + s.location.search).toBe("/bookings");
    expect(s.seg("all").getAttribute("aria-pressed")).toBe("true");
  });

  it("UX-D-006 (BKUI-U-004, EC-16): hostile text in every server string renders as plain text", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const out = html("bkRow", row({ state: "failed", lead: { name: evil, email: evil }, route_label: evil, start_pt: evil, received_pt: evil, kind_detail: evil,
      deal: { id: evil, url: 'javascript:alert(1)"', match_label: evil }, ae: { known: false, email: evil, name: evil }, last_error: evil,
      slack_label: evil, steps: steps({ stage: "moved", stage_label: evil, owner: "set", activity: evil, slack: "posted", unfinished: [] }) }), 6) +
      html("bkRetryDialogHtml", row({ lead: { name: evil }, route_label: evil, steps: steps({ unfinished: [evil] }) }), evil) +
      html("bkSlackStripHtml", { slack_missing: [{ key: "x", label: evil, secret: evil }] }) +
      html("bkRow", row({ state: "no_deal", deal: null, no_deal_label: evil }), 6);
    expect(out).not.toMatch(/<img/i);
    expect(out).not.toContain("javascript:");
    expect(out).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("UX-D-007 (BKUI-U-003, EC-18): the pill comes from `state` alone, never from the clock; ignored is grey", () => {
    const { run } = load();
    const pills = (r: Row) => String(run(`bkRow(${JSON.stringify(r)}, 6)`)).match(/class="pill (pill-\w+)"/)![1];
    const want: Record<string, string> = { done: "pill-ready", no_deal: "pill-pending", pending: "pill-pending", retrying: "pill-pending", failed: "pill-dead", ignored: "pill-muted" };
    const stale = { next_attempt_at: "2020-01-01T00:00:00Z", received_at: "2020-01-01T00:00:00Z" };
    const before = Object.keys(want).map((st) => String(run(`bkRow(${JSON.stringify(row({ state: st, ...stale }))}, 6)`)));
    for (const st of Object.keys(want)) expect(pills(row({ state: st, ...stale }))).toBe(want[st]);
    run("Date.now = () => 4e12; Date.prototype.getTime = function () { return 4e12; }");
    expect(Object.keys(want).map((st) => String(run(`bkRow(${JSON.stringify(row({ state: st, ...stale }))}, 6)`)))).toEqual(before);
  });

  it("UX-D-008 (IE-10, EC-23): one 60 s timer, re-mounts do not stack it, and leaving the screen stops it", async () => {
    const s = await screen("/bookings", () => ({ status: 200, body: page() }));
    expect(s.clock.live()).toBe(1);
    expect(s.bookingGets()).toHaveLength(1);
    await s.clock.advance(59000);
    expect(s.bookingGets()).toHaveLength(1);
    await s.clock.advance(1000);
    expect(s.bookingGets()).toHaveLength(2);
    s.run(`navigate("/bookings?status=done")`);
    s.run(`navigate("/bookings")`);
    await s.clock.flush();
    expect(s.clock.live()).toBe(1);
    const n = s.bookingGets().length;
    s.run(`navigate("/nowhere")`);
    expect(s.clock.live()).toBe(0);
    await s.clock.advance(180000);
    expect(s.bookingGets()).toHaveLength(n);
  });
});

describe("UX-G: failed row, Retry and the missing-secret strip (mockup G)", () => {
  it("UX-G-001/002 (BKUI-U-008): a missing Slack secret is an amber chip plus one strip naming it; several are all named", () => {
    const one = html("bkConfigHtml", config({ inlume: false })) + html("bkSlackStripHtml", config({ inlume: false }));
    expect(one).toContain('<span class="bk-chip is-missing"><span class="bk-dot" aria-hidden="true"></span>Slack · Inlume: secret not set</span>');
    expect(text(one)).toContain("Inlume cards are not being posted. SLACK_WEBHOOK_BOOKINGS_INLUME is not set. Pipedrive updates still run. The affected rows show slack: unconfigured.");
    const two = text(html("bkSlackStripHtml", config({ plq: false, no_deal: false })));
    expect(two).toContain("PLQ and No-deal cards are not being posted. SLACK_WEBHOOK_BOOKINGS_PLQ and SLACK_WEBHOOK_BOOKINGS_NO_DEAL are not set.");
  });

  it("UX-G-003 (BKUI-U-007): a failed row has the red pill, its terminal error and Retry; no other state has Retry; a cancelled-after row cannot retry", () => {
    const out = html("bkRow", FAILED, 6);
    expect(out).toContain("pill-dead");
    expect(out).toContain('<div class="bk-err">pipedrive_400: due_date invalid (terminal)</div>');
    expect(out).toContain('<button class="btn-ghost bk-retry" type="button" data-bk-retry="77">Retry</button>');
    expect(text(out)).toContain("stage → Qualified · owner set · VIP DEMO failed");
    for (const st of ["done", "no_deal", "pending", "retrying", "ignored"]) expect(html("bkRow", row({ state: st }), 6)).not.toContain("bk-retry");
    const blocked = html("bkRow", { ...FAILED, retry_blocked: "cancelled_after" }, 6);
    expect(blocked).toContain('<button class="btn-ghost bk-retry" type="button" disabled>Retry</button>');
    expect(blocked).not.toContain("data-bk-retry");
    expect(text(blocked)).toContain("This booking was cancelled after it failed; retrying it would create a VIP DEMO nobody closes.");
  });

  it("UX-G-004 (BKUI-U-011): the dialog names the booking and lists only the unfinished steps", async () => {
    const s = await screen("/bookings", () => ({ status: 200, body: page({ rows: [FAILED] }) }));
    s.dom.one("[data-bk-retry]")!.fire("click");
    const t = text(s.dialog());
    expect(t).toContain("Retry this booking?");
    expect(t).toContain("Olivia Grant · Outbound · deal 802220");
    expect(t).toContain("Outbound Deck will retry only the steps that did not finish: VIP DEMO activity and Slack card. The stage and owner are already done and won’t be written again.");
    expect(s.active().className).toContain("bk-cancel");
  });

  it("UX-G-005 (GAP-8): with nothing finished the dialog claims nothing is done and draws no 'deal null'", () => {
    const t = text(html("bkRetryDialogHtml", row({ state: "failed", deal: null, route_label: null, steps: steps({ unfinished: ["match", "stage", "owner", "activity", "slack"] }) })));
    expect(t).toContain("Dana Whitfield");
    expect(t).not.toMatch(/deal (null|undefined)|· ·|already done/);
    expect(t).toContain("deal match, stage, owner, VIP DEMO activity and Slack card.");
  });

  it("UX-G-006 (BKUI-U-007, EC-24): Retry now sends ONE request however often pressed, re-reads once, and the row turns pending", async () => {
    let body = page({ rows: [FAILED] });
    const s = await screen("/bookings", () => ({ status: 200, body }));
    s.dom.one("[data-bk-retry]")!.fire("click");
    body = page({ rows: [{ ...FAILED, state: "pending", attempts: 0, last_error: null }] });
    const confirm = s.dom.one(".bk-confirm")!;
    confirm.fire("click");
    confirm.fire("click");
    await s.clock.flush();
    expect(s.posts().map((c) => c.url)).toEqual(["/api/admin/bookings/77/retry"]);
    expect(s.bookingGets()).toHaveLength(2);
    expect(s.dialog()).toBe("");
    expect(s.root()).toContain('data-state="pending"');
    expect(s.root()).not.toContain("data-bk-retry");
    expect(text(s.root())).toContain("Retry queued for Olivia Grant.");
  });
});

describe("UX-G: Retry outcomes, poll pause, Slack column", () => {
  async function retryWith(answer: Resp) {
    const s = await screen("/bookings", () => ({ status: 200, body: page({ rows: [FAILED] }) }), () => answer);
    s.dom.one("[data-bk-retry]")!.fire("click");
    s.dom.one(".bk-confirm")!.fire("click");
    await s.clock.flush();
    return s;
  }

  it("UX-G-007 (CSR-06): 409 not_failed reads 'Already being processed' and re-reads once", async () => {
    const s = await retryWith({ status: 409, body: { ok: false, error: "not_failed", state: "retrying" } });
    expect(s.dialog()).toBe("");
    expect(text(s.root())).toContain("Already being processed: Olivia Grant is no longer failed (now retrying), so nothing was retried.");
    expect(s.dom.one("#bk-live")!.textContent).toContain("Already being processed");
    expect(s.bookingGets()).toHaveLength(2);
  });

  it("UX-G-007 (GAP-RETRY-CANCEL): 409 cancelled_after says why in plain words", async () => {
    const s = await retryWith({ status: 409, body: { ok: false, error: "cancelled_after", canceled_id: 78 } });
    expect(text(s.root())).toContain("This booking was cancelled after it failed; retrying it would create a VIP DEMO nobody closes. Nothing was retried.");
  });

  it("UX-G-007 (EC-06): a 503 keeps the dialog open with the error and Retry now usable again", async () => {
    const s = await retryWith({ status: 503, body: { ok: false, error: "bookings_unavailable" } });
    expect(text(s.dialog())).toContain("Not retried: bookings_unavailable. Try again in a minute.");
    expect(s.dom.one(".bk-confirm")!.disabled).toBe(false);
    expect(s.bookingGets()).toHaveLength(1);
    s.dom.one(".bk-confirm")!.fire("click");
    await s.clock.flush();
    expect(s.posts()).toHaveLength(2);
  });

  it("UX-G-008 (ST-13, CSR-05): the poll pauses while the dialog is open, then one GET on close", async () => {
    const s = await screen("/bookings", () => ({ status: 200, body: page({ rows: [FAILED] }) }));
    s.dom.one("[data-bk-retry]")!.fire("click");
    await s.clock.advance(180000);
    expect(s.bookingGets()).toHaveLength(1);
    expect(s.dialog()).toContain("Retry this booking?");
    s.dom.one(".bk-cancel")!.fire("click");
    await s.clock.flush();
    expect(s.dialog()).toBe("");
    expect(s.bookingGets()).toHaveLength(2);
    expect(s.posts()).toEqual([]);
    await s.clock.advance(60000);
    expect(s.bookingGets()).toHaveLength(3);
  });

  it("UX-G-009 (EC-13/14): a card skipped for a missing secret reads 'unconfigured'; other unset secrets are amber chips", () => {
    expect(text(html("bkSlackCell", row({ steps: steps({ slack: "unconfigured" }) })))).toBe("unconfigured");
    expect(text(html("bkSlackCell", row({ steps: steps({ slack: "failed_404" }) })))).toBe("not posted Slack answered 404");
    const chips = html("bkConfigHtml", config({}, { signing_key: false, calendly_token: false, pipedrive_token: false }));
    expect(text(chips)).toContain("Signing key not set Calendly token not set Pipedrive token: not set");
    expect(chips.match(/is-missing/g)).toHaveLength(3);
  });
});

describe("UX-OUT: outages", () => {
  it("UX-OUT-001 (BKUI-U-006): a 503 paints the degraded panel and the next good poll restores the list", async () => {
    let down = true;
    const s = await screen("/bookings", () => (down ? { status: 503, body: { ok: false, error: "bookings_unavailable" } } : { status: 200, body: page() }));
    expect(s.root()).toContain('data-error="bookings_unavailable"');
    expect(text(s.root())).toContain("Bookings unavailable");
    expect(s.dom.one("#bk-filters")).not.toBeNull();
    down = false;
    await s.clock.advance(60000);
    expect(s.root()).not.toContain("bk-degraded");
    expect(text(s.root())).toContain("Dana Whitfield");
  });

  it("UX-OUT-002 (EC-19/20): a network failure says so, not a blank screen; a 401 goes to sign-in", async () => {
    const s = await bootSpa("/bookings", SCRIPTS.slice(1), () => Promise.reject(new TypeError("Failed to fetch")));
    await s.clock.flush();
    expect(text(s.dom.one("#bk-body")!.innerHTML)).toContain("Can’t reach Outbound Deck");
    s.respond(() => ({ status: 401, body: { ok: false, error: "unauthenticated" } }));
    await s.clock.advance(60000);
    expect(s.replaced).toEqual(["/signin?next=%2Fbookings"]);
  });
});
