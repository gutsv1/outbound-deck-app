// F132 / F133 (fix round 5b-3 follow-up) -- after Retry failed
// focus lands on the Failed tile (or the button, if it is still there) instead
// of <body>, and the outcome is written into a role=status region that was
// painted empty, so it is announced. F136: that region is the
// persistent #au-retry-live outside #audit-root; the visible note in the block
// is plain text. F133: rows older than 24 h are named,
// with deal links, in the notice and after the retry. node:vm, the
// audit.f84.ui pattern, with stub elements that record focus and innerHTML.

import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type El = { sel: string; innerHTML: string; disabled: boolean; textContent: string; handlers: (() => unknown)[]; addEventListener(t: string, f: () => unknown): void; focus(): void };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
const STUBS: Record<string, string> = { ".au-retry-failed": "au-retry-failed", ".au-failed-tile": "au-failed-tile", ".au-retry-note": "au-retry-note" };

function load(before: unknown, post: { status: number; body: unknown }, after: unknown) {
  const plain = () => ({ innerHTML: "", className: "", textContent: "", addEventListener() {} });
  const root = plain();
  let painted = "";
  let els: Record<string, El> = {};
  const live = plain();
  const document: Record<string, unknown> = {
    readyState: "complete", activeElement: null, body: {}, addEventListener() {}, querySelectorAll: () => [],
    querySelector(sel: string) {
      if (sel === "#audit-root") return root;
      if (sel === "#au-retry-live") return live;
      if (["#app", "#signout", "#au-dialog"].includes(sel)) return plain();
      if (!STUBS[sel] || !root.innerHTML.includes(STUBS[sel])) return null;
      if (painted !== root.innerHTML) { painted = root.innerHTML; els = {}; }
      if (!els[sel]) {
        const e: El = { sel, innerHTML: "", disabled: false, textContent: "", handlers: [],
          addEventListener(t, f) { if (t === "click") e.handlers.push(f); }, focus() { document.activeElement = e; } };
        els[sel] = e;
      }
      return els[sel];
    },
  };
  let posted = false;
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, TextEncoder, URL, URLSearchParams, document, setInterval: () => 1, clearInterval: () => {},
    fetch: (url: string, opts?: { method?: string }) => {
      if (url === "/api/me") return new Promise(() => {});
      const r = opts?.method === "POST" ? ((posted = true), post) : { status: 200, body: posted ? after : before };
      return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    },
    window: { addEventListener() {}, location: { pathname: "/audit", search: "", origin: "https://outbound-deck.test", replace() {} }, history: { pushState() {}, replaceState() {} } },
  });
  for (const f of ["app.js", "audit.js"]) vm.runInContext(fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), "utf8"), ctx, { filename: f });
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { email: "pedro@westpeak.example", role: "admin", name: "Pedro" }`);
  return { run, root, live, document, el: (sel: string) => (document.querySelector as (s: string) => El | null)(sel) };
}

const URL1 = "https://example-co.pipedrive.com/deal/801635";
const DEALS = [{ deal_id: 801635, pipedrive_url: URL1 }];
function page(failed: unknown) {
  return {
    ok: true, mode: { value: "active", updated_by: null, updated_at: null, history: [] },
    indexer: { cursor_day: "2026-10-07", cursor_offset: 0, last_run_at: null, caught_up: true, last_error: null, quota_level: "ok", quota_percent: 71, backfill: null },
    counts_24h: { flagged: 0 }, failed, lanes: [], rows: [], next_before: null, next_before_note_id: null,
  };
}
const LINK = `<a class="dl-deal" href="${URL1}" target="_blank" rel="noreferrer">801635</a>`;

async function clickRetry(post: { status: number; body: unknown }, after: unknown) {
  const s = load(page({ open: 2, stale: 1, stale_deals: DEALS, last_retry: null }), post, page(after));
  s.run("viewAudit()");
  await flush();
  const btn = s.el(".au-retry-failed")!;
  btn.focus();
  await Promise.all(btn.handlers.map((f) => f()));
  await flush();
  return s;
}

describe("F132: Retry failed keeps focus and is announced", () => {
  it("F132-1 the block always carries an empty-able note (not a live region: F136), the tile is focusable and keyed", () => {
    const s = load(null, { status: 200, body: {} }, null);
    for (const open of [0, 2]) {
      const html = String(s.run(`auFailedHtml({ open: ${open}, last_retry: null })`));
      expect(html).toContain('<p class="au-retry-note"></p>');
      expect(html).toContain('class="dl-tile au-tile au-failed-tile');
      expect(html).toMatch(/au-failed-tile[^"]*" data-focus-key="au-failed-tile" tabindex="-1"/);
    }
  });
  it("F132-2 success: the note shows in the block and is written once into #au-retry-live (announced); focus goes to the Failed tile", async () => {
    const s = await clickRetry({ status: 200, body: { ok: true, rows_rearmed: 2, rows_stale: 0, stale: [] } }, { open: 0, stale: 0, stale_deals: [], last_retry: null });
    expect(s.root.innerHTML).toContain('<p class="au-retry-note">Re-armed 2 — the next audit tick (within 10 min) re-checks them.</p>');
    expect(s.live.textContent).toBe("Re-armed 2 — the next audit tick (within 10 min) re-checks them.");
    expect((s.document.activeElement as El).sel).toBe(".au-failed-tile");
  });
  it("F132-3 refused: focus goes back to the (new) Retry failed button; the reason is announced", async () => {
    const s = await clickRetry({ status: 403, body: { ok: false, error: "cross_origin" } }, { open: 2, last_retry: null });
    expect(s.root.innerHTML).toContain('<p class="au-retry-note">Retry did not run: cross_origin.</p>');
    expect(s.live.textContent).toBe("Retry did not run: cross_origin.");
    expect((s.document.activeElement as El).sel).toBe(".au-retry-failed");
  });
});

describe("F133: rows older than 24 h are named", () => {
  it("F133-UI-1 the notice says how many will not get a task on retry, with their deal links", () => {
    const s = load(null, { status: 200, body: {} }, null);
    const html = String(s.run(`auFailedHtml(${JSON.stringify({ open: 3, stale: 1, stale_deals: DEALS, last_retry: null })})`));
    expect(html).toContain("1 is older than 24 h: Retry will not create its task. Create it by hand: " + LINK);
    const none = String(s.run(`auFailedHtml({ open: 3, stale: 0, stale_deals: [], last_retry: null })`));
    expect(none).not.toContain("older than 24 h");
  });
  it("F133-UI-2 after the retry the note repeats the stale count and links; the announcement names the deals as text", async () => {
    const s = await clickRetry({ status: 200, body: { ok: true, rows_rearmed: 2, rows_stale: 1, stale: DEALS } }, { open: 0, stale: 0, stale_deals: [], last_retry: null });
    const said = "Re-armed 2 — the next audit tick (within 10 min) re-checks them. 1 is older than 24 h and will not get a task. Create it by hand: ";
    expect(s.root.innerHTML).toContain('<p class="au-retry-note">' + said + LINK + "</p>");
    // sr-only: no link in it (an invisible Tab stop).
    expect(s.live.textContent).toBe(said + "801635");
  });
});
