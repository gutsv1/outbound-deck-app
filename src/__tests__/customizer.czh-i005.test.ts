// QA CZH-I-005a: rows are idempotent, the complete count check
// refuses once and recovers when the missing rows arrive, then fails the job on a
// second mismatch. ok:false fails the job. At completion, duplicate emails and a
// second lead per domain are marked. The result goes to R2.
// Real router, Miniflare D1 + R2, real migrations incl. 0048. All state changes come from host HTTP calls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czResultKey } from "../czcore";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { bwCsv, CZ_TOKEN, host, hostRow, json, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

type J = Record<string, unknown>;
const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<J>();
const count = async (id: string) =>
  (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ?").bind(id).first<{ n: number }>())?.n;
const events = async (id: string) =>
  (await h.env.DB.prepare("SELECT kind, detail_json FROM lg_cz_events WHERE job_id = ? ORDER BY id").bind(id).all<{ kind: string; detail_json: string }>())
    .results.map((e) => ({ kind: e.kind, detail: JSON.parse(e.detail_json || "null") }));

/** Upload a job as admin, then claim it as the host. Returns the id. */
async function claimedJob(rows = 5): Promise<string> {
  const up = await upload(h, admin, bwCsv(rows));
  expect(up.status).toBe(201);
  const id = (await json<{ job: { id: string } }>(up)).job.id;
  const cl = await json<{ job: { id: string } | null }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
  expect(cl.job?.id).toBe(id);
  expect((await job(id))?.state).toBe("running");
  return id;
}
const postRows = (id: string, seq: number, rows: unknown) => host(h, "POST", `jobs/${id}/rows`, { seq, rows });
const complete = (id: string, body: unknown) => host(h, "POST", `jobs/${id}/complete`, body);

// Chunk 0: 500 rows idx 0..499, unique unless overridden below.
function chunk0(): J[] {
  const o: Record<number, J> = {
    5: { email: "first@catch.com", website: "https://catch-first.com", elv_result: "ok_for_all" }, // catch-all, earlier than idx 50
    10: { email: "Dupe@Example.com", website: "https://dupe-a.com" }, // first of the email
    20: { email: "dupe@example.COM", website: "https://dupe-b.com" }, // same email, different case -> duplicate_email
    30: { email: "s1@shared.com", website: "http://shared.com/about" }, // first of the domain
    40: { email: "s2@shared.com", website: "https://www.SHARED.com" }, // same domain -> duplicate_domain
    50: { email: "FIRST@catch.com", website: "https://catch-second.com" }, // stays loadable: the catch-all row does not block it
    60: { email: "dupe@example.com", website: "https://catch-dupe.com", elv_result: "smtp_protocol" }, // catch-all + dup email -> keeps elv_catch_all
    70: { email: "s3@shared.com", website: "shared.com", elv_result: "catch_all" }, // catch-all + dup domain -> keeps elv_catch_all
  };
  return Array.from({ length: 500 }, (_, i) => hostRow(i, o[i] ?? {}));
}
// Chunk 1: 100 rows idx 0..99, SENT IN REVERSE ORDER. (seq, idx) decides who is first, not the order rows arrive in.
function chunk1(): J[] {
  const o: Record<number, J> = {
    0: { email: "DUPE@example.com", website: "https://x0.example" }, // dup of seq0 idx10, across chunks
    1: { email: "z1@z.com", website: "https://www.shop7.com/" }, // dup domain of seq0 idx7, across chunks
    2: { email: "twin@pair.com", website: "https://pair-a.com" }, // first (lower idx), even though sent after idx 3
    3: { email: "Twin@Pair.com", website: "https://pair-b.com" }, // duplicate_email
  };
  return Array.from({ length: 100 }, (_, i) => hostRow(i, { email: `b${i}@other${i}.com`, website: `other${i}.com`, ...(o[i] ?? {}) })).reverse();
}

describe("CZH-I-005a rows + complete + dedupe", () => {
  it("CZ-U-010 CZH-I-005 a1/a2/a3/a6/a7 idempotent rows, bad chunks 400, mismatch 409 -> recovery -> ready, dedupe marked, result in R2", async () => {
    const id = await claimedJob(600);

    // a1: 500 rows -> 500 inserted. The re-send inserts 0, the count stays 500.
    expect(await json(await postRows(id, 0, chunk0()))).toEqual({ ok: true, inserted: 500 });
    expect(await json(await postRows(id, 0, chunk0()))).toEqual({ ok: true, inserted: 0 });
    expect(await count(id)).toBe(500);

    // a2: 501 rows -> 400. A row without idx -> 400. Nothing is written.
    const big = await postRows(id, 5, Array.from({ length: 501 }, (_, i) => hostRow(i)));
    expect(big.status).toBe(400);
    expect(await json(big)).toMatchObject({ ok: false, error: "too_many_rows", max: 500 });
    const noIdx = await postRows(id, 5, [hostRow(0), { company: "no idx", email: "x@y.com" }]);
    expect(noIdx.status).toBe(400);
    expect(await json(noIdx)).toMatchObject({ ok: false, error: "invalid_row", at: 1 });
    expect(await count(id)).toBe(500);

    // a7: PUT result -> R2 at czResultKey(id), byte for byte.
    const csv = "company,email\r\n\"Shop 0, Inc\",a0@shop0.com\r\n";
    const put = await host(h, "PUT", `jobs/${id}/result`, csv);
    expect(put.status).toBe(200);
    expect(await json(put)).toEqual({ ok: true, bytes: new TextEncoder().encode(csv).byteLength });
    expect(await (await h.env.MEDIA.get(czResultKey(id)))?.text()).toBe(csv);

    // a3: complete with rows:600 while 500 are stored -> 409. The job stays running with mismatches=1.
    const mm = await complete(id, { ok: true, rows: 600, chunks: 2 });
    expect(mm.status).toBe(409);
    expect(await json(mm)).toEqual({ ok: false, error: "rows_mismatch", have: 500, want: 600, state: "running" });
    expect(await job(id)).toMatchObject({ state: "running", complete_mismatches: 1, error: null, result_rows: null });
    expect((await events(id)).map((e) => e.kind)).not.toContain("failed");

    // RECOVERY: the host sends the missing seq 1 (and re-sends seq 0 as a retry), then completes again.
    expect(await json(await postRows(id, 1, chunk1()))).toEqual({ ok: true, inserted: 100 });
    expect(await json(await postRows(id, 0, chunk0()))).toEqual({ ok: true, inserted: 0 });
    expect(await count(id)).toBe(600);
    const ok = await complete(id, { ok: true, rows: 600, chunks: 2 });
    expect(ok.status).toBe(200);
    const okBody = await json(ok);
    expect(okBody).toEqual({ ok: true, state: "ready", rows: 600, loadable: 592 });
    expect(await job(id)).toMatchObject({ state: "ready", result_rows: 600 });
    expect((await job(id))?.ready_at).toBeTruthy();
    const ready = (await events(id)).filter((e) => e.kind === "ready");
    expect(ready).toEqual([{ kind: "ready", detail: { rows: 600, loadable: 592, chunks: 2 } }]);

    // a6: the dedupe marks.
    const r = await h.env.DB.prepare(
      "SELECT seq, idx, email, domain, loadable, exclude_reason FROM lg_cz_rows WHERE job_id = ? ORDER BY seq, idx",
    ).bind(id).all<{ seq: number; idx: number; email: string; domain: string; loadable: number; exclude_reason: string | null }>();
    const at = (seq: number, idx: number) => r.results.find((x) => x.seq === seq && x.idx === idx)!;
    const mark = (seq: number, idx: number) => [at(seq, idx).loadable, at(seq, idx).exclude_reason];
    expect(mark(0, 10)).toEqual([1, null]); // first "Dupe@Example.com"
    expect(mark(0, 20)).toEqual([0, "duplicate_email"]); // different case
    expect(mark(1, 0)).toEqual([0, "duplicate_email"]); // cross-chunk, upper case
    expect(mark(0, 30)).toEqual([1, null]); // first shared.com
    expect(at(0, 40).domain).toBe("shared.com");
    expect(mark(0, 40)).toEqual([0, "duplicate_domain"]);
    expect(mark(1, 1)).toEqual([0, "duplicate_domain"]); // shop7.com, cross chunk
    expect(mark(0, 7)).toEqual([1, null]);
    expect(mark(1, 2)).toEqual([1, null]); // lower idx wins despite arriving later
    expect(mark(1, 3)).toEqual([0, "duplicate_email"]);
    // Catch-all rows keep elv_catch_all and do not block later loadable rows.
    expect(mark(0, 5)).toEqual([0, "elv_catch_all"]);
    expect(mark(0, 60)).toEqual([0, "elv_catch_all"]);
    expect(mark(0, 70)).toEqual([0, "elv_catch_all"]);
    expect(mark(0, 50)).toEqual([1, null]);
    const by = Object.fromEntries(
      (await h.env.DB.prepare("SELECT COALESCE(exclude_reason,'loadable') AS k, COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ? GROUP BY k").bind(id).all<{ k: string; n: number }>())
        .results.map((x) => [x.k, x.n]),
    );
    expect(by).toEqual({ loadable: 592, duplicate_email: 3, duplicate_domain: 2, elv_catch_all: 3 });

    // After ready, more rows and a second complete are refused and change nothing.
    expect((await postRows(id, 2, [hostRow(0)])).status).toBe(409);
    expect((await complete(id, { ok: true, rows: 600 })).status).toBe(409);
    expect(await count(id)).toBe(600);
  }, 120_000);

  it("CZ-U-010 CZH-I-005 a4 a second job: two mismatches in a row -> failed (and stays failed)", async () => {
    const id = await claimedJob(5);
    expect(await json(await postRows(id, 0, [hostRow(0), hostRow(1), hostRow(2)]))).toEqual({ ok: true, inserted: 3 });
    const m1 = await complete(id, { ok: true, rows: 5, chunks: 1 });
    expect(m1.status).toBe(409);
    expect(await json(m1)).toEqual({ ok: false, error: "rows_mismatch", have: 3, want: 5, state: "running" });
    expect(await job(id)).toMatchObject({ state: "running", complete_mismatches: 1 });
    const m2 = await complete(id, { ok: true, rows: 5, chunks: 1 });
    expect(m2.status).toBe(409);
    expect(await json(m2)).toEqual({ ok: false, error: "rows_mismatch", have: 3, want: 5, state: "failed" });
    expect(await job(id)).toMatchObject({ state: "failed", error: "rows_mismatch", complete_mismatches: 2 });
    expect((await events(id)).filter((e) => e.kind === "failed")).toEqual([{ kind: "failed", detail: { error: "rows_mismatch", have: 3, want: 5 } }]);
    // A correct count afterwards does not bring the job back.
    const late = await complete(id, { ok: true, rows: 3 });
    expect(late.status).toBe(409);
    expect(await json(late)).toMatchObject({ error: "not_running", state: "failed" });
    expect((await postRows(id, 1, [hostRow(9)])).status).toBe(409);
    expect((await job(id))?.state).toBe("failed");
  }, 60_000);

  it("CZH-I-005 a5 complete {ok:false, error:'elv_credits_exhausted'} -> failed, error stored, 'failed' event", async () => {
    const id = await claimedJob(5);
    await postRows(id, 0, [hostRow(0)]);
    const res = await complete(id, { ok: false, error: "elv_credits_exhausted" });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, state: "failed" });
    expect(await job(id)).toMatchObject({ state: "failed", error: "elv_credits_exhausted" });
    expect((await events(id)).filter((e) => e.kind === "failed")).toEqual([{ kind: "failed", detail: { error: "elv_credits_exhausted" } }]);
    expect((await complete(id, { ok: true, rows: 1 })).status).toBe(409);
  }, 60_000);
});
