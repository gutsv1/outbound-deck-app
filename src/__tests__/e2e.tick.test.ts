// E2E-TICK-U-001..004 (QA fix batch 2, CI run 41358392893): the Playwright
// helper tick() in e2e/playwright/d1.mjs must return only once the scheduled
// run has settled (no sweep holds its D1 tick lease and D1 stopped changing:
// /__scheduled answers before the waitUntil sweep runs) and the dev
// server answers a readiness probe again. Only a connection reset / socket
// hang up on that probe is retried, a bounded number of times.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM helper of the Playwright suite, no types
import { isConnReset, tick } from "../../e2e/playwright/d1.mjs";

type Row = { id: number; status: string; lease_by: string | null } | null;
let server: Server | null = null;
const hits: string[] = [];

async function serve(onMe: (n: number, res: import("node:http").ServerResponse) => void): Promise<string> {
  let me = 0;
  server = createServer((req, res) => {
    hits.push(new URL(req.url ?? "/", "http://x").pathname);
    if (req.url?.startsWith("/__scheduled")) { res.end("ok"); return; }
    onMe(++me, res);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}
const ok = (_n: number, res: import("node:http").ServerResponse) => { res.statusCode = 401; res.end("{}"); };
type State = { sweep: Row; fp: string };
const seq = (rows: State[]) => { let i = 0; return () => rows[Math.min(i++, rows.length - 1)]; };
const idle = () => ({ sweep: null, fp: "" });

afterEach(async () => {
  hits.length = 0;
  if (server) await new Promise((r) => server!.close(r));
  server = null;
});

describe("e2e tick() settles before returning", () => {
  it("E2E-TICK-U-001 waits until no sweep holds a tick lease AND D1 stops changing, then probes readiness", async () => {
    const base = await serve(ok);
    const run = (fp: string, lease: string | null) => ({ sweep: { id: 1, status: "running", lease_by: lease }, fp });
    // /__scheduled answers before the waitUntil sweep: lease held, then
    // released while maintenance still writes, then quiet.
    const state = seq([run("a", null), run("b", "t1"), run("c", "t1"), run("d", null), run("e", null), run("e", null)]);
    let reads = 0;
    const s = await tick({ baseURL: base, state: () => { reads++; return state(); }, pollMs: 5 });
    expect(s).toEqual({ id: 1, status: "running", lease_by: null });
    expect(reads).toBe(6);
    expect(hits).toEqual(["/__scheduled", "/api/me"]);
    // A finished or abandoned sweep's stale lease never blocks.
    const done = await tick({ baseURL: base, state: () => ({ sweep: { id: 2, status: "abandoned", lease_by: "x" }, fp: "f" }), pollMs: 5 });
    expect(done?.status).toBe("abandoned");
  });

  it("E2E-TICK-U-002 a socket hang up on the probe is retried (fetch and the test's request context)", async () => {
    const base = await serve((n, res) => (n === 1 ? res.socket?.destroy() : ok(n, res)));
    await tick({ baseURL: base, state: idle, pollMs: 5 });
    expect(hits).toEqual(["/__scheduled", "/api/me", "/api/me"]);
    let calls = 0;
    const request = { get: async (url: string) => {
      expect(url).toBe(`${base}/api/me`);
      if (++calls === 1) throw new Error("apiRequestContext.get: socket hang up");
      return { status: () => 200 };
    } };
    await tick({ baseURL: base, state: idle, request, pollMs: 5 });
    expect(calls).toBe(2);
  });

  it("E2E-TICK-U-003 never retries anything but a reset, and gives up after a bounded number of resets", async () => {
    const base = await serve((n, res) => { res.statusCode = 500; res.end("boom"); });
    await expect(tick({ baseURL: base, state: idle, pollMs: 5 })).rejects.toThrow(/HTTP 500/);
    expect(hits.filter((h) => h === "/api/me")).toHaveLength(1);
    let calls = 0;
    const assertion = { get: async () => { calls++; throw new Error("expect(received).toBe(expected)"); } };
    await expect(tick({ baseURL: base, state: idle, request: assertion, pollMs: 5 })).rejects.toThrow(/expect/);
    expect(calls).toBe(1);
    calls = 0;
    const resets = { get: async () => { calls++; throw new Error("apiRequestContext.get: read ECONNRESET"); } };
    await expect(tick({ baseURL: base, state: idle, request: resets, pollMs: 5 })).rejects.toThrow(/ECONNRESET/);
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThanOrEqual(5);
    // The tick itself is never retried, even on a reset (it would run twice).
    let fired = 0;
    const dead = createServer((req) => { fired++; req.socket.destroy(); });
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await expect(tick({ baseURL: deadUrl, state: idle, pollMs: 5 })).rejects.toThrow(/socket hang up|ECONNRESET/);
    await new Promise((r) => dead.close(r));
    expect(fired).toBe(1);
  });

  it("E2E-TICK-U-005 a D1 read that finds the database locked (SQLITE_BUSY, CI 41366906110) means still running", async () => {
    const base = await serve(ok);
    const busy = new Error("Command failed: wrangler d1 execute ... database is locked: SQLITE_BUSY");
    const quiet = { sweep: { id: 4, status: "complete", lease_by: null }, fp: "q" };
    const rows: Array<Error | State> = [busy, quiet, busy, quiet, quiet];
    let i = 0;
    const state = () => { const r = rows[Math.min(i++, rows.length - 1)]; if (r instanceof Error) throw r; return r; };
    expect(await tick({ baseURL: base, state, pollMs: 5 })).toEqual(quiet.sweep);
    expect(i).toBe(5); // a quiet read right after a locked one is not yet "two equal reads"
    const always = () => { throw busy; };
    await expect(tick({ baseURL: base, state: always, settleMs: 100, pollMs: 5 })).rejects.toThrow(/did not settle/);
    const other = () => { throw new Error("no such table: sdr_mh_sweeps"); };
    await expect(tick({ baseURL: base, state: other, pollMs: 5 })).rejects.toThrow(/no such table/);
  });

  it("E2E-TICK-U-004 a lease that is never handed back fails the tick (bounded), never hangs", async () => {
    const base = await serve(ok);
    const held = () => ({ sweep: { id: 3, status: "running", lease_by: "t3" }, fp: "same" });
    await expect(tick({ baseURL: base, state: held, settleMs: 100, pollMs: 5 })).rejects.toThrow(/did not settle/);
    let n = 0;
    const busy = () => ({ sweep: null, fp: String(n++) }); // writes never stop
    await expect(tick({ baseURL: base, state: busy, settleMs: 100, pollMs: 5 })).rejects.toThrow(/did not settle/);
    expect(hits).toEqual(["/__scheduled", "/__scheduled"]);
    expect(isConnReset(new Error("apiRequestContext.get: socket hang up"))).toBe(true);
    expect(isConnReset(Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }))).toBe(true);
    expect(isConnReset(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    for (const e of [new Error("expect(received).toBe(expected)"), new Error("connect ECONNREFUSED"), null, "x"]) {
      expect(isConnReset(e), String(e)).toBe(false);
    }
  });
});
