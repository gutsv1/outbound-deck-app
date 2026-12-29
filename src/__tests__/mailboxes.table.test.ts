// UI-RT-010/011/012 and UI-INT-003/004 (test-plan-ui.md) for TASK-004-014:
// the table sort whitelist (a junk sort key can never reach SQL), table
// filters/paging, the damage feed and its cursor, and full walks of the
// card and table pages. Real router, rows seeded straight into D1.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { ago, seedDomainWith, seedEvent, seedMailbox, seedSweepDone, trapOutbound, withKeys } from "./helpers/mbxfx";
import { tableOrderBy, TABLE_SORT_KEYS } from "../mbxtable";

const SLOW = 60_000;
let h: AuthHarness;
let admin: string;
let outbound: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  withKeys(h);
  outbound = trapOutbound();
  await seedSweepDone(h.env);
}, SLOW);

afterEach(async () => {
  expect(outbound).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
}, SLOW);

type Body = Record<string, any>;
async function body(path: string): Promise<Body> {
  const res = await h.api("GET", path, { cookie: admin });
  expect(res.status, path).toBe(200);
  return (await res.json()) as Body;
}
const emails = (b: Body) => (b.rows as Body[]).map((r) => r.email as string);

/** Five mailboxes with distinct values in every sortable column. */
async function seedTable(): Promise<void> {
  const rows: [string, string, Record<string, string | number | null>][] = [
    ["a@one.test", "westpeak", { score: 30, sent_7d: 100, bounced_7d: 5, spam_14d: 2, warmup_score: 40, updated_at: ago(50) }],
    // a bryt mailbox: westpeak workspace, lane bry by domain (2026-11-02)
    ["b@twobryt.test", "westpeak", { score: 90, sent_7d: 300, bounced_7d: 3, spam_14d: 0, warmup_score: 95, updated_at: ago(10) }],
    ["c@three.test", "pelicaniq", { score: 55, sent_7d: 50, bounced_7d: 1, spam_14d: 1, warmup_score: 70, updated_at: ago(30) }],
    ["d@four.test", "salescanyon", { score: 10, sent_7d: 200, bounced_7d: 20, spam_14d: 3, warmup_score: 20, updated_at: ago(40) }],
    ["e@five.test", "salescanyon", { score: null, sent_7d: 0, bounced_7d: 0, spam_14d: 0, warmup_score: null, updated_at: ago(20) }],
  ];
  for (const [email, workspace, o] of rows) await seedMailbox(h.env, email, { workspace, ...o });
}

// Expected ascending order per key; missing values (e) last in BOTH directions.
const ASC: Record<string, string[]> = {
  score: ["d", "a", "c", "b", "e"],
  bounce_rate: ["b", "c", "a", "d", "e"],
  sent_7d: ["e", "c", "a", "d", "b"],
  spam_14d: ["b", "e", "c", "a", "d"],
  warmup: ["d", "a", "c", "b", "e"],
  email: ["a", "b", "c", "d", "e"],
  domain: ["e", "d", "a", "c", "b"],
  workspace: ["c", "d", "e", "a", "b"],
  lane: ["b", "c", "d", "e", "a"],
  updated: ["a", "d", "c", "e", "b"],
};
// Descending: missing still last, ties still email ascending (spam_14d b/e, lane d/e).
const DESC: Record<string, string[]> = {
  score: ["b", "c", "a", "d", "e"], bounce_rate: ["d", "a", "c", "b", "e"], sent_7d: ["b", "d", "a", "c", "e"],
  spam_14d: ["d", "a", "c", "b", "e"], warmup: ["b", "c", "a", "d", "e"], email: ["e", "d", "c", "b", "a"],
  domain: ["b", "c", "a", "d", "e"], workspace: ["a", "b", "d", "e", "c"], lane: ["a", "d", "e", "c", "b"],
  updated: ["b", "e", "c", "d", "a"],
};

describe("table", () => {
  it("UI-RT-010: every column sorts both ways; unknown sort/dir = score asc; a junk key never reaches SQL", async () => {
    await seedTable();
    expect([...TABLE_SORT_KEYS].sort()).toEqual(Object.keys(ASC).sort());
    for (const key of TABLE_SORT_KEYS) {
      expect(emails(await body(`/api/mailboxes/table?sort=${key}`)).map((e) => e[0]), `${key} asc`).toEqual(ASC[key]);
      expect(emails(await body(`/api/mailboxes/table?sort=${key}&dir=desc`)).map((e) => e[0]), `${key} desc`).toEqual(DESC[key]);
    }
    const dflt = emails(await body("/api/mailboxes/table"));
    expect(emails(await body("/api/mailboxes/table?sort=nope&dir=sideways"))).toEqual(dflt);
    // The hostile key: record every SQL text D1 is handed during the request.
    const seen: string[] = [];
    const real = h.env.DB;
    (h.env as { DB: unknown }).DB = new Proxy(real, {
      get: (t, k) => (k === "prepare" ? (q: string) => { seen.push(q); return t.prepare(q); } : Reflect.get(t, k)),
    });
    try {
      const evil = await body(`/api/mailboxes/table?sort=${encodeURIComponent("score;DROP TABLE sdr_mh_mailboxes")}&dir=${encodeURIComponent("asc; --")}`);
      expect(emails(evil)).toEqual(dflt);
    } finally {
      (h.env as { DB: unknown }).DB = real;
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((q) => /DROP|--/i.test(q))).toEqual([]);
    expect((await body("/api/mailboxes/table")).total).toBe(5);
    // The builder itself: only whitelisted text, whatever it is given.
    expect(tableOrderBy("score;DROP TABLE x", "desc; --")).toBe(tableOrderBy("score", "asc"));
    expect(tableOrderBy("__proto__", "asc")).toBe(tableOrderBy("score", "asc"));
  }, SLOW);

  it("UI-RT-011: level/workspace/lane exact, q = email OR domain substring, limit 100/max 500, total filtered", async () => {
    await seedTable();
    expect(emails(await body("/api/mailboxes/table?level=red"))).toEqual(["d@four.test", "a@one.test"]);
    expect(emails(await body("/api/mailboxes/table?workspace=westpeak"))).toEqual(["a@one.test", "b@twobryt.test"]);
    expect(emails(await body("/api/mailboxes/table?lane=bry"))).toEqual(["b@twobryt.test"]);
    expect(emails(await body("/api/mailboxes/table?lane=saleout"))).toEqual(["d@four.test", "e@five.test"]);
    const q = await body("/api/mailboxes/table?q=F");
    expect(emails(q)).toEqual(["d@four.test", "e@five.test"]);
    expect(q.total).toBe(2);
    expect(emails(await body("/api/mailboxes/table?q=c%40"))).toEqual(["c@three.test"]);
    const paged = await body("/api/mailboxes/table?limit=2&offset=2");
    expect(emails(paged)).toEqual(["c@three.test", "b@twobryt.test"]);
    expect(paged.total).toBe(5);
    expect((await body("/api/mailboxes/table?limit=9999")).filters.limit).toBe(500);
    expect((await body("/api/mailboxes/table?limit=x&offset=-1")).filters).toMatchObject({ limit: 100, offset: 0 });
    const row = (await body("/api/mailboxes/table?q=a%40one")).rows[0];
    expect(row).toMatchObject({
      email: "a@one.test", domain: "one.test", workspace: "westpeak", lane: "westi", score: 30, level: "red",
      sent_7d: 100, bounced_7d: 5, bounce_rate: 0.05, spam_14d: 2, warmup_score: 40, status: "active", bench: "none", stale: false,
    });
  }, SLOW);
});

describe("feed", () => {
  it("UI-RT-012: newest first, before=<id> pages older, next_before null at the end, kind/domain exact", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push(await seedEvent(h.env, { at: ago(70 - i * 10), kind: i % 2 ? "spam_report" : "level_red", domain: i < 4 ? "a.test" : "b.test" }));
    // Same second as the newest one, inserted earlier: (at, id) order still total.
    const twin = await seedEvent(h.env, { at: ago(10), kind: "healed", domain: "b.test", severity: "heal" });
    const all = await body("/api/mailboxes/events");
    const order = (all.events as Body[]).map((e) => e.id);
    expect(all.next_before).toBeNull();
    expect(order.length).toBe(8);
    const p1 = await body("/api/mailboxes/events?limit=3");
    expect(p1.events.map((e: Body) => e.id)).toEqual(order.slice(0, 3));
    const p2 = await body(`/api/mailboxes/events?limit=3&before=${p1.next_before}`);
    expect(p2.events.map((e: Body) => e.id)).toEqual(order.slice(3, 6));
    const p3 = await body(`/api/mailboxes/events?limit=3&before=${p2.next_before}`);
    expect(p3.events.map((e: Body) => e.id)).toEqual(order.slice(6));
    expect(p3.next_before).toBeNull();
    expect(order).toContain(twin);
    expect((await body("/api/mailboxes/events?kind=spam_report")).events.every((e: Body) => e.kind === "spam_report")).toBe(true);
    expect((await body("/api/mailboxes/events?kind=spam_report")).events).toHaveLength(3);
    expect((await body("/api/mailboxes/events?domain=A.TEST")).events).toHaveLength(4);
    expect((await body("/api/mailboxes/events?domain=a.tes")).events).toHaveLength(0);
    expect((await body("/api/mailboxes/events?kind=bogus&limit=abc&before=xyz")).events).toHaveLength(8);
    expect((await body("/api/mailboxes")).feed.map((e: Body) => e.id)).toEqual(order);
  }, SLOW);

  it("M3/G6: every feed kind carries a server label; active-mode guard events read Blocked", async () => {
    const kinds = ["moved", "removed", "would_bench", "spam_report", "scope_missing", "budget_exhausted", "healed"];
    for (const kind of kinds) await seedEvent(h.env, { kind, severity: "info", detail: `${kind} detail`, shadow: kind === "would_bench" ? 1 : 0 });
    await seedEvent(h.env, { kind: "guard_would_block", severity: "info", shadow: 1, detail: "Wrong mailbox: a ≠ b" });
    await seedEvent(h.env, { kind: "guard_would_block", severity: "info", shadow: 0, detail: "Wrong mailbox: c ≠ d" });
    await seedEvent(h.env, { kind: "brand_new_kind", severity: "info", detail: null });
    const ev = (await body("/api/mailboxes/events")).events as Body[];
    const label = (k: string, shadow?: boolean) => ev.find((e) => e.kind === k && (shadow === undefined || e.shadow === shadow))!.label;
    expect(label("moved")).toBe("Moved workspace");
    expect(label("removed")).toBe("Removed from Instantly");
    expect(label("would_bench")).toBe("Would bench");
    expect(label("guard_would_block", true)).toBe("Guard would block");
    expect(label("guard_would_block", false)).toBe("Guard blocked");
    expect(label("brand_new_kind")).toBe("brand_new_kind");
    expect(ev.find((e) => e.kind === "brand_new_kind")!.text).toBe("brand_new_kind");
    expect(ev.find((e) => e.kind === "moved")).toMatchObject({ text: "moved detail", ago_text: "1 min ago" });
  }, SLOW);
});

/** n domains, 2 mailboxes each, scores from a 5-value set (lots of ties). */
async function seedTies(n: number): Promise<void> {
  const scores = [12, 45, 45, 80, null];
  const rows = JSON.stringify(Array.from({ length: n }, (_, i) => ({ d: `t${String(i).padStart(3, "0")}.test`, s: scores[i % 5] })));
  const lv = "CASE WHEN json_extract(value, '$.s') IS NULL THEN 'unrated' WHEN json_extract(value, '$.s') >= 70 THEN 'green' WHEN json_extract(value, '$.s') < 40 THEN 'red' ELSE 'yellow' END";
  await h.env.DB.prepare(`INSERT INTO sdr_mh_domains (domain, workspace, lane, score, level, updated_at)
    SELECT json_extract(value, '$.d'), 'westpeak', 'westi', json_extract(value, '$.s'), ${lv}, ?1 FROM json_each(?2)`).bind(ago(5), rows).run();
  for (const p of ["x", "y"]) {
    await h.env.DB.prepare(`INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, score, level, spam_14d, first_seen_at, last_seen_at, updated_at)
      SELECT '${p}@' || json_extract(value, '$.d'), 'westpeak', json_extract(value, '$.d'), 'westi', json_extract(value, '$.s'), ${lv}, 0, ?1, ?1, ?1
      FROM json_each(?2)`).bind(ago(5), rows).run();
  }
}

describe("walks", () => {
  it("UI-INT-003: summary page 1 + /domains pages cover every domain once, worst first, for any filter", async () => {
    await seedTies(250);
    for (const filter of ["", "&level=yellow", "&q=t1"]) {
      const first = await body(`/api/mailboxes?x=1${filter}`);
      const seen: Body[] = [...first.domains];
      for (let off = 60; off < first.total_domains; off += 60) {
        seen.push(...(await body(`/api/mailboxes/domains?offset=${off}${filter}`)).domains);
      }
      expect(seen.length, filter).toBe(first.total_domains);
      expect(new Set(seen.map((d) => d.domain)).size, filter).toBe(seen.length);
      const key = (d: Body) => [d.score === null ? 1 : 0, d.score ?? 0, d.domain] as const;
      for (let i = 1; i < seen.length; i++) {
        const [a, b] = [key(seen[i - 1]), key(seen[i])];
        expect(a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2]))), `${filter} @${i}`).toBe(true);
      }
    }
  }, SLOW);

  it("UI-INT-004: table pages of 100 under a tie-heavy sort return each mailbox once (email tiebreak)", async () => {
    await seedTies(250);
    for (const sort of ["score", "spam_14d&dir=desc", "lane", "bounce_rate"]) {
      const got: string[] = [];
      let total = 0;
      for (let off = 0; off === 0 || off < total; off += 100) {
        const b = await body(`/api/mailboxes/table?sort=${sort}&offset=${off}`);
        total = b.total;
        got.push(...emails(b));
      }
      expect(total).toBe(500);
      expect(got.length, sort).toBe(500);
      expect(new Set(got).size, sort).toBe(500);
    }
  }, SLOW);
});
