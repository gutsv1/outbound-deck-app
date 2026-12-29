// TASK-004-011 -- DNS due scheduling in the sweep tick (src/mhmaint.ts dnsStep):
//   ALERT-DNS-INT-001  <= MH_DNS_PER_TICK (20) due domains per tick, each
//                      domain checked at most once per 24 h; DoH lookups are
//                      NOT Instantly calls (S6) and share one per-tick budget
//   ALERT-DNS-INT-002  a DoH outage writes unknown and retries in 1 h (H1);
//                      DKIM "not found" is an answer and waits 24 h
//   budget skip        a domain the DoH budget cannot cover is due next tick
//   claim              two overlapping ticks never check the same domain
// No real DNS lookup: helpers/dohstub (GET only, nonGetDoh() empty, R1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMailboxHealthSweep } from "../mhsweep";
import type { Env } from "../types";
import { nonGetDoh, stubDoh, type DohAnswer, type DohCall } from "./helpers/dohstub";
import { createHarness, type Harness } from "./helpers/harness";
import { nonGetCalls, type IxCall } from "./helpers/instantlystub";
import { SLOW, at, mhEnv, stubFleet } from "./helpers/mhsweepfx";

let h: Harness;
let env: Env;
let ix: IxCall[];
let doh: DohCall[];

beforeEach(async () => {
  h = await createHarness();
  // No Instantly key: the sweep phase finishes at once with zero calls.
  env = mhEnv(h, []);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  expect(nonGetCalls(ix)).toEqual([]);
  expect(ix).toHaveLength(0);
  expect(nonGetDoh(doh)).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Row = Record<string, unknown>;
const q = async (sql: string, ...b: unknown[]): Promise<Row[]> =>
  (await env.DB.prepare(sql).bind(...b).all<Row>()).results ?? [];
const dom = async (d: string): Promise<Row> => (await q("SELECT * FROM sdr_mh_domains WHERE domain = ?", d))[0];
const iso = (m: number) => at(m).toISOString();

/** A domain with one mailbox of `code` (2 = Google: SPF + DMARC + 1 DKIM
 *  selector = 3 lookups; null = 3 fallback selectors = 5 lookups). */
async function seedDomain(d: string, code: number | null = 2, mailboxes = 1): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO sdr_mh_domains (domain, mailboxes, updated_at) VALUES (?1, ?2, ?3)").bind(d, mailboxes, iso(-60)),
    env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, provider_code, first_seen_at, last_seen_at, updated_at)
      VALUES (?1, 'westpeak', ?2, ?3, ?4, ?4, ?4)`).bind(`a@${d}`, d, code, iso(-60)),
  ]);
}
/** Healthy records for a Google domain. */
const healthy = (d: string): Record<string, DohAnswer> => ({
  [d]: ["v=spf1 include:_spf.google.com ~all"],
  [`_dmarc.${d}`]: ["v=DMARC1; p=quarantine"],
  [`google._domainkey.${d}`]: ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ"],
});
function dns(records: Record<string, DohAnswer>, fallback?: DohAnswer): void {
  vi.unstubAllGlobals();
  ix = stubFleet({});
  doh = stubDoh(records, fallback === undefined ? {} : { fallback });
}
const checkedNames = (since = 0) => new Set(doh.slice(since).map((c) => c.name.replace(/^(_dmarc|google\._domainkey)\./, "")));

describe("ALERT-DNS-INT-001: <= 20 due domains per tick, each at most once per 24 h (S6)", () => {
  it("ALERT-DNS-INT-001: 45 due domains -> 20, 20, 5, then none until 24 h later; zero Instantly calls", async () => {
    const ds = Array.from({ length: 45 }, (_, i) => `d${String(i).padStart(2, "0")}.test`);
    for (const d of ds) await seedDomain(d);
    dns(Object.assign({}, ...ds.map(healthy)));
    const per: number[] = [];
    for (const m of [0, 1, 2, 3, 60, 24 * 60 - 1]) {
      const n0 = doh.length;
      const r = await runMailboxHealthSweep(env, at(m));
      expect(r.calls).toBe(0);
      per.push(checkedNames(n0).size);
    }
    expect(per).toEqual([20, 20, 5, 0, 0, 0]);
    // 3 lookups per Google domain, 60 per tick at most (MH_DOH_LOOKUPS_PER_TICK).
    expect(doh).toHaveLength(45 * 3);
    expect(await dom("d00.test")).toMatchObject({
      spf: "pass", dkim: "pass", dmarc: "pass", dns_detail: null, dns_checked_at: iso(0), dns_due_at: iso(24 * 60),
    });
    const n0 = doh.length;
    await runMailboxHealthSweep(env, at(24 * 60));
    expect(checkedNames(n0)).toEqual(new Set(ds.slice(0, 20)));
  }, SLOW);

  it("ALERT-DNS-INT-001: during a DoH outage (2 lookups per domain, budget not binding) still <= 20 domains per tick", async () => {
    const ds = Array.from({ length: 25 }, (_, i) => `x${String(i).padStart(2, "0")}.test`);
    for (const d of ds) await seedDomain(d);
    dns({}, 503);
    await runMailboxHealthSweep(env, at(0));
    expect(checkedNames().size).toBe(20);
    expect(doh).toHaveLength(40);
    const due = await q("SELECT COUNT(*) AS n FROM sdr_mh_domains WHERE dns_due_at = ?", iso(60));
    expect(due[0].n).toBe(20);
  }, SLOW);

  it("a domain with no live mailbox (mailboxes = 0) is never checked", async () => {
    await seedDomain("gone.test", 2, 0);
    dns(healthy("gone.test"));
    await runMailboxHealthSweep(env, at(0));
    expect(doh).toHaveLength(0);
    expect((await dom("gone.test")).dns_due_at).toBeNull();
  }, SLOW);

  it("DoH budget: a domain whose lookups no longer fit is skipped and due on the next tick", async () => {
    const ds = Array.from({ length: 19 }, (_, i) => `g${String(i).padStart(2, "0")}.test`);
    for (const d of ds) await seedDomain(d);
    await seedDomain("zz-custom.test", null);
    dns(Object.assign({ "zz-custom.test": ["v=spf1 include:mx.custom.test -all"], "_dmarc.zz-custom.test": ["v=DMARC1; p=none"] },
      ...ds.map(healthy)));
    await runMailboxHealthSweep(env, at(0));
    expect(doh).toHaveLength(57);
    expect(await dom("zz-custom.test")).toMatchObject({ spf: "unknown", dns_checked_at: null, dns_due_at: iso(0) });
    await runMailboxHealthSweep(env, at(1));
    // SPF + DMARC + default, s1, k1 (no key anywhere: unknown, an ANSWER).
    expect(doh).toHaveLength(57 + 5);
    expect(await dom("zz-custom.test")).toMatchObject({ spf: "pass", dmarc: "pass", dkim: "unknown", dns_due_at: iso(1 + 24 * 60) });
  }, SLOW);

  it("two overlapping ticks claim disjoint domains: each is looked up once", async () => {
    const ds = Array.from({ length: 30 }, (_, i) => `c${String(i).padStart(2, "0")}.test`);
    for (const d of ds) await seedDomain(d);
    dns(Object.assign({}, ...ds.map(healthy)));
    await Promise.all([runMailboxHealthSweep(env, at(0)), runMailboxHealthSweep(env, at(0))]);
    const spf = doh.filter((c) => !c.name.startsWith("_") && !c.name.includes("._domainkey")).map((c) => c.name);
    expect(new Set(spf).size).toBe(spf.length);
    expect(spf.length).toBe(30);
  }, SLOW);
});

describe("ALERT-DNS-INT-002: a DoH outage writes unknown and retries in 1 h (H1)", () => {
  it("ALERT-DNS-INT-002: 503 -> unknown x3, due +1 h, no recheck at 59 min, recovered at 60 min; the score is untouched", async () => {
    await seedDomain("o.test");
    await env.DB.prepare("UPDATE sdr_mh_domains SET score = 82, level = 'green' WHERE domain = 'o.test'").run();
    dns({}, 503);
    await runMailboxHealthSweep(env, at(0));
    expect(await dom("o.test")).toMatchObject({
      spf: "unknown", dkim: "unknown", dmarc: "unknown", dns_due_at: iso(60), score: 82, level: "green",
    });
    expect(String((await dom("o.test")).dns_detail)).toMatch(/lookup failed/i);
    vi.unstubAllGlobals();
    dns(healthy("o.test"));
    await runMailboxHealthSweep(env, at(59));
    expect(doh).toHaveLength(0);
    await runMailboxHealthSweep(env, at(60));
    expect(await dom("o.test")).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass", dns_due_at: iso(60 + 24 * 60) });
  }, SLOW);
});
