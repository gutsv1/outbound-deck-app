// DIR-UI-* for TASK-004-014 -- the Fleet Directives screen as it is actually
// drawn, in public/directives.js.
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
//
// The directive is admin-supplied text posted into production orchestrator
// sessions. The server (src/directives.ts) owns every policy decision --
// availability, cooldown, the daily cap, the byte limit -- and this file pins
// that the browser REPEATS those verdicts faithfully: a blocked target is
// disabled with the server's reason, the confirmation quotes the exact text
// and the real agent list, the history shows the server's error strings
// escaped. A screen that disagrees with the server here collects consent for
// something that will not happen.
//
// ── HOW IT RUNS THE BROWSER CODE ────────────────────────────────────────────
//
// The agents.ui.test.ts pattern: public/directives.js is a plain script in a
// shared global scope, so it is loaded into a node:vm context with app.js and
// status.js beneath it. THE REAL HELPERS COME WITH THEM -- esc(), nfmt() and
// agoFromMinutes() are the shipped implementations. boot() parks on a fetch
// that never settles. The render functions build HTML STRINGS and take no DOM.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/** Counts DOM lookups so DIR-UI-011 can prove the file touches none at load. */
function load(): { run: (expr: string) => unknown; domCalls: () => number } {
  let dom = 0;
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    fetch: () => new Promise(() => {}),
    document: {
      querySelector: () => { dom += 1; return null; },
      querySelectorAll: () => { dom += 1; return []; },
      addEventListener() {},
      body: {},
    },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "" } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, {
      filename: file,
    });
  }
  return { run: (expr: string) => vm.runInContext(expr, ctx), domCalls: () => dom };
}

/** Fresh per call: dirUi is module state. */
function render(expr: string, vars: Record<string, unknown> = {}): string {
  const { run } = load();
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  for (const [k, v] of Object.entries(vars)) run(`globalThis.${k} = ${JSON.stringify(v)}`);
  return String(run(expr));
}

const LIMITS = { cooldown_minutes: 10, daily_cap: 20, sent_today: 3, max_bytes: 4096 };
const LANES = ["westi", "saleout", "salein", "bry", "inlu", "plqi"];

/** A target the way GET /api/directives serves it (src/directives.ts Target). */
function target(lane: string, over: Record<string, unknown> = {}) {
  return {
    lane,
    label: lane[0].toUpperCase() + lane.slice(1),
    agent: { id: `agent-${lane}`, name: lane[0].toUpperCase() + lane.slice(1), status: "running" },
    session: { id: `sess-${lane}`, updated_at: new Date(Date.now() - 3 * 60000).toISOString() },
    available: true,
    blocked: null,
    cooldown_minutes: null,
    last: null,
    ...over,
  };
}
const fleet = () => LANES.map((l) => target(l));

// ── The composer ────────────────────────────────────────────────────────────

describe("DIR-UI: the composer counts bytes and gates Review", () => {
  it("DIR-UI-001: utf8Bytes counts UTF-8 bytes; Review is disabled at 0 and at 4,097 bytes", () => {
    const { run } = load();
    expect(run(`utf8Bytes("")`)).toBe(0);
    expect(run(`utf8Bytes("abc")`)).toBe(3);
    // Multi-byte: a euro sign is one char and three bytes, like the server's
    // DIR-U-018 case. Counting chars here would let 4,098 bytes through.
    expect(run(`utf8Bytes("€")`)).toBe(3);
    expect(run(`utf8Bytes("héllo")`)).toBe(6);
    expect(run(`utf8Bytes("€".repeat(1366))`)).toBe(4098);

    const review = (draft: string) =>
      render(`dirComposerHtml(draft, limits)`, { draft, limits: LIMITS }).match(/<button[^>]*id="dir-review"[^>]*>/)![0];
    expect(review("")).toContain("disabled");
    expect(review("a".repeat(4097))).toContain("disabled");
    expect(review("€".repeat(1366))).toContain("disabled");
    expect(review("a".repeat(4096))).not.toContain("disabled");
    expect(review("## Rules")).not.toContain("disabled");
    // No selectable target disables it too, whatever the draft says.
    expect(render(`dirComposerHtml("## Rules", limits, 0)`, { limits: LIMITS })).toMatch(/id="dir-review"[^>]*disabled/);
  });

  it("DIR-UI-010: the counter reads '1,118 / 4,096 bytes' and goes red with a helper over the limit", () => {
    const ok = render(`dirCounterHtml(1118, limits)`, { limits: LIMITS });
    expect(ok).toContain("1,118 / 4,096 bytes");
    expect(ok).not.toContain("is-over");
    const over = render(`dirCounterHtml(5000, limits)`, { limits: LIMITS });
    expect(over).toContain("is-over");
    expect(over).toContain("5,000 / 4,096 bytes");
    expect(over).toMatch(/4,096-byte limit/);
    // The textarea is empty by default: the mockup's example is a placeholder, not a prefill.
    const html = render(`dirComposerHtml("", limits)`, { limits: LIMITS });
    expect(html).toContain('placeholder="Write the rules directive in markdown…"');
    expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
    expect(html).toContain("Clear");
    expect(html).toContain("Review and send…");
  });
});

// ── The targets ─────────────────────────────────────────────────────────────

describe("DIR-UI: target rows repeat the server's verdict", () => {
  it("DIR-UI-002: each blocked value renders a disabled row with its reason text", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ blocked: "cooldown", cooldown_minutes: 6 }, "cooldown · 6 min left"],
      [{ blocked: "no_orchestrator_session", session: null }, "no orchestrator session"],
      [{ blocked: "agent_not_in_snapshot" }, "not in the fleet snapshot — Refresh"],
      [{ blocked: "agent_not_running" }, "agent not running"],
      [{ blocked: "unconfigured" }, "JetHatch key not configured"],
      [{ blocked: "daily_cap" }, "daily cap reached"],
    ];
    for (const [over, reason] of cases) {
      const html = render(`dirTargetsHtml(targets, { all: true, lanes: [] }, snap)`, {
        targets: [target("westi"), target("bry", { available: false, ...over })],
        snap: { age_minutes: 2, stale: false },
      });
      const row = html.match(/<label class="dir-target[^"]*" data-dir-row="bry">[\s\S]*?<\/label>/)![0];
      expect(row).toContain("is-blocked");
      expect(row).toMatch(/<input[^>]*disabled/);
      expect(row).not.toMatch(/<input[^>]*checked/);
      expect(row).toContain(reason);
      // The healthy row beside it is live and says when its session moved.
      const ok = html.match(/data-dir-row="westi">[\s\S]*?<\/label>/)![0];
      expect(ok).toContain("orchestrator session · updated 3 min ago");
      expect(ok).toMatch(/<input[^>]*checked/);
      expect(ok).not.toMatch(/<input[^>]*disabled/);
    }
  });

  it("DIR-UI-006: the master toggle excludes blocked targets; the preview carries the placeholder header and GATES from limits", () => {
    const targets = fleet();
    targets[1] = target("saleout", { available: false, blocked: "cooldown", cooldown_minutes: 6 });
    const html = render(`dirTargetsHtml(targets, { all: true, lanes: [] }, snap)`, {
      targets, snap: { age_minutes: 2, stale: false },
    });
    expect(html).toContain("All six SDR agents");
    expect(html).toContain("5 orchestrator sessions found");
    // F57 (fix round 4): the snapshot badge and Refresh live in the page head, green while fresh.
    const head = render(`dirHeadHtml(snap)`, { snap: { age_minutes: 2, stale: false } });
    expect(head).toContain('<span class="pill pill-ready dir-snap">Fleet snapshot 2 min old</span>');
    expect(head).toContain('data-dir-refresh="1">Refresh</button>');
    expect(html).not.toContain("data-dir-refresh");
    // Stale snapshot is said, and an absent one does not render NaN.
    expect(render(`dirHeadHtml(snap)`, { snap: { age_minutes: 47, stale: true } }))
      .toContain('<span class="pill pill-pending dir-snap">Fleet snapshot 47 min old · stale</span>');
    expect(render(`dirHeadHtml(snap)`, { snap: {} })).toContain('<span class="pill pill-muted dir-snap">No fleet snapshot</span>');
    expect(render(`dirTargetsHtml([], { all: true, lanes: [] }, {})`)).not.toMatch(/NaN|undefined/);

    // No selectable target -> Review disabled regardless of the draft.
    const blocked = LANES.map((l) => target(l, { available: false, blocked: "daily_cap" }));
    expect(render(`dirComposerHtml("## Rules", limits, dirChosen(targets, { all: true, lanes: [] }).length)`, { limits: LIMITS, targets: blocked }))
      .toMatch(/id="dir-review"[^>]*disabled/);

    // Odd numbers prove the GATES copy reads limits rather than repeating policy.
    const preview = render(`dirPreviewHtml(state.me, limits, 1118, "## Rules")`, { limits: { ...LIMITS, cooldown_minutes: 7, daily_cap: 33 } });
    expect(preview).toContain("#D-…");
    expect(preview).toContain("pedro@westpeak.example");
    expect(preview).toContain("Apply the following operating rules to the SDR process from now on. Acknowledge in this session, then continue your current cycle.");
    expect(preview).toMatch(/\n—(<\/span>)?\n## Rules/);
    expect(preview).toContain("GATES");
    expect(preview).toContain("Admin only</strong> — members get 403 <code>admin_required</code>");
    expect(preview).toContain("Confirmed</strong> — the dialog quotes the exact text and names every agent");
    expect(preview).toContain("Rate-limited</strong> — 7 min per agent after a delivered directive, 33 sends per day fleet-wide");
    expect(preview).toContain("Recorded</strong> — text, author, time and per-agent result in <code>sdr_directives</code>");
  });
});

// ── The confirmation ────────────────────────────────────────────────────────

describe("DIR-UI: the confirmation quotes the message and counts the agents", () => {
  it("DIR-UI-003: it quotes the preview, lists every agent, and reads 'Send to 5 agents' when one of six is blocked", () => {
    const targets = fleet();
    targets[3] = target("bry", { available: false, blocked: "agent_not_in_snapshot" });
    const html = render(
      `dirConfirmHtml(dirPreviewMessage(state.me, draft), dirConfirmAgents(targets, { all: true, lanes: [] }), utf8Bytes(draft))`,
      { targets, draft: "## Inbound-reply handling\n1. **A prospect reply** <resets> gates." },
    );
    expect(html).toContain("FLEET DIRECTIVE");
    expect(html).toContain("Send this directive to 5 agents?");
    expect(html).toMatch(/<button[^>]*data-dir-send="1"[^>]*>Send to 5 agents<\/button>/);
    for (const name of ["Westi", "Saleout", "Salein", "Inlu", "Plqi"]) expect(html).toContain(name);
    expect(html).toContain("Skipped: Bry (not in the fleet snapshot — Refresh)");
    expect(html).toContain("does not start that agent’s cooldown");
    expect(html).toContain("This reaches production SDR orchestrators working real Pipedrive deals.");
    // The exact message: header template, instruction, separator, body verbatim (escaped).
    const pre = html.match(/<pre class="dir-pre dir-confirm-msg">([\s\S]*?)<\/pre>/)![1];
    expect(pre).toContain("[Outbound Deck directive #D-… · from pedro@westpeak.example · ");
    expect(pre).toContain("\n—\n## Inbound-reply handling\n1. **A prospect reply** &lt;resets&gt; gates.");
    expect(html).toContain("THE EXACT MESSAGE THAT WILL BE SENT (65 BYTES + HEADER)");
  });

  it("DIR-UI-007: Cancel is there; with zero sendable agents the button is disabled and says so", () => {
    const targets = LANES.map((l) => target(l, { available: false, blocked: "cooldown", cooldown_minutes: 4 }));
    const html = render(`dirConfirmHtml("msg", dirConfirmAgents(targets, { all: true, lanes: [] }), 3)`, { targets });
    expect(html).toMatch(/<button[^>]*data-dir-close="1"[^>]*>Cancel<\/button>/);
    expect(html).toMatch(/<button[^>]*data-dir-send="1" disabled>no agents available<\/button>/);
    expect(html).toContain("Send this directive to 0 agents?");
    // A single lane pre-selected by Resend reads in the singular.
    const one = render(`dirConfirmHtml("msg", dirConfirmAgents(targets, { all: false, lanes: ["bry"] }), 3)`, { targets: fleet() });
    expect(one).toContain("Send this directive to 1 agent?");
    expect(one).toContain(">Send to 1 agent<");
    expect(one).not.toContain("Westi");
  });
});

// ── Results and history ─────────────────────────────────────────────────────

describe("DIR-UI: results and history repeat the ledger", () => {
  it("DIR-UI-008: the result shows the server's message, per-agent chips, recorded:false and the error notices", () => {
    const resp = {
      ok: true, recorded: false, directive_id: 42, message: "[Outbound Deck directive #D-42 · from pedro@westpeak.example · 2026-10-02T15:10:00.000Z]\nApply…\n—\n## Rules",
      deliveries: [
        { lane: "westi", agent_name: "Westi", ok: 1, skipped: 0, error: null },
        { lane: "bry", agent_name: "Bry", ok: 0, skipped: 0, error: "jethatch_session_not_found" },
        { lane: "inlu", agent_name: "Inlu", ok: 0, skipped: 1, error: "cooldown" },
      ],
    };
    const html = render(`dirResultHtml(resp)`, { resp });
    expect(html).toContain("SENT · D-0042");
    expect(html).toContain("[Outbound Deck directive #D-42 · from pedro@westpeak.example");
    expect(html).toContain('dl-ok">Westi<');
    expect(html).toContain('dl-dead">Bry · session closed upstream<'); // in words since 5b-4 (F135)
    expect(html).toContain('dl-muted">Inlu · cooldown<');
    expect(html).toContain("1 delivered · 1 failed · 1 cooldown");
    expect(html).toContain("Delivered but not fully recorded.");
    expect(html).toContain("Resend to Bry");
    expect(render(`dirResultHtml({ ok: true, recorded: true, directive_id: 7, delivered: 2, failed: 0, skipped: 0 })`)).not.toContain("not fully recorded");

    for (const [code, copy] of [
      ["directive_daily_cap", "daily cap is used up"],
      ["no_targets_available", "every target is blocked"],
      ["jethatch_unconfigured", "JetHatch key not configured"],
      ["directives_unavailable", "own database didn’t answer"],
    ]) {
      const notice = render(`dirResultHtml({ ok: false, error: code })`, { code });
      expect(notice).toContain("notice-bad");
      expect(notice).toContain(copy);
      expect(notice).toContain("Nothing was sent.");
    }
    // The 409 body carries targets[]; their reasons are listed.
    const held = render(`dirResultHtml(resp)`, { resp: { ok: false, error: "no_targets_available", targets: [target("westi", { available: false, blocked: "cooldown", cooldown_minutes: 9 })] } });
    expect(held).toContain("Westi: cooldown · 9 min left");
  });

  it("DIR-UI-004: history renders ok / failed / cooldown chips with the error text escaped", () => {
    const history = [{
      id: 42, author: "pedro@westpeak.example", created_at: "2026-10-02T15:10:00.000Z", target_mode: "all", targets: "all",
      body: "## Rules <b>bold</b>", excerpt: "## Rules <b>bold</b>", bytes: 20, delivered: 1, failed: 1, skipped: 1,
      deliveries: [
        { lane: "westi", agent_name: "Westi", ok: 1, skipped: 0, error: null },
        { lane: "bry", agent_name: "Bry", ok: 0, skipped: 0, error: '<img src=x onerror="alert(1)">' },
        { lane: "inlu", agent_name: "Inlu", ok: 0, skipped: 1, error: "cooldown" },
      ],
    }];
    const html = render(`dirHistoryHtml(history)`, { history });
    expect(html).toContain('dl-ok">Westi<');
    expect(html).toContain('dl-muted">Inlu · cooldown<');
    expect(html).toContain("dl-dead");
    // The upstream error string renders inert.
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("## Rules &lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<b>bold</b>");
    expect(html).toContain("D-0042");
    expect(html).toContain("pedro@westpeak.example · 2026-10-02 15:10Z · 3 agents");
    expect(render(`dirHistoryHtml([])`)).toContain("No directives yet.");
  });

  it("DIR-UI-009: the counter line, the stale-session hint, 'Resend to Bry', and the cooldown notice", () => {
    const history = [{
      id: 42, author: "pedro@westpeak.example", created_at: "2026-10-02T15:10:00.000Z", targets: "all", body: "## Rules", excerpt: "## Rules",
      delivered: 5, failed: 1, skipped: 0,
      deliveries: LANES.map((l) => ({ lane: l, agent_name: l[0].toUpperCase() + l.slice(1), ok: l === "bry" ? 0 : 1, skipped: 0, error: l === "bry" ? "jethatch_session_not_found" : null })),
    }, {
      id: 40, author: "pedro@westpeak.example", created_at: "2026-10-01T22:40:00.000Z", targets: "all", body: "x", excerpt: "x", delivered: 4, failed: 0, skipped: 2,
      deliveries: LANES.map((l) => ({ lane: l, agent_name: l, ok: ["saleout", "inlu"].includes(l) ? 0 : 1, skipped: ["saleout", "inlu"].includes(l) ? 1 : 0, error: ["saleout", "inlu"].includes(l) ? "cooldown" : null })),
    }];
    const html = render(`dirHistoryHtml(history)`, { history });
    expect(html).toContain("5 delivered · 1 failed");
    expect(html).toContain("4 delivered · 2 cooldown");
    expect(html).toContain("Bry: the cached session id was stale (closed upstream). Refresh the fleet snapshot and resend to Bry only.");
    expect(html).toMatch(/<button[^>]*data-dir-resend="42" data-dir-resend-lane="bry">Resend to Bry<\/button>/);
    expect(html).toContain("2 directives");

    const data = {
      limits: { ...LIMITS, sent_today: 3 }, snapshot: { age_minutes: 2, stale: false, configured: true }, history: [{ id: 41, author: "rae@westpeak.example" }],
      targets: [target("westi"), target("saleout", {
        available: false, blocked: "cooldown", cooldown_minutes: 6,
        last: { directive_id: 41, agent_id: "agent-saleout", ok: 1, skipped: 0, error: null, sent_at: new Date(Date.now() - 4 * 60000).toISOString() },
      })],
    };
    const notice = render(`dirNoticesHtml(data)`, { data });
    expect(notice).toContain("Saleout is on cooldown.");
    expect(notice).toContain("delivered to it 4 minutes ago by rae@westpeak.example");
    expect(notice).toContain("it can receive another in 6 minutes.");
    expect(notice).toContain("3 of 20 fleet-wide sends used today.");
    const capped = render(`dirNoticesHtml(data)`, { data: { ...data, limits: { ...LIMITS, sent_today: 20 }, targets: [target("westi", { available: false, blocked: "daily_cap" })] } });
    expect(capped).toContain("Daily cap reached — 20 of 20 fleet-wide sends used today.");
    expect(render(`dirNoticesHtml(data)`, { data: { ...data, snapshot: { age_minutes: null, stale: true, configured: false }, targets: [] } })).toContain("JetHatch key not configured.");
  });
});

// ── The shell ───────────────────────────────────────────────────────────────

describe("DIR-UI: the shell", () => {
  it("DIR-UI-005: the rail shows SDR Ops for admins only, without the retired Directives item", () => {
    const { run } = load();
    run(`state.me = { email: "a@westpeak.example", role: "admin" }`);
    const admin = String(run(`rail("directives")`));
    expect(admin).toContain("SDR Ops");
    expect(admin).not.toContain('href="/directives"');
    run(`state.me = { email: "m@client.com", role: "member", client_id: 583 }`);
    const member = String(run(`rail("")`));
    expect(member).not.toContain('href="/directives"');
    expect(member).not.toContain("SDR Ops");
  });

  it("DIR-UI-011: directives.js loads with a parked boot() and touches no DOM at load", () => {
    const { run, domCalls } = load();
    // app.js's boot() is parked on the never-settling fetch; the file's own
    // top level registers one keydown listener and nothing else.
    expect(domCalls()).toBe(0);
    expect(typeof run(`viewDirectives`)).toBe("function");
    expect(run(`dirUi.draft`)).toBe("");
    expect(run(`dirUi.all`)).toBe(true);
    expect(run(`dirUi.dialog`)).toBe(false);
    // The degraded shape (503 body) draws the unavailable panel and does not throw.
    const html = String(run(`dirPageHtml({ ok: false, error: "directives_unavailable" })`));
    expect(html).toContain("Fleet Directives unavailable");
    // In words, not the raw code (F107).
    expect(html).toContain("database didn’t answer");
    expect(html).not.toContain("<p>directives_unavailable</p>");
    // And a populated body draws composer, targets, preview and history together.
    run(`dirUi.data = ${JSON.stringify({ ok: true, snapshot: { age_minutes: 2, stale: false, configured: true }, limits: LIMITS, targets: fleet(), history: [] })}`);
    run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
    const page = String(run(`dirPageHtml(dirUi.data)`));
    for (const piece of ["DIRECTIVE", "SEND TO", "WHAT EACH AGENT RECEIVES", "HISTORY · NEWEST FIRST", "All six SDR agents"]) expect(page).toContain(piece);
    expect(page).not.toMatch(/NaN|undefined/);
  });
});

// ── AU-UI: the Intent Audit screen (public/audit.js; hotfix 3 F17/F25/F26) ───

/** audit.js beneath app.js/status.js, the DIR-UI loader with two differences:
 *  `document.querySelector` answers a fake element for the selectors the
 *  bound handlers need (so the real handlers can be captured and invoked),
 *  and navigate() records the href it would push instead of touching
 *  History. `search` is what window.location.search reads. */
function loadAudit(search = "") {
  const handlers: Record<string, () => void> = {};
  const navs: string[] = [];
  const fake = (name: string) => ({
    value: "",
    disabled: false,
    dataset: {},
    // Fix round 5b-2: the filter controls also get a `blur` (F113 held poll);
    // the handler under test is the change/click one.
    addEventListener: (type: string, fn: () => void) => { if (type !== "blur") handlers[name] = fn; },
  });
  const els: Record<string, ReturnType<typeof fake>> = { "#au-deal": fake("deal"), ".au-more": fake("more"), ".au-newest": fake("newest") };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, URL, URLSearchParams,
    fetch: () => new Promise(() => {}),
    document: {
      querySelector: (sel: string) => els[sel] ?? null,
      querySelectorAll: () => [],
      addEventListener() {},
      body: {},
    },
    window: {
      addEventListener() {}, location: { pathname: "/audit", search, origin: "https://outbound-deck.test" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => navs.push(url) },
    },
    __navs: navs,
  });
  for (const file of ["app.js", "status.js", "audit.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  run(`navigate = function (href) { __navs.push(href); }`);
  return { run, els, handlers, navs };
}

describe("AU-UI: the Intent Audit screen", () => {
  it("AU-UI-001 (F26): the deal-id box accepts 800790 and rejects abc; filters and the cursor round-trip through the URL", () => {
    const { run, els, handlers, navs } = loadAudit("?lane=plqi&deal_id=800790&before=2026-10-02T10:02:30.000Z&before_note_id=70012");
    expect(run(`auditDealIdOk("800790")`)).toBe(true);
    expect(run(`auditDealIdOk("abc")`)).toBe(false);
    expect(run(`auditDealIdOk("1234567890123")`)).toBe(false);
    expect(run(`auditDealIdOk("")`)).toBe(false);
    run(`auditReadFilters()`);
    expect(run(`auditUi.filters`)).toEqual({ lane: "plqi", intent: "", action: "", deal_id: "800790" });
    expect(run(`auditUi.before`)).toBe("2026-10-02T10:02:30.000Z");
    expect(run(`auditUi.beforeNoteId`)).toBe("70012");
    expect(run(`auditParams()`)).toBe("lane=plqi&deal_id=800790&before=2026-10-02T10%3A02%3A30.000Z&before_note_id=70012");

    // The real change handler, as auditBind() attaches it to #au-deal.
    run(`auditBind()`);
    expect(typeof handlers.deal).toBe("function");
    els["#au-deal"].value = " 800790 ";
    handlers.deal();
    expect(run(`auditUi.filters.deal_id`)).toBe("800790");
    expect(run(`auditUi.before`)).toBeNull();
    expect(navs.at(-1)).toBe("/audit?lane=plqi&deal_id=800790");
    els["#au-deal"].value = "abc";
    handlers.deal();
    expect(run(`auditUi.filters.deal_id`)).toBe("");
    expect(navs.at(-1)).toBe("/audit?lane=plqi");
  });

  it("AU-UI-002 (F25): tile 3 follows the mode -- active shows `created`, shadow shows `would_create`", () => {
    const { run } = loadAudit();
    const active = String(run(`auTilesHtml({ flagged: 6, exists: 0, would_create: 0, created: 6, pending: 0 }, { value: "active" })`));
    expect(active).toContain("<b>6</b><span>Created</span><small>created this period</small>");
    expect(active).not.toContain("Would create");
    const shadow = String(run(`auTilesHtml({ flagged: 5, exists: 0, would_create: 5, created: 0, pending: 0 }, { value: "shadow" })`));
    expect(shadow).toContain("<b>5</b><span>Would create</span><small>held by shadow mode</small>");
    expect(shadow).not.toContain("<span>Created</span>");
    // No mode object reads shadow; missing counts read 0.
    expect(String(run(`auTilesHtml({}, null)`))).toContain("<b>0</b><span>Would create</span>");
  });

  it("AU-UI-003 (F17): Older passes the compound cursor; Newest and a filter clear both halves; an old plain-before link still loads", () => {
    const { run, handlers, navs } = loadAudit("?before=2026-10-02T10:02:30.000Z");
    run(`auditReadFilters()`);
    expect(run(`auditUi.before`)).toBe("2026-10-02T10:02:30.000Z");
    expect(run(`auditUi.beforeNoteId`)).toBeNull();
    expect(run(`auditParams()`)).toBe("before=2026-10-02T10%3A02%3A30.000Z");

    // Older: both halves come from the server's answer; note_id 0 is a value, null is not.
    run(`auditUi.data = { ok: true, rows: [], next_before: "2026-10-02T10:02:30.000Z", next_before_note_id: 70012 }`);
    run(`auditBind()`);
    expect(run(`auditNextCursor(auditUi.data).noteId`)).toBe("70012");
    expect(run(`auditParams(auditNextCursor(auditUi.data))`)).toBe("before=2026-10-02T10%3A02%3A30.000Z&before_note_id=70012");
    run(`auditUi.data = { ok: true, rows: [], next_before: null, next_before_note_id: null }`);
    expect(run(`auditParams(auditNextCursor(auditUi.data))`)).toBe("");

    // Newest clears both, drops the cursor from the URL (replaceState) and
    // reloads page 1 itself -- not navigate(), which no-ops on an unchanged URL (F33).
    run(`auditUi.before = "2026-10-02T10:02:30.000Z"; auditUi.beforeNoteId = "70012"; auditUi.walk = 2`);
    handlers.newest();
    expect(run(`auditUi.before`)).toBeNull();
    expect(run(`auditUi.beforeNoteId`)).toBeNull();
    expect(run(`auditUi.walk`)).toBe(0);
    expect(navs.at(-1)).toBe("/audit");

    // The footer offers Older only when the server gave a cursor.
    const page = (next: unknown) => String(run(`auditPageHtml({ ok: true, mode: { value: "shadow" }, indexer: {}, counts_24h: { flagged: 52 }, lanes: [], rows: [{ deal_id: 1 }], next_before: ${JSON.stringify(next)} })`));
    expect(page("2026-10-02T10:02:30.000Z")).toContain("au-more");
    expect(page(null)).not.toContain("au-more");

    // A note id with no `before` is ignored, never sent alone.
    const stray = loadAudit("?before_note_id=70012");
    stray.run(`auditReadFilters()`);
    expect(stray.run(`auditUi.beforeNoteId`)).toBeNull();
    expect(stray.run(`auditParams()`)).toBe("");
  });
});
