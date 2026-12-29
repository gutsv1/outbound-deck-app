// CR-6 + F87 (fix round 5b-1): the cooldown and the daily cap
// are claimed atomically before the post, and sent_at is the real time.
//
// CR-6: two admins (or two tabs) pressing Send together both read "no
// cooldown" and both delivered. Now each delivery is reserved by one
// conditional INSERT (newest-ok cooldown + cap guard in its WHERE) and the
// post happens only when that INSERT claimed the row (changes === 1).
// F87: sent_at was request start + 300 ms x index; it is now stamped when
// the post resolves, so the ledger order is the delivery order.
//
// THE REAL JETHATCH API IS NEVER CALLED: stubbed by hostname, fake key.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { recordFleet, type FleetSnapshot } from "../agents";
import { DIRECTIVE_DAILY_CAP } from "../types";

const KEY = "qa-fake-jethatch-key-cr6";
const T0 = Date.parse("2026-10-07T15:10:00.000Z");
const MIN = 60_000;
const SLOW = 60_000;
const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
const agentId = (l: string) => `00000000-0000-4000-8000-${l.padStart(12, "0")}`;
const sess = (l: string) => `sess-orch-${l}`;

function snapshot(at: Date): FleetSnapshot {
  const now = at.toISOString();
  return {
    agents: LANES.map((lane) => ({
      agent: {
        id: agentId(lane), organization_id: "org-1", name: lane, status: "running", cores: 4, memory: 16,
        error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
      },
      session: {
        id: sess(lane), agent_id: agentId(lane), user_id: "user-1", title: `${lane} SDR orchestrator`,
        token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
        created_at: now, updated_at: now,
      },
      session_error: null, metrics: null, message: null,
    })),
  } as unknown as FleetSnapshot;
}

let h: AuthHarness;
let anna: string;
let ben: string;
let posts: string[];
/** Run inside each POST before it answers (hold it, move the clock). */
let onPost: (() => Promise<void>) | null = null;

function stubJethatch(): string[] {
  const list: string[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const m = /\/chat\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if ((init?.method ?? "GET").toUpperCase() !== "POST" || !m) throw new Error("unexpected JetHatch call " + url.pathname);
    list.push(decodeURIComponent(m[1]));
    if (onPost) await onPost();
    return new Response(JSON.stringify({ id: "msg-" + list.length }), { status: 201, headers: { "Content-Type": "application/json" } });
  });
  return list;
}

/** Hold every post until a second one arrives (or 1.5 s): on the old
 *  read-then-act code both requests are then past their cooldown read. */
function holdForRace(): void {
  onPost = async () => {
    const until = performance.now() + 1500;
    while (posts.length < 2 && performance.now() < until) await new Promise((r) => setTimeout(r, 10));
  };
}

async function send(cookie: string, targets: "all" | string[]) {
  const res = await h.api("POST", "/api/directives", {
    cookie, body: JSON.stringify({ body: "CR-6 race body", targets, confirmed: true }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const okRows = async () => Number((await h.env.DB.prepare(
  "SELECT COUNT(*) AS n FROM sdr_directive_deliveries WHERE ok = 1",
).first<{ n: number }>())?.n ?? 0);

beforeEach(async () => {
  onPost = null;
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = KEY;
  anna = await h.sessionFor(await h.seedUser({ email: "anna.cr6@westpeak.example", role: "admin", client_id: null }));
  ben = await h.sessionFor(await h.seedUser({ email: "ben.cr6@westpeak.example", role: "admin", client_id: null }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  await recordFleet(h.env, snapshot(new Date(T0)), new Date(T0));
  posts = stubJethatch();
});

afterEach(async () => {
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CR-6: two concurrent sends cannot both pass the cooldown or the daily cap", () => {
  it("CR-6: anna@ and ben@ send ['westi'] at the same moment -> westi is posted to ONCE, one ok=1 row", async () => {
    holdForRace();
    const [a, b] = await Promise.all([send(anna, ["westi"]), send(ben, ["westi"])]);
    expect(posts).toEqual([sess("westi")]);
    expect(await okRows()).toBe(1);
    const delivered = [a, b].map((r) => Number(r.body.delivered ?? 0));
    expect([...delivered].sort()).toEqual([0, 1]);
    // The loser says why: skipped 'cooldown' (or refused outright), never failed.
    const loser = delivered[0] === 0 ? a : b;
    if (loser.status === 200) {
      expect(loser.body).toMatchObject({ delivered: 0, failed: 0, skipped: 1 });
      expect(loser.body.deliveries).toEqual([expect.objectContaining({ lane: "westi", skipped: true, error: "cooldown" })]);
    } else expect(loser.status).toBe(409);
  }, SLOW);

  it(`CR-6: ${DIRECTIVE_DAILY_CAP - 1} delivered today, two sends to different agents race for the last slot -> exactly one delivers`, async () => {
    for (let i = 0; i < DIRECTIVE_DAILY_CAP - 1; i++) {
      await h.env.DB.prepare(
        "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, 'old', 'old', 's', 1, 0, NULL, 'm', ?)",
      ).bind(900 + i, "agent-old-" + i, new Date(T0 - 30 * MIN).toISOString()).run();
    }
    holdForRace();
    const [a, b] = await Promise.all([send(anna, ["westi"]), send(ben, ["saleout"])]);
    expect(posts).toHaveLength(1);
    expect(await okRows()).toBe(DIRECTIVE_DAILY_CAP);
    const loser = Number(a.body.delivered ?? 0) === 1 ? b : a;
    if (loser.status === 200) {
      expect(loser.body).toMatchObject({ delivered: 0, skipped: 1 });
      expect((loser.body.deliveries as Array<{ error: string }>)[0].error).toBe("daily_cap");
    } else expect(loser.status).toBe(429);
  }, SLOW);
});

describe("F87: sent_at is the time the post resolved, not request start + 300 ms x index", () => {
  it("F87: each post takes 2 s -> the six rows carry T0+2s .. T0+12s, in delivery order", async () => {
    onPost = async () => { vi.setSystemTime(new Date(Date.now() + 2000)); };
    const out = await send(anna, "all");
    expect(out.body).toMatchObject({ ok: true, recorded: true, delivered: 6 });
    const rows = (await h.env.DB.prepare(
      "SELECT session_id, sent_at FROM sdr_directive_deliveries ORDER BY sent_at",
    ).all<{ session_id: string; sent_at: string }>()).results ?? [];
    expect(rows.map((r) => r.session_id)).toEqual(posts);
    expect(rows.map((r) => r.sent_at)).toEqual(LANES.map((_, i) => new Date(T0 + 2000 * (i + 1)).toISOString()));
  }, SLOW);
});
