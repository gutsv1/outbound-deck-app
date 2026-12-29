// Outbound Deck Customizer job admin routes (spec 4.1, task 3): list, detail,
// cancel, requeue, downloads. CZR-UNIT-005, CZR-UNIT-006.
// Real router, Miniflare D1 + R2, real migrations incl. 0048.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czInputKey, czResultKey } from "../czcore";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { bwCsv, CZ_TOKEN, czApi, host, hostRow, json, seedRows, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;
let member: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

const newJob = async (csv = bwCsv(5)) => (await json<{ job: { id: string } }>(await upload(h, admin, csv))).job.id;
const claim = async () => json<{ job: { id: string } | null }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const setJob = (id: string, sql: string, ...args: unknown[]) => h.env.DB.prepare(`UPDATE lg_cz_jobs SET ${sql} WHERE id = ?`).bind(...args, id).run();
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const post = (id: string, action: string, cookie = admin) => czApi(h, cookie, "POST", `jobs/${id}/${action}`);
const rowCount = async (id: string) => (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ?").bind(id).first<{ n: number }>())?.n;

describe("GET /api/customizer/jobs + /jobs/:id", () => {
  it("lists newest first with counts, stale flag and host line; detail carries events + download flags", async () => {
    const a = await newJob();
    const b = await newJob();
    await setJob(a, "created_at = ?", ago(10));
    expect((await claim()).job?.id).toBe(a);
    await host(h, "POST", `jobs/${a}/rows`, { seq: 0, rows: [hostRow(0), hostRow(1, { elv_result: "catch_all" })] });
    await setJob(a, "heartbeat_at = ?", ago(31));
    const res = await czApi(h, admin, "GET", "jobs");
    expect(res.status).toBe(200);
    const body = await json<{ jobs: Record<string, unknown>[]; host: Record<string, unknown> }>(res);
    expect(body.jobs.map((j) => j.id)).toEqual([b, a]);
    expect(body.jobs[1]).toMatchObject({ state: "running", stale: true, counts: { rows: 2, loadable: 1, approved: 0, rejected: 0, loaded: 0 } });
    expect(body.jobs[0]).toMatchObject({ state: "queued", stale: false, counts: { rows: 0 }, created_by: "pedro@westpeak.example" });
    expect(body.host).toMatchObject({ busy: 1, slots: 4 });
    expect(body.host.last_seen_at).toEqual(expect.any(String));

    const d = await json<{ job: Record<string, unknown>; events: { kind: string; actor: string }[]; downloads: Record<string, boolean> }>(
      await czApi(h, admin, "GET", `jobs/${a}`));
    expect(d.events.map((e) => e.kind)).toEqual(["uploaded", "claimed"]);
    expect(d.events[0].actor).toBe("pedro@westpeak.example");
    expect(d.downloads).toEqual({ input: true, result: false, reviewed: true });
  });

  it("members get 403, unknown id 404, malformed id 404", async () => {
    const a = await newJob();
    expect((await czApi(h, member, "GET", "jobs")).status).toBe(403);
    expect((await czApi(h, member, "GET", `jobs/${a}`)).status).toBe(403);
    expect((await post(a, "cancel", member)).status).toBe(403);
    expect((await czApi(h, admin, "GET", "jobs/cz_00000000000000000000000000")).status).toBe(404);
    expect((await czApi(h, admin, "GET", "jobs/nope")).status).toBe(404);
    expect((await job(a))?.state).toBe("queued");
  });
});

describe("cancel / requeue", () => {
  it("CZR-UNIT-005 cancel works on queued and running only; the host then gets cancel:true; audited", async () => {
    const q = await newJob();
    const r = await newJob();
    await setJob(q, "created_at = ?", ago(1));
    await setJob(r, "created_at = ?", ago(5));
    expect((await claim()).job?.id).toBe(r);
    expect(await json(await post(q, "cancel"))).toEqual({ ok: true, state: "cancelled" });
    expect((await post(r, "cancel")).status).toBe(200);
    const prog = await json(await host(h, "POST", `jobs/${r}/progress`, { stage: "crawling", done: 1, total: 5 }));
    expect(prog).toMatchObject({ ok: true, cancel: true });
    expect((await claim()).job).toBeNull();
    const ev = await h.env.DB.prepare("SELECT actor FROM lg_cz_events WHERE job_id = ? AND kind = 'cancelled'").bind(q).all();
    expect(ev.results).toEqual([{ actor: "pedro@westpeak.example" }]);
    for (const state of ["cancelled", "ready", "failed", "loaded", "loaded_partial"]) {
      await setJob(q, "state = ?", state);
      const res = await post(q, "cancel");
      expect(res.status, state).toBe(409);
      expect(await json(res)).toMatchObject({ error: "not_cancellable", state });
    }
  });

  it("CZR-UNIT-005 requeue: failed or stale running only; attempt+1, old rows + result purged, host can re-claim", async () => {
    const a = await newJob();
    expect((await claim()).job?.id).toBe(a);
    await host(h, "POST", `jobs/${a}/rows`, { seq: 0, rows: [hostRow(0), hostRow(1)] });
    await host(h, "PUT", `jobs/${a}/result`, "a,b\n1,2\n");
    await host(h, "POST", `jobs/${a}/progress`, { stage: "verifying", done: 2, total: 5 });

    // Fresh heartbeat: not stale, refused, nothing lost.
    let res = await post(a, "requeue");
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ error: "not_requeueable", state: "running" });
    expect(await rowCount(a)).toBe(2);

    await setJob(a, "heartbeat_at = ?", ago(31));
    res = await post(a, "requeue");
    expect(await json(res)).toEqual({ ok: true, state: "queued", attempt: 1 });
    expect(await job(a)).toMatchObject({ state: "queued", attempt: 1, stage: null, stage_done: 0, heartbeat_at: null, claimed_at: null });
    expect(await rowCount(a)).toBe(0);
    expect(await h.env.MEDIA.get(czResultKey(a))).toBeNull();
    expect(await h.env.MEDIA.get(czInputKey(a))).not.toBeNull();
    expect((await claim()).job?.id).toBe(a);

    await host(h, "POST", `jobs/${a}/complete`, { ok: false, error: "ELV credits exhausted" });
    expect((await job(a))?.state).toBe("failed");
    expect(await json(await post(a, "requeue"))).toMatchObject({ ok: true, attempt: 2 });
    const kinds = await h.env.DB.prepare("SELECT actor FROM lg_cz_events WHERE job_id = ? AND kind = 'requeued'").bind(a).all();
    expect(kinds.results).toHaveLength(2);
  });

  it("CZR-UNIT-005 requeue returns 409 for every other state", async () => {
    const a = await newJob();
    for (const state of ["queued", "ready", "cancelled", "loaded", "loaded_partial"]) {
      await setJob(a, "state = ?, heartbeat_at = ?", state, ago(120));
      const res = await post(a, "requeue");
      expect(res.status, state).toBe(409);
      expect(await json(res)).toMatchObject({ error: "not_requeueable", state });
    }
    expect((await job(a))?.attempt).toBe(0);
  });
});

describe("GET /jobs/:id/download", () => {
  it("CZR-UNIT-006 input and result return the exact R2 bytes as attachments; missing result 404", async () => {
    const csv = `﻿${bwCsv(3)}`;
    const a = await newJob(csv);
    let res = await czApi(h, admin, "GET", `jobs/${a}/download?kind=input`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="bw.csv"');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new TextEncoder().encode(csv));
    expect((await czApi(h, admin, "GET", `jobs/${a}/download?kind=result`)).status).toBe(404);
    await claim();
    const result = "elv result,website,email\r\nok,\"a,b.com\",x@y.com\r\n";
    await host(h, "PUT", `jobs/${a}/result`, result);
    res = await czApi(h, admin, "GET", `jobs/${a}/download?kind=result`);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="bw.result.csv"');
    expect(await res.text()).toBe(result);
    expect((await czApi(h, admin, "GET", `jobs/${a}/download?kind=zip`)).status).toBe(400);
    expect((await czApi(h, member, "GET", `jobs/${a}/download?kind=input`)).status).toBe(403);
  });

  it("CZR-UNIT-006 reviewed CSV has review,loadable,load_status and all 4,500 rows (keyset pages)", async () => {
    const a = await newJob();
    await seedRows(h, a, 4500);
    await h.env.DB.prepare("UPDATE lg_cz_rows SET review = 'approved', load_status = 'uploaded' WHERE job_id = ? AND idx = 4499").bind(a).run();
    const other = await newJob();
    await seedRows(h, other, 10);
    const res = await czApi(h, admin, "GET", `jobs/${a}/download?kind=reviewed`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="bw.reviewed.csv"');
    const lines = (await res.text()).trimEnd().split("\r\n");
    expect(lines[0]).toContain("review,loadable,load_status");
    expect(lines).toHaveLength(4501);
    // + phone, phone_flag (2026-11-16), appended and empty here.
    expect(lines[0].endsWith(",phone,phone_flag")).toBe(true);
    expect(lines[1]).toBe('"Co, ""0""",,r0@x0.com,,svc,,,,0,pending,1,,,,');
    expect(lines[4500]).toBe('"Co, ""4499""",,r4499@x4499.com,,svc,,,,0,approved,1,uploaded,,,');
    expect(new Set(lines.slice(1).map((l) => l.split(",")[3])).size).toBe(4500);
  });
});
