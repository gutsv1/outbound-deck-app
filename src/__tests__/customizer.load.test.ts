// Outbound Deck Customizer -- Load to Instantly (task 5, plan A5-A8, section 7).
// CZL-002..009 (CZ-U-014..016): campaigns picker, POST /load, the minute-cron
// drain (chunks, idempotency keys, retries, partial + re-load, scope_missing),
// workspace scoping, guards and the audit trail. Real router + scheduled(),
// Miniflare D1/R2; Instantly is helpers/instantlystub (leads/add ledger).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCustomizerLoad } from "../czload";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { bwCsv, CZ_TOKEN, czApi, GOOD_EXAMPLES, host, hostRow, json, upload } from "./helpers/czfx";
import { countingD1 } from "./helpers/d1count";
import { createdLeads, stubInstantly, type IxAddLeadsOpts, type IxCall } from "./helpers/instantlystub";
import { SESSION_COOKIE } from "../types";

let h: AuthHarness;
let admin: string;
let member: string;

const PLQ_C = "c0ffee00-0000-4000-8000-000000000001";
const BRYT_C = "c0ffee00-0000-4000-8000-000000000002";
const WP_C = "c0ffee00-0000-4000-8000-000000000003";
const CAMPAIGNS: Record<string, { id: string; name: string; status: number }[]> = {
  pelicaniq: [{ id: PLQ_C, name: "PLQ - Agencies Nov", status: 1 }],
  westpeak: [{ id: BRYT_C, name: "Bryt - Roofers Q4", status: 0 }, { id: WP_C, name: "Westpeak - Retail Nov", status: 1 }],
};
const KEYS = { "k-plq": "pelicaniq", "k-wp": "westpeak" };
const ixj = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });

/** stubInstantly + the campaign GETs (list with ?search=, by id with step 1). */
function stub(add: IxAddLeadsOpts | true = true, campaignsDown = false): IxCall[] {
  return stubInstantly({
    workspaces: KEYS, allowAddLeads: add,
    faults: (c) => {
      if (!c.path.startsWith("/api/v2/campaigns")) return undefined;
      if (campaignsDown) return ixj({ error: "down" }, 503);
      const mine = CAMPAIGNS[c.ws as string] ?? [];
      if (c.path === "/api/v2/campaigns") {
        const q = (c.query.search ?? "").toLowerCase();
        return ixj({ items: mine.filter((x) => x.name.toLowerCase().includes(q)) });
      }
      const hit = mine.find((x) => c.path === `/api/v2/campaigns/${x.id}`);
      return hit ? ixj({ ...hit, sequences: [{ steps: [{ variants: [{ subject: "Idea for {{companyName}}", body: "<div>Hi {{firstName}},</div><div>{{examples}}</div>" }] }] }] })
        : ixj({ error: "not found" }, 404);
    },
  });
}
const adds = (calls: IxCall[]) => calls.filter((c) => c.method === "POST" && c.path === "/api/v2/leads/add");
const sent = (c: IxCall) => JSON.parse(c.body ?? "{}") as { idempotency_key: string; campaign_id: string; leads: Record<string, unknown>[] };

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  h.env.INSTANTLY_KEY_PELICANIQ = "k-plq";
  h.env.INSTANTLY_KEY_WESTPEAK = "k-wp";
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await h.dispose();
});

/** Upload -> claim -> host rows -> complete. Returns the ready job id. */
async function readyJob(rows: Record<string, unknown>[], profile = "plq"): Promise<string> {
  // Bryt is no longer uploadable (2026-11-13): build a legacy bryt job by
  // retagging a westpeak upload, as existing bryt jobs still load.
  const id = (await json<{ job: { id: string } }>(await upload(h, admin, bwCsv(Math.max(1, rows.length)), profile === "bryt" ? "westpeak" : profile))).job.id;
  if (profile === "bryt") await h.env.DB.prepare("UPDATE lg_cz_jobs SET profile = 'bryt' WHERE id = ?").bind(id).run();
  await host(h, "POST", "claim", { host: "leadgen", running: 0 });
  let seq = 0;
  for (let i = 0; i < rows.length; i += 500, seq++) {
    expect((await host(h, "POST", `jobs/${id}/rows`, { seq, rows: rows.slice(i, i + 500) })).status).toBe(200);
  }
  expect((await json(await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: rows.length, chunks: seq }))).state).toBe("ready");
  return id;
}
/** A ready job with `n` loadable rows, all approved by the admin. */
async function approvedJob(n: number, profile = "plq"): Promise<string> {
  const id = await readyJob(Array.from({ length: n }, (_, i) => hostRow(i)), profile);
  expect((await json(await czApi(h, admin, "POST", `jobs/${id}/approve`, { filter: "all", q: "" }))).approved).toBe(n);
  return id;
}
const load = (id: string, campaign_id: string, cookie = admin) => czApi(h, cookie, "POST", `jobs/${id}/load`, { campaign_id });
const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const statuses = async (id: string) => (await h.env.DB.prepare(
  "SELECT load_status AS s, COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ? GROUP BY load_status ORDER BY load_status",
).bind(id).all<{ s: string | null; n: number }>()).results.reduce<Record<string, number>>((o, r) => ({ ...o, [String(r.s)]: r.n }), {});
const firstRowId = async (id: string) => Number((await h.env.DB.prepare("SELECT MIN(id) AS m FROM lg_cz_rows WHERE job_id = ?").bind(id).first<{ m: number }>())!.m);
const drain = () => runCustomizerLoad(h.env);
const evDetail = async (id: string, kind: string) => (await h.env.DB.prepare("SELECT detail_json FROM lg_cz_events WHERE job_id = ? AND kind = ? ORDER BY id").bind(id, kind)
  .all<{ detail_json: string }>()).results.map((e) => JSON.parse(e.detail_json) as Record<string, unknown>);

describe("CZL-002 drain: 500 leads per call, 4 calls per tick, stable idempotency keys", () => {
  it("sends 2,100 approved rows as 4 x 500 then 1 x 100, keyed cz-<job>-r<run>-<firstRowId>, with ev_* tags", async () => {
    const calls = stub();
    const id = await approvedJob(2100);
    const res = await load(id, PLQ_C);
    expect(res.status).toBe(202);
    expect(await json(res)).toMatchObject({ ok: true, load: { state: "queued", run: 1, rows: 2100, campaign_name: "PLQ - Agencies Nov" } });
    expect(adds(calls)).toHaveLength(0); // the click only queues

    const d1 = countingD1(h.env.DB);
    const real = h.env.DB;
    h.env.DB = d1.db;
    expect(await drain()).toMatchObject({ job: id, calls: 4 });
    h.env.DB = real;
    expect(d1.count).toBeLessThan(40); // R5: far under the 1,000-query cap
    expect(await statuses(id)).toEqual({ queued: 100, uploaded: 2000 });
    expect((await job(id))!.load_state).toBe("running");

    expect(await drain()).toMatchObject({ calls: 1 });
    const first = await firstRowId(id);
    const bodies = adds(calls).map(sent);
    expect(bodies.map((b) => b.leads.length)).toEqual([500, 500, 500, 500, 100]);
    expect(bodies.map((b) => b.idempotency_key)).toEqual([0, 500, 1000, 1500, 2000].map((o) => `cz-${id}-r1-${first + o}`));
    expect(bodies.every((b) => b.campaign_id === PLQ_C)).toBe(true);
    expect(adds(calls).every((c) => c.ws === "pelicaniq")).toBe(true);
    const readyDay = String((await job(id))!.ready_at).slice(0, 10);
    expect(bodies[0].leads[0]).toEqual({
      email: "a0@shop0.com", first_name: "Jane", company_name: "Shop 0", website: "https://www.shop0.com",
      custom_variables: { services: "engraved jewelry", examples: GOOD_EXAMPLES, ev_status: "ok", ev_date: readyDay, ev_ok: 1, ev_catchall: 0, ev_block: 0 },
    });
    expect(await job(id)).toMatchObject({ state: "loaded", load_state: "done", load_uploaded: 2100, load_skipped: 0, load_failed: 0 });
    expect(await drain()).toMatchObject({ job: null, calls: 0 });
  });
});

describe("CZL-003 only approved, loadable, not-yet-loaded rows are sent", () => {
  it("skips pending, rejected, excluded and already-sent rows; re-sends failed ones", async () => {
    const calls = stub();
    const id = await readyJob([
      hostRow(0), hostRow(1), hostRow(2), hostRow(3), hostRow(4), hostRow(5),
      hostRow(6, { elv_result: "ok_for_all" }), hostRow(7, { elv_result: "" }), hostRow(8, { dnc: true }),
    ]);
    // Excluded rows can't be approved through the API; force them to prove the drain re-checks loadable.
    await h.env.DB.prepare("UPDATE lg_cz_rows SET review = 'approved' WHERE job_id = ? AND email NOT IN ('a1@shop1.com', 'a2@shop2.com')").bind(id).run();
    await h.env.DB.prepare("UPDATE lg_cz_rows SET review = 'rejected' WHERE job_id = ? AND email = 'a2@shop2.com'").bind(id).run();
    await h.env.DB.prepare("UPDATE lg_cz_rows SET load_status = 'uploaded' WHERE job_id = ? AND email = 'a3@shop3.com'").bind(id).run();
    await h.env.DB.prepare("UPDATE lg_cz_rows SET load_status = 'skipped' WHERE job_id = ? AND email = 'a4@shop4.com'").bind(id).run();
    await h.env.DB.prepare("UPDATE lg_cz_rows SET load_status = 'failed' WHERE job_id = ? AND email = 'a5@shop5.com'").bind(id).run();
    expect(await json(await load(id, PLQ_C))).toMatchObject({ load: { rows: 2 } });
    await drain();
    expect(adds(calls).flatMap((c) => sent(c).leads.map((l) => l.email))).toEqual(["a0@shop0.com", "a5@shop5.com"]);
  });

  it("nothing approved -> 409 nothing_to_load and no Instantly call", async () => {
    const calls = stub();
    const id = await readyJob([hostRow(0), hostRow(1, { elv_result: "ok_for_all" })]);
    const res = await load(id, PLQ_C);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toBe("nothing_to_load");
    expect(calls).toHaveLength(0);
  });
});

// QA CZL-004: full AC from the test plan, 29 approved rows, 2 already in workspace.
describe("CZL-004 QA: 27 uploaded / 2 skipped (already in workspace), breakdown in loaded event, ev_* tags", () => {
  it("CZL-004 counts, rows, job state, loaded event breakdown, custom_variables", async () => {
    const inWs = ["a4@shop4.com", "A17@SHOP17.COM"]; // indexes 4 and 17
    const calls = stub({ inWorkspace: { pelicaniq: inWs } });
    const id = await approvedJob(29);
    const res = await load(id, PLQ_C);
    expect(res.status).toBe(202);
    expect(await json(res)).toMatchObject({ ok: true, load: { state: "queued", rows: 29 } });
    expect(adds(calls)).toHaveLength(0);

    await h.tick(); // real scheduled("* * * * *") -> runCustomizerLoad

    // Instantly saw one call with 29 leads, skip_if_in_workspace, and the real lead-gate tags.
    expect(adds(calls)).toHaveLength(1);
    const body = sent(adds(calls)[0]) as unknown as Record<string, unknown> & { leads: Record<string, unknown>[] };
    expect(body.skip_if_in_workspace).toBe(true);
    expect(body.leads).toHaveLength(29);
    const readyDay = String((await job(id))!.ready_at).slice(0, 10);
    for (const l of body.leads) {
      expect(l.custom_variables).toMatchObject({ ev_status: "ok", ev_date: readyDay, ev_ok: 1, ev_catchall: 0, ev_block: 0 });
    }

    // Rows: exactly the 2 in-workspace indexes are skipped, the rest uploaded, all with loaded_at.
    const rows = (await h.env.DB.prepare("SELECT email, load_status, loaded_at FROM lg_cz_rows WHERE job_id = ? ORDER BY id").bind(id)
      .all<{ email: string; load_status: string; loaded_at: string | null }>()).results;
    expect(rows.filter((r) => r.load_status === "skipped").map((r) => r.email)).toEqual(["a4@shop4.com", "a17@shop17.com"]);
    expect(rows.filter((r) => r.load_status === "uploaded")).toHaveLength(27);
    expect(rows.every((r) => r.loaded_at)).toBe(true);

    // Job.
    const j = (await job(id))!;
    expect(j).toMatchObject({ state: "loaded", load_state: "done", load_uploaded: 27, load_skipped: 2, load_failed: 0 });
    expect(j.load_finished_at).toBeTruthy();

    // API: job detail + rows API.
    const detail = await json<{ job: { state: string; counts: { loaded: number }; load: Record<string, unknown> }; events: { kind: string; actor: string; detail: Record<string, unknown> }[] }>(
      await czApi(h, admin, "GET", `jobs/${id}`));
    expect(detail.job.state).toBe("loaded");
    expect(detail.job.counts.loaded).toBe(27);
    expect(detail.job.load).toMatchObject({ uploaded: 27, skipped: 2, failed: 0 });
    const rowsApi = await json<{ counts: { loaded: number } }>(await czApi(h, admin, "GET", `jobs/${id}/rows?filter=all`));
    expect(rowsApi.counts.loaded).toBe(27);

    // The 'loaded' event carries counts AND the Instantly skip breakdown (plan section 7).
    const ev = detail.events.filter((e) => e.kind === "loaded");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor: "system", detail: { uploaded: 27, skipped: 2, failed: 0, state: "loaded" } });
    expect(ev[0].detail).toMatchObject({ skipped_count: 2, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0 });
  }, 120_000);

  it("CZL-004 multi-tick: 2,100 rows over 2 ticks, the loaded event sums the breakdown of every chunk in the run", async () => {
    // One in-workspace lead in chunk 1, one in chunk 2 (tick 1) and one in chunk 5 (tick 2).
    stub({ inWorkspace: { pelicaniq: ["a4@shop4.com", "a700@shop700.com", "a2050@shop2050.com"] } });
    const id = await approvedJob(2100);
    await load(id, PLQ_C);
    expect(await drain()).toMatchObject({ calls: 4 });
    const loaded = () => h.env.DB.prepare("SELECT detail_json FROM lg_cz_events WHERE job_id = ? AND kind = 'loaded'").bind(id).all<{ detail_json: string }>();
    expect((await loaded()).results).toHaveLength(0);
    expect(await drain()).toMatchObject({ calls: 1 });
    const ev = (await loaded()).results;
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0].detail_json)).toEqual({
      run: 1, campaign_id: PLQ_C, campaign_name: "PLQ - Agencies Nov", uploaded: 2097, skipped: 3, failed: 0, state: "loaded",
      skipped_count: 3, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0,
    });
    // Per-chunk tallies stay out of the job timeline.
    const d = await json<{ events: { kind: string }[] }>(await czApi(h, admin, "GET", `jobs/${id}`));
    expect(d.events.some((e) => e.kind === "load_chunk")).toBe(false);
    expect(d.events.filter((e) => e.kind === "loaded")).toHaveLength(1);
  }, 120_000);
});

describe("CZL-005 a retried chunk is resent identically and never double-loads", () => {
  it("503 then a lost answer then ok: same key + same leads each time, every lead created once", async () => {
    const calls = stub({ statuses: [503, "lost"] });
    const id = await approvedJob(3);
    await load(id, PLQ_C);
    expect(await drain()).toMatchObject({ calls: 1 });
    expect(await job(id)).toMatchObject({ load_state: "running", load_attempts: 1 });
    expect(await statuses(id)).toEqual({ queued: 3 });
    expect(await drain()).toMatchObject({ calls: 1 }); // applied upstream, answer lost
    expect(await job(id)).toMatchObject({ load_attempts: 2 });
    await drain();
    const a = adds(calls);
    expect(a).toHaveLength(3);
    expect(new Set(a.map((c) => c.body)).size).toBe(1); // byte-identical retries
    expect(a[2].result).toMatchObject({ replay: true });
    expect(createdLeads(calls)).toEqual(["a0@shop0.com", "a1@shop1.com", "a2@shop2.com"]);
    expect(await job(id)).toMatchObject({ state: "loaded", load_uploaded: 3, load_attempts: 0 });
  });

  it("overlapping ticks: the lease lets only one send", async () => {
    const calls = stub();
    const id = await approvedJob(2);
    await load(id, PLQ_C);
    const [x, y] = await Promise.all([drain(), drain()]);
    expect(x.calls + y.calls).toBe(1);
    expect(adds(calls)).toHaveLength(1);
    expect(await job(id)).toMatchObject({ state: "loaded" });
  });

  it("after CZ_LOAD_MAX_ATTEMPTS (6) retryable failures the chunk is failed -> loaded_partial", async () => {
    const calls = stub({ statuses: [429, 500, 502, 503, 429, 500] });
    const id = await approvedJob(2);
    await load(id, PLQ_C);
    for (let i = 0; i < 5; i++) await drain();
    expect(await statuses(id)).toEqual({ queued: 2 });
    await drain();
    expect(adds(calls)).toHaveLength(6);
    expect(await statuses(id)).toEqual({ failed: 2 });
    expect(await job(id)).toMatchObject({ state: "loaded_partial", load_state: "partial", load_failed: 2, load_attempts: 0 });
    expect(await evDetail(id, "loaded")).toEqual([expect.objectContaining({ state: "loaded_partial", uploaded: 0, failed: 2, skipped_count: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0 })]);
  });
});

describe("CZL-006 terminal failures end partial / failed and can be loaded again", () => {
  it("a 400 chunk fails its rows only; Load again re-sends just those under run 2, no duplicates", async () => {
    const calls = stub({ statuses: [400] });
    const id = await approvedJob(600);
    await load(id, PLQ_C);
    expect(await drain()).toMatchObject({ calls: 2 });
    expect(await statuses(id)).toEqual({ failed: 500, uploaded: 100 });
    expect(await job(id)).toMatchObject({ state: "loaded_partial", load_state: "partial", load_failed: 500, load_uploaded: 100 });
    expect(await evDetail(id, "loaded")).toEqual([expect.objectContaining({ run: 1, state: "loaded_partial", uploaded: 100, failed: 500, skipped_count: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0 })]);

    const again = await load(id, PLQ_C);
    expect(again.status).toBe(202);
    expect(await json(again)).toMatchObject({ load: { run: 2, rows: 500 } });
    await drain();
    const keys = adds(calls).map((c) => sent(c).idempotency_key);
    expect(keys[2]).toBe(`cz-${id}-r2-${await firstRowId(id)}`);
    expect(await statuses(id)).toEqual({ uploaded: 600 });
    expect(await job(id)).toMatchObject({ state: "loaded", load_state: "done", load_failed: 0, load_uploaded: 600 });
    const created = createdLeads(calls);
    expect(created).toHaveLength(600);
    expect(new Set(created).size).toBe(600);
  });

  it("401/403 scope_missing: the load fails, unsent rows go back to approved, Load works once fixed", async () => {
    const calls = stub({ statuses: [403] });
    const id = await approvedJob(2);
    await load(id, PLQ_C);
    await drain();
    expect(await job(id)).toMatchObject({ state: "ready", load_state: "failed", error: "instantly_scope_missing" });
    expect(await statuses(id)).toEqual({ null: 2 });
    expect(await evDetail(id, "load_failed")).toEqual([expect.objectContaining({ run: 1, error: "instantly_scope_missing", skipped_count: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0, duplicate_email_count: 0 })]);
    expect((await load(id, PLQ_C)).status).toBe(202);
    await drain();
    expect(adds(calls)).toHaveLength(2);
    expect(await job(id)).toMatchObject({ state: "loaded", load_state: "done", error: null, load_uploaded: 2 });
  }, 60_000);
});

describe("CZL-007 each profile reads and writes only its own workspace (Bryt -> westpeak)", () => {
  it("PLQ lists pelicaniq campaigns; a westpeak campaign id is 400 campaign_not_in_workspace", async () => {
    const calls = stub();
    const id = await approvedJob(1);
    const res = await czApi(h, admin, "GET", `jobs/${id}/campaigns`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: true, workspace: "pelicaniq", profile: "plq", profile_label: "PLQ", search: "", to_send: 1,
      campaigns: [{ id: PLQ_C, name: "PLQ - Agencies Nov", status: 1, status_label: "Active" }],
    });
    const bad = await load(id, WP_C);
    expect(bad.status).toBe(400);
    expect((await json(bad)).error).toBe("campaign_not_in_workspace");
    expect(calls.every((c) => c.ws === "pelicaniq")).toBe(true);
    const step = await json<{ preview: { subject: string; body: string } }>(await czApi(h, admin, "GET", `jobs/${id}/campaigns/${PLQ_C}/step1`));
    expect(step.preview).toEqual({ subject: "Idea for Shop 0", body: `Hi Jane,\n${GOOD_EXAMPLES}` });
  });

  it("Bryt pre-filters on 'bryt' in westpeak, may still load any westpeak campaign, and writes with the westpeak key", async () => {
    const calls = stub();
    const id = await approvedJob(2, "bryt");
    const list = await json<{ workspace: string; search: string; campaigns: { name: string; status_label: string }[] }>(
      await czApi(h, admin, "GET", `jobs/${id}/campaigns`));
    expect(list).toMatchObject({ workspace: "westpeak", search: "bryt", campaigns: [{ name: "Bryt - Roofers Q4", status_label: "Draft" }] });
    expect(calls.at(-1)).toMatchObject({ ws: "westpeak", query: { search: "bryt" } });
    const all = await json<{ campaigns: unknown[] }>(await czApi(h, admin, "GET", `jobs/${id}/campaigns?search=`));
    expect(all.campaigns).toHaveLength(2);
    expect((await load(id, PLQ_C)).status).toBe(400);
    expect((await load(id, WP_C)).status).toBe(202); // no "bryt" in the name: allowed
    await drain();
    expect(adds(calls).map((c) => c.ws)).toEqual(["westpeak"]);
    expect(calls.some((c) => c.ws === "pelicaniq")).toBe(false);
  });

  it("Instantly down on the campaign list -> 502 instantly_unavailable, still with the to_send count", async () => {
    stub(true, true);
    const id = await approvedJob(1);
    const res = await czApi(h, admin, "GET", `jobs/${id}/campaigns`);
    expect(res.status).toBe(502);
    expect(await json(res)).toMatchObject({ error: "instantly_unavailable", workspace: "pelicaniq", to_send: 1 });
    expect((await load(id, PLQ_C)).status).toBe(502);
  });
});

describe("CZL-008 guards: missing write key, double load, no automatic loading", () => {
  it("no write key -> 503 instantly_unconfigured; a queued job is skipped without burning attempts", async () => {
    const calls = stub();
    const id = await approvedJob(2);
    delete h.env.INSTANTLY_KEY_PELICANIQ;
    const camps = await czApi(h, admin, "GET", `jobs/${id}/campaigns`);
    expect(camps.status).toBe(503);
    expect(await json(camps)).toMatchObject({ error: "instantly_unconfigured", to_send: 2 });
    const res = await load(id, PLQ_C);
    expect(res.status).toBe(503);
    expect((await json(res)).error).toBe("instantly_unconfigured");
    h.env.INSTANTLY_KEY_PELICANIQ = "k-plq";
    expect((await load(id, PLQ_C)).status).toBe(202);
    delete h.env.INSTANTLY_KEY_PELICANIQ;
    for (let i = 0; i < 8; i++) expect(await drain()).toMatchObject({ job: null, calls: 0, unconfigured: 1 });
    expect(await job(id)).toMatchObject({ load_state: "queued", load_attempts: 0 });
    expect(adds(calls)).toHaveLength(0);
    h.env.INSTANTLY_KEY_PELICANIQ = "k-plq";
    await drain();
    expect(await job(id)).toMatchObject({ state: "loaded", load_uploaded: 2 });
  });

  it("a second Load while queued or running is 409 load_running", async () => {
    stub();
    const id = await approvedJob(2);
    expect((await load(id, PLQ_C)).status).toBe(202);
    const again = await load(id, PLQ_C);
    expect(again.status).toBe(409);
    expect((await json(again)).error).toBe("load_running");
    await h.env.DB.prepare("UPDATE lg_cz_jobs SET load_state = 'running' WHERE id = ?").bind(id).run();
    expect((await json(await load(id, PLQ_C))).error).toBe("load_running");
  });

  it("approved rows are never sent without a Load click (cron ticks alone do nothing)", async () => {
    const calls = stub();
    await approvedJob(3);
    await h.tick();
    await drain();
    expect(adds(calls)).toHaveLength(0);
  });

  it("bad campaign id -> 400 invalid_campaign; a job that is not ready -> 409", async () => {
    stub();
    const id = await approvedJob(1);
    expect((await json(await load(id, "../x"))).error).toBe("invalid_campaign");
    await h.env.DB.prepare("UPDATE lg_cz_jobs SET state = 'cancelled' WHERE id = ?").bind(id).run();
    const res = await load(id, PLQ_C);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toBe("not_loadable");
  });
});

describe("CZL-009 who loaded what, where and when is on the job", () => {
  it("events uploaded -> approved -> load_requested -> loaded with actors, via the real minute cron", async () => {
    stub({ inWorkspace: { pelicaniq: ["a1@shop1.com"] } });
    const id = await approvedJob(3);
    await load(id, PLQ_C);
    await h.tick(); // scheduled("* * * * *") runs the drain
    const d = await json<{ job: Record<string, unknown> & { load: Record<string, unknown> }; events: { kind: string; actor: string; at: string; detail: Record<string, unknown> }[] }>(
      await czApi(h, admin, "GET", `jobs/${id}`));
    expect(d.job.state).toBe("loaded");
    expect(d.job.load).toMatchObject({
      run: 1, campaign_id: PLQ_C, campaign_name: "PLQ - Agencies Nov", requested_by: "pedro@westpeak.example",
      requested_at: expect.any(String), finished_at: expect.any(String), uploaded: 2, skipped: 1, failed: 0,
    });
    const kinds = d.events.map((e) => [e.kind, e.actor]);
    expect(kinds).toEqual(expect.arrayContaining([
      ["uploaded", "pedro@westpeak.example"], ["approved", "pedro@westpeak.example"], ["load_requested", "pedro@westpeak.example"], ["loaded", "system"],
    ]));
    expect(d.events.find((e) => e.kind === "load_requested")!.detail).toMatchObject({ run: 1, rows: 3, campaign_name: "PLQ - Agencies Nov", workspace: "pelicaniq" });
    expect(d.events.find((e) => e.kind === "loaded")!.detail).toMatchObject({ uploaded: 2, skipped: 1, failed: 0, state: "loaded" });
  });

  it("non-admin and cross-origin Load are 403 and queue nothing", async () => {
    stub();
    const id = await approvedJob(1);
    expect((await load(id, PLQ_C, member)).status).toBe(403);
    expect((await czApi(h, member, "GET", `jobs/${id}/campaigns`)).status).toBe(403);
    const xo = await h.fetch(new Request(`${ORIGIN}/api/customizer/jobs/${id}/load`, {
      method: "POST", body: JSON.stringify({ campaign_id: PLQ_C }),
      headers: { Cookie: `${SESSION_COOKIE}=${admin}`, Origin: "https://evil.example", "Content-Type": "application/json" },
    }));
    expect(xo.status).toBe(403);
    expect((await job(id))!.load_state).toBeNull();
  });
});
