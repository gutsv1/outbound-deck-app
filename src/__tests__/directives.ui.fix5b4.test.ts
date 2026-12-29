// Fix round 5b-4 -- Directives ops visibility, browser side.
// F127 rejected key shown before a send; all-failed = NOT DELIVERED, words
//      not codes, no per-agent Resend for a key-wide failure.
// F129 a failed Refresh says so until one works.  F116 Refresh asks ?fresh=1.
// F134 never "Nothing was sent" after a mid-send failure.
// F135 unconfirmed is not "delivered"; not-sent is not "skipped"; words, not
//      codes; a late poll never paints over a newer read.
// F128 a snapshot stamped in the future never reads "0 min old".
// node:vm, string-builder renders, the DIR-UI loader shape.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type Reply = { status: number; body?: unknown; throws?: boolean };
/** `routes(url, init)` answers each fetch; the default never settles. */
function load(els: Record<string, unknown> = {}, routes?: (url: string, init?: { method?: string }) => Reply | Promise<Reply>) {
  const calls: string[] = [];
  const fetch = async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (!routes) return new Promise(() => {});
    const r = await routes(url, init);
    if (r.throws) throw new TypeError("Failed to fetch");
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, TextEncoder, fetch,
    document: { querySelector: (sel: string) => els[sel] ?? null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {}, remove() {}, toggle() {} }, style: {} }, documentElement: { style: {}, classList: { toggle() {} } } },
    window: { addEventListener() {}, location: { pathname: "/directives", search: "", replace() {} } },
  });
  for (const file of ["app.js", "status.js", "directives.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8"), ctx, { filename: file });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin" }`);
  return { run, calls };
}
const LIMITS = { cooldown_minutes: 10, daily_cap: 20, sent_today: 3, max_bytes: 4096 };
const LANES = ["westi", "saleout", "salein", "bry", "inlu", "plqi"];
const name = (l: string) => l[0].toUpperCase() + l.slice(1);
const target = (lane: string, over: Record<string, unknown> = {}) => ({
  lane, label: name(lane), agent: { id: `agent-${lane}`, name: name(lane), status: "running" },
  session: { id: `sess-${lane}`, updated_at: new Date(Date.now() - 3 * 60000).toISOString() },
  available: true, blocked: null, cooldown_minutes: null, last: null, last_delivered: null, ...over,
});
const SNAP = { observed_at: new Date().toISOString(), age_minutes: 1, stale: false, configured: true, clock_skew: false, last_error: null };
const page = (over: Record<string, unknown> = {}, snap: Record<string, unknown> = {}) => ({
  ok: true, snapshot: { ...SNAP, ...snap }, limits: LIMITS, targets: LANES.map((l) => target(l)), history: [], ...over,
});
const delivery = (lane: string, over: Record<string, unknown> = {}) => ({
  directive_id: 1, lane, agent_id: `agent-${lane}`, agent_name: name(lane), session_id: `sess-${lane}`,
  ok: true, skipped: false, error: null, message_id: "m", sent_at: new Date().toISOString(), recorded: true, ...over,
});
const J = (v: unknown) => JSON.stringify(v);

describe("F127: a rejected key is visible before sending, and an all-failed send says NOT DELIVERED", () => {
  const blocked = LANES.map((l) => target(l, { available: false, blocked: "key_rejected", session: null }));

  it("F127: snapshot.last_error jethatch_key_rejected -> red notice naming JETHATCH_API_KEY, rows say why, Review disabled", () => {
    const { run } = load();
    run(`dirUi.draft = "rules"`);
    const html = String(run(`dirPageHtml(${J(page({ targets: blocked }, { last_error: "jethatch_key_rejected" }))})`));
    expect(html).toContain('class="notice notice-bad dir-notice"><div><strong>JetHatch rejected the API key — check JETHATCH_API_KEY.</strong>');
    expect(html).toMatch(/id="dir-review" data-dir-review="1" disabled/);
    expect(html.match(/JetHatch rejected the API key<\/span>/g)).toHaveLength(6);
    expect(html).not.toContain("jethatch_key_rejected");
    // Not also the generic "Couldn't refresh" line for the same cause.
    expect(html).not.toContain("Couldn’t refresh the fleet");
  });

  it("F127: six key_rejected failures -> 'NOT DELIVERED · D-0001', humanised chips, one hint, zero Resend buttons", () => {
    const { run } = load();
    const resp = { ok: true, recorded: true, directive_id: 1, delivered: 0, failed: 6, skipped: 0, message: "m",
      deliveries: LANES.map((l) => delivery(l, { ok: false, error: "jethatch_key_rejected", message_id: null })) };
    const html = String(run(`dirResultHtml(${J(resp)})`));
    expect(html).toContain('<div class="panel-label">NOT DELIVERED · D-0001</div>');
    expect(html).not.toContain(">SENT ·");
    expect(html).toContain("Westi · JetHatch rejected the API key</span>");
    expect(html).not.toContain("jethatch_key_rejected");
    expect(html).not.toContain("data-dir-resend");
    expect(html.match(/class="dir-hint"/g)).toHaveLength(1);
    expect(html).toContain("JetHatch rejected the API key for 6 agents. Resending to one agent would be refused the same way");
    // History row: the same chips, the same single hint, no Resend.
    const hist = String(run(`dirHistoryHtml(${J([{ id: 1, author: "a@x", created_at: new Date().toISOString(), body: "b", deliveries: resp.deliveries }])})`));
    expect(hist).not.toContain("data-dir-resend");
  });

  it("F127 control: a per-agent failure (Bry 404) keeps 'SENT', its hint and its Resend, in words", () => {
    const { run } = load();
    const deliveries = LANES.map((l) => l === "bry" ? delivery(l, { ok: false, error: "jethatch_session_not_found" }) : delivery(l));
    const html = String(run(`dirResultHtml(${J({ ok: true, recorded: true, directive_id: 2, delivered: 5, failed: 1, skipped: 0, deliveries })})`));
    expect(html).toContain('<div class="panel-label">SENT · D-0002</div>');
    expect(html).toContain("Bry · session closed upstream</span>");
    expect(html).toContain('data-dir-resend-lane="bry">Resend to Bry</button>');
    expect(html).toContain("Bry: the cached session id was stale");
  });
});

describe("F129 + F116: Refresh during a JetHatch outage says so until a read works", () => {
  it("F129: server last_error 'jethatch_503: ...' -> 'Couldn’t refresh the fleet — JetHatch answered 503.'; unreachable in words", () => {
    const { run } = load();
    const n = (e: string) => String(run(`dirNoticesHtml(${J(page({}, { last_error: e }))})`));
    expect(n("jethatch_503: upstream unavailable")).toContain("<strong>Couldn’t refresh the fleet — JetHatch answered 503.</strong>");
    const down = n("jethatch_unreachable: TypeError: fetch failed");
    expect(down).toContain("Couldn’t refresh the fleet — JetHatch couldn’t be reached.");
    expect(down).not.toContain("jethatch_unreachable");
    expect(n("")).not.toContain("Couldn’t refresh");
  });

  it("F116 + F129: Refresh calls /api/agents?fresh=1; a 503 leaves the notice up across re-reads until a Refresh succeeds", async () => {
    const root: Record<string, unknown> = { innerHTML: "" };
    let agents: Reply = { status: 503, body: { ok: false, error: "fleet_unavailable" } };
    const { run, calls } = load({ "#dir-root": root }, (url) => url.startsWith("/api/agents") ? agents : { status: 200, body: page() });
    run(`state.mounted = "directives"`);
    await run(`refreshDirectives()`);
    expect(calls).toEqual(["GET /api/agents?fresh=1", "GET /api/directives"]);
    expect(String(root.innerHTML)).toContain("Couldn’t refresh the fleet — Outbound Deck’s database didn’t answer.");
    await run(`loadDirectives()`); // the 60 s poll
    expect(String(root.innerHTML)).toContain("Couldn’t refresh the fleet");
    agents = { status: 0, throws: true };
    await run(`refreshDirectives()`);
    expect(String(root.innerHTML)).toContain("Couldn’t refresh the fleet — Outbound Deck couldn’t be reached.");
    agents = { status: 200, body: { configured: true, ok: true, agents: [], cached: false, last_error: null } };
    await run(`refreshDirectives()`);
    expect(String(root.innerHTML)).not.toContain("Couldn’t refresh the fleet");
  });
});

describe("F134: a mid-send failure never claims 'Nothing was sent'", () => {
  it("F134: outbound_deck_unreachable and an unknown 5xx code -> 'couldn’t confirm what was sent', check history", () => {
    const { run } = load();
    for (const code of ["outbound_deck_unreachable", "internal_error"]) {
      const html = String(run(`dirResultHtml(${J({ ok: false, error: code })})`));
      expect(html).not.toContain("Nothing was sent");
      expect(html).toContain("couldn’t confirm what was sent");
      expect(html).toContain("Check the history below before resending".slice(1));
    }
    // A refusal the server makes before any post still says nothing went.
    expect(String(run(`dirResultHtml(${J({ ok: false, error: "directives_unavailable" })})`))).toContain("Nothing was sent");
  });

  it("F134: an unknown code on a 4xx (refused before any post) keeps 'Nothing was sent'; on a 5xx it cannot", () => {
    const { run } = load();
    const at = (status: number) => String(run(`dirResultHtml(${J({ ok: false, error: "bad_json", http_status: status })})`));
    expect(at(400)).toContain("Send refused (bad json). Nothing was sent.");
    expect(at(500)).toContain("Send failed (bad json). We couldn’t confirm what was sent");
    expect(at(500)).not.toContain("Nothing was sent");
  });

  it("F134: the POST dies on the network -> the unconfirmed copy is shown AND history is re-read", async () => {
    const root: Record<string, unknown> = { innerHTML: "" };
    const { run, calls } = load({ "#dir-root": root }, (url, init) =>
      init?.method === "POST" ? { status: 0, throws: true } : { status: 200, body: page() });
    run(`state.mounted = "directives"; dirUi.data = ${J(page())}; dirUi.draft = "rules"`);
    await run(`sendDirective()`);
    expect(calls).toEqual(["POST /api/directives", "GET /api/directives"]);
    expect(String(root.innerHTML)).toContain("We couldn’t confirm what was sent");
    expect(String(root.innerHTML)).not.toContain("Nothing was sent");
  });
});

describe("F135: unconfirmed, not sent and per-agent text in words; no out-of-order paint", () => {
  it("F135: a cooldown held by an UNCONFIRMED claim says unconfirmed, never 'was delivered to it'", () => {
    const { run } = load();
    const src = delivery("westi", { ok: 1, error: "unconfirmed", by: "anna@westpeak.example" });
    const t = target("westi", { available: false, blocked: "cooldown", cooldown_minutes: 8, session: null, last: src, last_delivered: src });
    const html = String(run(`dirNoticesHtml(${J(page({ targets: [t] }))})`));
    expect(html).toContain("Westi is on cooldown.</strong> A directive sent to it just now by anna@westpeak.example is unconfirmed");
    expect(html).not.toContain("was delivered to it");
    // A confirmed delivery keeps the old sentence.
    const ok = { ...src, error: null };
    expect(String(run(`dirNoticesHtml(${J(page({ targets: [{ ...t, last: ok, last_delivered: ok }] }))})`))).toContain("A directive was delivered to it");
  });

  it("F135: count line -> '1 delivered · 1 unconfirmed · 1 cooldown · 2 not sent' (not '2 delivered … 2 skipped'); all-unconfirmed headline UNCONFIRMED", () => {
    const { run } = load();
    const deliveries = [
      delivery("westi"), delivery("saleout", { error: "unconfirmed" }),
      delivery("salein", { ok: false, skipped: true, error: "cooldown" }),
      delivery("bry", { ok: false, skipped: true, error: "ledger_unavailable" }),
      delivery("inlu", { ok: false, skipped: true, error: "ledger_unavailable" }),
    ];
    expect(run(`dirCountLine(dirCountsOf(${J({ deliveries })}))`)).toBe("1 delivered · 1 unconfirmed · 1 cooldown · 2 not sent");
    const html = String(run(`dirResultHtml(${J({ ok: true, recorded: true, directive_id: 3, delivered: 1, failed: 0, skipped: 0, deliveries: [deliveries[1]] })})`));
    expect(html).toContain('<div class="panel-label">UNCONFIRMED · D-0003</div>');
    expect(html).toContain("0 delivered · 1 unconfirmed");
  });

  it("F135: per-agent text is humanised -- chips and the not-recorded lines carry no raw codes", () => {
    const { run } = load();
    const deliveries = [
      delivery("westi", { ok: false, error: "jethatch_rate_limited", recorded: false }),
      delivery("bry", { ok: false, error: "jethatch_502: <html>bad gateway</html>" }),
      delivery("plqi", { ok: false, skipped: true, error: "no_orchestrator_session", recorded: false }),
    ];
    const html = String(run(`dirResultHtml(${J({ ok: true, recorded: false, directive_id: 4, delivered: 0, failed: 2, skipped: 1, deliveries })})`));
    expect(html).toContain("Westi was not delivered (JetHatch is rate-limiting requests)");
    expect(html).toContain("Plqi was skipped (no orchestrator session)");
    expect(html).toContain("Bry · JetHatch answered 502</span>");
    expect(html).not.toMatch(/jethatch_|no_orchestrator_session|bad gateway/);
  });

  it("F135: a poll answered AFTER a newer Refresh's read is dropped (sequence guard)", async () => {
    const root: Record<string, unknown> = { innerHTML: "" };
    const pending: Array<(r: Reply) => void> = [];
    const { run } = load({ "#dir-root": root }, () => new Promise<Reply>((resolve) => pending.push(resolve)));
    run(`state.mounted = "directives"`);
    const older = run(`loadDirectives()`) as Promise<void>;
    const newer = run(`loadDirectives()`) as Promise<void>;
    await new Promise((r) => setTimeout(r, 0));
    pending[1]({ status: 200, body: page({}, { age_minutes: 0 }) });
    await newer;
    pending[0]({ status: 200, body: page({}, { age_minutes: 2 }) });
    await older;
    expect(run(`dirUi.data.snapshot.age_minutes`)).toBe(0);
    expect(String(root.innerHTML)).toContain("Fleet snapshot 0 min old");
  });
});

describe("F128: a snapshot stamped in the future", () => {
  it("F128: pill 'in the future · stale' (amber), notice names the skew, never '0 min old'", () => {
    const { run } = load();
    const snap = { clock_skew: true, stale: true, age_minutes: 0 };
    const head = String(run(`dirHeadHtml(${J({ ...SNAP, ...snap })})`));
    expect(head).toContain('pill pill-pending dir-snap">Fleet snapshot time is in the future · stale</span>');
    const notices = String(run(`dirNoticesHtml(${J(page({}, snap))})`));
    expect(notices).toContain("Fleet snapshot is stamped in the future.");
    expect(head + notices).not.toContain("0 min old");
  });
});
