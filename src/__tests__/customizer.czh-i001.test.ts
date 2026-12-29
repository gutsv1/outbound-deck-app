// CZH-I-001 (QA): Upload API, 201 queued + R2 + audit; every
// refusal stores nothing; exactly 20,000 rows accepted. Real router (worker.fetch),
// Miniflare D1 + R2, all migrations incl. 0048. Supersedes the CZ-U-006 auth and
// validation cases (their ids are in the titles below).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { czInputKey } from "../czcore";
import { CZ_MAX_UPLOAD_BYTES, SESSION_COOKIE } from "../types";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { BW_HEADER, bwCsv, json, upload } from "./helpers/czfx";

let h: AuthHarness;
let admin: string;
let member: string;
const ADMIN_EMAIL = "pedro@westpeak.example";

beforeEach(async () => {
  h = await createAuthHarness();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  admin = await h.sessionFor(await h.seedUser({ email: ADMIN_EMAIL, role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.dispose();
});

const jobCount = async () => Number((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs").first<{ n: number }>())!.n);
const eventCount = async () => Number((await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_events").first<{ n: number }>())!.n);
const r2Count = async () => {
  let n = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await h.env.MEDIA.list({ cursor });
    n += page.objects.length;
    if (!page.truncated) return n;
    cursor = page.cursor;
  }
};
const snap = async () => ({ jobs: await jobCount(), events: await eventCount(), r2: await r2Count() });

describe("CZH-I-001 POST /api/customizer/jobs", () => {
  it("CZ-U-006 CZH-I-001 AC1 admin 50-row BW upload: 201 queued, cz_ id, R2 byte-identical, workspace pelicaniq, one uploaded event, no-store", async () => {
    const before = await snap();
    const csv = bwCsv(50);
    const res = await upload(h, admin, csv, "plq", "bw.csv");
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await json<{ ok: boolean; job: { id: string; state: string; source: string; input_rows: number; profile: string; filename: string } }>(res);
    expect(body.ok).toBe(true);
    expect(body.job).toMatchObject({ state: "queued", source: "builtwith", input_rows: 50, profile: "plq", filename: "bw.csv" });
    expect(body.job.id.startsWith("cz_")).toBe(true);
    expect(body.job.id).toMatch(/^cz_[0-9A-HJKMNP-TV-Z]{26}$/);

    const obj = await h.env.MEDIA.get(czInputKey(body.job.id));
    expect(obj).not.toBeNull();
    const stored = new Uint8Array(await obj!.arrayBuffer());
    const sent = new TextEncoder().encode(csv);
    expect(stored.byteLength).toBe(sent.byteLength);
    expect(Buffer.from(stored).equals(Buffer.from(sent))).toBe(true); // byte-identical incl. BOM + CRLF

    const job = await h.env.DB.prepare("SELECT * FROM lg_cz_jobs WHERE id = ?").bind(body.job.id).first<Record<string, unknown>>();
    expect(job).toMatchObject({ state: "queued", workspace: "pelicaniq", source: "builtwith", profile: "plq", input_rows: 50, created_by: ADMIN_EMAIL });
    const ev = (await h.env.DB.prepare("SELECT kind, actor FROM lg_cz_events WHERE job_id = ?").bind(body.job.id).all()).results;
    expect(ev).toEqual([{ kind: "uploaded", actor: ADMIN_EMAIL }]);
    expect(await snap()).toEqual({ jobs: before.jobs + 1, events: before.events + 1, r2: before.r2 + 1 });
  });

  it("CZH-I-001 AC2 profile=bryt is retired (2026-11-13): refused, nothing stored", async () => {
    const res = await upload(h, admin, bwCsv(5), "bryt");
    expect(res.status).toBe(400);
    expect((await json<{ error: string }>(res)).error).toBe("invalid_profile");
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM lg_cz_jobs").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("CZ-U-006 CZH-I-001 AC3 every refusal returns its exact code and stores nothing (D1 jobs/events, R2)", async () => {
    const randomHeader = Array.from({ length: 30 }, (_, i) => `col_${i}`).join(",");
    const bwNoDomain = BW_HEADER.replace(/^﻿/, "").trim().split(",").filter((c) => c !== "Domain").join(",");
    const cases: { name: string; send: () => Promise<Response>; status: number; error: string; check?: (b: Record<string, unknown>) => void }[] = [
      { name: "profile=foo", send: () => upload(h, admin, bwCsv(3), "foo"), status: 400, error: "invalid_profile" },
      {
        name: "random 30-col header", send: () => upload(h, admin, `${randomHeader}\n${"x,".repeat(29)}x\n`), status: 400, error: "unknown_source",
        check: (b) => { expect(Array.isArray(b.header)).toBe(true); expect((b.header as string[]).length).toBeLessThanOrEqual(20); expect((b.header as string[])[0]).toBe("col_0"); },
      },
      {
        name: ";-delimited BW", send: () => upload(h, admin, bwCsv(3).replace(/,/g, ";")), status: 400, error: "unknown_source",
        check: (b) => expect(b.hint).toBe("export as comma CSV"),
      },
      { name: "header only", send: () => upload(h, admin, bwCsv(0)), status: 400, error: "empty_file" },
      {
        name: "20,001 rows", send: () => upload(h, admin, bwCsv(20_001)), status: 400, error: "too_many_rows",
        check: (b) => { expect(b.rows).toBe(20_001); expect(b.max).toBe(20_000); },
      },
      {
        name: "BW header without Domain", send: () => upload(h, admin, `${bwNoDomain}\r\n${bwNoDomain.split(",").map(() => "v").join(",")}\r\n`), status: 400, error: "missing_columns",
        check: (b) => expect(b.missing).toEqual(["Domain"]),
      },
      {
        name: "Content-Length > CZ_MAX_UPLOAD_BYTES (declared)", status: 413, error: "too_large",
        send: () => h.fetch(new Request(`${ORIGIN}/api/customizer/jobs?profile=plq&filename=big.csv`, {
          method: "POST",
          headers: { "Content-Type": "text/csv", "Content-Length": String(CZ_MAX_UPLOAD_BYTES + 1), Cookie: `${SESSION_COOKIE}=${admin}` },
          body: bwCsv(2),
        })),
      },
      {
        name: "actual body > CZ_MAX_UPLOAD_BYTES (no declared length)", status: 413, error: "too_large",
        send: () => upload(h, admin, bwCsv(1) + "x".repeat(CZ_MAX_UPLOAD_BYTES)),
      },
    ];
    for (const c of cases) {
      const before = await snap();
      const res = await c.send();
      const body = await json<Record<string, unknown>>(res);
      expect.soft(res.status, c.name).toBe(c.status);
      expect.soft(body.error, c.name).toBe(c.error);
      expect.soft(res.headers.get("Cache-Control"), c.name).toBe("no-store");
      c.check?.(body);
      expect(await snap(), `${c.name} stored nothing`).toEqual(before);
    }
    expect(await snap()).toEqual({ jobs: 0, events: 0, r2: 0 });
  }, 120_000);

  it("CZ-U-006 CZH-I-001 AC4 exactly 20,000 rows is accepted (boundary) and stored", async () => {
    const csv = bwCsv(20_000);
    const res = await upload(h, admin, csv);
    expect(res.status).toBe(201);
    const { job } = await json<{ job: { id: string; input_rows: number; state: string } }>(res);
    expect(job).toMatchObject({ input_rows: 20_000, state: "queued" });
    const obj = await h.env.MEDIA.get(czInputKey(job.id));
    expect(obj?.size).toBe(new TextEncoder().encode(csv).byteLength);
    expect(await snap()).toEqual({ jobs: 1, events: 1, r2: 1 });
  }, 60_000);

  it("CZ-U-006 CZH-I-001 AC5 non-admin 403 forbidden_page, no session 401, cross-origin 403 cross_origin; nothing stored", async () => {
    const m = await upload(h, member, bwCsv(2));
    const mb = await json<{ error: string }>(m);
    const n = await upload(h, null, bwCsv(2));
    const nb = await json<{ error: string }>(n);
    const x = await h.fetch(new Request(`${ORIGIN}/api/customizer/jobs?profile=plq`, {
      method: "POST", headers: { Origin: "https://evil.test", "Content-Type": "text/csv", Cookie: `${SESSION_COOKIE}=${admin}` }, body: bwCsv(2),
    }));
    const xb = await json<{ error: string }>(x);
    expect([m.status, mb.error]).toEqual([403, "forbidden_page"]);
    expect(n.status).toBe(401);
    expect([x.status, xb.error]).toEqual([403, "cross_origin"]);
    expect(await snap()).toEqual({ jobs: 0, events: 0, r2: 0 });
  });
});
