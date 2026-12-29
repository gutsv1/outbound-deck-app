// Spamhaus DBL ingest (2026-11-02): DBL-RT-001..006. GET/POST
// /api/ingest/mh-dbl is bearer-gated on LEADGEN_INGEST_TOKEN above the
// session gate; the MH read routes show the state. Real router, Miniflare D1.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { seedDomainWith, seedMailbox, seedSweepDone, withKeys } from "./helpers/mbxfx";

const TOKEN = "test-leadgen-token";
const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;

const call = (method: string, body?: unknown, token: string | null = TOKEN, cookie?: string) =>
  h.fetch(new Request(`${ORIGIN}/api/ingest/mh-dbl`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }));
const post = (results: unknown[]) => call("POST", { results });
const L = (domain: string, code = "127.0.1.2") => ({ domain, status: "NOERROR", answers: [code] });
const C = (domain: string) => ({ domain, status: "NXDOMAIN", answers: [] });
const R = (domain: string) => ({ domain, status: "NOERROR", answers: ["127.255.255.254"] });
type Row = Record<string, any>;
const q = async (sql: string): Promise<Row[]> => (await h.env.DB.prepare(sql).all<Row>()).results ?? [];
const dbl = async () => q("SELECT domain, state, codes, listed_since, checked_at, error FROM sdr_mh_dbl ORDER BY domain");
const evs = async () => q("SELECT kind, severity, domain, email, workspace, detail FROM sdr_mh_events WHERE kind LIKE 'dbl_%' ORDER BY id");
const api = async (path: string): Promise<Row> => {
  const r = await h.api("GET", path, { cookie: admin });
  expect(r.status, path).toBe(200);
  return (await r.json()) as Row;
};

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.LEADGEN_INGEST_TOKEN = TOKEN;
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
}, SLOW);
afterEach(async () => { await h.dispose(); }, SLOW);

describe("auth (above the session gate)", () => {
  it("DBL-RT-001: missing / wrong bearer, a session cookie alone, or an unset secret -> 403 and nothing written", async () => {
    for (const m of ["GET", "POST"]) {
      expect((await call(m, m === "POST" ? { results: [L("a.test")] } : undefined, null)).status).toBe(403);
      expect((await call(m, m === "POST" ? { results: [L("a.test")] } : undefined, "nope")).status).toBe(403);
      expect((await call(m, m === "POST" ? { results: [L("a.test")] } : undefined, null, admin)).status).toBe(403);
    }
    h.env.LEADGEN_INGEST_TOKEN = undefined;
    expect((await post([L("a.test")])).status).toBe(403);
    expect((await call("POST", "{bad json", "nope")).status).toBe(403); // auth before the body
    expect(await dbl()).toEqual([]);
    h.env.LEADGEN_INGEST_TOKEN = TOKEN;
    expect((await call("DELETE")).status).toBe(405);
    expect((await call("POST", "{bad")).status).toBe(400);
    expect((await call("POST", { results: [] })).status).toBe(400);
    expect((await call("POST", { results: Array.from({ length: 501 }, (_, i) => C(`d${i}.test`)) })).status).toBe(413);
    void member;
  }, SLOW);
});

describe("GET: the domains to check", () => {
  it("DBL-RT-002: distinct domains of live MH mailboxes, sorted; removed and non-MH rows left out", async () => {
    await seedMailbox(h.env, "a@b.test");
    await seedMailbox(h.env, "c@b.test");
    await seedMailbox(h.env, "a@a.test", { workspace: "salescanyon" });
    await seedMailbox(h.env, "x@gone.test", { removed_at: "2026-11-01T00:00:00.000Z" });
    await seedMailbox(h.env, "x@ws2.test", { workspace: "salescanyon_ws2" });
    const r = await call("GET");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, count: 2, batch_max: 500, domains: ["a.test", "b.test"] });
  }, SLOW);
});

describe("POST: apply answers", () => {
  it("DBL-RT-003: listed / clean / refused stored; one dbl_listed event per newly listed domain; a replay adds none", async () => {
    await seedDomainWith(h.env, "bad.test", [90]);
    const r = await post([L("BAD.test."), C("ok.test"), R("refused.test"), { domain: "not a domain" }]);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ received: 4, applied: 3, skipped: 1, listed: 1, clean: 1, unknown: 1, newly_listed: 1, delisted: 0 });
    const rows = await dbl();
    expect(rows.map((x) => [x.domain, x.state, x.codes, x.error])).toEqual([
      ["bad.test", "listed", '["127.0.1.2"]', null], ["ok.test", "clean", null, null], ["refused.test", "unknown", null, "refused"],
    ]);
    expect(rows[2].checked_at).toBeNull();
    expect(await evs()).toEqual([{ kind: "dbl_listed", severity: "damage", domain: "bad.test", email: null, workspace: "westpeak",
      detail: "Spamhaus DBL listed: spam (127.0.1.2)" }]);
    const since = rows[0].listed_since;
    expect(((await (await post([L("bad.test", "127.0.1.4")])).json()) as Row).newly_listed).toBe(0);
    expect((await dbl())[0]).toMatchObject({ codes: '["127.0.1.4"]', listed_since: since });
    expect(await evs()).toHaveLength(1);
  }, SLOW);

  it("DBL-RT-004: a refused lookup never delists; a clean answer does, with one dbl_delisted event", async () => {
    await post([L("bad.test")]);
    await post([R("bad.test"), { domain: "bad.test", error: "timeout" }]);
    expect((await dbl())[0]).toMatchObject({ state: "listed", error: "timeout" });
    expect(((await (await post([C("bad.test")])).json()) as Row).delisted).toBe(1);
    expect((await dbl())[0]).toMatchObject({ state: "clean", codes: null, listed_since: null, error: null });
    expect((await evs()).map((e) => [e.kind, e.severity])).toEqual([["dbl_listed", "damage"], ["dbl_delisted", "heal"]]);
  }, SLOW);
});

describe("read routes show the DBL state", () => {
  it("DBL-RT-005: fleet tile counts, card + drill badge with the code, table rows, feed label", async () => {
    withKeys(h);
    await seedSweepDone(h.env);
    await seedDomainWith(h.env, "bad.test", [20, 20]);
    await seedDomainWith(h.env, "ok.test", [90]);
    await post([L("bad.test"), C("ok.test"), L("nolive.test")]);
    const sum = await api("/api/mailboxes");
    expect(sum.fleet).toMatchObject({ dbl_listed: 1, dbl_mailboxes: 2 });
    expect(typeof sum.fleet.dbl_checked_text).toBe("string");
    const card = (sum.domains as Row[]).find((d) => d.domain === "bad.test")!;
    expect(card.badges).toContain("dbl_listed");
    expect(card.dbl).toEqual({ state: "listed", codes: ["127.0.1.2"], code_text: "spam (127.0.1.2)" });
    expect((sum.domains as Row[]).find((d) => d.domain === "ok.test")!.dbl.state).toBe("clean");
    expect((sum.feed as Row[]).some((e) => e.kind === "dbl_listed" && e.label === "Spamhaus DBL listed")).toBe(true);
    const drill = await api("/api/mailboxes/domains/bad.test");
    expect(drill.domain.badges).toContain("dbl_listed");
    expect(drill.domain.dbl).toMatchObject({ state: "listed", codes: ["127.0.1.2"], error: null });
    expect(typeof drill.domain.dbl.listed_text).toBe("string");
    const table = await api("/api/mailboxes/table?q=.test");
    const byDomain = Object.fromEntries((table.rows as Row[]).map((r) => [r.domain, r.dbl.state]));
    expect(byDomain).toEqual({ "bad.test": "listed", "ok.test": "clean" });
  }, SLOW);
});
