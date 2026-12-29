// UI-RT-016 (test-plan-ui.md) and MH-IN-U-003 / UI-RT-002 (source half) for
// TASK-004-014: at full fleet size (6,213 mailboxes / 2,094 domains, 7 days
// of history, 2,000 feed events, 1,000 guard rows) every read route stays
// within 10 D1 statements and answers in < 1,500 ms under Miniflare; and
// the route modules contain no outbound call and no write.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleMailboxActions, handleMailboxDomain, handleMailboxDomains, handleMailboxes, handleMailboxEvents, handleMailboxTable,
} from "../mailboxes";
import type { Env, SdrUser } from "../types";
import { countingD1 } from "./helpers/d1count";
import { createHarness, type Harness } from "./helpers/harness";
import { ago, dayAgo, seedSweepDone, trapOutbound, withKeys } from "./helpers/mbxfx";

const SLOW = 120_000;
const ADMIN = { id: 1, email: "pedro@westpeak.example", name: null, role: "admin", client_id: null } as SdrUser;
const WS = ["westpeak", "salescanyon", "pelicaniq"];
let h: Harness;
let outbound: string[];

beforeEach(async () => {
  h = await createHarness();
  withKeys(h);
  outbound = trapOutbound();
});
afterEach(async () => {
  expect(outbound).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
});

async function bulk(sql: string, rows: unknown[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    await h.env.DB.prepare(sql).bind(JSON.stringify(rows.slice(i, i + 500)), ago(5)).run();
  }
}
const j = (k: string) => `json_extract(value, '$.${k}')`;
const LV = `CASE WHEN ${j("s")} IS NULL THEN 'unrated' WHEN ${j("s")} >= 70 THEN 'green' WHEN ${j("s")} < 40 THEN 'red' ELSE 'yellow' END`;

/** 2,094 domains, 6,213 mailboxes (3 per domain, 3 extra on the last ones), history, feed, guards. */
async function seedFleet(): Promise<void> {
  const doms = Array.from({ length: 2094 }, (_, i) => ({ d: `d${i}.test`, w: WS[i % WS.length], s: i % 11 === 0 ? null : (i * 37) % 100 }));
  await bulk(`INSERT INTO sdr_mh_domains (domain, workspace, lane, score, level, updated_at)
    SELECT ${j("d")}, ${j("w")}, 'westi', ${j("s")}, ${LV}, ?2 FROM json_each(?1)`, doms);
  const mbs = Array.from({ length: 6213 }, (_, i) => {
    const d = doms[i % 2094];
    return { e: `m${i}@${d.d}`, d: d.d, w: d.w, s: d.s === null ? null : (d.s + i) % 100, n: i % 300, b: i % 7 };
  });
  await bulk(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, score, level, sent_7d, bounced_7d, components_json,
      first_seen_at, last_seen_at, updated_at)
    SELECT ${j("e")}, ${j("w")}, ${j("d")}, 'westi', ${j("s")}, ${LV}, ${j("n")}, ${j("b")}, '{"bounces":0.5}', ?2, ?2, ?2 FROM json_each(?1)`, mbs);
  const hist = doms.flatMap((d) => Array.from({ length: 7 }, (_, k) => ({ k: d.d, day: dayAgo(k), s: d.s })));
  await bulk(`INSERT INTO sdr_mh_history (scope, key, day, score, level) SELECT 'domain', ${j("k")}, ${j("day")}, ${j("s")}, 'green' FROM json_each(?1) WHERE ?2 IS NOT NULL`, hist);
  const evs = Array.from({ length: 2000 }, (_, i) => ({ at: ago(i), d: doms[i % 2094].d, k: i % 3 ? "level_red" : "would_bench" }));
  await bulk(`INSERT INTO sdr_mh_events (at, kind, severity, lane, domain, detail, shadow)
    SELECT ${j("at")}, ${j("k")}, 'info', 'westi', ${j("d")}, 'x', 1 FROM json_each(?1) WHERE ?2 IS NOT NULL`, evs);
  const gs = Array.from({ length: 1000 }, (_, i) => ({ at: ago(i * 3), dc: i % 4 ? "pass" : "would_block" }));
  await bulk(`INSERT INTO sdr_mh_guard_events (created_at, guard, mode, decision, lane)
    SELECT ${j("at")}, 'right_mailbox', 'shadow', ${j("dc")}, 'westi' FROM json_each(?1) WHERE ?2 IS NOT NULL`, gs);
  for (let k = 39; k >= 0; k--) await seedSweepDone(h.env, 5 + k * 15); // newest last = highest id
}

describe("fleet size", () => {
  it("UI-RT-016: <= 10 D1 statements and < 1,500 ms per route at 6,213 mailboxes / 2,094 domains", async () => {
    await seedFleet();
    const counter = countingD1(h.env.DB);
    const env = { ...h.env, DB: counter.db } as Env;
    const u = (p: string) => new URL(`https://x.test${p}`);
    const routes: [string, () => Promise<Response>][] = [
      ["summary", () => handleMailboxes(env, ADMIN, u("/api/mailboxes"))],
      ["summary filtered", () => handleMailboxes(env, ADMIN, u("/api/mailboxes?sort=best&level=red&q=d1&limit=200"))],
      ["domains", () => handleMailboxDomains(env, ADMIN, u("/api/mailboxes/domains?offset=2040"))],
      ["table deep", () => handleMailboxTable(env, ADMIN, u("/api/mailboxes/table?sort=bounce_rate&dir=desc&offset=6100"))],
      ["table q", () => handleMailboxTable(env, ADMIN, u("/api/mailboxes/table?sort=updated&q=m42&limit=500"))],
      ["drill", () => handleMailboxDomain(env, ADMIN, "d7.test")],
      ["events", () => handleMailboxEvents(env, ADMIN, u("/api/mailboxes/events?limit=200&before=1500"))],
      ["actions", () => handleMailboxActions(env, ADMIN, u("/api/mailboxes/actions?days=30&limit=200"))],
    ];
    const report: Record<string, { statements: number; ms: number }> = {};
    for (const [name, run] of routes) {
      counter.reset();
      const t0 = performance.now();
      const res = await run();
      const ms = performance.now() - t0;
      expect(res.status, name).toBe(200);
      const b = (await res.json()) as Record<string, any>;
      expect(b.ok, name).toBe(true);
      report[name] = { statements: counter.count, ms: Math.round(ms) };
      expect(counter.count, name).toBeLessThanOrEqual(10);
      expect(ms, name).toBeLessThan(1500);
    }
    const s = (await (await handleMailboxes(env, ADMIN, u("/api/mailboxes"))).json()) as Record<string, any>;
    expect(s.fleet.mailboxes).toBe(6213);
    expect(s.fleet.domains).toBe(2094);
    expect(s.total_domains).toBe(2094);
    expect(s.domains).toHaveLength(60);
    expect(s.fleet.last_sweep.status).toBe("complete");
    expect(report.summary.statements).toBe(8);
    expect(report["table deep"].statements).toBe(4);
    console.info("UI-RT-016", JSON.stringify(report));
  }, SLOW);
});

describe("read-only source", () => {
  const SRC = join(__dirname, "..");
  // mbxperf.ts is the performance job, not a read route: it reads Instantly and
  // fills in missing sender addresses.
  const files = ["mailboxes.ts", ...readdirSync(SRC).filter((f) => /^mbx[a-z]+\.ts$/.test(f) && f !== "mbxperf.ts")];

  it("MH-IN-U-003 / UI-RT-002: route modules name no fetch, no HTTP verb, no writer, no write SQL", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const f of files) {
      // Code only: comments may quote what must never run (e.g. "score;DROP TABLE x").
      const code = readFileSync(join(SRC, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/\bfetch\s*\(/);
      expect(code, f).not.toMatch(/method\s*:/);
      expect(code, f).not.toMatch(/\b(sendReply|getEmail|listAccounts|dailyAccountAnalytics|postSlackCard|queueAlert|checkDomainDns|postSessionMessage)\b/);
      expect(code, f).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER)\s/);
      expect(code, f).not.toMatch(/\.batch\(|\.run\(\)/);
    }
  });
});
