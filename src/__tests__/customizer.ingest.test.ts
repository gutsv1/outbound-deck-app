// Outbound Deck Customizer host protocol (/api/ingest/customizer/*): CZ-U-007, 008, 010
// and CZH-I-002. CZ-U-008 concurrency, CZ-U-009 and the rest of CZ-U-010 live in
// the QA suites customizer.czh-i003/i004/i005.test.ts.
// Real router, Miniflare D1 + R2, real migrations incl. 0048.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czResultKey } from "../czcore";
import { SESSION_COOKIE as CZH_SESSION_COOKIE } from "../types";
import { createAuthHarness, ORIGIN as CZH_ORIGIN, type AuthHarness } from "./helpers/auth";
import { bwCsv, CZ_TOKEN, czApi, host, hostRow, json, upload } from "./helpers/czfx";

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

async function queued(n = 1): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await json<{ job: { id: string } }>(await upload(h, admin, bwCsv(5)))).job.id);
  return ids;
}
type Claim = { job: { id: string; profile: string; source: string; filename_token: string; input_rows: number } | null; reason?: string };
const claim = async () => json<Claim>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const running = async () => (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs WHERE state = 'running'").first<{ n: number }>())?.n;

describe("auth", () => {
  it("CZ-U-007 no secret, missing or bad bearer -> 403 even with bad JSON; no cookie needed", async () => {
    await queued();
    expect((await host(h, "POST", "claim", "{nope", "wrong")).status).toBe(403);
    expect((await host(h, "POST", "claim", { running: 0 }, null)).status).toBe(403);
    delete h.env.LEADGEN_INGEST_TOKEN;
    expect((await host(h, "POST", "claim", { running: 0 })).status).toBe(403);
    expect(await running()).toBe(0);
    h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
    expect((await host(h, "POST", "claim", "{nope")).status).toBe(400);
    expect((await host(h, "GET", "claim")).status).toBe(405);
    expect((await host(h, "POST", "jobs/nope/progress", {})).status).toBe(404);
  });
});

describe("claim", () => {
  it("CZ-U-008 five queued: four claims succeed, the fifth is at_capacity; after complete the next one runs", async () => {
    expect(await claim()).toMatchObject({ job: null, reason: "none_queued" });
    const ids = await queued(5);
    const a = await claim();
    expect(a.job).toEqual({ id: ids[0], profile: "plq", source: "builtwith", filename_token: "_clients_builtwith_pelican_plq_", input_rows: 5 });
    expect((await claim()).job?.id).toBe(ids[1]);
    expect((await claim()).job?.id).toBe(ids[2]);
    expect((await claim()).job?.id).toBe(ids[3]);
    expect(await claim()).toMatchObject({ job: null, reason: "at_capacity" });
    expect((await job(ids[0]))?.state).toBe("running");
    expect(await json(await host(h, "POST", `jobs/${ids[0]}/complete`, { ok: false, error: "boom" }))).toMatchObject({ state: "failed" });
    expect((await claim()).job?.id).toBe(ids[4]);
    const hostRow1 = await h.env.DB.prepare("SELECT last_seen_at, running FROM lg_cz_host WHERE id = 1").first<{ last_seen_at: string }>();
    expect(hostRow1?.last_seen_at).toBeTruthy();
    const ev = await h.env.DB.prepare("SELECT actor FROM lg_cz_events WHERE job_id = ? AND kind = 'claimed'").bind(ids[0]).first();
    expect(ev).toEqual({ actor: "host" });
  }, 60_000);

});

describe("rows + result + complete", () => {
  it("CZ-U-010 rows chunks are idempotent; mismatch -> 409 rows_mismatch; matching -> ready with loadable computed", async () => {
    const [id] = await queued();
    await claim();
    const chunk0 = [hostRow(0), hostRow(1, { elv_result: "ok_for_all" }), hostRow(2, { services: "" })];
    const chunk1 = [hostRow(0, { email: "A0@shop0.com", website: "other.com" }), hostRow(1, { email: "x@other.com", website: "http://shop0.com/x" }), hostRow(2, { dnc: true })];
    expect(await json(await host(h, "POST", `jobs/${id}/rows`, { seq: 0, rows: chunk0 }))).toEqual({ ok: true, inserted: 3 });
    expect(await json(await host(h, "POST", `jobs/${id}/rows`, { seq: 0, rows: chunk0 }))).toEqual({ ok: true, inserted: 0 });
    expect(await json(await host(h, "POST", `jobs/${id}/rows`, { seq: 1, rows: chunk1 }))).toEqual({ ok: true, inserted: 3 });
    const mm = await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: 7, chunks: 2 });
    expect(mm.status).toBe(409);
    expect(await json(mm)).toMatchObject({ error: "rows_mismatch", have: 6, want: 7, state: "running" });
    expect((await host(h, "PUT", `jobs/${id}/result`, "a,b\n1,2\n")).status).toBe(200);
    expect(await (await h.env.MEDIA.get(czResultKey(id)))?.text()).toBe("a,b\n1,2\n");
    expect(await json(await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: 6, chunks: 2 }))).toMatchObject({ ok: true, state: "ready", loadable: 1 });
    const rows = await h.env.DB.prepare("SELECT seq, idx, loadable, exclude_reason, domain FROM lg_cz_rows WHERE job_id = ? ORDER BY seq, idx").bind(id).all();
    expect(rows.results.map((r) => r.exclude_reason)).toEqual([null, "elv_catch_all", "nothing_extracted", "duplicate_email", "duplicate_domain", "dnc"]);
    expect(rows.results[0]).toMatchObject({ loadable: 1, domain: "shop0.com" });
    expect(await job(id)).toMatchObject({ state: "ready", result_rows: 6 });
    expect((await host(h, "POST", `jobs/${id}/rows`, { seq: 2, rows: [hostRow(9)] })).status).toBe(409);
  }, 30_000);
});

// ── QA CZH-I-002: bearer auth before body, above the session gate ──

/** A request whose body is a lazy stream: `probe.pulled` flips only if something reads it. */
function lazyReq(path: string, method: string, token: string | null, payload: string, extra: Record<string, string> = {}) {
  const probe = { pulled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(c) { probe.pulled = true; c.enqueue(new TextEncoder().encode(payload)); c.close(); },
  }, { highWaterMark: 0 });
  const req = new Request(`${CZH_ORIGIN}/api/ingest/customizer/${path}`, {
    method, body, duplex: "half",
    headers: { ...(token !== null ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", ...extra },
  } as RequestInit);
  return { req, probe };
}
const hostSeen = async () => (await h.env.DB.prepare("SELECT last_seen_at FROM lg_cz_host WHERE id = 1").first<{ last_seen_at: string | null }>())?.last_seen_at ?? null;

describe("CZH-I-002", () => {
  it("CZH-I-002 AC1 secret unset (absent or empty) -> 403 for any bearer, on every sub-path", async () => {
    const [id] = await queued();
    const before = await hostSeen();
    for (const secret of [undefined, ""]) {
      if (secret === undefined) delete h.env.LEADGEN_INGEST_TOKEN; else h.env.LEADGEN_INGEST_TOKEN = secret;
      for (const tok of [CZ_TOKEN, "anything", "", null]) {
        expect((await host(h, "POST", "claim", { host: "leadgen", running: 0 }, tok)).status).toBe(403);
        expect((await host(h, "GET", `jobs/${id}/input`, undefined, tok)).status).toBe(403);
        expect((await host(h, "POST", `jobs/${id}/progress`, { stage: "crawling", done: 0, total: 5 }, tok)).status).toBe(403);
      }
      const r = await host(h, "POST", "claim", { running: 0 }, "anything");
      expect(await json(r)).toEqual({ ok: false, error: "unauthorized" });
    }
    expect(await running()).toBe(0);
    expect((await job(id))?.state).toBe("queued");
    expect(await hostSeen()).toBe(before); // rejected calls never stamp the host
  }, 60_000);

  it("CZH-I-002 AC2 missing / wrong / malformed bearer -> 403 before the body is read (not 400)", async () => {
    const [id] = await queued();
    const cases: Array<[string | null, Record<string, string>]> = [
      [null, {}],                                   // no Authorization header
      ["wrong", {}],                                // wrong bearer
      [CZ_TOKEN + "x", {}],                         // prefix-of/extension of real token
      [CZ_TOKEN.slice(0, -1), {}],
    ];
    for (const path of ["claim", `jobs/${id}/progress`, `jobs/${id}/rows`, `jobs/${id}/complete`]) {
      for (const [tok] of cases) {
        const { req, probe } = lazyReq(path, "POST", tok, "{nope");
        const res = await h.fetch(req);
        expect(res.status, `${path} tok=${tok}`).toBe(403);
        expect(probe.pulled, `${path} body pulled`).toBe(false);
        expect(req.bodyUsed, `${path} bodyUsed`).toBe(false);
      }
    }
    // Non-Bearer schemes are rejected too, body untouched
    for (const authz of [`Basic ${CZ_TOKEN}`, CZ_TOKEN, `bearer ${CZ_TOKEN}`]) {
      const { req, probe } = lazyReq("claim", "POST", null, "{nope", { Authorization: authz });
      expect((await h.fetch(req)).status, authz).toBe(403);
      expect(probe.pulled).toBe(false);
    }
    // PUT result with wrong bearer: 403, body not read
    const put = lazyReq(`jobs/${id}/result`, "PUT", "wrong", "a,b\n1,2\n", { "Content-Type": "text/csv" });
    expect((await h.fetch(put.req)).status).toBe(403);
    expect(put.probe.pulled).toBe(false);
    // Positive control: the probe DOES detect a read -- correct bearer + same bad JSON -> 400 and body consumed
    const ok = lazyReq("claim", "POST", CZ_TOKEN, "{nope");
    const res = await h.fetch(ok.req);
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_json" });
    expect(ok.probe.pulled).toBe(true);
    expect(await running()).toBe(0);
  }, 60_000);

  it("CZH-I-002 AC3+AC4 correct bearer, no cookie -> claim/input/progress 200; above the session + CSRF gate", async () => {
    const [id] = await queued();
    // Control: a session-gated route without a cookie IS refused, so the gate is live in this harness
    expect((await upload(h, null, bwCsv(1))).status).toBe(401);
    // claim, no cookie
    const c = await host(h, "POST", "claim", { host: "leadgen", running: 0 });
    expect(c.status).toBe(200);
    expect(c.headers.get("Location")).toBeNull();
    expect((await json<{ job: { id: string } }>(c)).job.id).toBe(id);
    // input, no cookie
    const inp = await host(h, "GET", `jobs/${id}/input`);
    expect(inp.status).toBe(200);
    expect(inp.headers.get("Content-Type")).toContain("text/csv");
    expect((await inp.text()).length).toBeGreaterThan(0);
    // progress, no cookie
    const p = await host(h, "POST", `jobs/${id}/progress`, { stage: "crawling", done: 1, total: 5 });
    expect(p.status).toBe(200);
    expect(await json(p)).toEqual({ ok: true, cancel: false, stage: "crawling" });
    // Above the gate: cross-site Origin (which CR-7 rejects with 403 below the gate) and a bogus
    // session cookie make no difference to a bearer call
    const xs = await h.fetch(new Request(`${CZH_ORIGIN}/api/ingest/customizer/jobs/${id}/progress`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CZ_TOKEN}`, "Content-Type": "application/json", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site", Cookie: `${CZH_SESSION_COOKIE}=bogus` },
      body: JSON.stringify({ stage: "customizing", done: 2, total: 5 }),
    }));
    expect(xs.status).toBe(200);
    expect(await json(xs)).toMatchObject({ ok: true, stage: "customizing" });
    // ...while the same cross-site headers on a session route are refused by the gate
    const gated = await h.fetch(new Request(`${CZH_ORIGIN}/api/customizer/jobs?profile=plq&filename=x.csv`, {
      method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site", Cookie: `${CZH_SESSION_COOKIE}=${admin}` }, body: bwCsv(1),
    }));
    expect(gated.status).toBe(403);
    // wrong bearer on input after claim is still 403 (prefix routing covers GET sub-paths)
    expect((await host(h, "GET", `jobs/${id}/input`, undefined, "wrong")).status).toBe(403);
    expect((await host(h, "GET", `jobs/${id}/input`, undefined, null)).status).toBe(403);
    expect(await hostSeen()).toBeTruthy();
  }, 60_000);
});

describe("list ledger funnel (2026-12-04)", () => {
  const list = async () => json<{ jobs: { id: string; funnel: Record<string, number> | null }[] }>(
    await czApi(h, admin, "GET", "jobs"));

  it("CZ-FUN-001 complete stores the host funnel, the jobs list returns it, junk keys are dropped", async () => {
    const [id] = await queued();
    await claim();
    await host(h, "POST", `jobs/${id}/rows`, { seq: 0, rows: [hostRow(0)] });
    const funnel = { with_email: 5, no_email: 0, failed_verification: 2, "bad key": 1, neg: -1, text: "x", big: 1e9 };
    expect((await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: 1, chunks: 1, funnel })).status).toBe(200);
    const got = (await list()).jobs.find((j) => j.id === id);
    expect(got?.funnel).toEqual({ with_email: 5, no_email: 0, failed_verification: 2 });
    const detail = await json<{ events: { kind: string }[] }>(
      await czApi(h, admin, "GET", `jobs/${id}`));
    expect(detail.events.some((e) => e.kind === "funnel")).toBe(false);
  });

  it("CZ-FUN-002 an older agent (no funnel) and a non-object funnel still complete; funnel is null", async () => {
    const ids = await queued(2);
    for (const [i, funnel] of [undefined, "nope"].entries()) {
      await claim();
      await host(h, "POST", `jobs/${ids[i]}/rows`, { seq: 0, rows: [hostRow(0)] });
      expect((await host(h, "POST", `jobs/${ids[i]}/complete`, { ok: true, rows: 1, chunks: 1, funnel })).status).toBe(200);
    }
    expect((await list()).jobs.map((j) => j.funnel)).toEqual([null, null]);
  });
});
