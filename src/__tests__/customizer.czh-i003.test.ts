// CZH-I-003 (QA): claim concurrency cap of 4, FIFO by created_at,
// at_capacity / none_queued, input gating. Real router, Miniflare D1 + R2,
// real migrations incl. 0048. Jobs are created through the real admin upload
// API; created_at is then rewritten so FIFO order is the REVERSE of upload
// order. That way a pass proves ordering by created_at, not by insertion/id.
import { afterEach, describe, expect, it, vi } from "vitest";
import { czInputKey } from "../czcore";
import { CZ_MAX_RUNNING } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { bwCsv, CZ_TOKEN, host, hostRow, json, upload } from "./helpers/czfx";

type ClaimJob = { id: string; profile: string; source: string; filename_token: string; input_rows: number };
type Claim = { ok: boolean; job: ClaimJob | null; reason?: string };

const live: AuthHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (live.length) await live.pop()!.dispose();
});

async function fresh(): Promise<{ h: AuthHarness; admin: string }> {
  const h = await createAuthHarness();
  live.push(h);
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  return { h, admin };
}

/** Upload cap + 1 = 5 jobs, then stamp created_at so the LAST uploaded is oldest.
 *  Returns ids in FIFO order [t1..t5]; t1 has bwCsv(9) -> 9 rows. */
async function seed5(h: AuthHarness, admin: string): Promise<string[]> {
  const up: string[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await upload(h, admin, bwCsv(5 + i), "plq", `bw${i}.csv`);
    expect(res.status).toBe(201);
    up.push((await json<{ job: { id: string } }>(res)).job.id);
  }
  const fifo = [...up].reverse();
  for (let i = 0; i < 5; i++) {
    const stamp = `2026-11-01T00:00:0${i + 1}.000Z`;
    await h.env.DB.prepare("UPDATE lg_cz_jobs SET created_at = ? WHERE id = ?").bind(stamp, fifo[i]).run();
  }
  return fifo;
}

const claim = async (h: AuthHarness): Promise<Claim> => {
  const res = await host(h, "POST", "claim", { host: "leadgen", running: 0 });
  expect(res.status).toBe(200);
  return json<Claim>(res);
};
const runningCount = async (h: AuthHarness) =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs WHERE state = 'running'").first<{ n: number }>())?.n;
const stateOf = async (h: AuthHarness, id: string) =>
  (await h.env.DB.prepare("SELECT state FROM lg_cz_jobs WHERE id = ?").bind(id).first<{ state: string }>())?.state;

describe("CZH-I-003", () => {
  it("CZH-I-003 AC1-3: none_queued + host stamp; FIFO t1..t4 then at_capacity; complete(rows ok) frees a slot -> t5", async () => {
    const { h, admin } = await fresh();
    expect(CZ_MAX_RUNNING).toBe(4);

    // AC1: empty queue
    const before = await h.env.DB.prepare("SELECT last_seen_at FROM lg_cz_host WHERE id = 1").first<{ last_seen_at: string | null }>();
    expect(before?.last_seen_at).toBeNull();
    expect(await claim(h)).toEqual({ ok: true, job: null, reason: "none_queued" });
    const after = await h.env.DB.prepare("SELECT last_seen_at FROM lg_cz_host WHERE id = 1").first<{ last_seen_at: string | null }>();
    expect(after?.last_seen_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // AC2: FIFO by created_at
    const [t1, t2, t3, t4, t5] = await seed5(h, admin);
    const a = await claim(h);
    // t1 is the 5th upload (bwCsv(9)) -> input_rows 9
    expect(a.job).toEqual({ id: t1, profile: "plq", source: "builtwith", filename_token: "_clients_builtwith_pelican_plq_", input_rows: 9 });
    const b = await claim(h);
    expect(b.job?.id).toBe(t2);
    expect(b.job).toMatchObject({ profile: "plq", source: "builtwith", input_rows: 8 });
    expect(typeof b.job?.filename_token).toBe("string");
    expect((await claim(h)).job?.id).toBe(t3);
    expect((await claim(h)).job?.id).toBe(t4);
    expect(await claim(h)).toEqual({ ok: true, job: null, reason: "at_capacity" });
    expect(await runningCount(h)).toBe(4);
    expect(await stateOf(h, t5)).toBe("queued");

    // AC3: complete t1 properly (rows + complete ok:true) -> slot freed -> t3
    const rowsRes = await host(h, "POST", `jobs/${t1}/rows`, { seq: 0, rows: Array.from({ length: 9 }, (_, i) => hostRow(i)) });
    expect(rowsRes.status).toBe(200);
    expect(await json(rowsRes)).toMatchObject({ ok: true, inserted: 9 });
    const done = await host(h, "POST", `jobs/${t1}/complete`, { ok: true, rows: 9, chunks: 1 });
    expect(done.status).toBe(200);
    expect(await json(done)).toMatchObject({ ok: true, state: "ready", rows: 9 });
    expect(await stateOf(h, t1)).toBe("ready");
    expect(await runningCount(h)).toBe(3);
    expect((await claim(h)).job?.id).toBe(t5);
    expect(await runningCount(h)).toBe(4);
    // queue now empty, 4 running -> none_queued (nothing queued trumps capacity)
    expect(await claim(h)).toMatchObject({ job: null, reason: "none_queued" });
    expect(await runningCount(h)).toBe(4);
  }, 90_000);

  for (let round = 1; round <= 5; round++) {
    it(`CZ-U-008 CZH-I-003 AC4 round ${round}/5: Promise.all of 5 claims on a fresh DB -> exactly 4 jobs + 1 at_capacity, running = 4`, async () => {
      const { h, admin } = await fresh();
      const [t1, t2, t3, t4, t5] = await seed5(h, admin);
      const out = await Promise.all([claim(h), claim(h), claim(h), claim(h), claim(h)]);
      const got = out.filter((c) => c.job).map((c) => c.job!.id);
      const refused = out.filter((c) => !c.job);
      expect(got.length).toBe(4);
      expect(new Set(got).size).toBe(4);
      expect(refused).toEqual([{ ok: true, job: null, reason: "at_capacity" }]);
      expect([...got].sort()).toEqual([t1, t2, t3, t4].sort());
      expect(await runningCount(h)).toBe(4);
      expect(await stateOf(h, t5)).toBe("queued");
      const ev = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_events WHERE kind = 'claimed'").first<{ n: number }>();
      expect(ev?.n).toBe(4);
    }, 90_000);
  }

  it("CZ-U-008 CZH-I-003 AC5: GET input is 404 while queued, 200 text/csv equal to the R2 object after claim", async () => {
    const { h, admin } = await fresh();
    const [t1] = await seed5(h, admin);
    const q = await host(h, "GET", `jobs/${t1}/input`);
    expect(q.status).toBe(404);
    expect((await claim(h)).job?.id).toBe(t1);
    const res = await host(h, "GET", `jobs/${t1}/input`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    const served = new Uint8Array(await res.arrayBuffer());
    const obj = await h.env.MEDIA.get(czInputKey(t1));
    expect(obj).not.toBeNull();
    const stored = new Uint8Array(await obj!.arrayBuffer());
    expect(served.byteLength).toBe(stored.byteLength);
    expect(Buffer.from(served).equals(Buffer.from(stored))).toBe(true);
    expect(new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(served)).toBe(bwCsv(9));
  }, 90_000);
});
