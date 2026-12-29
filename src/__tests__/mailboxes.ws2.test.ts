// MH-WS2-001 (2026-11-02, Pedro: "forget about salescanyon ws2"):
// salescanyon_ws2 is not an MH workspace. Leftover sdr_mh_* rows naming it
// (mailboxes, domains, events, calls, a sweep cursor entry) never show on
// any Mailboxes route, even with a ws2 key set. Send paths keep ws2.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { nonGetCalls, stubInstantly, type IxCall } from "./helpers/instantlystub";
import { KEYS } from "./helpers/mhsweepfx";
import { ago, seedDomainWith, seedEvent, seedMailbox, seedSweepDone, trapOutbound, withKeys } from "./helpers/mbxfx";

const SLOW = 30_000;
const WS2 = "salescanyon_ws2";
type Body = Record<string, any>;
let h: AuthHarness;
let admin: string;
let calls: IxCall[];
let outbound: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  withKeys(h); // includes INSTANTLY_KEY_SALESCANYON_WS2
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

const body = async (path: string): Promise<Body> => {
  const res = await h.api("GET", path, { cookie: admin });
  expect(res.status, path).toBe(200);
  return (await res.json()) as Body;
};

async function plant(): Promise<void> {
  await seedSweepDone(h.env, 5);
  await h.env.DB.prepare(`UPDATE sdr_mh_sweeps SET cursor_json = json_set(cursor_json, '$.workspaces.salescanyon_ws2',
    json('{"phase":"stopped","state":"unconfigured","lane":"saleout"}'))`).run();
  await h.env.DB.prepare("INSERT INTO sdr_mh_calls (workspace, day, calls) VALUES (?1, ?2, 77)")
    .bind(WS2, new Date().toISOString().slice(0, 10)).run();
  await seedDomainWith(h.env, "keep.test", [80, 70]);
  await seedDomainWith(h.env, "ws2only.test", [20, 30, 40], { workspace: WS2, lane: "ws2lane" });
  await seedEvent(h.env, { kind: "level_red", workspace: "westpeak", domain: "keep.test", detail: "keep" });
  await seedEvent(h.env, { kind: "dns_fail", workspace: WS2, domain: "ws2only.test", detail: "ws2 dns" });
  await seedEvent(h.env, { kind: "would_bench", severity: "info", workspace: WS2, lane: "saleout",
    domain: "ws2only.test", email: "m0@ws2only.test", detail: "ws2 bench", shadow: 1, at: ago(2) });
}

describe("salescanyon_ws2 is not watched (MH-WS2-001)", () => {
  it("planted ws2 rows never show on the summary, cards, table, drill-down, feed or actions", async () => {
    await plant();
    await seedMailbox(h.env, "stray@keep.test", { workspace: WS2, score: 5 });
    const s = await body("/api/mailboxes");
    const text = JSON.stringify(s);
    expect(text).not.toMatch(/salescanyon_ws2|ws2only|ws2lane|stray@/);
    expect((s.fleet.last_sweep.workspaces as Body[]).map((w) => w.workspace).sort()).toEqual(["pelicaniq", "salescanyon", "westpeak"]);
    expect(s.fleet.last_sweep.workspaces.every((w: Body) => w.banner === null)).toBe(true);
    expect(s.fleet.last_sweep.calls_today).toBe(0);
    expect(s.fleet).toMatchObject({ mailboxes: 2, domains: 1, red: 0, stale: 0, lanes: ["westi"] });
    expect((s.domains as Body[]).map((d) => d.domain)).toEqual(["keep.test"]);
    for (const path of ["/api/mailboxes/domains", "/api/mailboxes/domains?workspace=salescanyon_ws2",
      "/api/mailboxes/table", "/api/mailboxes/table?workspace=salescanyon_ws2&limit=50",
      "/api/mailboxes/events", "/api/mailboxes/actions", "/api/mailboxes/actions?type=bench"]) {
      expect(JSON.stringify(await body(path)), path).not.toMatch(/salescanyon_ws2|ws2only|stray@|ws2 (dns|bench)/);
    }
    const t = await body("/api/mailboxes/table?limit=50");
    expect(t.total).toBe(2);
    const cards = await body("/api/mailboxes/domains");
    expect(cards.domains[0]).toMatchObject({ domain: "keep.test", mailboxes: 2 });
    const keep = await body("/api/mailboxes/domains/keep.test");
    expect((keep.mailboxes as Body[]).map((m) => m.email).sort()).toEqual(["m0@keep.test", "m1@keep.test"]);
    expect((await h.api("GET", "/api/mailboxes/domains/ws2only.test", { cookie: admin })).status).toBe(404);
    expect((await body("/api/mailboxes/actions")).counts.bench).toBe(0);
  }, SLOW);
});
