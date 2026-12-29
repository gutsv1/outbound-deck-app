// SDR-U-061..073 for TASK-004-001 -- the four Deals read routes through the
// real router: the admin gate, the empty state, aggregation from events
// ingested through the real route, the timeline, the drift view.
//
// Fixtures are posted through POST /api/ingest/sdr-event rather than written
// to sdr_deals directly, so what these cases assert is the derivation AND the
// read, end to end -- a hand-written row could agree with the reader while
// both disagree with the writer.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, cycleEvent, dealEvent, PIPEDRIVE_TOKEN, sdrEventRequest } from "./helpers/harness";
import { RECONCILE_MAX_PAGES } from "../reconcile";

let h: AuthHarness;
let admin: string;
let member: string;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
  member = await h.sessionFor(
    await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }),
  );
});

afterEach(async () => {
  await h.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const get = (path: string, cookie: string | null) => h.api("GET", path, { cookie });
const post = (body: unknown) => h.fetch(sdrEventRequest(body));

describe("gates (SDR-U-061/062)", () => {
  it("a member is 403 admin_required on every deals route", async () => {
    for (const p of ["/api/deals", "/api/deals/drift", "/api/deals/cycles", "/api/deals/1"]) {
      const res = await get(p, member);
      expect(res.status, p).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("admin_required");
    }
    const run = await h.api("POST", "/api/admin/reconcile/run", { cookie: member });
    expect(run.status).toBe(403);
  });

  it("no session is 401", async () => {
    expect((await get("/api/deals", null)).status).toBe(401);
  });
});

describe("overview (SDR-U-063..068)", () => {
  it("SDR-U-063: an empty database answers zeros and the six seeded lanes", async () => {
    const res = await get("/api/deals", admin);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.totals.deals).toBe(0);
    expect(body.lanes.map((l: { key: string }) => l.key)).toEqual(["westi", "saleout", "salein", "plqi", "inlu", "bry"]);
    expect(body.lanes[0].fu).toEqual([0, 0, 0, 0, 0, 0]);
    expect(body.lanes[0].quiet).toBe(true);
    expect(body.reconcile.last_run).toBeNull();
    expect(body.raised).toEqual([]);
  });

  it("reconcile.last_done is the last DONE run beside a skipped last_run (SPA handoff 3)", async () => {
    const ins =
      "INSERT INTO sdr_reconcile_runs (started_at, finished_at, outcome, skip_reason, quota_level, quota_percent, " +
      "pages, deals_scanned, in_scope, drift_status, drift_stage, untouched, orphans, last_error) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    await h.env.DB.prepare(ins).bind("2026-09-24T03:00:00.000Z", "2026-09-24T03:00:09.000Z", "done", null, "ok", 61, 2, 900, 900, 3, 1, 4, 0, null).run();
    await h.env.DB.prepare(ins).bind("2026-09-25T03:00:00.000Z", "2026-09-25T03:00:00.000Z", "skipped", "quota_amber", "amber", 13, 0, 0, 0, 0, 0, 0, 0, null).run();
    const body = (await (await get("/api/deals", admin)).json()) as Record<string, any>;
    expect(body.reconcile.last_run).toMatchObject({ outcome: "skipped", skip_reason: "quota_amber" });
    expect(body.reconcile.last_done).toMatchObject({ outcome: "done", started_at: "2026-09-24T03:00:00.000Z", deals_scanned: 900, drift_status: 3 });
    // next_due_at counts from the last DONE run, and is ISO with a Z.
    expect(body.reconcile.next_due_at).toBe("2026-09-25T03:00:00.000Z");
  });

  it("SDR-U-064: per-lane counts and the FU histogram follow the events", async () => {
    const at = new Date().toISOString();
    await post(dealEvent(1, "fu_sent", { fu_count: 0, occurred_at: at }));
    await post(dealEvent(2, "fu_sent", { fu_count: 2, occurred_at: at }));
    await post(dealEvent(3, "hold", { hold_reason: "geo", occurred_at: at }));
    await post(dealEvent(4, "raise_to_human", { note: "Rue takeover", occurred_at: at }));
    await post(dealEvent(5, "lost", { lost_reason: "opt_out", occurred_at: at }));
    await post(dealEvent(6, "demo_booked", { occurred_at: at }));
    await post(dealEvent(7, "fu_sent", { agent: "saleout", fu_count: 5, occurred_at: at }));
    await post(cycleEvent("bry"));

    const body = (await (await get("/api/deals", admin)).json()) as Record<string, any>;
    const westi = body.lanes.find((l: { key: string }) => l.key === "westi");
    expect(westi.open).toBe(4);
    expect(westi.held).toBe(1);
    expect(westi.raised).toBe(1);
    expect(westi.handoff).toBe(1);
    expect(westi.lost_7d).toBe(1);
    expect(westi.fu).toEqual([3, 0, 1, 0, 0, 0]);
    expect(westi.quiet).toBe(false);
    const saleout = body.lanes.find((l: { key: string }) => l.key === "saleout");
    expect(saleout.fu).toEqual([0, 0, 0, 0, 0, 1]);
    expect(body.totals).toMatchObject({ deals: 7, open: 5, raised: 1, held: 1, events_24h: 8 });
    expect(body.fu_distribution).toEqual({ "0": 3, "1": 0, "2": 1, "3": 0, "4": 0, "5": 1 });
    expect(body.raised[0]).toMatchObject({ deal_id: 4, lane: "westi", note: "Rue takeover" });
    expect(body.lost_reasons).toEqual([{ reason: "opt_out", n: 1 }]);
    expect(body.cycles).toHaveLength(1);
    expect(body.cycles[0].counts).toEqual({ queue_added: 14, overdue: 9, phase1: 40 });
    const bry = body.lanes.find((l: { key: string }) => l.key === "bry");
    expect(bry.last_cycle.budget_guard).toBe(false);
  });

  it("SDR-U-066: a lost older than 30 days is not a lost reason", async () => {
    await post(dealEvent(1, "lost", { lost_reason: "opt_out", occurred_at: "2026-01-01T00:00:00Z" }));
    const body = (await (await get("/api/deals", admin)).json()) as Record<string, any>;
    expect(body.lost_reasons).toEqual([]);
  });
});

describe("timeline (SDR-U-069..071)", () => {
  it("SDR-U-069: events newest first with applied flags; pipedrive null before reconcile", async () => {
    await post(dealEvent(800153, "fu_sent", { occurred_at: "2026-09-25T10:00:00Z", fu_count: 1 }));
    await post(dealEvent(800153, "raise_to_human", { occurred_at: "2026-09-25T11:00:00Z" }));
    await post(dealEvent(800153, "scenario_q", { occurred_at: "2026-09-25T09:00:00Z" }));
    const res = await get("/api/deals/800153", admin);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.deal.deal_id).toBe(800153);
    expect(body.deal.raised_at).toBe("2026-09-25T11:00:00.000Z");
    expect(body.deal.pipedrive).toBeNull();
    expect(body.drift).toBeNull();
    expect(body.events.map((e: { action: string }) => e.action)).toEqual(["raise_to_human", "fu_sent", "other"]);
    expect(body.events.map((e: { applied: boolean }) => e.applied)).toEqual([true, true, false]);
    expect(body.events[2].raw_action).toBe("scenario_q");
    expect(body.events_truncated).toBe(false);
  });

  it("SDR-U-071: unknown and non-numeric ids are 404 not_found", async () => {
    expect((await get("/api/deals/999", admin)).status).toBe(404);
    expect((await get("/api/deals/abc", admin)).status).toBe(404);
  });
});

describe("drift and cycles (SDR-U-072, 073)", () => {
  it("SDR-U-072: no run yet answers run null and no items", async () => {
    const body = (await (await get("/api/deals/drift", admin)).json()) as Record<string, any>;
    expect(body).toEqual({ ok: true, run: null, items: [], total: 0 });
  });

  it("cycles answers newest first and filters by agent", async () => {
    await post(cycleEvent("bry", { occurred_at: "2026-09-25T10:00:00Z" }));
    await post(cycleEvent("westi", { occurred_at: "2026-09-25T11:00:00Z" }));
    const all = (await (await get("/api/deals/cycles", admin)).json()) as Record<string, any>;
    expect(all.cycles.map((c: { agent: string }) => c.agent)).toEqual(["westi", "bry"]);
    const one = (await (await get("/api/deals/cycles?agent=bry", admin)).json()) as Record<string, any>;
    expect(one.cycles).toHaveLength(1);
  });

  it("SDR-U-073: a D1 failure is 503 deals_unavailable", async () => {
    // The house pattern (health.test.ts): a binding that throws is what an
    // unreachable database looks like from inside the Worker. Only the
    // handler's own queries go through it -- the session read has to keep
    // working for the request to reach the handler at all.
    const realDb = h.env.DB;
    h.env.DB = {
      prepare: (sql: string) => {
        if (sql.includes("sdr_lanes")) throw new Error("D1_ERROR: no such table");
        return realDb.prepare(sql);
      },
    } as unknown as D1Database;
    const res = await get("/api/deals", admin);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("deals_unavailable");
  });
});

describe("drift after a truncated or failed reconcile (RECON-U-011b plan A10; SEC-036 plan A8)", () => {
  /** The real v1 envelope; every deal under the SDR owner, open, pipeline 63. */
  function pdPage(ids: number[], start: number, more: boolean): Response {
    return new Response(JSON.stringify({
      success: true,
      data: ids.map((id) => ({ id, user_id: { id: 1000107 }, pipeline_id: 63, stage_id: 431, status: "open", title: `Deal ${id}`, update_time: "2026-09-01 10:00:00" })),
      additional_data: { pagination: { start, limit: 500, more_items_in_collection: more, next_start: more ? start + ids.length : undefined } },
    }), { status: 200, headers: { "Content-Type": "application/json", "x-daily-ratelimit-token-limit": "5090000", "x-daily-ratelimit-token-remaining": "3000000" } });
  }
  function stubPipedrive(respond: (url: URL) => Response): void {
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(raw).hostname.endsWith("pipedrive.com")) return respond(new URL(raw));
      return previous(input as RequestInfo, init);
    });
  }

  it("an orphan from an older complete run is not shown once the latest done run was capped", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    await h.seedQuota(1_000_000, 5_000_000);
    const at = new Date().toISOString();
    await post(dealEvent(800257, "fu_sent", { agent: "saleout", fu_count: 1, occurred_at: at }));
    await post(dealEvent(800257, "hold", { agent: "saleout", hold_reason: "geo", occurred_at: at }));

    // Run 1: complete, and Pipedrive lists nothing -> 800257 IS an orphan.
    stubPipedrive(() => pdPage([], 0, false));
    expect((await h.api("POST", "/api/admin/reconcile/run", { cookie: admin })).status).toBe(200);
    let body = (await (await get("/api/deals/800257", admin)).json()) as Record<string, any>;
    expect(body.drift).toMatchObject({ kind: "orphan", pipedrive_value: "not under SDR owner" });

    // Run 2: capped at RECONCILE_MAX_PAGES before 800257 was reached.
    vi.unstubAllGlobals();
    stubPipedrive((u) => { const s = Number(u.searchParams.get("start")); return pdPage([1000 + s], s, true); });
    const run = (await (await h.api("POST", "/api/admin/reconcile/run", { cookie: admin })).json()) as Record<string, any>;
    expect(run.run).toMatchObject({ outcome: "done", pages: RECONCILE_MAX_PAGES, last_error: "page_cap", scan_complete: false, orphans: null });

    body = (await (await get("/api/deals/800257", admin)).json()) as Record<string, any>;
    expect(body.drift).toBeNull();
    // The lane key on the detail is `lane` (not `agent`): the reporting agent.
    expect(body.deal.lane).toBe("saleout");
    expect(body.deal.status).toBe("open");

    const overview = (await (await get("/api/deals", admin)).json()) as Record<string, any>;
    expect(overview.reconcile.last_done).toMatchObject({ last_error: "page_cap", scan_complete: 0, orphans: null });
    expect(overview.reconcile.orphan_count).toBeNull();
    expect(overview.reconcile.untouched_count).toBe(RECONCILE_MAX_PAGES);
    const drift = (await (await get("/api/deals/drift", admin)).json()) as Record<string, any>;
    expect(drift.items.some((i: { kind: string }) => i.kind === "orphan")).toBe(false);
  });

  it("SEC-036 / RECON-U-050: a D1 failure in a later write batch keeps the previous done run's findings on every read route", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    await h.seedQuota(1_000_000, 5_000_000);
    await post(dealEvent(800257, "fu_sent", { agent: "saleout", fu_count: 1, occurred_at: new Date().toISOString() }));

    // Run 1: complete and empty -> 800257 is an orphan. Done.
    stubPipedrive(() => pdPage([], 0, false));
    const first = (await (await h.api("POST", "/api/admin/reconcile/run", { cookie: admin })).json()) as Record<string, any>;
    expect(first.run.outcome).toBe("done");

    // Run 2: 150 untouched deals + the orphan -> more than one batch; the
    // second batch throws. Sessions still read through the real binding.
    vi.unstubAllGlobals();
    stubPipedrive(() => pdPage(Array.from({ length: 150 }, (_, i) => 1000 + i), 0, false));
    const realDb = h.env.DB;
    let batches = 0;
    h.env.DB = {
      prepare: (sql: string) => realDb.prepare(sql),
      batch: (stmts: D1PreparedStatement[]) =>
        ++batches === 2 ? Promise.reject(new Error("D1_ERROR: batch 2")) : realDb.batch(stmts),
    } as unknown as D1Database;
    const res = await h.api("POST", "/api/admin/reconcile/run", { cookie: admin });
    expect(res.status).toBe(200);
    const second = (await res.json()) as Record<string, any>;
    expect(batches).toBe(2);
    // The merged `run` is THIS attempt's row: failed, with the real error.
    expect(second.run).toMatchObject({ outcome: "failed", id: first.run.id + 1, deals_scanned: 150, pages: 1 });
    expect(second.run.last_error).toContain("D1_ERROR: batch 2");
    h.env.DB = realDb;

    const overview = (await (await get("/api/deals", admin)).json()) as Record<string, any>;
    expect(overview.reconcile.last_run).toMatchObject({ outcome: "failed" });
    expect(overview.reconcile.last_done).toMatchObject({ id: first.run.id, outcome: "done" });
    expect(overview.reconcile).toMatchObject({ drift_count: 0, untouched_count: 0, orphan_count: 1 });
    const drift = (await (await get("/api/deals/drift", admin)).json()) as Record<string, any>;
    expect(drift.run.id).toBe(first.run.id);
    expect(drift.total).toBe(1);
    expect(drift.items.map((i: { deal_id: number; kind: string }) => [i.deal_id, i.kind])).toEqual([[800257, "orphan"]]);
    const detail = (await (await get("/api/deals/800257", admin)).json()) as Record<string, any>;
    expect(detail.drift).toMatchObject({ kind: "orphan", pipedrive_value: "not under SDR owner" });
  });
});
