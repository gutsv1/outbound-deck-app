// Outbound Deck Customizer review routes (spec 4.1, task 4): rows list with
// filter/search/paging, inline edit, reject/undo, approve.
// CZR-UNIT-001..004 (CZ-U-012, CZ-U-013). Real router, Miniflare D1 + R2.
// Loadable fixtures follow plan A14: examples start "We recently worked with".
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { bwCsv, CZ_TOKEN, czApi, GOOD_EXAMPLES, host, hostRow, json, upload } from "./helpers/czfx";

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

type Row = Record<string, unknown> & { id: number };
type Page = { rows: Row[]; counts: Record<string, number>; total: number; page: number; pages: number; approvable: number };

/** Upload -> claim -> host rows in 500-row chunks -> complete. Returns the ready job id. */
async function readyJob(rows: Record<string, unknown>[], profile = "plq"): Promise<string> {
  const id = (await json<{ job: { id: string } }>(await upload(h, admin, bwCsv(Math.max(1, rows.length)), profile))).job.id;
  await host(h, "POST", "claim", { host: "leadgen", running: 0 });
  let seq = 0;
  for (let i = 0; i < rows.length; i += 500, seq++) {
    expect((await host(h, "POST", `jobs/${id}/rows`, { seq, rows: rows.slice(i, i + 500) })).status).toBe(200);
  }
  const done = await json(await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: rows.length, chunks: seq }));
  expect(done.state).toBe("ready");
  return id;
}
const list = async (id: string, qs = "", cookie = admin) => {
  const res = await czApi(h, cookie, "GET", `jobs/${id}/rows${qs ? `?${qs}` : ""}`);
  expect(res.status).toBe(200);
  return json<Page>(res);
};
const byEmail = async (id: string, email: string) => (await list(id, `q=${encodeURIComponent(email)}`)).rows[0];
const patch = (id: string, rowId: number, body: unknown) => czApi(h, admin, "PATCH", `jobs/${id}/rows/${rowId}`, body);
const approve = (id: string, body: unknown, cookie = admin) => czApi(h, cookie, "POST", `jobs/${id}/approve`, body);
const dbRow = (id: number) => h.env.DB.prepare("SELECT * FROM lg_cz_rows WHERE id = ?").bind(id).first<Record<string, unknown>>();

describe("CZR-UNIT-001 loadability as the review table sees it", () => {
  it("only ELV ok + services + good examples + valid email + no DNC is loadable; every other row has its reason", async () => {
    const id = await readyJob([
      hostRow(0),
      hostRow(1, { elv_result: "ok_for_all" }),
      hostRow(2, { elv_result: "" }),
      hostRow(3, { elv_result: "email_disabled" }),
      hostRow(4, { services: "" }),
      hostRow(5, { examples: "Cedar Night, Fig & Amber" }),
      hostRow(6, { dnc: true }),
      hostRow(7, { email: "not-an-email" }),
      hostRow(8, { email: "A0@shop0.com", website: "elsewhere8.com" }),
      hostRow(9, { website: "shop0.com/about" }),
    ]);
    const page = await list(id);
    expect(page.rows.map((r) => [r.loadable, r.exclude_reason])).toEqual([
      [true, null], [false, "elv_catch_all"], [false, "elv_unknown"], [false, "elv_invalid"], [false, "nothing_extracted"],
      [false, "bad_examples"], [false, "dnc"], [false, "bad_email"], [false, "duplicate_email"], [false, "duplicate_domain"],
    ]);
    expect(page.counts).toMatchObject({ all: 10, loadable: 1, excluded: 9, approved: 0, rejected: 0, edited: 0 });
    expect(page.rows[0]).toMatchObject({ company: "Shop 0", review: "pending", edited: false, load_status: null });
    expect((page.rows[0].preview as { body: string }).body).toContain(`Saw that Shop 0 does engraved jewelry. ${GOOD_EXAMPLES}`);
  });

  it("is admin-only and 404s an unknown job", async () => {
    const id = await readyJob([hostRow(0)]);
    expect((await czApi(h, member, "GET", `jobs/${id}/rows`)).status).toBe(403);
    expect((await czApi(h, admin, "GET", "jobs/cz_01JCZ0000000000000000000ZZ/rows")).status).toBe(404);
    expect((await czApi(h, member, "POST", `jobs/${id}/approve`, { filter: "all" })).status).toBe(403);
  });
});

describe("CZR-UNIT-002 inline edit (CZ-U-012)", () => {
  it("edit marks Edited, re-renders the preview, stores who/when", async () => {
    const id = await readyJob([hostRow(0)]);
    const row = (await list(id)).rows[0];
    const res = await patch(id, row.id, { services: "  hand-poured soy candles " });
    expect(res.status).toBe(200);
    const out = (await json<{ row: Row }>(res)).row;
    expect(out).toMatchObject({ services: "hand-poured soy candles", edited: true, edited_by: "pedro@westpeak.example", loadable: true });
    expect((out.preview as { body: string }).body).toContain("does hand-poured soy candles.");
    expect((await list(id, "filter=edited")).rows.map((r) => r.id)).toEqual([row.id]);
  });

  it("clearing services -> nothing_extracted + pending; retyping makes it loadable again", async () => {
    const id = await readyJob([hostRow(0)]);
    const row = (await list(id)).rows[0];
    expect(await json(await approve(id, { row_ids: [row.id] }))).toMatchObject({ approved: 1 });
    const cleared = (await json<{ row: Row }>(await patch(id, row.id, { services: "" }))).row;
    expect(cleared).toMatchObject({ loadable: false, exclude_reason: "nothing_extracted", review: "pending", edited: true });
    const back = (await json<{ row: Row }>(await patch(id, row.id, { services: "soy candles" }))).row;
    expect(back).toMatchObject({ loadable: true, exclude_reason: null, review: "pending" });
  });

  it("fixing bad examples makes the row loadable; a duplicate stays a duplicate", async () => {
    const id = await readyJob([hostRow(0), hostRow(1, { examples: "Cedar Night, Fig & Amber" }), hostRow(2, { website: "www.shop0.com" })]);
    const rows = (await list(id)).rows;
    const fixed = (await json<{ row: Row }>(await patch(id, rows[1].id, { examples: "We recently worked with Cedar Night" }))).row;
    expect(fixed).toMatchObject({ loadable: true, exclude_reason: null });
    const dup = (await json<{ row: Row }>(await patch(id, rows[2].id, { services: "candles" }))).row;
    expect(dup).toMatchObject({ loadable: false, exclude_reason: "duplicate_domain" });
  });

  it("refuses loaded rows, non-reviewable jobs and invalid fields", async () => {
    const id = await readyJob([hostRow(0), hostRow(1)]);
    const [a, b] = (await list(id)).rows;
    await h.env.DB.prepare("UPDATE lg_cz_rows SET load_status = 'uploaded' WHERE id = ?").bind(a.id).run();
    expect(await json(await patch(id, a.id, { services: "x" }))).toMatchObject({ error: "already_loaded" });
    expect((await patch(id, a.id, { review: "rejected" })).status).toBe(409);
    for (const body of [{ services: "x".repeat(501) }, { examples: "line\nbreak" }, { email: "x@y.com" }, { review: "approved" }, {}, [1]]) {
      const res = await patch(id, b.id, body);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_field");
    }
    expect((await patch(id, 999999, { services: "x" })).status).toBe(404);
    await h.env.DB.prepare("UPDATE lg_cz_jobs SET state = 'running' WHERE id = ?").bind(id).run();
    expect(await json(await patch(id, b.id, { services: "x" }))).toMatchObject({ error: "not_reviewable", state: "running" });
    expect((await approve(id, { filter: "all" })).status).toBe(409);
    expect((await dbRow(b.id))?.services).toBe("engraved jewelry");
  });
});

describe("CZR-UNIT-003 reject / approve (CZ-U-013)", () => {
  it("approve by ids skips and reports non-loadable rows; audited with actor + n", async () => {
    const id = await readyJob([hostRow(0), hostRow(1, { elv_result: "catch_all" }), hostRow(2), hostRow(3, { services: "" })]);
    const ids = (await list(id)).rows.map((r) => r.id);
    expect(await json(await approve(id, { row_ids: ids }))).toEqual({ ok: true, approved: 2, skipped_not_loadable: 2 });
    expect(await json(await approve(id, { row_ids: ids }))).toEqual({ ok: true, approved: 0, skipped_not_loadable: 2 });
    const ev = await h.env.DB.prepare("SELECT actor, detail_json FROM lg_cz_events WHERE job_id = ? AND kind = 'approved'").bind(id).all();
    expect(ev.results).toHaveLength(1);
    expect(ev.results[0]).toMatchObject({ actor: "pedro@westpeak.example" });
    expect(JSON.parse(String(ev.results[0].detail_json))).toMatchObject({ n: 2, skipped_not_loadable: 2 });
    expect((await dbRow(ids[0]))?.reviewed_by).toBe("pedro@westpeak.example");
    for (const bad of [{ row_ids: [] }, { row_ids: ["1"] }, { filter: "nope" }, null]) expect((await approve(id, bad)).status).toBe(400);
  });

  it("approve-all-loadable never touches rejected or loaded rows; reject -> undo makes a row approvable again", async () => {
    const id = await readyJob([hostRow(0), hostRow(1), hostRow(2), hostRow(3, { elv_result: "unknown" })]);
    const [a, b, c] = (await list(id)).rows;
    expect((await json<{ row: Row }>(await patch(id, a.id, { review: "rejected" }))).row.review).toBe("rejected");
    await h.env.DB.prepare("UPDATE lg_cz_rows SET load_status = 'uploaded' WHERE id = ?").bind(b.id).run();
    expect(await json(await approve(id, { filter: "loadable", q: "" }))).toMatchObject({ approved: 1, skipped_not_loadable: 0 });
    expect((await dbRow(a.id))?.review).toBe("rejected");
    expect((await dbRow(b.id))?.review).toBe("pending");
    expect((await dbRow(c.id))?.review).toBe("approved");
    expect((await json<{ row: Row }>(await patch(id, a.id, { review: "pending" }))).row.review).toBe("pending");
    expect(await json(await approve(id, { row_ids: [a.id] }))).toMatchObject({ approved: 1 });
    const page = await list(id);
    expect(page.counts).toMatchObject({ approved: 2, rejected: 0, loaded: 1 });
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_events WHERE job_id = ? AND kind = 'approved'").bind(id).first<{ n: number }>();
    expect(n?.n).toBe(2);
  });
});

describe("CZR-UNIT-004 filters, search, paging", () => {
  it("each tab, search and the 100-per-page pager return exactly the right rows and counts", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => hostRow(i, {
      ...(i % 10 === 3 ? { elv_result: "catch_all" } : {}),
      ...(i % 10 === 7 ? { services: "" } : {}),
      ...(i === 42 ? { company: "Zebra Goods" } : {}),
    }));
    const id = await readyJob(rows);
    const all = (await list(id)).rows;
    const at = (i: number) => all[i].id;
    await patch(id, at(0), { services: "candles" });
    await patch(id, at(1), { examples: "We recently worked with Fig" });
    await patch(id, at(2), { review: "rejected" });
    await approve(id, { row_ids: [at(4), at(5), at(6)] });

    const p1 = await list(id);
    expect(p1).toMatchObject({ total: 250, page: 1, pages: 3, approvable: 196 });
    expect(p1.counts).toEqual({ all: 250, loadable: 200, excluded: 50, approved: 3, rejected: 1, edited: 2, loaded: 0 });
    const p3 = await list(id, "page=3");
    expect(p3.rows).toHaveLength(50);
    expect(p3.rows[0].id).toBeGreaterThan(p1.rows[99].id);
    expect(p1.rows.map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect((await list(id, "page=9")).page).toBe(3);
    const l1 = await list(id, "filter=loadable");
    const l2 = await list(id, "filter=loadable&page=2");
    expect(l1).toMatchObject({ total: 200, pages: 2, approvable: 196 });
    expect([...l1.rows, ...l2.rows].every((r) => r.loadable)).toBe(true);
    expect(new Set([...l1.rows, ...l2.rows].map((r) => r.id)).size).toBe(200);
    expect(l2.rows[0].id).toBeGreaterThan(l1.rows[99].id);
    const ex = await list(id, "filter=excluded");
    expect(ex.total).toBe(50);
    expect(ex.rows.every((r) => !r.loadable)).toBe(true);
    expect((await list(id, "filter=approved")).rows.map((r) => r.id)).toEqual([at(4), at(5), at(6)]);
    expect((await list(id, "filter=rejected")).rows.map((r) => r.id)).toEqual([at(2)]);
    expect((await list(id, "filter=edited")).rows.map((r) => r.id)).toEqual([at(0), at(1)]);
    expect((await list(id, "filter=bogus")).total).toBe(250);
    const z = await list(id, "q=ZEBRA");
    expect(z.rows.map((r) => r.company)).toEqual(["Zebra Goods"]);
    expect(z.counts.all).toBe(250);
    expect((await list(id, "filter=excluded&q=zebra")).total).toBe(0);
    expect((await list(id, `q=${encodeURIComponent("a17@shop17")}`)).rows.map((r) => r.email)).toEqual(["a17@shop17.com"]);
    expect(await json(await approve(id, { filter: "loadable", q: "zebra" }))).toMatchObject({ approved: 1 });
    expect(await json(await approve(id, { filter: "all", q: "" }))).toMatchObject({ approved: 195, skipped_not_loadable: 0 });
    expect((await list(id, "filter=loadable")).approvable).toBe(0);
  });
});
