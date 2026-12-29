// DIR-U-014 (QA) -- GET /api/directives history: newest first,
// capped at DIRECTIVE_HISTORY_CAP (50), each directive with its own
// deliveries[], a short excerpt (<= 160) and bytes (UTF-8 length of body).
//
// Every row is seeded DIRECTLY in D1 (no POST), then the route is read as an
// admin through the real router. Expected values are computed here, never
// taken from the module under test.
//
// Pinned as shipped:
//  - ordering key is `id DESC`; created_at is ignored (ties / out of order).
//  - excerpt = body.slice(0, 160) in UTF-16 code units: no trim, no newline
//    collapse, no ellipsis; a 160-char body is returned whole.
//  - deliveries are ordered by agent_name; a directive with none -> [].
//  - (first version only) history issued 1 + N queries, bounded by the cap at 51.
// Defects asserted (FAILED as shipped; pass since fix round 5b-1):
//  - F92 (was DEFECT excerpt): an emoji straddling char 160 was cut into a lone
//    surrogate; the cut now drops the high half.
//  - F91 (was DEFECT N+1): the deliveries query count grew with history
//    length; it is one query now (fix round 5b-1).
//
// Known, not re-filed: F88 (lane:<key> agent_id). F87 fixed in round 5b-1.
// THE REAL JETHATCH / PIPEDRIVE APIS ARE NEVER CALLED; keys are FAKE and no
// JetHatch call happens on this read path (asserted).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive } from "./helpers/acstub";
import { SESSION_COOKIE } from "../types";

const KEY = "qa-fake-jethatch-key-005-191";
const ADMIN = "qa-admin-014@westpeak.example";
const BASE = Date.parse("2026-10-01T08:00:00.000Z");
const MIN = 60_000;
const enc = (s: string) => new TextEncoder().encode(s).byteLength;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

interface Seed { id: number; created_at?: string; body?: string; deliveries?: number }

/** Delivery j of directive i: unique agent id per (i, j) so a row joined to
 *  the wrong directive is detectable. Names descend in j so ORDER BY
 *  agent_name reverses insert order. */
const agentId = (i: number, j: number) => `qa-ag-d${i}-n${j}`;
const agentName = (j: number) => ["Zed", "Yan", "Xia", "Wu"][j];
const defaultBody = (i: number) =>
  `## Directive ${i}\n` + `Rule ${i}: `.padEnd(40, "x") + " " + "lorem ipsum dolor ".repeat(16);

async function seed(h: AuthHarness, rows: Seed[]): Promise<void> {
  const DB = h.env.DB;
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    const created = r.created_at ?? new Date(BASE + r.id * MIN).toISOString();
    const body = r.body ?? defaultBody(r.id);
    const n = r.deliveries ?? 0;
    stmts.push(DB.prepare(
      "INSERT INTO sdr_directives (id, author, created_at, target_mode, targets_json, body, message, delivered, failed, skipped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(r.id, ADMIN, created, "all", JSON.stringify("all"), body, `[framed #D-${r.id}]\n` + body, n, 0, 0));
    for (let j = 0; j < n; j++) {
      stmts.push(DB.prepare(
        "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(r.id, agentId(r.id, j), agentName(j), "qa-lane-" + j, `sess-d${r.id}-${j}`, 1, 0, null,
        `msg-d${r.id}-${j}`, new Date(BASE + r.id * MIN + j * 300).toISOString()));
    }
  }
  for (let k = 0; k < stmts.length; k += 50) await DB.batch(stmts.slice(k, k + 50));
}

/** Deliveries per directive in the 55-row seed: i % 4 (so 4, 8, ... 52 have none). */
const perDirective = (i: number) => i % 4;
const seed55 = (): Seed[] => Array.from({ length: 55 }, (_, k) => ({ id: k + 1, deliveries: perDirective(k + 1) }));

let h: AuthHarness;
let admin: string;
let upstream: string[];

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = KEY;
  h.env.PIPEDRIVE_API_TOKEN = "qa-fake-pipedrive-token-005-191";
  const id = await h.seedUser({ email: ADMIN, role: "admin", client_id: null });
  admin = await h.sessionFor(id);
  stubPipedrive();
  upstream = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(raw).hostname.endsWith("jethatch.example")) {
      upstream.push(raw);
      throw new Error("unexpected JetHatch call " + raw);
    }
    return previous(input as RequestInfo, init);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function get(): Promise<{ status: number; json: any; text: string }> {
  const res = await h.fetch(new Request("https://outbound-deck.test/api/directives", {
    headers: { Cookie: `${SESSION_COOKIE}=${admin}` },
  }));
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

/** Wraps env.DB so every prepare() (and its bind args) issued by the request
 *  is recorded. Seeding happens before this is installed. */
function recordQueries(): { sql: string; args: unknown[] | null }[] {
  const real = h.env.DB;
  const log: { sql: string; args: unknown[] | null }[] = [];
  const wrapStmt = (stmt: D1PreparedStatement, entry: { sql: string; args: unknown[] | null }): D1PreparedStatement => ({
    bind: (...args: unknown[]) => { entry.args = args; return wrapStmt(stmt.bind(...args), entry); },
    first: (col?: string) => (col === undefined ? stmt.first() : stmt.first(col)),
    all: () => stmt.all(),
    run: () => stmt.run(),
    raw: (opts?: any) => stmt.raw(opts),
    __real: stmt,
  }) as unknown as D1PreparedStatement;
  h.env.DB = {
    prepare: (sql: string) => {
      const entry = { sql, args: null as unknown[] | null };
      log.push(entry);
      return wrapStmt(real.prepare(sql), entry);
    },
    batch: (stmts: D1PreparedStatement[]) => real.batch(stmts.map((s) => (s as any).__real ?? s)),
    exec: (sql: string) => real.exec(sql),
    dump: () => (real as any).dump(),
  } as unknown as D1Database;
  return log;
}
const isHistorySelect = (sql: string) => /FROM sdr_directives\b/.test(sql) && /^\s*SELECT/i.test(sql);
const isDeliveriesByDirective = (sql: string) => /FROM sdr_directive_deliveries WHERE directive_id/.test(sql);

describe("DIR-U-014 -- history is newest first, capped at 50, with deliveries, excerpt and bytes", () => {
  it("AC: 55 seeded directives -> 50 entries, ids 55..6 strictly descending, own deliveries, excerpt <= 160, bytes = UTF-8 length", async () => {
    await seed(h, seed55());
    const { status, json } = await get();
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    const hist = json.history as any[];
    expect(hist).toHaveLength(50);
    expect(hist.map((e) => e.id)).toEqual(Array.from({ length: 50 }, (_, k) => 55 - k));
    expect(hist[0].id).toBe(55);
    expect(hist[49].id).toBe(6);
    for (let k = 1; k < hist.length; k++) expect(hist[k].id).toBeLessThan(hist[k - 1].id);

    for (const e of hist) {
      const body = defaultBody(e.id);
      expect(e.body).toBe(body);
      expect(body.length).toBeGreaterThan(200); // so an excerpt-200 mutation is visible
      expect(typeof e.excerpt).toBe("string");
      expect(e.excerpt.length).toBeLessThanOrEqual(160);
      expect(e.excerpt).toBe(body.slice(0, 160));
      expect(e.bytes).toBe(enc(body));
      const n = perDirective(e.id);
      expect(e.deliveries).toHaveLength(n);
      for (const d of e.deliveries) expect(d.directive_id).toBe(e.id);
      // Exactly its own rows, ordered by agent_name (Wu < Xia < Yan < Zed).
      const want = Array.from({ length: n }, (_, j) => j)
        .sort((a, b) => (agentName(a) < agentName(b) ? -1 : 1))
        .map((j) => agentId(e.id, j));
      expect(e.deliveries.map((d: any) => d.agent_id)).toEqual(want);
      expect(e.delivered).toBe(n);
    }
    expect(upstream).toEqual([]);
  });

  it("deliveries of directives 1-5 are neither fetched nor leaked anywhere in the response", async () => {
    await seed(h, seed55());
    const log = recordQueries();
    const { text, json } = await get();
    expect(json.history.map((e: any) => e.id)).not.toEqual(expect.arrayContaining([1, 2, 3, 4, 5]));
    for (const i of [1, 2, 3, 5]) { // 4 has no deliveries (4 % 4)
      for (let j = 0; j < perDirective(i); j++) {
        expect(text).not.toContain(agentId(i, j));
        expect(text).not.toContain(`sess-d${i}-${j}`);
        expect(text).not.toContain(`msg-d${i}-${j}`);
      }
      expect(text).not.toContain(`## Directive ${i}\\n`);
    }
    const boundIds = log.filter((q) => isDeliveriesByDirective(q.sql)).flatMap((q) => q.args ?? []);
    for (const i of [1, 2, 3, 4, 5]) expect(boundIds).not.toContain(i);
    expect(json.targets.every((t: any) => t.last === null)).toBe(true);
  });

  it("a directive with zero deliveries returns deliveries: [] (not null, not missing)", async () => {
    await seed(h, [{ id: 1, deliveries: 2 }, { id: 2, deliveries: 0 }, { id: 3, deliveries: 1 }]);
    const { json } = await get();
    const e2 = json.history.find((e: any) => e.id === 2);
    expect(e2.deliveries).toEqual([]);
    expect(json.history.map((e: any) => e.deliveries.length)).toEqual([1, 0, 2]);
  });

  it("ordering key is id DESC: created_at out of order or tied vs id is ignored", async () => {
    // id 1 is the NEWEST created_at, id 5 the oldest; ids 6..8 share one created_at.
    const tie = "2026-10-02T12:00:00.000Z";
    await seed(h, [
      { id: 1, created_at: "2026-10-05T00:00:00.000Z" },
      { id: 2, created_at: "2026-10-04T00:00:00.000Z" },
      { id: 3, created_at: "2026-10-03T00:00:00.000Z" },
      { id: 4, created_at: "2026-09-01T00:00:00.000Z" },
      { id: 5, created_at: "2026-08-01T00:00:00.000Z" },
      { id: 6, created_at: tie }, { id: 7, created_at: tie }, { id: 8, created_at: tie },
    ]);
    const { json } = await get();
    expect(json.history.map((e: any) => e.id)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    // created_at is passed through verbatim, not re-sorted or re-formatted.
    expect(json.history[0].created_at).toBe(tie);
    expect(json.history[7].created_at).toBe("2026-10-05T00:00:00.000Z");
  });

  it("the cap keeps the 50 highest ids even when the lowest ids are the newest by created_at", async () => {
    const rows = seed55().map((r) => ({ ...r, created_at: new Date(BASE - r.id * MIN).toISOString() }));
    await seed(h, rows);
    const { json } = await get();
    expect(json.history).toHaveLength(50);
    expect(json.history[0].id).toBe(55);
    expect(json.history[49].id).toBe(6);
  });

  it("history entry and delivery shapes match what DIR-U-029 pinned (exact key sets)", async () => {
    await seed(h, [{ id: 7, deliveries: 1 }]);
    const { json, text } = await get();
    const e = json.history[0];
    expect(Object.keys(e).sort()).toEqual([
      "author", "body", "bytes", "created_at", "delivered", "deliveries", "excerpt", "failed",
      "id", "message", "skipped", "target_mode", "targets",
    ]);
    expect(e).not.toHaveProperty("targets_json");
    expect(e.targets).toBe("all");
    expect(Object.keys(e.deliveries[0]).sort()).toEqual([
      "agent_id", "agent_name", "directive_id", "error", "lane", "message_id", "ok", "sent_at", "session_id", "skipped",
    ]);
    expect(e.deliveries[0]).toEqual({
      directive_id: 7, agent_id: agentId(7, 0), agent_name: "Zed", lane: "qa-lane-0", session_id: "sess-d7-0",
      ok: 1, skipped: 0, error: null, message_id: "msg-d7-0", sent_at: new Date(BASE + 7 * MIN).toISOString(),
    });
    expect(text).not.toContain(KEY);
  });
});

describe("DIR-U-014 -- excerpt and bytes on boundary and multi-byte bodies", () => {
  const A160 = "a".repeat(160);
  const A161 = "a".repeat(161);
  const EMOJI_FITS = "a".repeat(158) + "\u{1F600}" + "tail";      // pair = units 158,159
  const EURO = "€".repeat(200);                               // BMP, 3 bytes each
  const WS = "  \n\n  Leading blanks and newlines\n\n- item\n" + "z".repeat(200) + "  \n";
  const SHORT = "Short rule.";
  const CJK = "新規則".repeat(70);                     // 210 chars, 630 bytes
  const bodies: Record<number, string> = { 1: A160, 2: A161, 3: EMOJI_FITS, 4: EURO, 5: WS, 6: SHORT, 7: CJK };

  it("pins the excerpt rule as shipped: first 160 UTF-16 units, no trim, no ellipsis; bytes = UTF-8 length", async () => {
    await seed(h, Object.entries(bodies).map(([id, body]) => ({ id: Number(id), body })));
    const { json } = await get();
    const byId = new Map<number, any>(json.history.map((e: any) => [e.id, e]));

    expect(byId.get(1).excerpt).toBe(A160);                  // exactly 160: whole body
    expect(byId.get(1).bytes).toBe(160);
    expect(byId.get(2).excerpt).toBe(A160);                  // 161: cut to 160, NO ellipsis
    expect(byId.get(2).excerpt.endsWith("…")).toBe(false);
    expect(byId.get(2).bytes).toBe(161);
    expect(byId.get(3).excerpt).toBe("a".repeat(158) + "\u{1F600}"); // pair fits exactly
    expect(byId.get(3).excerpt.length).toBe(160);
    expect(byId.get(3).bytes).toBe(158 + 4 + 4);
    expect(byId.get(4).excerpt).toBe("€".repeat(160));   // chars, not bytes
    expect(byId.get(4).bytes).toBe(600);
    expect(byId.get(5).excerpt).toBe(WS.slice(0, 160));      // whitespace/newlines kept
    expect(byId.get(5).excerpt.startsWith("  \n\n  Leading")).toBe(true);
    expect(byId.get(6).excerpt).toBe(SHORT);                 // short body unchanged
    expect(byId.get(6).bytes).toBe(11);
    expect(byId.get(7).excerpt).toBe(CJK.slice(0, 160));
    expect(byId.get(7).bytes).toBe(630);
    for (const e of json.history) {
      expect(e.excerpt.length).toBeLessThanOrEqual(160);
      expect(e.bytes).toBe(enc(e.body));
      expect(e.body).toBe(bodies[e.id]);
    }
  });

  it("F92 (was DEFECT excerpt): an emoji straddling char 160 is never split into a lone surrogate", async () => {
    // 159 'a' then U+1F600: high surrogate is unit 159, low surrogate unit 160.
    const STRADDLE = "a".repeat(159) + "\u{1F600}" + " more text";
    const FLAGS = "\u{1F1E8}\u{1F1E6}".repeat(40) + "x";         // 160 units of pairs, then x
    const ODD = "b" + "\u{1F680}".repeat(100);                   // every pair offset by 1
    await seed(h, [{ id: 1, body: STRADDLE }, { id: 2, body: FLAGS }, { id: 3, body: ODD }]);
    const { json, text } = await get();
    for (const e of json.history) {
      expect(e.excerpt.length).toBeLessThanOrEqual(160);
      expect(LONE_SURROGATE.test(e.excerpt), `excerpt of #${e.id} ends ${JSON.stringify(e.excerpt.slice(-2))}`).toBe(false);
    }
    // On the wire a lone surrogate is a \ud83d escape the browser renders as U+FFFD.
    expect(text).not.toMatch(/\\ud8[0-3][0-9a-f]"/i);
  });
});

describe("DIR-U-014 -- query count of the history read", () => {
  async function countFor(n: number) {
    await seed(h, Array.from({ length: n }, (_, k) => ({ id: k + 1, deliveries: perDirective(k + 1) })));
    const log = recordQueries();
    const { json } = await get();
    expect(json.history).toHaveLength(Math.min(n, 50));
    return {
      total: log.length,
      history: log.filter((q) => isHistorySelect(q.sql)).length,
      deliveries: log.filter((q) => isDeliveriesByDirective(q.sql)).length,
      sql: log.map((q) => q.sql),
    };
  }

  it("F91: 55 seeded -> 1 history SELECT + 1 deliveries SELECT (<= 3 for history, CR-8); the GET costs the same for 1 directive as for 55", async () => {
    const c = await countFor(55);
    expect(c.history).toBe(1);
    expect(c.deliveries).toBe(1);
    expect(c.history + c.deliveries).toBeLessThanOrEqual(3);
    // Non-history overhead (session lookup, lanes, fleet row, run samples,
    // ONE ledger read for every lane (F95/F96), sent_today).
    expect(c.total - c.deliveries - c.history).toBe(PINNED_OVERHEAD);
  });

  it("F91: the whole GET is flat in history length", async () => {
    const one = await countFor(1);
    await h.env.DB.prepare("DELETE FROM sdr_directive_deliveries").run();
    await h.env.DB.prepare("DELETE FROM sdr_directives").run();
    const many = await countFor(55);
    expect(many.total).toBe(one.total);
  });

  it("F91 (was DEFECT N+1): the number of deliveries queries does not grow with history length", async () => {
    const c = await countFor(55);
    expect(c.deliveries, `deliveries SELECTs for 50 history rows`).toBeLessThanOrEqual(1);
  });
});

// Round 5b-1 with 6 active lanes and no fleet snapshot: auth session lookup +
// lanes + fleet row + run samples + 1 ledger read + sent_today (was 11 at
// first version: one `last` read per lane).
const PINNED_OVERHEAD = 6;
