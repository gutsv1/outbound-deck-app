// UI-RT-001..015 (test-plan-ui.md) for TASK-004-014: GET /api/mailboxes,
// /api/mailboxes/domains, /api/mailboxes/table, /api/mailboxes/events through
// the real router with createAuthHarness(). Rows are seeded straight into
// the sdr_mh_* tables (helpers/mbxfx.ts). Every case runs with an
// Instantly stub (GET-only, R1) AND an outbound trap: the routes are D1
// only, so both must stay empty (UI-RT-002).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { nonGetCalls, stubInstantly, type IxCall } from "./helpers/instantlystub";
import { KEYS } from "./helpers/mhsweepfx";
import {
  ago, seedDomain, seedDomainWith, seedEvent, seedMailbox, seedSweepDone, trapOutbound, withKeys,
} from "./helpers/mbxfx";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;
let calls: IxCall[];
let outbound: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  withKeys(h);
  calls = stubInstantly({ workspaces: Object.fromEntries(Object.entries(KEYS).map(([ws, k]) => [k, ws])) });
  outbound = trapOutbound();
}, SLOW);

afterEach(async () => {
  expect(nonGetCalls(calls)).toEqual([]);
  expect(calls).toEqual([]);
  expect(outbound).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
}, SLOW);

type Body = Record<string, any>;
const get = (path: string, cookie: string | null = admin) => h.api("GET", path, { cookie });
const body = async (path: string): Promise<Body> => {
  const res = await get(path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as Body;
};
const names = (b: Body) => (b.domains as Body[]).map((d) => d.domain);
const ROUTES = ["/api/mailboxes", "/api/mailboxes/domains", "/api/mailboxes/table", "/api/mailboxes/events"];

describe("access and outbound", () => {
  it("UI-RT-001: every screen route answers 401 / 403 / 200 by role, all no-store", async () => {
    await seedSweepDone(h.env);
    await seedDomainWith(h.env, "a.test", [30, 50]);
    // QA hardening: all six routes (drill-down + actions too), no-store on 401 as well.
    for (const path of [...ROUTES, "/api/mailboxes/domains/a.test", "/api/mailboxes/actions"]) {
      const anon = await get(path, null);
      expect(anon.status, path).toBe(401);
      expect(anon.headers.get("cache-control"), path).toBe("no-store");
      const m = await get(path, member);
      expect(m.status, path).toBe(403);
      expect(await m.json()).toEqual({ ok: false, error: "admin_required" });
      expect(m.headers.get("cache-control")).toBe("no-store");
      const a = await get(path);
      expect(a.status, path).toBe(200);
      expect(a.headers.get("cache-control")).toBe("no-store");
      expect(((await a.json()) as Body).ok).toBe(true);
    }
  }, SLOW);

  it("UI-RT-002: the four screen routes make zero outbound fetches (D1 only)", async () => {
    await seedSweepDone(h.env);
    await seedDomainWith(h.env, "a.test", [30, 50]);
    await seedEvent(h.env, { domain: "a.test", kind: "spam_report" });
    for (const path of [...ROUTES, "/api/mailboxes/table?sort=bounce_rate&dir=desc", "/api/mailboxes?sort=best"]) {
      expect((await get(path)).status, path).toBe(200);
    }
    // afterEach asserts calls / outbound are empty.
  }, SLOW);
});

describe("summary cards", () => {
  beforeEach(async () => {
    await seedSweepDone(h.env);
    await seedDomainWith(h.env, "green.test", [90]);
    await seedDomainWith(h.env, "red-b.test", [20]);
    await seedDomainWith(h.env, "red-a.test", [20]);
    await seedDomainWith(h.env, "yellow.test", [55], { workspace: "pelicaniq" });
    await seedDomainWith(h.env, "aaa-unrated.test", [null]);
    await seedDomainWith(h.env, "low.test", [5], { workspace: "salescanyon" });
  }, SLOW);

  it("UI-RT-003: worst first by default, ties by name, Unrated after every rated domain (U3)", async () => {
    const b = await body("/api/mailboxes");
    expect(names(b)).toEqual(["low.test", "red-a.test", "red-b.test", "yellow.test", "green.test", "aaa-unrated.test"]);
    expect(b.total_domains).toBe(6);
  }, SLOW);

  it("UI-RT-004: sort=best, sort=name; an unknown sort is worst, never 400", async () => {
    expect(names(await body("/api/mailboxes?sort=best"))).toEqual(
      ["green.test", "yellow.test", "red-a.test", "red-b.test", "low.test", "aaa-unrated.test"]);
    expect(names(await body("/api/mailboxes?sort=name"))).toEqual(
      ["aaa-unrated.test", "green.test", "low.test", "red-a.test", "red-b.test", "yellow.test"]);
    expect(names(await body("/api/mailboxes?sort=evil%3BDROP"))).toEqual(names(await body("/api/mailboxes")));
  }, SLOW);

  it("UI-RT-005: level, workspace, lane, q filter exactly and combine; total_domains counts the filtered set", async () => {
    expect(names(await body("/api/mailboxes?level=red"))).toEqual(["low.test", "red-a.test", "red-b.test"]);
    expect(names(await body("/api/mailboxes?workspace=pelicaniq"))).toEqual(["yellow.test"]);
    // inlume / bryt are not workspaces: the filter is ignored like any unknown value
    expect(names(await body("/api/mailboxes?workspace=inlume"))).toHaveLength(6);
    expect(names(await body("/api/mailboxes?lane=saleout"))).toEqual(["low.test"]);
    const q = await body("/api/mailboxes?q=RED-");
    expect(names(q)).toEqual(["red-a.test", "red-b.test"]);
    expect(q.total_domains).toBe(2);
    const both = await body("/api/mailboxes?level=red&workspace=westpeak&q=b");
    expect(names(both)).toEqual(["red-b.test"]);
    expect(both.total_domains).toBe(1);
    expect(names(await body("/api/mailboxes?level=purple&workspace=nope&lane=%27%20OR%201%3D1"))).toHaveLength(6);
  }, SLOW);
});

/** n domains d000..d(n-1) with scores spread over 1..99 (bulk, one statement each). */
async function seedMany(n: number): Promise<void> {
  const ids = Array.from({ length: n }, (_, i) => i);
  const rows = JSON.stringify(ids.map((i) => ({ d: `d${String(i).padStart(3, "0")}.test`, s: (i * 37) % 99 + 1 })));
  await h.env.DB.prepare(`INSERT INTO sdr_mh_domains (domain, workspace, lane, score, level, updated_at)
    SELECT json_extract(value, '$.d'), 'westpeak', 'westi', json_extract(value, '$.s'),
      CASE WHEN json_extract(value, '$.s') >= 70 THEN 'green' WHEN json_extract(value, '$.s') < 40 THEN 'red' ELSE 'yellow' END, ?1
    FROM json_each(?2)`).bind(ago(5), rows).run();
  await h.env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, score, level, first_seen_at, last_seen_at, updated_at)
    SELECT 'm@' || json_extract(value, '$.d'), 'westpeak', json_extract(value, '$.d'), 'westi', json_extract(value, '$.s'), 'green', ?1, ?1, ?1
    FROM json_each(?2)`).bind(ago(5), rows).run();
}

describe("paging", () => {
  it("UI-RT-006: limit default 60, clamped at 200, junk ignored, never 400", async () => {
    await seedSweepDone(h.env);
    await seedMany(230);
    expect((await body("/api/mailboxes")).domains).toHaveLength(60);
    expect((await body("/api/mailboxes?limit=500")).domains).toHaveLength(200);
    expect((await body("/api/mailboxes?limit=5&offset=228")).domains).toHaveLength(2);
    for (const q of ["limit=abc", "limit=-1", "offset=-5", "offset=abc", "limit=0", "limit=1e3"]) {
      const b = await body(`/api/mailboxes?${q}`);
      expect(b.domains, q).toHaveLength(60);
      expect(names(b)[0], q).toBe(names(await body("/api/mailboxes"))[0]);
    }
    expect((await body("/api/mailboxes")).total_domains).toBe(230);
  }, SLOW);

  it("UI-RT-007: /api/mailboxes/domains returns the next page, same cards, no fleet or feed", async () => {
    await seedSweepDone(h.env);
    await seedMany(70);
    const first = await body("/api/mailboxes");
    const more = await body("/api/mailboxes/domains?offset=60");
    expect(Object.keys(more).sort()).toEqual(["domains", "ok", "total_domains"]);
    expect(more.total_domains).toBe(70);
    expect(more.domains).toHaveLength(10);
    expect(Object.keys(more.domains[0]).sort()).toEqual(Object.keys(first.domains[0]).sort());
    const again = await body("/api/mailboxes/domains?offset=0&limit=60");
    expect(again.domains).toEqual(first.domains);
    expect((await body("/api/mailboxes/domains?limit=900")).domains).toHaveLength(70);
  }, SLOW);
});

describe("lanes inside westpeak (inlume / bryt folded, 2026-11-02)", () => {
  it("UI-RT-005b: westpeak domains split into inlu / bry / westi by domain; lane filters and fleet.lanes show them", async () => {
    await seedSweepDone(h.env);
    await seedDomainWith(h.env, "inlumemedia.example", [80, 70]);
    await seedDomainWith(h.env, "getbryt.example", [60]);
    await seedDomainWith(h.env, "trywestpeak.example", [90]);
    await seedDomainWith(h.env, "plq.test", [50], { workspace: "pelicaniq" });
    const all = await body("/api/mailboxes");
    expect(all.fleet.lanes).toEqual(["bry", "inlu", "plqi", "westi"]);
    expect(names(await body("/api/mailboxes?lane=inlu"))).toEqual(["inlumemedia.example"]);
    expect(names(await body("/api/mailboxes?lane=bry"))).toEqual(["getbryt.example"]);
    expect(names(await body("/api/mailboxes?lane=westi"))).toEqual(["trywestpeak.example"]);
    expect(names(await body("/api/mailboxes?workspace=westpeak"))).toHaveLength(3);
    const t = await body("/api/mailboxes/table?lane=inlu");
    expect((t.rows as Body[]).map((r) => `${r.email} ${r.workspace} ${r.lane}`).sort()).toEqual([
      "m0@inlumemedia.example westpeak inlu", "m1@inlumemedia.example westpeak inlu",
    ]);
  }, SLOW);
});

describe("sweep state", () => {
  it("UI-RT-008: never swept -> status never, no cards; running -> progress per workspace", async () => {
    await seedDomainWith(h.env, "a.test", [30]);
    const never = await body("/api/mailboxes");
    expect(never.fleet.last_sweep.status).toBe("never");
    expect(never.fleet.last_sweep.ever_completed).toBe(false);
    expect(never.domains).toEqual([]);
    expect((await body("/api/mailboxes/domains")).domains).toEqual([]);
    // salescanyon_ws2 is a leftover cursor entry (not an MH workspace since
    // 2026-11-02): never counted, never listed.
    const ws = Object.fromEntries(["westpeak", "salescanyon", "pelicaniq", "salescanyon_ws2"].map((w, i) => [w, {
      phase: i < 2 ? "done" : "accounts", state: "ok", accounts: i * 10,
    }]));
    await h.env.DB.prepare("INSERT INTO sdr_mh_sweeps (started_at, status, cursor_json) VALUES (?, 'running', ?)")
      .bind(ago(2), JSON.stringify({ window_end: "2026-11-01", workspaces: ws })).run();
    const run = await body("/api/mailboxes");
    expect(run.fleet.last_sweep.status).toBe("running");
    expect(run.fleet.last_sweep.progress.done).toBe(2);
    expect(run.fleet.last_sweep.progress.total).toBe(3);
    expect(JSON.stringify(run.fleet.last_sweep)).not.toContain("salescanyon_ws2");
    expect(run.fleet.last_sweep.progress.workspaces[1]).toEqual({ workspace: "salescanyon", phase: "done", read: 10, bar_pct: 100 });
    expect(run.domains).toEqual([]);
    // QA fix batch 3: each bar is that workspace's own progress, computed here
    // (accounts = 25, analytics = 50 + half the share of addresses read, capped
    // at 99 until done; done / stopped = 100). Same 8 D1 statements.
    const cur = { ...ws,
      salescanyon: { phase: "analytics", state: "ok", accounts: 400, analytics_read: 400 },
      pelicaniq: { phase: "analytics", state: "ok", accounts: 400, analytics_read: 100 } };
    await h.env.DB.prepare("UPDATE sdr_mh_sweeps SET cursor_json = ? WHERE status = 'running'")
      .bind(JSON.stringify({ window_end: "2026-11-01", workspaces: cur })).run();
    const bars = (await body("/api/mailboxes")).fleet.last_sweep.progress.workspaces
      .map((w: { workspace: string; phase: string; bar_pct: number }) => [w.workspace, w.phase, w.bar_pct]);
    expect(bars).toEqual([
      ["westpeak", "done", 100], ["salescanyon", "analytics", 99], ["pelicaniq", "analytics", 63],
    ]);
  }, SLOW);
});

describe("degraded", () => {
  it("UI-RT-009: banners per non-ok workspace (error/unconfigured), stale cards by last_ok_at; inlume / bryt / salescanyon_ws2 never listed", async () => {
    // salescanyon has no key here (unconfigured); inlume / bryt / ws2 are not
    // MH workspaces: leftover cursor entries, calls and rows naming them are
    // ignored (2026-11-02), even though ws2 has a key on this env.
    delete (h.env as unknown as Record<string, string>).INSTANTLY_KEY_SALESCANYON;
    await seedSweepDone(h.env, 70);
    await seedSweepDone(h.env, 5, { pelicaniq: { phase: "stopped", state: "scope_missing", http_status: 403 } }, "partial");
    await h.env.DB.prepare(`UPDATE sdr_mh_sweeps SET cursor_json = json_set(cursor_json,
      '$.workspaces.bryt', json('{"phase":"stopped","state":"unconfigured","lane":"bry"}'),
      '$.workspaces.salescanyon_ws2', json('{"phase":"stopped","state":"unconfigured","lane":"saleout"}'),
      '$.workspaces.inlume', json('{"phase":"stopped","state":"scope_missing","http_status":403}'))`).run();
    await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('bryt', ?1, 9), ('inlume', ?1, 9), ('salescanyon_ws2', ?1, 9)")
      .bind(new Date().toISOString().slice(0, 10)).run();
    await seedDomainWith(h.env, "fresh.test", [80]);
    await seedDomainWith(h.env, "ws2.test", [60], { workspace: "salescanyon_ws2" });
    await seedDomainWith(h.env, "plq.test", [60], { workspace: "pelicaniq" });
    const b = await body("/api/mailboxes");
    const ws = Object.fromEntries((b.fleet.last_sweep.workspaces as Body[]).map((w) => [w.workspace, w]));
    expect(Object.keys(ws).sort()).toEqual(["pelicaniq", "salescanyon", "westpeak"]);
    expect(ws.pelicaniq.state).toBe("scope_missing");
    expect(ws.pelicaniq.banner.level).toBe("error");
    expect(ws.pelicaniq.banner.text).toBe("pelicaniq: key lacks accounts:read");
    expect(ws.pelicaniq.banner.fix).toContain("1 mailbox shown as stale");
    expect(ws.salescanyon.state).toBe("unconfigured");
    expect(ws.salescanyon.banner.text).toContain("saleout lane (salescanyon workspace)");
    expect(ws.westpeak.banner).toBeNull();
    expect(JSON.stringify(b.fleet.last_sweep)).not.toMatch(/inlume|bryt|salescanyon_ws2/);
    // S2: salescanyon has no key, so it is not counted among the keyed workspaces.
    expect(b.fleet.last_sweep.workspaces_keyed).toBe(2);
    expect(b.fleet.last_sweep.workspaces_ok).toBe(1);
    expect(b.fleet.last_sweep.calls_today).toBe(0);
    expect(b.fleet.last_sweep.status).toBe("partial");
    const stale = Object.fromEntries((b.domains as Body[]).map((d) => [d.domain, d.stale]));
    // pelicaniq: last clean sweep 70 min ago although seen 5 min ago; ws2.test never shows.
    expect(stale).toEqual({ "fresh.test": false, "plq.test": true });
    expect(b.fleet.mailboxes).toBe(2);
  }, SLOW);

  it("UI-RT-009c: a budget-exhausted workspace gets a warn banner", async () => {
    await seedSweepDone(h.env, 70);
    await seedSweepDone(h.env, 5, { pelicaniq: { phase: "stopped", state: "budget_exhausted" } }, "partial");
    const ws = Object.fromEntries(((await body("/api/mailboxes")).fleet.last_sweep.workspaces as Body[]).map((w) => [w.workspace, w]));
    expect(ws.pelicaniq.banner.level).toBe("warn");
    expect(ws.pelicaniq.banner.text).toContain("daily Instantly call budget reached (3,000)");
    expect(ws.westpeak.banner).toBeNull();
  }, SLOW);
});

describe("errors", () => {
  it("UI-RT-013: a D1 failure is 503 mailboxes_unavailable, never 500, no-store", async () => {
    await seedSweepDone(h.env);
    await h.env.DB.prepare("DROP TABLE sdr_mh_events").run();
    await h.env.DB.prepare("DROP TABLE sdr_mh_mailboxes").run();
    for (const path of ROUTES) {
      const res = await get(path);
      expect(res.status, path).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: false, error: "mailboxes_unavailable" });
    }
    const real = h.env.DB;
    // Session reads still work; every mailbox-health statement fails.
    const down = (q: string) => { if (q.includes("sdr_mh_")) throw new Error("D1_ERROR: down"); return real.prepare(q); };
    (h.env as { DB: unknown }).DB = { prepare: down, batch: real.batch.bind(real) };
    try {
      for (const path of [...ROUTES, "/api/mailboxes/actions", "/api/mailboxes/domains/a.test"]) {
        expect((await get(path)).status, path).toBe(503);
      }
    } finally {
      (h.env as { DB: unknown }).DB = real;
    }
  }, SLOW);
});

describe("payload", () => {
  it("UI-RT-014: removed mailboxes count nowhere: fleet, card counts, table rows and total", async () => {
    await seedSweepDone(h.env);
    const [a, b] = await seedDomainWith(h.env, "mix.test", [30, 80, 90]);
    await seedDomainWith(h.env, "gone.test", [10]);
    await h.env.DB.prepare("UPDATE sdr_mh_mailboxes SET removed_at = ? WHERE email IN (?, ?)").bind(ago(1), a, "m0@gone.test").run();
    const s = await body("/api/mailboxes");
    expect(s.fleet.mailboxes).toBe(2);
    expect(s.fleet.red).toBe(0);
    expect(s.fleet.domains).toBe(1);
    expect(names(s)).toEqual(["mix.test"]);
    expect(s.domains[0].mailboxes).toBe(2);
    expect(s.domains[0].rated).toBe(2);
    expect(s.total_domains).toBe(1);
    const t = await body("/api/mailboxes/table");
    expect(t.total).toBe(2);
    expect((t.rows as Body[]).map((r) => r.email)).toEqual([b, "m2@mix.test"]);
  }, SLOW);

  it("UI-RT-015: every field the screen needs, judged server-side; level counts add up", async () => {
    await seedSweepDone(h.env, 6);
    await seedDomainWith(h.env, "red.test", [20, 30], { dmarc: "fail" });
    await seedDomainWith(h.env, "un.test", [null]);
    await seedMailbox(h.env, "x@red.test", { score: 25, bench: "would_bench" });
    await seedMailbox(h.env, "y@red.test", { score: 50, bench: "paused" });
    await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES ('westpeak', ?, 1180)")
      .bind(new Date().toISOString().slice(0, 10)).run();
    const b = await body("/api/mailboxes");
    const f = b.fleet;
    expect(f.green + f.yellow + f.red + f.unrated).toBe(f.mailboxes);
    expect(f).toMatchObject({ mailboxes: 5, red: 3, yellow: 1, unrated: 1, green: 0, hp: 31, stale: 0, domains: 2 });
    expect(f.last_sweep).toMatchObject({ status: "complete", ago_text: "6 min ago", calls_today: 1180 });
    expect(f.last_sweep.time_text).toMatch(/^\d{2}:\d{2} UTC$/);
    const wp = (f.last_sweep.workspaces as Body[]).find((w) => w.workspace === "westpeak")!;
    expect(Object.keys(wp).sort()).toEqual(
      ["banner", "cadence_min", "cadence_text", "calls_today", "lane", "last_ok_at", "stale", "stale_after_min", "stale_mailboxes", "state", "workspace"]); // + S1 cadence fields
    expect(wp).toMatchObject({ lane: "westi", state: "ok", calls_today: 1180, banner: null, stale: false });
    expect(b.modes).toEqual({ guards: "shadow", bench: "shadow" });
    expect(b.actions_open).toBe(0);
    const [red, un] = b.domains as Body[];
    expect(red).toMatchObject({
      domain: "red.test", workspace: "westpeak", lane: "westi", score: 25, level: "red", mailboxes: 4, rated: 4,
      badges: ["critical", "shadow_bench", "benched", "dmarc_missing"], bench_counts: { would_bench: 1, paused: 1 },
      dns: { spf: "pass", dkim: "pass", dmarc: "fail" }, stale: false, trend_7d: [],
    });
    expect(un).toMatchObject({ domain: "un.test", score: null, level: "unrated", rated: 0, badges: ["unrated"] });
  }, SLOW);
});

// Code review S9 (II4): every stale count agrees with the rows it describes.
describe("stale counts agree with the rendered rows (code review S9)", () => {
  it("MH-REV-S9-001 rows of a stale workspace (fresh last_seen_at) are counted stale; an unknown workspace's rows are neither shown nor counted", async () => {
    // pelicaniq read cleanly 2 h ago; the latest sweep re-read its accounts
    // (last_seen_at fresh) and then hit a 429: the workspace is stale.
    await seedSweepDone(h.env, 120);
    await seedSweepDone(h.env, 5, { pelicaniq: { phase: "stopped", state: "rate_limited" } });
    await seedDomainWith(h.env, "w.test", [80, 80]);
    await seedMailbox(h.env, "p1@p.test", { workspace: "pelicaniq", last_seen_at: ago(6) });
    await seedMailbox(h.env, "p2@p.test", { workspace: "pelicaniq", last_seen_at: ago(6) });
    await seedMailbox(h.env, "old@legacy.test", { workspace: "legacy", last_seen_at: ago(6) });
    const t = await body("/api/mailboxes/table?limit=50");
    const staleRows = (t.rows as Body[]).filter((r) => r.stale);
    const byWs = (ws: string) => staleRows.filter((r) => r.workspace === ws).length;
    expect(staleRows.map((r) => r.email).sort()).toEqual(["p1@p.test", "p2@p.test"]);
    expect((t.rows as Body[]).map((r) => r.email)).not.toContain("old@legacy.test");
    const s = await body("/api/mailboxes");
    expect(s.fleet.stale).toBe(staleRows.length);
    expect(s.fleet.mailboxes).toBe(t.total);
    const ws = s.fleet.last_sweep.workspaces as Body[];
    for (const w of ws) expect(w.stale_mailboxes, w.workspace).toBe(byWs(w.workspace));
    expect(ws.find((w) => w.workspace === "pelicaniq")).toMatchObject({ stale: true, stale_mailboxes: 2 });
  }, SLOW);
});
