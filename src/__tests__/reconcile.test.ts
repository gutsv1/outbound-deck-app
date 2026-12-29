// RECON-U-* for TASK-004-001 -- the nightly reconcile: cron dispatch, the
// budget gate, paging over the real v1 envelope shape, diffDeals() as a pure
// function, and the drift rebuild through a full run.
//
// THE REAL PIPEDRIVE API IS NEVER CALLED FROM HERE. The token is a Worker
// secret against Westpeak's live CRM; every case that gets past the gates
// stubs `globalThis.fetch` for the Pipedrive origin and COUNTS its calls,
// because "a budget skip makes zero requests" is a number.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, dealEvent, PIPEDRIVE_TOKEN, sdrEventRequest, type Harness } from "./helpers/harness";
import { createAuthHarness } from "./helpers/auth";
import {
  diffDeals, laneForPipeline, nextDueAt, RECONCILE_ABANDON_MINUTES, RECONCILE_BATCH_STATEMENTS, RECONCILE_MAX_PAGES,
  QUOTA_STALE_MINUTES, runSdrReconcile, UNTOUCHED_DAYS, type SdrDealLite,
} from "../reconcile";
import type { PipedriveDeal } from "../pipedrive";
import { RECONCILE_CRON } from "../types";

let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface Stub {
  calls: URL[];
}

/** The real envelope from pipedrive-envelope.md: `data` beside
 *  `additional_data.pagination`, `user_id` as an object. */
function page(deals: Partial<PipedriveDeal & { user_id: unknown }>[], start: number, more: boolean): Response {
  return new Response(
    JSON.stringify({
      success: true,
      data: deals.map((d) => ({
        id: d.id,
        user_id: { id: 1000107, name: "Adam Stone", value: 1000107 },
        pipeline_id: d.pipeline_id ?? 12,
        stage_id: d.stage_id ?? 55,
        status: d.status ?? "open",
        title: d.title ?? `Deal ${d.id}`,
        update_time: d.update_time ?? "2026-09-01 10:00:00",
      })),
      additional_data: { pagination: { start, limit: 500, more_items_in_collection: more, next_start: more ? start + deals.length : undefined } },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "x-daily-ratelimit-token-limit": "5090000",
        "x-daily-ratelimit-token-remaining": "3000000",
      },
    },
  );
}

function stubPipedrive(respond: (url: URL) => Response): Stub {
  const stub: Stub = { calls: [] };
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (url.hostname.endsWith("pipedrive.com")) {
      stub.calls.push(url);
      return respond(url);
    }
    return previous(input as RequestInfo, init);
  });
  return stub;
}

const pd = (id: number, extra: Partial<PipedriveDeal> = {}): PipedriveDeal => ({
  id, status: "open", pipeline_id: 12, stage_id: 55, owner_id: 1000107, title: `Deal ${id}`,
  update_time: "2026-09-01 10:00:00", ...extra,
});
const sdr = (deal_id: number, extra: Partial<SdrDealLite> = {}): SdrDealLite => ({
  deal_id, lane: "westi", status: "open", last_event_at: "2026-09-25T00:00:00Z", pd_stage_id: null, ...extra,
});
const LANES = [
  { key: "westi", pipeline_id: 12 },
  { key: "saleout", pipeline_id: 63 },
  { key: "salein", pipeline_id: 63 },
  { key: "bry", pipeline_id: null },
];
const NOW = new Date("2026-09-25T03:00:00Z");

describe("diffDeals() (RECON-U-014..022)", () => {
  it("RECON-U-014/015: status drift, with handoff read as open", () => {
    const d = diffDeals([pd(1, { status: "lost" }), pd(2)], [sdr(1), sdr(2, { status: "handoff" })], LANES, NOW);
    expect(d.drift_status).toBe(1);
    expect(d.items[0]).toMatchObject({ deal_id: 1, kind: "status", bot_value: "open", pipedrive_value: "lost" });
    expect(d.items.find((i) => i.deal_id === 2)).toBeUndefined();
  });

  it("RECON-U-016/017: an absent handoff is not an orphan; an absent open one is (GAP-8)", () => {
    const d = diffDeals([], [sdr(1, { status: "handoff" }), sdr(2)], LANES, NOW);
    expect(d.orphans).toBe(1);
    expect(d.items).toEqual([expect.objectContaining({ deal_id: 2, kind: "orphan" })]);
  });

  it("RECON-U-011b: a truncated scan computes no orphans -- null, not 0 (plan A10)", () => {
    const d = diffDeals([pd(1, { status: "lost" })], [sdr(1), sdr(2)], LANES, NOW, false);
    expect(d.orphans).toBeNull();
    // Findings for what WAS scanned stay.
    expect(d.items.map((i) => [i.deal_id, i.kind])).toEqual([[1, "status"]]);
    // The default is a complete scan, and a complete scan still counts them.
    expect(diffDeals([], [sdr(2)], LANES, NOW).orphans).toBe(1);
  });

  it("RECON-U-018/019/022: untouched lane comes from the pipeline only when unique", () => {
    const d = diffDeals([pd(1), pd(2, { pipeline_id: 63 }), pd(3, { pipeline_id: 99 })], [], LANES, NOW);
    expect(d.untouched).toBe(3);
    expect(d.items.find((i) => i.deal_id === 1)?.lane).toBe("westi");
    expect(d.items.find((i) => i.deal_id === 2)?.lane).toBeNull();
    expect(d.items.find((i) => i.deal_id === 3)?.lane).toBeNull();
    expect(laneForPipeline(LANES, null)).toBeNull();
  });

  it("RECON-U-020: the UNTOUCHED_DAYS boundary", () => {
    const old = new Date(NOW.getTime() - (UNTOUCHED_DAYS + 1) * 86_400_000).toISOString();
    const recent = new Date(NOW.getTime() - (UNTOUCHED_DAYS - 1) * 86_400_000).toISOString();
    const d = diffDeals([pd(1), pd(2)], [sdr(1, { last_event_at: old }), sdr(2, { last_event_at: recent })], LANES, NOW);
    expect(d.items.map((i) => i.deal_id)).toEqual([1]);
  });

  it("RECON-U-021: stage drift only once a stage has been seen before", () => {
    const d = diffDeals([pd(1, { stage_id: 431 }), pd(2, { stage_id: 431 })], [sdr(1, { pd_stage_id: 79 }), sdr(2)], LANES, NOW);
    expect(d.drift_stage).toBe(1);
    expect(d.items[0]).toMatchObject({ deal_id: 1, kind: "stage" });
  });

  it("RECON-U-030: nextDueAt() is the next 03:00 UTC strictly after `from`", () => {
    expect(nextDueAt(new Date("2026-09-25T03:00:02Z"))).toBe("2026-09-26T03:00:00.000Z");
    expect(nextDueAt(new Date("2026-09-25T01:00:00Z"))).toBe("2026-09-25T03:00:00.000Z");
  });
});

describe("gates (RECON-U-001..009)", () => {
  it("RECON-U-001: the minute cron never reconciles", async () => {
    const stub = stubPipedrive(() => page([], 0, false));
    await h.tick();
    expect(await h.reconcileRuns()).toHaveLength(0);
    expect(stub.calls).toHaveLength(0);
  });

  it("RECON-U-002: no token is skipped(unconfigured) with zero calls", async () => {
    const stub = stubPipedrive(() => page([], 0, false));
    delete h.env.PIPEDRIVE_API_TOKEN;
    await h.tick(RECONCILE_CRON);
    const [run] = await h.reconcileRuns();
    expect(run).toMatchObject({ outcome: "skipped", skip_reason: "unconfigured" });
    expect(stub.calls).toHaveLength(0);
  });

  it("RECON-U-003/004/005: budget skip at red and amber, runs at exactly 20%", async () => {
    const stub = stubPipedrive(() => page([], 0, false));
    await h.seedQuota(400_000, 5_090_000);
    expect(await runSdrReconcile(h.env, new Date(), true)).toMatchObject({ outcome: "skipped", skip_reason: "quota_red" });
    expect((await h.reconcileRuns())[0].quota_percent).toBe(7);
    await h.seedQuota(19 * 50_000, 5_000_000);
    expect(await runSdrReconcile(h.env, new Date(), true)).toMatchObject({ outcome: "skipped", skip_reason: "quota_amber" });
    expect(stub.calls).toHaveLength(0);
    await h.seedQuota(1_000_000, 5_000_000);
    expect((await runSdrReconcile(h.env, new Date(), true)).outcome).toBe("done");
    expect(stub.calls).toHaveLength(1);
  });

  it("RECON-U-006/007: an unknown quota is probed first; a failed probe skips", async () => {
    const ok = stubPipedrive((u) => (u.pathname.endsWith("/users/me") ? page([], 0, false) : page([], 0, false)));
    expect((await runSdrReconcile(h.env, new Date(), true)).outcome).toBe("done");
    expect(ok.calls[0].pathname).toContain("/users/me");
    expect(ok.calls).toHaveLength(2);
    expect(ok.calls.some((u) => u.href.includes(PIPEDRIVE_TOKEN))).toBe(true);
    const runs = await h.reconcileRuns();
    expect(runs[0].last_error).toBeNull();

    await h.env.DB.prepare("DELETE FROM sdr_pipedrive_quota").run();
    vi.unstubAllGlobals();
    const bad = stubPipedrive(() => new Response("nope", { status: 401 }));
    const r = await runSdrReconcile(h.env, new Date(), true);
    expect(r).toMatchObject({ outcome: "skipped", skip_reason: "quota_unknown" });
    expect(bad.calls).toHaveLength(1);
    const last = (await h.reconcileRuns()).at(-1)!;
    expect(String(last.last_error)).not.toContain(PIPEDRIVE_TOKEN);
  });

  it("RECON-U-008/009: a done run 6h ago holds the gate; a skipped one does not", async () => {
    stubPipedrive(() => page([], 0, false));
    await h.seedQuota(1_000_000, 5_000_000);
    const ago = new Date(Date.now() - 6 * 3_600_000).toISOString();
    await h.env.DB.prepare("INSERT INTO sdr_reconcile_runs (started_at, outcome) VALUES (?, 'skipped')").bind(ago).run();
    expect((await runSdrReconcile(h.env)).outcome).toBe("done");
    expect((await runSdrReconcile(h.env)).skip_reason).toBe("too_soon");
  });

  it("F67: a red reading older than QUOTA_STALE_MINUTES is re-probed once and the run proceeds; a fresh red one skips with no call", async () => {
    const now = new Date();
    const stub = stubPipedrive(() => page([], 0, false));
    await h.seedQuota(403_870, 4_130_000, new Date(now.getTime() - (QUOTA_STALE_MINUTES - 1) * 60_000).toISOString());
    expect(await runSdrReconcile(h.env, now, true)).toMatchObject({ outcome: "skipped", skip_reason: "quota_red" });
    expect(stub.calls).toHaveLength(0);

    await h.seedQuota(403_870, 4_130_000, new Date(now.getTime() - (QUOTA_STALE_MINUTES + 1) * 60_000).toISOString());
    expect((await runSdrReconcile(h.env, now, true)).outcome).toBe("done");
    expect(stub.calls.map((u) => u.pathname.endsWith("/users/me"))).toEqual([true, false]);
    expect((await h.reconcileRuns()).at(-1)).toMatchObject({ quota_level: "ok", last_error: null });
  });
});

describe("the run (RECON-U-010..012, 023..025)", () => {
  it("RECON-U-010/023/025: pages through the envelope, rebuilds drift, refreshes pd_*", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    await h.fetch(sdrEventRequest(dealEvent(1, "fu_sent", { occurred_at: new Date().toISOString() })));
    await h.fetch(sdrEventRequest(dealEvent(2, "lost", { occurred_at: new Date().toISOString() })));
    await h.fetch(sdrEventRequest(dealEvent(3, "fu_sent", { occurred_at: new Date().toISOString() })));
    const stub = stubPipedrive((u) => {
      const start = Number(u.searchParams.get("start"));
      if (start === 0) return page([{ id: 1, stage_id: 79 }, { id: 2 }], 0, true);
      return page([{ id: 4, pipeline_id: 63, stage_id: 431 }], 2, false);
    });
    await h.tick(RECONCILE_CRON);
    expect(stub.calls.map((u) => u.searchParams.get("start"))).toEqual(["0", "2"]);
    expect(stub.calls[0].searchParams.get("user_id")).toBe("1000107");
    const [run] = await h.reconcileRuns();
    expect(run).toMatchObject({ outcome: "done", pages: 2, deals_scanned: 3, drift_status: 1, untouched: 1, orphans: 1 });
    const drift = await h.drift();
    expect(drift.map((d) => [d.deal_id, d.kind])).toEqual([[2, "status"], [3, "orphan"], [4, "untouched"]]);
    // Pipeline 63 was claimed by BOTH saleout and salein in 0011, so this
    // read null. 0015 moves salein to 66 (pipeline-first attribution,
    // clarifications decision 1) and 63 is unique again: the untouched deal
    // is attributed to saleout. The "unique only" rule itself is still pinned
    // above on the two-lanes-one-pipeline fixture (RECON-U-018/019/022).
    expect(drift[2].lane).toBe("saleout");
    const deals = await h.deals();
    expect(deals[0]).toMatchObject({ deal_id: 1, pd_status: "open", pd_stage_id: 79, pd_title: "Deal 1" });
    expect(deals[0].pd_seen_at).not.toBeNull();
    const quota = await h.env.DB.prepare("SELECT daily_remaining FROM sdr_pipedrive_quota").first<{ daily_remaining: number }>();
    expect(quota?.daily_remaining).toBe(3_000_000);
  });

  it("RECON-U-012: a failed page leaves the previous findings untouched", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    stubPipedrive(() => page([{ id: 9 }], 0, false));
    await runSdrReconcile(h.env, new Date(), true);
    expect(await h.drift()).toHaveLength(1);
    vi.unstubAllGlobals();
    stubPipedrive(() => new Response("boom", { status: 500 }));
    const r = await runSdrReconcile(h.env, new Date(), true);
    expect(r.outcome).toBe("failed");
    expect(await h.drift()).toHaveLength(1);
    expect((await h.reconcileRuns()).at(-1)).toMatchObject({ outcome: "failed" });
  });

  it("RECON-U-011/011b: the page cap is done+page_cap, scan_complete 0, orphans NULL, no orphan rows", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    // Deal 3 is open here and absent upstream: an orphan on a COMPLETE sweep.
    await h.fetch(sdrEventRequest(dealEvent(3, "fu_sent", { occurred_at: new Date().toISOString() })));
    stubPipedrive(() => page([], 0, false));
    expect(await runSdrReconcile(h.env, new Date(), true)).toMatchObject({ outcome: "done", scan_complete: true, orphans: 1 });
    expect((await h.drift()).map((d) => d.kind)).toEqual(["orphan"]);
    expect((await h.reconcileRuns()).at(-1)).toMatchObject({ scan_complete: 1, orphans: 1 });

    // A sweep that never ends: RECONCILE_MAX_PAGES pages, deal 3 never reached.
    vi.unstubAllGlobals();
    const stub = stubPipedrive((u) => {
      const start = Number(u.searchParams.get("start"));
      return page([{ id: 1000 + start }], start, true);
    });
    const r = await runSdrReconcile(h.env, new Date(), true);
    expect(stub.calls).toHaveLength(RECONCILE_MAX_PAGES);
    expect(r).toMatchObject({
      outcome: "done", pages: RECONCILE_MAX_PAGES, deals_scanned: RECONCILE_MAX_PAGES,
      last_error: "page_cap", scan_complete: false, orphans: null,
    });
    expect((await h.reconcileRuns()).at(-1)).toMatchObject({
      outcome: "done", last_error: "page_cap", scan_complete: 0, orphans: null, untouched: RECONCILE_MAX_PAGES,
    });
    // The rebuild is whole: the previous run's orphan row is gone, the
    // untouched findings for the scanned deals are there.
    const drift = await h.drift();
    expect(drift.filter((d) => d.kind === "orphan")).toHaveLength(0);
    expect(drift.filter((d) => d.kind === "untouched")).toHaveLength(RECONCILE_MAX_PAGES);
    expect(drift.find((d) => d.deal_id === 3)).toBeUndefined();
  });

  it("RECON-U-026: never throws when D1 fails mid-run", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    stubPipedrive(() => page([{ id: 9 }], 0, false));
    const realDb = h.env.DB;
    h.env.DB = {
      prepare: (sql: string) => realDb.prepare(sql),
      batch: () => Promise.reject(new Error("D1_ERROR: write failed")),
    } as unknown as D1Database;
    const r = await runSdrReconcile(h.env, new Date(), true);
    expect(r.outcome).toBe("failed");
    await expect(h.tick(RECONCILE_CRON)).resolves.toBeUndefined();
  });

  it("manual trigger: admin-gated POST runs it and returns the run row", async () => {
    const a = await createAuthHarness();
    try {
      a.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
      await a.seedQuota(1_000_000, 5_000_000);
      stubPipedrive(() => page([{ id: 9 }], 0, false));
      const admin = await a.sessionFor(await a.seedUser({ email: "t@westpeak.example", role: "admin", client_id: null }));
      const res = await a.api("POST", "/api/admin/reconcile/run", { cookie: admin });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body.result.outcome).toBe("done");
      // `run` carries the stored row AND the result fields (SPA handoff 7):
      // outcome/pages/deals_scanned/last_error from the result, the counts
      // and quota_* from the row.
      expect(body.run).toMatchObject({
        outcome: "done", pages: 1, deals_scanned: 1, skip_reason: null, last_error: null,
        quota_level: "ok", drift_status: 0, drift_stage: 0, untouched: 1, orphans: 0, scan_complete: true,
      });
      expect(typeof body.run.started_at).toBe("string");
      expect(body.run.started_at.endsWith("Z")).toBe(true);
      expect(await a.drift()).toHaveLength(1);
    } finally {
      await a.dispose();
    }
  });

  it("manual trigger: a second POST while one is paging is 409 reconcile_running", async () => {
    const a = await createAuthHarness();
    try {
      a.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
      await a.seedQuota(1_000_000, 5_000_000);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const previous = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (new URL(raw).hostname.endsWith("pipedrive.com")) {
          await gate;
          return page([{ id: 9 }], 0, false);
        }
        return previous(input as RequestInfo, init);
      });
      const admin = await a.sessionFor(await a.seedUser({ email: "t@westpeak.example", role: "admin", client_id: null }));
      const first = a.api("POST", "/api/admin/reconcile/run", { cookie: admin });
      await new Promise((r) => setTimeout(r, 50));
      const second = await a.api("POST", "/api/admin/reconcile/run", { cookie: admin });
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toBe("reconcile_running");
      release();
      const res = await first;
      expect(res.status).toBe(200);
      expect(((await res.json()) as Record<string, any>).run.outcome).toBe("done");
      // The flag clears: a third call runs again.
      const third = await a.api("POST", "/api/admin/reconcile/run", { cookie: admin });
      expect(third.status).toBe(200);
    } finally {
      await a.dispose();
    }
  });
});

describe("the write protocol (plan A8: RECON-U-049/050, SEC-036)", () => {
  /** n open deals with consecutive ids; > RECONCILE_BATCH_STATEMENTS of them
   *  makes the write span more than one batch, which is the normal case on
   *  the first production nights, not the edge. */
  const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i }));

  it("RECON-U-049: the run row goes in first as `running`; the flip to `done` closes the LAST batch", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    stubPipedrive(() => page(ids(150), 0, false));
    const realDb = h.env.DB;
    const outcome = async () =>
      (await realDb.prepare("SELECT outcome FROM sdr_reconcile_runs ORDER BY id DESC LIMIT 1").first<{ outcome: string }>())?.outcome ?? null;
    const seen: Array<[string | null, number, string | null]> = [];
    h.env.DB = {
      prepare: (sql: string) => realDb.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        const before = await outcome();
        const res = await realDb.batch(stmts);
        seen.push([before, stmts.length, await outcome()]);
        return res;
      },
    } as unknown as D1Database;
    expect((await runSdrReconcile(h.env, new Date(), true)).outcome).toBe("done");
    // 150 drift rows + the flip = 151 statements: two batches. The row exists
    // (as `running`) before the first, and is `done` only after the second.
    expect(seen).toEqual([["running", RECONCILE_BATCH_STATEMENTS, "running"], ["running", 51, "done"]]);
    const runs = await h.reconcileRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: "done", untouched: 150, deals_scanned: 150, last_error: null });
    expect(typeof runs[0].finished_at).toBe("string");
    const drift = await h.drift();
    expect(drift).toHaveLength(150);
    expect(new Set(drift.map((d) => d.run_id))).toEqual(new Set([runs[0].id]));
  });

  it("RECON-U-050/SEC-036: a D1 failure in a later batch leaves the previous done run's findings and marks THIS run failed", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    // Deal 9 is known to the bots but idle -> untouched, with a pd_* refresh.
    await h.fetch(sdrEventRequest(dealEvent(9, "fu_sent", { occurred_at: "2026-01-01T00:00:00Z" })));
    stubPipedrive(() => page([{ id: 9 }], 0, false));
    expect((await runSdrReconcile(h.env, new Date(), true)).outcome).toBe("done");
    const [first] = await h.reconcileRuns();
    expect((await h.drift()).map((d) => [d.run_id, d.deal_id, d.kind])).toEqual([[first.id, 9, "untouched"]]);
    const seenAt = (await h.deals())[0].pd_seen_at;
    expect(seenAt).not.toBeNull();

    // 151 drift rows + 1 pd_* update + the flip: batch 2 rejects.
    vi.unstubAllGlobals();
    stubPipedrive(() => page([{ id: 9 }, ...ids(150, 100)], 0, false));
    const realDb = h.env.DB;
    let batches = 0;
    h.env.DB = {
      prepare: (sql: string) => realDb.prepare(sql),
      batch: (stmts: D1PreparedStatement[]) =>
        ++batches === 2 ? Promise.reject(new Error("D1_ERROR: batch 2")) : realDb.batch(stmts),
    } as unknown as D1Database;
    const r = await runSdrReconcile(h.env, new Date(), true);
    expect(batches).toBe(2);
    expect(r).toMatchObject({ outcome: "failed", deals_scanned: 151, pages: 1, scan_complete: null, orphans: null });
    expect(r.last_error).toContain("D1_ERROR: batch 2");
    const runs = await h.reconcileRuns();
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ outcome: "failed", deals_scanned: 151, pages: 1 });
    expect(String(runs[1].last_error)).toContain("D1_ERROR: batch 2");
    // The only done run is still the first, its findings are all there is,
    // and nothing of the failed rebuild leaked into pd_*.
    expect(runs.filter((x) => x.outcome === "done").map((x) => x.id)).toEqual([first.id]);
    expect((await h.drift()).map((d) => [d.run_id, d.deal_id])).toEqual([[first.id, 9]]);
    expect((await h.deals())[0].pd_seen_at).toBe(seenAt);

    // A later good run supersedes it whole: only its rows remain.
    h.env.DB = realDb;
    expect((await runSdrReconcile(h.env, new Date(), true)).outcome).toBe("done");
    const third = (await h.reconcileRuns()).at(-1)!;
    expect(third).toMatchObject({ outcome: "done", untouched: 151 });
    const drift = await h.drift();
    expect(drift).toHaveLength(151);
    expect(new Set(drift.map((d) => d.run_id))).toEqual(new Set([third.id]));
  });

  it("a `running` row left by a crashed isolate is marked failed(abandoned) by the next run; a fresh one is not", async () => {
    await h.seedQuota(1_000_000, 5_000_000);
    stubPipedrive(() => page([], 0, false));
    const stale = new Date(NOW.getTime() - (RECONCILE_ABANDON_MINUTES + 1) * 60_000).toISOString();
    const fresh = new Date(NOW.getTime() - 60_000).toISOString();
    await h.env.DB.prepare("INSERT INTO sdr_reconcile_runs (started_at, outcome) VALUES (?, 'running'), (?, 'running')")
      .bind(stale, fresh).run();
    expect((await runSdrReconcile(h.env, NOW, true)).outcome).toBe("done");
    const runs = await h.reconcileRuns();
    expect(runs.map((x) => x.outcome)).toEqual(["failed", "running", "done"]);
    expect(runs[0]).toMatchObject({ last_error: "abandoned", finished_at: NOW.toISOString() });
    // A skip never creates a running row, and never touches one either.
    expect((await runSdrReconcile(h.env, NOW)).skip_reason).toBe("too_soon");
    expect((await h.reconcileRuns()).map((x) => x.outcome)).toEqual(["failed", "running", "done", "skipped"]);
  });
});
