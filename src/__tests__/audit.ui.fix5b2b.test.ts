// Fix round 5b-2 follow-up -- /audit polls. Each case failed
// on 1f9da1e (PR #28 rebased onto 91cc23a) and passes with the fix:
//   F137 a poll ALWAYS repaints the head/banner/tiles; only the rows wait,
//        only while the Deal id box holds an unsubmitted edit, and the head
//        says "data may be stale" while they wait (TASK-005-242 N1).
//   F136 the retry note is read out by ONE persistent role=status element
//        outside #audit-root, written once per retry and never by a poll;
//        focus on the Failed tile / Retry button survives polls.
// Harness: helpers/spa.ts (region-aware fake DOM, fake clock).

import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type El, type Resp } from "./helpers/spa";

const NOW = new Date().toISOString();
const OUTAGE = { last_error: "pipedrive_503: {\"success\":false}", error_since: "2026-10-07T10:20:00.000Z" };

function row(id: number) {
  return { note_id: id, deal_id: 870000 + id, lane: "westi", intent: "PHONE_REQUEST", verbatim: "call me " + id, action: "would_create", detected_at: NOW };
}
function body(over: Record<string, unknown> = {}, idx: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: { value: "shadow", updated_by: null, updated_at: null },
    indexer: { cursor_day: "2026-10-07", cursor_offset: 0, last_run_at: NOW, caught_up: true, quota_level: "ok", quota_percent: 40, last_error: null, backfill: null, ...idx },
    counts_24h: { flagged: 2, exists: 0, would_create: 2, created: 0, pending: 0 },
    lanes: [{ key: "westi", label: "Westi" }, { key: "bry", label: "Bry" }],
    rows: [row(1), row(2)], next_before: null, next_before_note_id: null,
    failed: { open: 0, stale: 0, stale_deals: [], last_retry: null },
    ...over,
  };
}
const ok = (b: unknown = body()): Resp => ({ status: 200, body: b });
const boot = (url = "/audit", respond: (c: Call) => Resp | Promise<Resp> = () => ok()) => bootSpa(url, ["audit.js"], respond);
const OUT_NEW_ROW = () => ok(body({ rows: [row(3), row(1), row(2)], counts_24h: { flagged: 3, exists: 0, would_create: 3, created: 0, pending: 0 } }, OUTAGE));

const flaggedTile = (s: Awaited<ReturnType<typeof boot>>) => s.dom.one(".au-tiles")!.innerHTML.match(/<b>(\d+)<\/b>/)![1];

describe("F137 a focused filter never freezes the banner", () => {
  for (const id of ["#au-intent", "#au-action"]) {
    it(`F137: focus on ${id} + a poll during a Pipedrive 503 -> banner red, tiles and rows repainted, nothing held`, async () => {
      const s = await boot();
      const sel = s.dom.one(id)!;
      sel.focus();
      expect(s.dom.one(".notice-bad")).toBeNull();
      s.respond(OUT_NEW_ROW);
      await s.clock.advance(30000);
      expect(s.gets("/api/audit?")).toHaveLength(2);
      expect(s.dom.one("#au-top .notice-bad") || s.dom.one(".notice-bad")).toBeTruthy();
      expect(s.dom.one(".au-outage")!.textContent).toContain("Pipedrive failing since 2026-10-07 10:20Z");
      expect(flaggedTile(s)).toBe("3");
      expect(s.dom.one("#au-rows")!.innerHTML).toContain("call me 3");
      expect(s.run("auditUi.held")).toBe(false);
      expect(s.dom.one(".au-stale")).toBeNull();
      // The select keeps focus (the filter bar is never repainted by a poll).
      expect(s.active()).toBe(sel);
      expect(sel.isConnected).toBe(true);
    });
  }

  it("F137: an unsubmitted Deal id edit holds ONLY the rows; banner + tiles repaint; the head says data may be stale", async () => {
    const s = await boot();
    const deal = s.dom.one("#au-deal")!;
    deal.focus();
    deal.value = "87001";
    s.respond(OUT_NEW_ROW);
    await s.clock.advance(30000);
    expect(s.dom.one(".notice-bad")).toBeTruthy();
    expect(flaggedTile(s)).toBe("3");
    expect(s.dom.one("#au-rows")!.innerHTML).not.toContain("call me 3");
    expect(s.run("auditUi.held")).toBe(true);
    expect(s.dom.one(".au-stale")!.textContent).toContain("data may be stale");
    expect(s.active()).toBe(deal);
    expect(deal.value).toBe("87001");
    expect(s.calls.some((c) => c.url.includes("deal_id"))).toBe(false);
    // Letting go paints the held rows and clears the sign.
    s.dom.one(".au-refresh")!.focus();
    expect(s.run("auditUi.held")).toBe(false);
    expect(s.dom.one("#au-rows")!.innerHTML).toContain("call me 3");
    expect(s.dom.one(".au-stale")).toBeNull();
  });

  it("F137: focus in the Deal id box WITHOUT an edit holds nothing", async () => {
    const s = await boot("/audit?deal_id=870001", () => ok(body({ rows: [row(1)] })));
    const deal = s.dom.one("#au-deal")!;
    expect(deal.value).toBe("870001");
    deal.focus();
    s.respond(() => ok(body({ rows: [row(1)], counts_24h: { flagged: 5, exists: 0, would_create: 5, created: 0, pending: 0 } }, OUTAGE)));
    const rowsBefore = s.dom.one("#au-rows")!;
    const footer = s.dom.one(".au-footer")!;
    await s.clock.advance(30000);
    expect(s.dom.one("#au-rows")).toBe(rowsBefore);
    expect(footer.isConnected).toBe(false); // rows region repainted
    expect(s.run("auditUi.held")).toBe(false);
    expect(s.dom.one(".notice-bad")).toBeTruthy();
    expect(flaggedTile(s)).toBe("5");
    expect(s.active()).toBe(deal);
  });
});

const FAILED2 = { open: 2, stale: 0, stale_deals: [], last_retry: null };
const RETRIED = { open: 0, stale: 0, stale_deals: [], last_retry: { at: NOW, by: "pedro@westpeak.example", rows: 2 } };
const NOTE = "Re-armed 2 — the next audit tick (within 10 min) re-checks them.";

/** /audit with 2 failed rows; the retry POST answers `retry`, later GETs `after`. */
async function bootFailed(retry: Resp = { status: 200, body: { ok: true, rows_rearmed: 2, rows_stale: 0, stale: [] } }, after: Record<string, unknown> = RETRIED) {
  let retried = false;
  const s = await boot("/audit", (c) => {
    if (c.method === "POST") { retried = true; return retry; }
    return ok(body({ failed: retried ? after : FAILED2 }));
  });
  // Count every write to the persistent region (a poll must make none).
  const live = s.dom.one("#au-retry-live")!;
  const writes: string[] = [];
  if (live) {
    let text = live.textContent;
    Object.defineProperty(live, "textContent", { get: () => text, set: (v: string) => { text = v; writes.push(v); } });
    let html = live._html;
    Object.defineProperty(live, "innerHTML", { get: () => html, set: (v: string) => { html = v; writes.push(v); } });
  }
  return { s, live, writes };
}

describe("F136 the retry note is announced once and focus survives polls", () => {
  it("F136: one persistent role=status region outside #audit-root; the visible note is not a live region", async () => {
    const { s, live } = await bootFailed();
    expect(live).toBeTruthy();
    expect(live.attrs.role).toBe("status");
    expect(live.attrs["aria-live"]).toBe("polite");
    expect(s.dom.one("#audit-root")!.contains(live)).toBe(false);
    expect(live.textContent).toBe("");
    expect(s.dom.query('#audit-root [role]').filter((e: El) => e.className.includes("au-retry-note"))).toHaveLength(0);
    expect(s.dom.one("#audit-root")!.innerHTML).not.toMatch(/au-retry-note"[^>]*role="status"/);
  });

  it("F136: Retry writes the note once into the SAME node; polls for 15 min neither recreate nor rewrite it; focus stays on the Failed tile", async () => {
    const { s, live, writes } = await bootFailed();
    s.dom.one(".au-retry-failed")!.fire("click");
    await s.clock.advance(1000);
    expect(s.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(s.dom.one("#au-retry-live")).toBe(live);
    expect(live.textContent).toBe(NOTE);
    expect(writes.filter((w) => w !== "")).toEqual([NOTE]);
    // The visible note still says it, next to the block (F131 placement).
    expect(s.dom.one(".au-retry-note")!.innerHTML).toBe(NOTE);
    const tile = s.active();
    expect(tile.className).toContain("au-failed-tile");
    const n = writes.length;
    for (let i = 0; i < 3; i++) {
      await s.clock.advance(30000);
      expect(s.dom.one("#au-retry-live")).toBe(live);
      expect(writes.length).toBe(n);
      expect(s.active().className).toContain("au-failed-tile");
      expect(s.active().isConnected).toBe(true);
    }
    expect(tile.isConnected).toBe(false); // it really was repainted
    expect(s.gets("/api/audit?").length).toBeGreaterThanOrEqual(5);
  });

  it("F136: keyboard focus on Retry failed survives a poll that still shows failures", async () => {
    const { s } = await bootFailed();
    const btn = s.dom.one(".au-retry-failed")!;
    btn.focus();
    await s.clock.advance(30000);
    expect(btn.isConnected).toBe(false);
    expect(s.active().className).toContain("au-retry-failed");
    expect(s.active().isConnected).toBe(true);
  });

  it("F136: a second retry with the same answer is announced again (cleared, then written after a beat)", async () => {
    const { s, live, writes } = await bootFailed({ status: 200, body: { ok: true, rows_rearmed: 2, rows_stale: 0, stale: [] } }, FAILED2);
    s.dom.one(".au-retry-failed")!.fire("click");
    await s.clock.advance(1000);
    s.dom.one(".au-retry-failed")!.fire("click");
    await s.clock.advance(1000);
    expect(live.textContent).toBe(""); // cleared; the same words come back a beat later
    await s.clock.advance(200);
    expect(s.calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(live.textContent).toBe(NOTE);
    expect(writes.filter((w) => w === NOTE)).toHaveLength(2);
    expect(writes.indexOf("")).toBeGreaterThan(0);
  });

  it("F136: a refused retry is announced in the same region and focus returns to the Retry button", async () => {
    const { s, live } = await bootFailed({ status: 403, body: { ok: false, error: "cross_origin" } }, FAILED2);
    s.dom.one(".au-retry-failed")!.fire("click");
    await s.clock.advance(1000);
    expect(live.textContent).toBe("Retry did not run: cross_origin.");
    expect(s.active().className).toContain("au-retry-failed");
  });
});
