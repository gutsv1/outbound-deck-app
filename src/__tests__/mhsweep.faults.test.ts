// TASK-004-008 -- faults & degraded states (SWEEP-ERR-001..005/007) and the
// read-only proof for mhsweep.ts (SWEEP-RO-001 source scan, SWEEP-RO-002
// recorded calls, MH-SW-U-003/006/007/011/012). Miniflare D1 +
// helpers/instantlystub; every case ends with nonGetCalls(calls) empty (R1).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLatestSweep, runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import {
  KEYED, SLOW, T0, at, callsFor, events, fleet, mailboxes, mhEnv, stubFleet, sweepCalls, sweeps,
} from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let calls: IxCall[] = [];
let warns: string[] = [];

beforeEach(async () => {
  h = await createHarness();
  env = mhEnv(h);
  calls = [];
  warns = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(" ")); });
});
afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

const world = () => fleet(Object.fromEntries(KEYED.map((ws) => [ws, 150])));
const status = (n: number) => new Response("{}", { status: n });
const faultOn = (ws: string, f: () => Response | Error) => (c: IxCall) => (c.ws === ws ? f() : undefined);
async function sweepAt(min: number): Promise<void> {
  for (let m = min; m < min + 5; m++) if ((await runMailboxHealthSweep(env, at(m))).outcome === "finished") return;
  throw new Error("sweep did not finish");
}
const states = async () =>
  Object.fromEntries(Object.entries((await readLatestSweep(env))!.cursor.workspaces).map(([w, c]) => [w, c.state]));
const okOthers = (except: string[]) =>
  Object.fromEntries(KEYED.filter((w) => !except.includes(w)).map((w) => [w, "ok"]));

describe("faults stop one workspace, never the others", () => {
  it("SWEEP-ERR-001 / MH-SW-U-006: a 429 ends that workspace for the sweep with no retry; the others complete; partial", async () => {
    calls = stubFleet(world(), { faults: faultOn("salescanyon", () => status(429)) });
    await sweepAt(0);
    expect(callsFor(calls, "salescanyon")).toHaveLength(1);
    expect(await states()).toEqual({ ...okOthers(["salescanyon"]), salescanyon: "rate_limited" });
    expect((await readLatestSweep(env))!.status).toBe("partial");
    expect((await mailboxes(env)).length).toBe((KEYED.length - 1) * 150);
    expect(await events(env)).toEqual([]);
  }, SLOW);

  it("SWEEP-ERR-002: 5xx and network errors stop that workspace (upstream_error); others continue", async () => {
    calls = stubFleet(world(), {
      faults: (c) => (c.ws === "salescanyon" ? status(503) : c.ws === "pelicaniq" && c.path.endsWith("/daily") ? new Error("socket hang up") : undefined),
    });
    await sweepAt(0);
    const s = (await readLatestSweep(env))!;
    expect(s.cursor.workspaces.salescanyon).toMatchObject({ phase: "stopped", state: "upstream_error", error: "upstream_error", http_status: 503 });
    expect(s.cursor.workspaces.pelicaniq).toMatchObject({ phase: "stopped", state: "upstream_error", error: "network" });
    expect(callsFor(calls, "salescanyon")).toHaveLength(1);
    expect(s.status).toBe("partial");
    expect(await states()).toMatchObject(okOthers(["salescanyon", "pelicaniq"]));
  }, SLOW);

  it("SWEEP-ERR-003 / MH-SW-U-007: 401/403 marks scope_missing with ONE event per workspace per UTC day; others continue", async () => {
    calls = stubFleet(world(), { faults: faultOn("salescanyon", () => status(403)) });
    await sweepAt(0);
    await sweepAt(15);
    expect(await states()).toEqual({ ...okOthers(["salescanyon"]), salescanyon: "scope_missing" });
    let ev = await events(env);
    expect(ev.map((e) => [e.kind, e.workspace, e.lane, e.severity])).toEqual([["scope_missing", "salescanyon", "saleout", "info"]]);
    expect(String(ev[0].detail)).toMatch(/HTTP 403.*accounts:read/);
    expect(String(ev[0].detail)).not.toContain("ixk-");
    await sweepAt(0 + 12 * 60 + 10); // 2026-11-02T00:10Z: a new UTC day, a new event
    ev = await events(env);
    expect(ev.filter((e) => e.kind === "scope_missing")).toHaveLength(2);
    expect(callsFor(calls, "salescanyon")).toHaveLength(3);
  }, SLOW);

  it("SWEEP-ERR-004 / MH-SW-U-011: a workspace with no key is unconfigured -- zero calls, no error, and the sweep is complete (S2/S3); inlume / bryt / salescanyon_ws2 are not workspaces", async () => {
    env = mhEnv(h, KEYED.filter((w) => w !== "pelicaniq"));
    calls = stubFleet(world());
    await sweepAt(0);
    const s = (await readLatestSweep(env))!;
    expect(s.status).toBe("complete");
    expect(s.cursor.workspaces.pelicaniq).toMatchObject({ phase: "stopped", state: "unconfigured", lane: "plqi", calls: 0, error: null });
    expect(Object.keys(s.cursor.workspaces).sort()).toEqual(["pelicaniq", "salescanyon", "westpeak"]);
    expect(sweepCalls(calls).every((c) => c.ws !== null && c.ws !== "pelicaniq")).toBe(true);
    expect(await events(env)).toEqual([]);
    expect(warns.join("\n")).not.toMatch(/sweep_ws_stopped.*pelicaniq/);
  }, SLOW);

  it("SWEEP-ERR-004b (2026-11-02): salescanyon_ws2 is never swept, even keyed and with accounts", async () => {
    env = mhEnv(h, [...KEYED, "salescanyon_ws2"]);
    calls = stubFleet({ ...world(), ...fleet({ salescanyon_ws2: 150 }) });
    await sweepAt(0);
    await sweepAt(15);
    const all = await sweeps(env);
    expect(all.every((x) => !("salescanyon_ws2" in x.cursor.workspaces))).toBe(true);
    expect(callsFor(calls, "salescanyon_ws2")).toHaveLength(0);
    expect(await mailboxes(env, "salescanyon_ws2")).toHaveLength(0);
    expect((await events(env)).filter((e) => e.workspace === "salescanyon_ws2")).toEqual([]);
  }, SLOW);

  it("SWEEP-ERR-005 / MH-SW-U-012: recovery -- the next sweep with the fault gone clears the degraded state", async () => {
    calls = stubFleet(world(), { faults: faultOn("salescanyon", () => status(401)) });
    await sweepAt(0);
    expect((await states()).salescanyon).toBe("scope_missing");
    expect(nonGetCalls(calls)).toEqual([]);
    vi.unstubAllGlobals();
    calls = stubFleet(world());
    await sweepAt(15);
    const s = (await readLatestSweep(env))!;
    expect(s.status).toBe("complete");
    expect(await states()).toEqual(okOthers([]));
    expect((await sweeps(env)).map((x) => x.status)).toEqual(["partial", "complete"]);
    expect(await mailboxes(env, "salescanyon")).toHaveLength(150);
  }, SLOW);

  it("SWEEP-ERR-007: migration not applied -- the sweep logs once, returns, never throws, calls nobody", async () => {
    calls = stubFleet(world());
    await env.DB.prepare("DROP TABLE sdr_mh_sweeps").run();
    for (const m of [0, 1]) await expect(runMailboxHealthSweep(env, at(m))).resolves.toMatchObject({ outcome: "unmigrated" });
    expect(sweepCalls(calls)).toEqual([]);
    expect(warns.filter((w) => w.includes("sweep_unmigrated"))).toHaveLength(1);
  }, SLOW);
});

describe("read-only proof", () => {
  it("SWEEP-RO-001 / MH-IN-U-003 (mhsweep part): no method:, no fetch(, no sendReply in mhsweep.ts", () => {
    const src = readFileSync(new URL("../mhsweep.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bmethod\s*:/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/sendReply/);
    const imp = /import \{([^}]*)\} from "\.\/instantly"/.exec(src)?.[1] ?? "";
    expect(imp.split(",").map((s) => s.trim()).filter(Boolean).sort()).toEqual(
      // ACCOUNTS_PAGE_LIMIT: a number (S1 cadence estimate), no request path.
      ["ACCOUNTS_PAGE_LIMIT", "analyticsBatches", "dailyAccountAnalytics", "instantlyReadKey", "listAccounts", "type InstantlyAccount", "type InstantlyRead"].sort(),
    );
  });

  it("SWEEP-RO-001 / MH-IN-U-003 (mailboxguard part): no write to Instantly by name in mailboxguard.ts", () => {
    const src = readFileSync(new URL("../mailboxguard.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bmethod\s*:/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/sendReply|pauseAccount|resumeAccount|postSlackCard|postSessionMessage/);
    expect(src).not.toMatch(/"(POST|PUT|PATCH|DELETE)"/);
    const imp = /import \{([^}]*)\} from "\.\/instantly"/.exec(src)?.[1] ?? "";
    expect(imp.split(",").map((s) => s.trim()).filter(Boolean).sort()).toEqual(["getEmail", "instantlyReadKey"]);
  });

  it("SWEEP-RO-002 / MH-SW-U-003: a full sweep with 2 unresolved spam reports and one 429 records GETs only, on the three read paths", async () => {
    // QA: the tick's spam resolve (GET /emails/{id}) and a fault path ride the same write trap.
    const created = at(-5).toISOString();
    for (const [ws, id] of [["westpeak", "em-spam-1"], ["pelicaniq", "em-spam-2"]]) {
      await env.DB.prepare(`INSERT INTO sdr_mh_spam_reports (workspace, lead_email, email_id, phrase, received_at, created_at)
        VALUES (?1, ?2, ?3, 'went to spam', ?4, ?4)`).bind(ws, `lead-${id}@example.com`, id, created).run();
    }
    const row = (id: string, eaccount: string) => ({ [id]: { id, ue_type: 2, eaccount } });
    let fired = 0;
    calls = stubFleet(world(), {
      emails: { westpeak: row("em-spam-1", "igor@westpeak.example"), pelicaniq: row("em-spam-2", "rita@pelicaniq.example") },
      faults: (c) => (c.ws === "salescanyon" && c.path.endsWith("/daily") && fired++ === 0 ? status(429) : undefined),
    });
    await sweepAt(0);
    expect(fired).toBeGreaterThanOrEqual(1);
    expect((await readLatestSweep(env))!.status).toBe("partial");
    expect(sweepCalls(calls).length).toBeGreaterThan(0);
    expect(nonGetCalls(calls)).toEqual([]);
    expect(new Set(sweepCalls(calls).map((c) => `${c.method} ${c.path.replace(/\/emails\/em-spam-\d$/, "/emails/{id}")}`))).toEqual(
      new Set(["GET /api/v2/accounts", "GET /api/v2/accounts/analytics/daily", "GET /api/v2/emails/{id}"]),
    );
    const reps = (await env.DB.prepare("SELECT email_id, eaccount, attribution FROM sdr_mh_spam_reports ORDER BY id").all()).results;
    expect(reps).toEqual([
      { email_id: "em-spam-1", eaccount: "igor@westpeak.example", attribution: "mailbox" },
      { email_id: "em-spam-2", eaccount: "rita@pelicaniq.example", attribution: "mailbox" },
    ]);
  }, SLOW);
});
