// Fix round 5b-2, Worker side, through the real router and
// the real AUDIT_CRON tick. Each case failed on origin/master 991a40e:
//   F97  GET /api/audit indexer.error_since = the FIRST failing tick of the
//        current outage (kept across failing ticks, cleared by a good one).
//   F94  indexer.backfill.available_at = when an abandoned run's lease lapses.
//   F122 GET /api/sla says whether the live cursor exists and when it ran.
//   F93  X-Content-Type-Options: nosniff on every response; the CSP on HTML.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { AUDIT_CRON, BACKFILL_RUNNING_SECONDS } from "../types";
import { BACKFILL_CURSOR, INDEX_FAILING_SINCE_KEY, LIVE_CURSOR, utcDay } from "../acnotes";
import { CONTENT_SECURITY_POLICY } from "../security";
import { envelope, paging, stubPipedrive } from "./helpers/acstub";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";

let h: AuthHarness;
let admin: string;
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;
const audit = async () => (await bodyOf(await h.api("GET", "/api/audit", { cookie: admin }))).indexer as Record<string, any>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  await h.seedQuota(3_000_000, 4_130_000);
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN; // the audit tick is configured
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

describe("F97 indexer.error_since", () => {
  it("F97: the first failing tick stamps error_since, a second failing tick keeps it, a good tick clears it", async () => {
    let down = true;
    stubPipedrive({
      notes: () => (down
        ? new Response(JSON.stringify({ success: false, error: "upstream" }), { status: 503 })
        : envelope([], paging(false, 0))),
    });
    expect((await audit()).error_since).toBeNull();
    await h.tick(AUDIT_CRON);
    const first = await audit();
    expect(first.last_error).toMatch(/^pipedrive_503/);
    expect(first.error_since).toBe(first.last_run_at);
    await sleep(15);
    await h.tick(AUDIT_CRON);
    const second = await audit();
    expect(second.last_run_at).not.toBe(first.last_run_at);
    expect(second.error_since).toBe(first.error_since); // since the FIRST failure
    down = false;
    await h.tick(AUDIT_CRON);
    const healthy = await audit();
    expect(healthy.last_error).toBeNull();
    expect(healthy.error_since).toBeNull();
    const row = await h.env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(INDEX_FAILING_SINCE_KEY).first();
    expect(row).toBeNull();
    // The mode row is untouched by the bookkeeping.
    const mode = await h.env.DB.prepare("SELECT value FROM sdr_settings WHERE key = 'intent_audit.mode'").first<{ value: string }>();
    expect(mode!.value).toBe("shadow");
  });

  it("F97: a stale stamp left behind never shows while healthy, and a new outage overwrites it", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, '2020-01-01T00:00:00.000Z', NULL, '2020-01-01T00:00:00.000Z')")
      .bind(INDEX_FAILING_SINCE_KEY).run();
    await h.env.DB.prepare("INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES (?, ?, 0, 'caught_up', ?)")
      .bind(LIVE_CURSOR, utcDay(new Date()), utcDay(new Date())).run();
    expect((await audit()).error_since).toBeNull(); // last_error is null
    stubPipedrive({ notes: () => new Response("{}", { status: 500 }) });
    await h.tick(AUDIT_CRON);
    const idx = await audit();
    expect(idx.last_error).toMatch(/^pipedrive_500/);
    expect(idx.last_run_at).not.toBeNull();
    expect(idx.error_since).toBe(idx.last_run_at);
  });
});

describe("F94 indexer.backfill.available_at", () => {
  it("F94: a run touched 30 s ago (not in flight here) is running until touched + BACKFILL_RUNNING_SECONDS", async () => {
    const touched = new Date(Date.now() - 30_000).toISOString();
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, end_day, started_by, started_at, last_run_at) " +
        "VALUES (?, '2026-09-25', 0, 'paging', '2026-09-23', '2026-10-07', 'pedro@westpeak.example', ?, ?)",
    ).bind(BACKFILL_CURSOR, touched, touched).run();
    const b = (await audit()).backfill;
    expect(b.running).toBe(true);
    expect(b.available_at).toBe(new Date(Date.parse(touched) + BACKFILL_RUNNING_SECONDS * 1000).toISOString());
  });
});

describe("F122 /api/sla cursor_exists + last_run_at", () => {
  const sla = async () => bodyOf(await h.api("GET", "/api/sla?days=14", { cookie: admin }));

  it("F122: no cursor -> cursor_exists false; a cursor that ran with no note -> true + its last run", async () => {
    let b = await sla();
    expect(b.cursor_exists).toBe(false);
    expect(b.last_run_at).toBeNull();
    const ran = new Date(Date.now() - 60_000).toISOString();
    await h.env.DB.prepare("INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day, last_run_at) VALUES (?, ?, 0, 'caught_up', ?, ?)")
      .bind(LIVE_CURSOR, utcDay(new Date()), utcDay(new Date()), ran).run();
    b = await sla();
    expect(b.indexed_to).toBeNull();
    expect(b.cursor_exists).toBe(true);
    expect(b.last_run_at).toBe(ran);
  });
});

describe("F93 security headers", () => {
  it("F93: nosniff on API JSON (200, 401, 404), redirects and the sign-in page; the CSP only on HTML", async () => {
    const responses: [string, Response][] = [
      ["api 200", await h.api("GET", "/api/me", { cookie: admin })],
      ["api 401", await h.api("GET", "/api/me", { cookie: null })],
      ["health", await h.fetch(new Request(`${ORIGIN}/api/health`))],
      ["oauth 302", await h.fetch(new Request(`${ORIGIN}/auth/google/start`))],
      ["signin", await h.fetch(new Request(`${ORIGIN}/signin`))],
    ];
    for (const [what, res] of responses) {
      expect(res.headers.get("X-Content-Type-Options"), what).toBe("nosniff");
      const html = (res.headers.get("Content-Type") ?? "").startsWith("text/html");
      expect(res.headers.get("Content-Security-Policy"), what).toBe(html ? CONTENT_SECURITY_POLICY : null);
    }
    expect(responses.find(([w]) => w === "signin")![1].headers.get("Content-Security-Policy")).toBe(CONTENT_SECURITY_POLICY);
  });

  it("F93: the policy allows exactly what public/ loads -- same-origin scripts, Google Fonts, inline style attributes -- and no framing", () => {
    const d = Object.fromEntries(CONTENT_SECURITY_POLICY.split("; ").map((p) => { const [k, ...v] = p.split(" "); return [k, v]; }));
    expect(d["default-src"]).toEqual(["'self'"]);
    expect(d["script-src"]).toEqual(["'self'"]); // no 'unsafe-inline' / 'unsafe-eval'
    expect(d["style-src"]).toEqual(["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"]);
    expect(d["font-src"]).toEqual(["'self'", "https://fonts.gstatic.com"]);
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
  });
});

describe("F93 (found by the wrangler dev smoke) the main module exports only its handler", () => {
  it("F93: src/index.ts has no named exports -- workerd treats each one as an entrypoint and refuses to start", async () => {
    const mod = await import("../index");
    expect(Object.keys(mod)).toEqual(["default"]);
  });
});
