// Fix round 5b-2 -- /audit. Each case failed on origin/master
// 991a40e and passes with the fix:
//   F113 a poll repaints head/banner/tiles + rows, never the filter bar; a
//        half-typed Deal id is neither lost nor applied; focus survives.
//   F114 no second GET while one is out; "data may be stale" instead.
//   F115 a tick that fell while the mode dialog was open runs on close.
//   F97  outage banner: notice-bad + "!", "failing since", "audit paused",
//        a persistent role=status live region, >= 4.5:1 small print.
//   F110 unknown ?intent / ?action values are dropped (and leave the URL).
//   F94  backfill copy: lease countdown, "the last N failed".
//   F83  disabled ghost button style; the label changes at the click.
//   F104 'Skipped · deal closed' (pill-muted) >= 4.5:1.
// Harness: helpers/spa.ts (region-aware fake DOM, fake clock).

import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";
import { contrast, hex, ruleValue, token } from "./helpers/contrast";

const NOW = new Date().toISOString();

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
    ...over,
  };
}
const ok = (b: unknown = body()): Resp => ({ status: 200, body: b });
const boot = (url = "/audit", respond: (c: Call) => Resp | Promise<Resp> = () => ok()) => bootSpa(url, ["audit.js"], respond);

describe("F113 the 30 s poll leaves the filter bar alone", () => {
  it("F113: a poll repaints the head and the rows, never #au-filters or the Deal id box", async () => {
    const s = await boot();
    const deal = s.dom.one("#au-deal")!;
    const filters = s.dom.one("#au-filters")!;
    const rowsBefore = s.dom.one("#au-rows")!.innerHTML;
    expect(deal && filters).toBeTruthy();
    s.respond(() => ok(body({ rows: [row(3), row(1), row(2)] })));
    await s.clock.advance(30000);
    expect(s.gets("/api/audit?")).toHaveLength(2);
    expect(s.dom.one("#au-deal")).toBe(deal);
    expect(s.dom.one("#au-filters")).toBe(filters);
    expect(deal.isConnected).toBe(true);
    expect(s.dom.one("#au-rows")!.innerHTML).not.toBe(rowsBefore);
    expect(s.dom.one("#au-rows")!.innerHTML).toContain("call me 3");
  });

  it("F113: a half-typed Deal id keeps focus and value through a poll and is never sent as a filter", async () => {
    const s = await boot();
    const deal = s.dom.one("#au-deal")!;
    deal.focus();
    deal.value = "87001"; // still typing 870012
    await s.clock.advance(30000);
    expect(s.gets("/api/audit?")).toHaveLength(2);
    expect(s.calls.some((c) => c.url.includes("deal_id"))).toBe(false);
    expect(s.location.search).toBe("");
    expect(s.active()).toBe(deal);
    expect(deal.value).toBe("87001");
    // Held while the box has focus, painted when it lets go.
    expect(s.run("auditUi.held")).toBe(true);
    const footer = s.dom.one(".au-footer");
    s.dom.one(".au-refresh")!.focus(); // Tab away: focus moves, then `blur` fires
    expect(s.run("auditUi.held")).toBe(false);
    expect(footer!.isConnected).toBe(false); // the rows region was repainted
    expect(s.dom.one(".au-footer")).toBeTruthy();
  });

  it("F113: keyboard focus on a lane chip survives a poll", async () => {
    const s = await boot();
    s.dom.query("[data-au-lane]").find((b) => b.dataset.auLane === "bry")!.focus();
    await s.clock.advance(30000);
    expect(s.gets("/api/audit?")).toHaveLength(2);
    expect(s.active().dataset.auLane).toBe("bry");
    expect(s.active().isConnected).toBe(true);
  });

  it("F113 (shared helper): a chip click re-routes and the chip it came from has focus after the load", async () => {
    const s = await boot();
    const chip = s.dom.query("[data-au-lane]").find((b) => b.dataset.auLane === "westi")!;
    chip.focus();
    chip.fire("click");
    await s.clock.flush();
    expect(s.location.search).toBe("?lane=westi");
    expect(s.gets("/api/audit?").at(-1)!.url).toBe("/api/audit?lane=westi");
    expect(s.active().dataset.auLane).toBe("westi");
    expect(s.active().isConnected).toBe(true);
    expect(s.active().className).toContain("is-on");
  });

  it("F113: Refresh keeps focus on the new Refresh button", async () => {
    const s = await boot();
    const r = s.dom.one(".au-refresh")!;
    r.focus();
    r.fire("click");
    await s.clock.flush();
    expect(s.gets("/api/audit?")).toHaveLength(2);
    expect(s.active()).not.toBe(r);
    expect(s.active().className).toContain("au-refresh");
  });
});

describe("F114 / F115 poll scheduling", () => {
  it("F114: a tick while a GET is still out starts no second GET and says the data may be stale; the slow answer paints", async () => {
    const s = await boot();
    let release: ((r: Resp) => void) | null = null;
    s.respond(() => new Promise<Resp>((r) => { release = r; }));
    await s.clock.advance(30000); // poll 1 goes out and hangs (45 s backend)
    await s.clock.advance(30000); // tick 2: must not overlap
    expect(s.gets("/api/audit?")).toHaveLength(2);
    expect(s.run("auditUi.missed")).toBe(1);
    expect(s.dom.one(".au-updated")!.innerHTML).toContain("data may be stale");
    release!(ok(body({ rows: [row(9)] })));
    await s.clock.flush();
    expect(s.dom.one("#au-rows")!.innerHTML).toContain("call me 9");
    expect(s.run("auditUi.missed")).toBe(0);
    expect(s.dom.one(".au-updated")!.innerHTML).not.toContain("stale");
    s.respond(() => ok());
    await s.clock.advance(30000);
    expect(s.gets("/api/audit?")).toHaveLength(3);
  });

  it("F115: a tick that fell while the mode dialog was open is fetched the moment it closes", async () => {
    const s = await boot();
    s.dom.one(".au-mode")!.fire("click");
    expect(s.dom.one(".au-cancel")).toBeTruthy();
    await s.clock.advance(30000);
    expect(s.gets("/api/audit?")).toHaveLength(1); // deferred, not fetched under the dialog
    s.dom.one(".au-cancel")!.fire("click");
    await s.clock.flush();
    expect(s.gets("/api/audit?")).toHaveLength(2); // at once, not ~30 s later
    expect(s.active().className).toContain("au-mode"); // focus back on the opener
  });

  it("F115: no tick while open -> closing fetches nothing extra", async () => {
    const s = await boot();
    s.dom.one(".au-mode")!.fire("click");
    s.dom.one(".au-cancel")!.fire("click");
    await s.clock.flush();
    expect(s.gets("/api/audit?")).toHaveLength(1);
  });

  it("F115: a successful switch re-reads exactly once", async () => {
    const s = await boot("/audit", (c) => (c.method === "PUT" ? ok({ ok: true, mode: "active" }) : ok()));
    s.dom.one(".au-mode")!.fire("click");
    s.dom.one(".au-confirm")!.fire("click");
    await s.clock.flush();
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(s.gets("/api/audit?")).toHaveLength(2);
  });
});

const OUTAGE = { last_error: "pipedrive_503: {\"success\":false}", error_since: "2026-10-07T10:20:00.000Z" };

describe("F97 outage banner", () => {
  it("F97: a poll-delivered outage turns the banner into the error notice and is read out by a persistent live region; recovery is announced", async () => {
    const s = await boot();
    const live = s.dom.one("#au-live")!;
    expect(live).toBeTruthy();
    expect(live.attrs.role).toBe("status");
    expect(live.attrs["aria-live"]).toBe("polite");
    expect(s.dom.one(".notice-bad")).toBeNull();
    s.respond(() => ok(body({}, OUTAGE)));
    await s.clock.advance(30000);
    expect(s.dom.one("#au-live")).toBe(live); // not replaced by the repaint
    expect(live.textContent).toBe("Pipedrive failing since 2026-10-07 10:20Z — new replies are not indexed until it recovers.");
    const notice = s.dom.one(".notice-bad")!;
    expect(notice).toBeTruthy();
    expect(notice.innerHTML).toContain('<span class="notice-ico au-banner-ico" aria-hidden="true">!</span>');
    expect(notice.innerHTML).toContain('<span class="au-outage">Pipedrive failing since 2026-10-07 10:20Z');
    s.respond(() => ok());
    await s.clock.advance(30000);
    expect(live.textContent).toBe("Pipedrive reads recovered.");
    expect(s.dom.one(".notice-bad")).toBeNull();
  });

  it("F97: active mode during an outage is NOT green; quota red says the audit is paused", async () => {
    const s = await boot();
    const active = { value: "active", updated_by: "a@westpeak.example", updated_at: NOW };
    const html = s.run(`auBannerHtml(${JSON.stringify(active)}, ${JSON.stringify({ ...OUTAGE, quota_level: "ok" })})`) as string;
    expect(html.startsWith('<div class="notice notice-bad">')).toBe(true);
    const red = s.run(`auBannerHtml({ value: "shadow" }, { quota_level: "red", quota_percent: 3, last_error: null })`) as string;
    expect(red.startsWith('<div class="notice notice-bad">')).toBe(true);
    expect(red).toContain("Audit paused — the Pipedrive budget is red");
    // No first-failure stamp (older server): say when it last tried, never "since".
    const old = s.run(`auditOutageCopy({ last_error: "x", last_run_at: "2026-10-07T10:40:00Z" })`) as string;
    expect(old).toBe("Pipedrive failing (last attempt 2026-10-07 10:40Z) — new replies are not indexed until it recovers.");
    expect(s.run(`auditOutageCopy({ quota_level: "ok" })`)).toBe("");
  });

  it("F97: the banner's small print and outage line are >= 4.5:1 on their own fill (was --muted 3.37:1)", () => {
    for (const tone of ["notice-warn", "notice-ok", "notice-bad"]) {
      const bg = hex(ruleValue(`.${tone}`, "background"));
      const fg = hex(ruleValue(`.${tone} .au-banner-detail`, "color"));
      expect(contrast(fg, bg), tone).toBeGreaterThanOrEqual(4.5);
    }
    const bad = hex(ruleValue(".notice-bad", "background"));
    expect(contrast(hex(ruleValue(".au-outage", "color")), bad)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#ffffff", hex(ruleValue(".au-banner-ico", "background")))).toBeGreaterThanOrEqual(4.5);
  });
});

describe("F110 unknown /audit URL values", () => {
  it("F110: ?intent=FOO&action=__proto__&lane=BRY -> lane bry only, in the request and the address bar", async () => {
    const s = await boot("/audit?intent=FOO&action=__proto__&lane=BRY");
    expect(s.gets("/api/audit?")[0].url).toBe("/api/audit?lane=bry");
    expect(s.location.search).toBe("?lane=bry");
    expect(s.run("JSON.stringify(auditUi.filters)")).toBe('{"lane":"bry","intent":"","action":"","deal_id":""}');
    expect(s.dom.query("[data-au-lane]").find((b) => b.className.includes("is-on"))!.dataset.auLane).toBe("bry");
  });

  it("F110: ?lane=none is the unmapped chip; known values are kept as they are", async () => {
    const s = await boot("/audit?lane=none&intent=AVAILABILITY&action=created");
    expect(s.gets("/api/audit?")[0].url).toBe("/api/audit?lane=unmapped&intent=AVAILABILITY&action=created");
  });
});

describe("F94 / F83 backfill copy and state", () => {
  it("F94: while the server still holds a stopped run's lease the note says when the button frees up", async () => {
    const s = await boot();
    s.run(`auditUi.backfill.note = "Backfill stopped. Run it again to resume from the cursor."`);
    const at = new Date(Date.now() + 90_000).toISOString();
    expect(s.run(`auditBackfillNote({ status: "paging", running: true, available_at: ${JSON.stringify(at)} })`))
      .toBe("Backfill stopped. Run it again to resume from the cursor. Available again in ~2 min.");
    // This tab's own loop, a lapsed lease, or no stamp: no countdown.
    expect(s.run(`auditBackfillNote({ running: true, available_at: "2020-01-01T00:00:00Z" })`)).toBe("Backfill stopped. Run it again to resume from the cursor.");
    expect(s.run(`auditBackfillNote({ running: true, available_at: null })`)).toBe("Backfill stopped. Run it again to resume from the cursor.");
  });

  it("F94: the brake message counts the run's calls AND how many in a row failed (9 calls, the last 5 failed)", async () => {
    let n = 0;
    const s = await boot("/audit", (c) => {
      if (c.method !== "POST") return ok();
      n++;
      return n <= 4
        ? ok({ ok: true, done: false, cursor: { day: "2026-09-2" + n, offset: 0 }, notes_indexed: 100, last_error: null })
        : ok({ ok: true, done: false, cursor: { day: "2026-09-24", offset: 0 }, notes_indexed: 0, last_error: "pipedrive_500: upstream" });
    });
    s.dom.one(".au-backfill")!.fire("click");
    for (let i = 0; i < 8; i++) await s.clock.advance(60000);
    expect(n).toBe(9);
    expect(s.run("auditUi.backfill.note")).toBe("Backfill paused after 9 calls: the last 5 failed (pipedrive_500: upstream). Run it again later.");
  });

  it("F83: the label changes at the click, before the first answer", async () => {
    const s = await boot("/audit", (c) => (c.method === "POST" ? new Promise<Resp>(() => {}) : ok()));
    const b = s.dom.one(".au-backfill")!;
    expect(b.textContent).toBe("Run 14-day backfill");
    b.fire("click");
    expect(b.textContent).toBe("Backfill starting…");
    expect(b.disabled).toBe(true);
  });

  it("F83: a disabled ghost button has its own look (not-allowed cursor, muted ink, no shadow)", () => {
    expect(ruleValue(".btn-ghost:disabled", "cursor")).toBe("not-allowed");
    expect(hex(ruleValue(".btn-ghost:disabled", "color"))).toBe(token("muted"));
    expect(ruleValue(".btn-ghost:disabled", "box-shadow")).toBe("none");
  });
});

describe("F104 muted action pill", () => {
  it("F104: 'Skipped · deal closed' (pill-muted) text is >= 4.5:1 on its fill (was 3.37:1)", () => {
    expect(contrast(hex(ruleValue(".pill-muted", "color")), hex(ruleValue(".pill-muted", "background")))).toBeGreaterThanOrEqual(4.5);
  });
});
