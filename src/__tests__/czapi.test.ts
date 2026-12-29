// Outbound Deck Customizer machine queue (/api/ingest/leads/*): CZ-API-001..
//
// The surface the Leads API service uses to queue a customizer job, watch it
// and collect its output without an admin session. Real router, Miniflare D1 +
// R2, real migrations incl. 0048 -- same harness as the host-protocol suite.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czResultKey } from "../czcore";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { bwCsv, CZ_TOKEN, host, hostRow, json, upload } from "./helpers/czfx";
import type { Harness } from "./helpers/harness";

const API_TOKEN = "test-leads-api-token";

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = CZ_TOKEN;
  h.env.LEADS_API_INGEST_TOKEN = API_TOKEN;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

/** A cleaned CSV -- the shape the Leads API sends. */
function cleanedCsv(n: number): string {
  const lines = ["website,company_name,email,industry,country"];
  for (let i = 0; i < n; i++) {
    lines.push(`https://shop${i}.com,Shop ${i},a${i}@shop${i}.com,Retail,US`);
  }
  return `${lines.join("\n")}\n`;
}

function api(
  harness: Harness, method: string, path: string, body?: string, token: string | null = API_TOKEN,
): Promise<Response> {
  return harness.fetch(new Request(`${ORIGIN}/api/ingest/leads/${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "text/csv",
    },
    body,
  }));
}

const create = (csv = cleanedCsv(3), qs = "profile=westpeak&client=acme", token: string | null = API_TOKEN) =>
  api(h, "POST", `jobs?${qs}`, csv, token);
const job = (id: string) => h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();

type Created = { ok: boolean; job: { id: string; state: string; source: string; input_rows: number; created_by: string } };
type Status = { ok: boolean; job: { state: string; stage: string | null; progress: { done: number; total: number }; result_rows: number | null } };

describe("auth", () => {
  it("CZ-API-001 fail closed: no bearer, wrong bearer, and no secret configured all answer 403", async () => {
    expect((await create(cleanedCsv(1), "profile=westpeak", null)).status).toBe(403);
    expect((await create(cleanedCsv(1), "profile=westpeak", "wrong")).status).toBe(403);
    delete h.env.LEADS_API_INGEST_TOKEN;
    expect((await create(cleanedCsv(1))).status).toBe(403);
    h.env.LEADS_API_INGEST_TOKEN = API_TOKEN;
    // The host token does NOT open this surface, and this token does not open the host's.
    expect((await create(cleanedCsv(1), "profile=westpeak", CZ_TOKEN)).status).toBe(403);
    expect((await host(h, "POST", "claim", { host: "leadgen", running: 0 }, API_TOKEN)).status).toBe(403);
  });
});

describe("create", () => {
  it("CZ-API-002 queues a job from a cleaned CSV and records the caller", async () => {
    const res = await create();
    expect(res.status).toBe(201);
    const body = await json<Created>(res);
    expect(body.job).toMatchObject({ state: "queued", source: "cleaned", input_rows: 3, created_by: "api:acme" });
    const row = await job(body.job.id);
    expect(row?.state).toBe("queued");
    expect(row?.created_by).toBe("api:acme");
    expect(row?.workspace).toBe("westpeak");
    // The input really is in R2, so the host can pull it on claim.
    const obj = await h.env.MEDIA.get(`customizer/${body.job.id}/input.csv`);
    expect(await obj?.text()).toContain("shop0.com");
  });

  it("CZ-API-003 rejects what the admin upload rejects, with the same error codes", async () => {
    expect(await json(await create("a,b,c\n1,2,3\n"))).toMatchObject({ error: "unknown_source" });
    // A builtwith header missing Domain/Emails is caught by findColumns.
    expect(await json(await create("Location on Site,Primary Domain\nx,y\n")))
      .toMatchObject({ error: "missing_columns" });
    expect((await create(cleanedCsv(1), "profile=nope")).status).toBe(400);
    expect(await json(await create(""))).toMatchObject({ error: "empty_file" });
    expect((await api(h, "GET", "jobs?profile=westpeak")).status).toBe(405);
  });

  it("CZ-API-004 a BuiltWith export is sniffed as builtwith, not forced to cleaned", async () => {
    const body = await json<Created>(await create(bwCsv(2), "profile=plq&client=acme"));
    expect(body.job).toMatchObject({ source: "builtwith", input_rows: 2 });
  });
});

describe("ownership", () => {
  it("CZ-API-005 an admin-uploaded job is invisible to, and uncancellable by, this surface", async () => {
    const adminJob = (await json<{ job: { id: string } }>(await upload(h, admin, bwCsv(2)))).job.id;
    expect((await api(h, "GET", `jobs/${adminJob}`)).status).toBe(404);
    expect((await api(h, "GET", `jobs/${adminJob}/result`)).status).toBe(404);
    expect((await api(h, "POST", `jobs/${adminJob}/cancel`)).status).toBe(404);
    expect((await job(adminJob))?.state).toBe("queued"); // untouched
  });
});

describe("status, result, cancel", () => {
  it("CZ-API-006 status follows the host through to ready, and the result CSV comes back verbatim", async () => {
    const id = (await json<Created>(await create())).job.id;
    expect((await json<Status>(await api(h, "GET", `jobs/${id}`))).job.state).toBe("queued");

    const claimed = await json<{ job: { id: string } }>(await host(h, "POST", "claim", { host: "leadgen", running: 0 }));
    expect(claimed.job.id).toBe(id);
    await host(h, "POST", `jobs/${id}/progress`, { stage: "customizing", done: 1, total: 3 });
    const mid = await json<Status>(await api(h, "GET", `jobs/${id}`));
    expect(mid.job).toMatchObject({ state: "running", stage: "customizing" });
    expect(mid.job.progress).toEqual({ done: 1, total: 3, percent: 33.3 });

    // Output not collectable while running.
    expect((await api(h, "GET", `jobs/${id}/result`)).status).toBe(409);

    const csv = "company,website,email,services,examples\nShop 0,shop0.com,a0@shop0.com,rings,We worked with Acme Rings\n";
    expect((await host(h, "PUT", `jobs/${id}/result`, csv)).status).toBe(200);
    const rows = [hostRow(0), hostRow(1), hostRow(2)];
    for (const [seq, row] of rows.entries()) {
      await host(h, "POST", `jobs/${id}/rows`, { seq, rows: [row] });
    }
    const done = await json<{ state: string }>(await host(h, "POST", `jobs/${id}/complete`, { ok: true, rows: 3, chunks: 3 }));
    expect(done.state).toBe("ready");

    const after = await json<Status>(await api(h, "GET", `jobs/${id}`));
    expect(after.job).toMatchObject({ state: "ready", result_rows: 3 });

    const out = await api(h, "GET", `jobs/${id}/result`);
    expect(out.status).toBe(200);
    expect(out.headers.get("content-type")).toContain("text/csv");
    expect(await out.text()).toBe(csv);
    expect(await h.env.MEDIA.get(czResultKey(id))).toBeTruthy();
  });

  it("CZ-API-007 a failed job reports its error and has no result", async () => {
    const id = (await json<Created>(await create())).job.id;
    await host(h, "POST", "claim", { host: "leadgen", running: 0 });
    await host(h, "POST", `jobs/${id}/complete`, { ok: false, error: "pipeline exited 2" });
    const st = await json<Status & { job: { error: string } }>(await api(h, "GET", `jobs/${id}`));
    expect(st.job).toMatchObject({ state: "failed", error: "pipeline exited 2" });
    expect((await api(h, "GET", `jobs/${id}/result`)).status).toBe(409);
  });

  it("CZ-API-008 cancel releases a queued job so it stops holding a host slot", async () => {
    const id = (await json<Created>(await create())).job.id;
    const res = await api(h, "POST", `jobs/${id}/cancel`);
    expect(res.status).toBe(200);
    expect((await json<Status>(res)).job.state).toBe("cancelled");
    expect((await job(id))?.state).toBe("cancelled");
    // Twice is a 409, not a silent success.
    expect((await api(h, "POST", `jobs/${id}/cancel`)).status).toBe(409);
    // A cancelled job is never claimed by the host.
    expect(await json(await host(h, "POST", "claim", { host: "leadgen", running: 0 })))
      .toMatchObject({ job: null });
  });

  it("CZ-API-009 unknown and malformed ids are 404", async () => {
    expect((await api(h, "GET", "jobs/cz_00000000000000000000000000")).status).toBe(404);
    expect((await api(h, "GET", "jobs/not-an-id")).status).toBe(404);
    expect((await api(h, "GET", "jobs")).status).toBe(405);
  });
});
