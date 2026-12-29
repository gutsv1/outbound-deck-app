// Outbound Deck Customizer D1 budget (plan A3, R5): CZ-U-011. Every host call is
// its own Worker invocation; each must stay far below Cloudflare's 1,000
// queries per invocation, counted with helpers/d1count.ts (batched
// statements counted one by one).
// CZH-I-005 b1/b2 (QA) is the same check through the real router with
// realistic row sizes and a mid-job chunk resend, so it replaces the old body.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../index";
import type { Env } from "../types";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { countingD1 } from "./helpers/d1count";
import { bwCsv, CZ_TOKEN, GOOD_EXAMPLES, hostRow, json, upload } from "./helpers/czfx";

let h: AuthHarness;
// Miniflare + every migration takes several seconds; under a loaded box the
// 10 s default hook timeout flaked.
const HOOK_MS = 60_000;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const log: { call: string; statements: number; ms: number; reqBytes: number }[] = [];

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, HOOK_MS);
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
}, HOOK_MS);

async function counted(call: string, method: string, path: string, body?: unknown): Promise<{ res: Response; n: number }> {
  const c = countingD1(h.env.DB);
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const req = new Request(`${ORIGIN}/api/ingest/customizer/${path}`, {
    method, headers: { Authorization: `Bearer ${CZ_TOKEN}`, "Content-Type": "application/json" }, body: payload,
  });
  const t = Date.now();
  const res = await worker.fetch(req, { ...h.env, DB: c.db } as Env, ctx);
  log.push({ call, statements: c.count, ms: Date.now() - t, reqBytes: payload ? payload.length : 0 });
  return { res, n: c.count };
}

/** A realistic host row: an 18-column-ish raw plus real-length text fields. */
function realRow(idx: number, email: string, website: string): Record<string, unknown> {
  const raw: Record<string, string> = {};
  for (const k of ["Domain", "Company Name", "Vertical", "Telephones", "City", "State", "Country", "BuiltWith Rank", "First Detected",
    "Last Detected", "Primary Domain", "Location on Site", "Emails", "Facebook", "Instagram", "Twitter", "LinkedIn", "Sales Revenue"]) {
    raw[k] = `${k} value for row ${idx} lorem ipsum`;
  }
  return hostRow(idx, {
    email, website, company: `Company ${idx} Fine Jewelry & Co`,
    services: "custom engagement rings, wedding bands, jewelry repair, appraisals and engraving",
    examples: `${GOOD_EXAMPLES}, two family-run stores that wanted more repeat customers`, raw,
  });
}

describe("D1 statements per host call", () => {
  it("CZ-U-011 CZH-I-005 b1/b2 500-row chunk <= 5 statements; 20,000-row job: every request << 1,000, complete succeeds", async () => {
    const admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
    const up = await upload(h, admin, bwCsv(20_000));
    expect(up.status).toBe(201);
    const id = (await json<{ job: { id: string } }>(up)).job.id;

    const cl = await counted("claim", "POST", "claim", { host: "leadgen", running: 0 });
    expect((await json<{ job: { id: string } }>(cl.res)).job.id).toBe(id);
    const inp = await counted("input", "GET", `jobs/${id}/input`);
    expect(inp.res.status).toBe(200);
    await inp.res.arrayBuffer();
    const pr = await counted("progress", "POST", `jobs/${id}/progress`, { stage: "importing", done: 0, total: 20_000 });
    expect(pr.res.status).toBe(200);

    // Every 7th row repeats the previous email in upper case. Every 11th row reuses a domain from 2 rows earlier, in another URL form.
    const emailOf = (g: number) => (g % 7 === 6 ? `A${g - 1}@SHOP${g - 1}.com` : `a${g}@shop${g}.com`);
    const siteOf = (g: number) => (g % 11 === 10 ? `http://shop${g - 2}.com/contact` : `https://www.shop${g}.com`);
    const chunk = (seq: number) => Array.from({ length: 500 }, (_, i) => realRow(i, emailOf(seq * 500 + i), siteOf(seq * 500 + i)));
    // Expected marks in plain JS: the first email wins (case-insensitive), then the first domain among the remaining rows.
    const seenE = new Set<string>();
    const seenD = new Set<string>();
    const want = { duplicate_email: 0, duplicate_domain: 0, loadable: 0 };
    const keep: number[] = [];
    for (let g = 0; g < 20_000; g++) {
      const e = emailOf(g).toLowerCase();
      if (seenE.has(e)) want.duplicate_email++; else { seenE.add(e); keep.push(g); }
    }
    for (const g of keep) {
      const d = `shop${g % 11 === 10 ? g - 2 : g}.com`;
      if (seenD.has(d)) want.duplicate_domain++; else { seenD.add(d); want.loadable++; }
    }

    let worstRows = 0;
    for (let seq = 0; seq < 40; seq++) {
      const r = await counted(`rows seq ${seq}`, "POST", `jobs/${id}/rows`, { seq, rows: chunk(seq) });
      expect(await json(r.res)).toEqual({ ok: true, inserted: 500 });
      worstRows = Math.max(worstRows, r.n);
      if (seq === 17) { // host retry of a chunk mid-job
        const again = await counted("rows seq 17 resend", "POST", `jobs/${id}/rows`, { seq, rows: chunk(seq) });
        expect(await json(again.res)).toEqual({ ok: true, inserted: 0 });
        worstRows = Math.max(worstRows, again.n);
      }
    }
    // b1
    expect(worstRows).toBeLessThanOrEqual(5);

    const res = await counted("result", "PUT", `jobs/${id}/result`, "x\n".repeat(20_000));
    expect(res.res.status).toBe(200);

    const done = await counted("complete", "POST", `jobs/${id}/complete`, { ok: true, rows: 20_000, chunks: 40 });
    expect(done.res.status).toBe(200);
    const body = await json<{ state: string; rows: number; loadable: number }>(done.res);
    expect(body).toEqual({ ok: true, state: "ready", rows: 20_000, loadable: want.loadable });

    const by = Object.fromEntries((await h.env.DB.prepare(
      "SELECT COALESCE(exclude_reason,'loadable') AS k, COUNT(*) AS n FROM lg_cz_rows WHERE job_id = ? GROUP BY k",
    ).bind(id).all<{ k: string; n: number }>()).results.map((x) => [x.k, x.n]));
    expect(want.duplicate_email).toBeGreaterThan(2500);
    expect(want.duplicate_domain).toBeGreaterThan(1000);
    expect(by).toEqual(want);
    expect((await h.env.DB.prepare("SELECT state, result_rows FROM lg_cz_jobs WHERE id = ?").bind(id).first())).toEqual({ state: "ready", result_rows: 20_000 });

    // b2: every request stays well below 1,000 statements.
    const worst = Math.max(...log.map((l) => l.statements));
    expect(worst).toBeLessThanOrEqual(10);
  }, 240_000);
});
