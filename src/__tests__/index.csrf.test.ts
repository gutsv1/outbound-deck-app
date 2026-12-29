// CR-7 (fix round 7b): every state-changing session route refuses a
// cross-origin request with 403 cross_origin BEFORE its handler runs.
// SameSite=Lax does not cover a sibling *.outbound-deck.example page (same-site), so
// the Origin (or Sec-Fetch-Site) is checked against the Worker's own origin.
// Pinned: a request with neither header is a non-browser client (curl, the
// DEPLOY.md runbook) and is let through to the handler.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";

const EVIL = "https://evil.outbound-deck.example";
let h: AuthHarness;
let admin: string;
let outbound: string[];

/** Every mutating route in src/index.ts (apiRouter + the logout above it). */
const WRITES: [string, string, unknown][] = [
  ["POST", "/api/directives", { body: "hi", targets: "all", confirmed: true }],
  ["PUT", "/api/audit/mode", { mode: "active" }],
  ["POST", "/api/admin/audit/backfill", undefined],
  ["POST", "/api/admin/audit/retry-failed", undefined],
  ["POST", "/api/admin/reconcile/run", undefined],
  ["POST", "/api/agents/agent-1/nudge", undefined],
  ["POST", "/api/invites", { email: "x@y.z", role: "admin" }],
  ["DELETE", "/api/invites/1", undefined],
  ["POST", "/api/auth/logout", undefined],
];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "admin@westpeak.example", role: "admin" }));
  outbound = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/pipedrive|jethatch/i.test(new URL(raw).hostname)) outbound.push(raw.split("?")[0]);
    return previous(input as RequestInfo, init);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

function send(method: string, path: string, body: unknown, headers: Record<string, string>, base = ORIGIN): Promise<Response> {
  return h.fetch(new Request(`${base}${path}`, {
    method,
    headers: { "Content-Type": "text/plain", Cookie: `sdr_session=${admin}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

const mode = async () =>
  (await h.env.DB.prepare("SELECT value FROM sdr_settings WHERE key = 'intent_audit.mode'").first<{ value: string }>())?.value;
const sessions = async () => (await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_sessions").first<{ n: number }>())!.n;

describe("CR-7: cross-origin writes are refused before the handler", () => {
  it.each(WRITES)("CR-7: %s %s from another *.outbound-deck.example origin => 403 cross_origin, nothing done", async (method, path, body) => {
    for (const headers of <Record<string, string>[]>[{ Origin: EVIL }, { Origin: "null" }, { "Sec-Fetch-Site": "same-site" }, { "Sec-Fetch-Site": "cross-site" }]) {
      const res = await send(method, path, body, headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: "cross_origin" });
    }
    expect(await mode()).toBe("shadow");
    expect(await sessions()).toBe(1);
    expect(outbound).toEqual([]);
  }, 30_000);

  it("CR-7: refused before the session is read: an unauthenticated cross-origin write is 403, not 401", async () => {
    const res = await h.fetch(new Request(`${ORIGIN}/api/directives`, { method: "POST", headers: { Origin: EVIL }, body: "{}" }));
    expect(res.status).toBe(403);
  });

  it("CR-7: the same origin passes -- by Origin, by APP_BASE_URL's origin, and by Sec-Fetch-Site: same-origin", async () => {
    // The handler answers (here: its own validation), not the guard.
    for (const headers of <Record<string, string>[]>[{ Origin: ORIGIN }, { "Sec-Fetch-Site": "same-origin" }]) {
      const res = await send("PUT", "/api/audit/mode", { mode: "bogus" }, headers);
      expect(res.status, JSON.stringify(headers)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("bad_mode");
    }
    // Addressed via another host name (wrangler dev, workers.dev) from APP_BASE_URL's page.
    const viaOther = await send("PUT", "/api/audit/mode", { mode: "bogus" }, { Origin: ORIGIN }, "http://127.0.0.1:8793");
    expect(viaOther.status).toBe(400);
    // ... and that host's own pages.
    const own = await send("PUT", "/api/audit/mode", { mode: "bogus" }, { Origin: "http://127.0.0.1:8793" }, "http://127.0.0.1:8793");
    expect(own.status).toBe(400);
    const ok = await send("PUT", "/api/audit/mode", { mode: "active" }, { Origin: ORIGIN });
    expect(ok.status).toBe(200);
    expect(await mode()).toBe("active");
  });

  it("CR-7 pinned: no Origin and no Sec-Fetch-Site (curl, the DEPLOY.md calls) reaches the handler", async () => {
    const res = await send("PUT", "/api/audit/mode", { mode: "active" }, {});
    expect(res.status).toBe(200);
    expect(await mode()).toBe("active");
  });

  it("CR-7: reads are not checked -- a GET with a foreign Origin is answered", async () => {
    const res = await send("GET", "/api/audit", undefined, { Origin: EVIL });
    expect(res.status).toBe(200);
  });

  it("CR-7: logout from a foreign origin is refused and the session survives; from the app it signs out", async () => {
    expect((await send("POST", "/api/auth/logout", undefined, { Origin: EVIL })).status).toBe(403);
    expect(await sessions()).toBe(1);
    const res = await send("POST", "/api/auth/logout", undefined, { Origin: ORIGIN });
    expect(res.status).not.toBe(403);
    expect(await sessions()).toBe(0);
  });
});
