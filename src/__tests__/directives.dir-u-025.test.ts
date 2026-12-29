// DIR-U-025 (QA) -- selected targets post to exactly those lanes
// and are stored as requested.
//
// AC: targets:['westi','plqi'] -> exactly 2 posts to session-westi
// and session-plqi; row target_mode='selected', targets_json='["westi","plqi"]';
// ['Westi','westi'] dedupes to one post; a selected lane that is blocked is
// skipped while the other sends (delivered 1, skipped 1, plqi error 'cooldown').
//
// Extended per the QA brief: ['westi'], ['plqi','bry'], every ordered pair of
// the six lanes, 'all', and an explicit list of all six. For each send:
//   - one POST per resolved target, to that agent's orchestrator session
//     (full URL, session id, agent id via the ledger), in LANE order (sdr_lanes
//     sort_order), regardless of the order the targets were requested in
//   - the wire body is byte-exact JSON {"content": frameDirective(...)}
//   - sdr_directives.target_mode / targets_json / message pinned
//   - sdr_directive_deliveries: one row per target, carrying the session id used
//   - GET /api/directives history shows the same targets + session ids
//
// Pinned behaviour (observed as shipped, consistent with spec §4.5/§5.7/§6.3):
//   - 'all' is stored as target_mode 'all', targets_json '"all"' (the literal,
//     NOT expanded to the six lane keys); history.targets === "all".
//   - selected lists are stored lowercased, de-duplicated (first occurrence
//     wins) and otherwise in REQUEST order; posts go out in LANE order.
//   - duplicates (exact or case-variant) never cause a second POST.
//
// THE REAL JETHATCH AND PIPEDRIVE APIS ARE NEVER CALLED: both are stubbed by
// hostname. Keys are FAKE. `Date` (only) is faked so `now` -- and therefore the
// framed header's timestamp and each delivery's sent_at -- are deterministic.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { stubPipedrive, type AcCall } from "./helpers/acstub";
import { recordFleet, type FleetSnapshot } from "../agents";
import { JETHATCH_API_BASE_DEFAULT } from "../types";

const JETHATCH_KEY = "qa-fake-jethatch-key-025";
const PIPEDRIVE_KEY = "qa-fake-pipedrive-token-025";
const ADMIN = "qa-admin-025@westpeak.example";
const T0 = Date.parse("2026-10-02T15:10:00.000Z");
const MIN = 60_000;
const GAP = 300; // DIRECTIVE_SEND_GAP_MS, spec §4.5 "300 ms apart"

/** Lane order is sdr_lanes.sort_order (migration 0011). */
const LANES = ["westi", "saleout", "salein", "plqi", "inlu", "bry"] as const;
type Lane = (typeof LANES)[number];

const FLEET: Record<Lane, { id: string; name: string }> = {
  westi: { id: "86a54382-d617-4d83-ae0e-4a2f699c9a05", name: "Westi" },
  saleout: { id: "585b8b01-8928-4e0a-a6c6-a690a7423960", name: "Saleout" },
  salein: { id: "cbd5678a-c31d-4c96-acef-990d55ff8524", name: "Salein" },
  plqi: { id: "035c07cb-45c9-43ce-a3e9-ded65aad7970", name: "plqi" },
  inlu: { id: "352571db-fd0d-4748-a18f-b9a931315088", name: "Inlu" },
  bry: { id: "789083de-4629-4b92-a5e5-c711a34947a7", name: "Bry" },
};
/** Distinct, lane-named session ids so a crossed wire is obvious. */
const SESSION: Record<Lane, string> = Object.fromEntries(
  LANES.map((l) => [l, `sess-orch-${l}`]),
) as Record<Lane, string>;

function healthySnapshot(at: Date): FleetSnapshot {
  const now = at.toISOString();
  return {
    // Deliberately NOT in lane order: post order must come from sdr_lanes.
    agents: [...LANES].reverse().map((lane) => {
      const f = FLEET[lane];
      return {
        agent: {
          id: f.id, organization_id: "org-1", name: f.name, status: "running", cores: 4, memory: 16,
          error_message: null, last_error_at: null, started_at: now, created_at: now, updated_at: now,
        },
        session: {
          id: SESSION[lane], agent_id: f.id, user_id: "user-1", title: `${f.name} SDR orchestrator`,
          token_used: 1, token_max: 200_000, tool_call_count: 1, active_orchestrator_skill_id: "skill-sdr",
          created_at: now, updated_at: now,
        },
        session_error: null, metrics: null, message: null,
      };
    }),
  } as unknown as FleetSnapshot;
}

interface JhCall { method: string; href: string; path: string; auth: string | null; ctype: string | null; body?: string }

/** By-origin recording JetHatch stub (POST -> 201 {id:"msg-N"}). */
function stubJethatch(): { calls: JhCall[] } {
  const calls: JhCall[] = [];
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    if (!url.hostname.endsWith("jethatch.example")) return previous(input as RequestInfo, init);
    const headers = new Headers(init?.headers);
    calls.push({
      method: (init?.method ?? "GET").toUpperCase(), href: url.href, path: url.pathname,
      auth: headers.get("Authorization"), ctype: headers.get("Content-Type"),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if ((init?.method ?? "GET").toUpperCase() !== "POST") throw new Error("unexpected JetHatch " + init?.method);
    return new Response(JSON.stringify({ id: "msg-" + calls.length }), {
      status: 201, headers: { "Content-Type": "application/json" },
    });
  });
  return { calls };
}

const BODY = "## Inbound-reply handling — effective immediately\n1. Answer every reply within the cycle.\n2. Never cap-lock a thread that has a reply.\tΩ €";

/** spec §6.3, written out literally (not via frameDirective) so the framing is pinned. */
function framed(id: number, iso: string, body = BODY): string {
  return `[Outbound Deck directive #D-${id} · from ${ADMIN} · ${iso}]\n` +
    "Apply the following operating rules to the SDR process from now on. Acknowledge in this session, then continue your current cycle.\n" +
    "—\n" + body;
}

let h: AuthHarness;
let admin: string;
let pd: AcCall[];
let jh: { calls: JhCall[] };
let clock = T0;

async function setClock(t: number): Promise<void> {
  clock = t;
  vi.setSystemTime(new Date(t));
  // Keep the snapshot fresh (< 15 min) at the new time.
  await recordFleet(h.env, healthySnapshot(new Date(t)), new Date(t));
}

/** Past the 10-minute cooldown for every lane. */
const advance = () => setClock(clock + 11 * MIN);

interface DirectiveRow { id: number; author: string; created_at: string; target_mode: string; targets_json: string; body: string; message: string; delivered: number; failed: number; skipped: number }
interface DeliveryRow { directive_id: number; agent_id: string; agent_name: string; lane: string; session_id: string | null; ok: number; skipped: number; error: string | null; message_id: string | null; sent_at: string }

async function directive(id: number): Promise<DirectiveRow> {
  return (await h.env.DB.prepare("SELECT * FROM sdr_directives WHERE id = ?").bind(id).first<DirectiveRow>())!;
}
async function deliveries(id: number): Promise<DeliveryRow[]> {
  return (await h.env.DB.prepare(
    "SELECT directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at FROM sdr_directive_deliveries WHERE directive_id = ? ORDER BY sent_at, rowid",
  ).bind(id).all<DeliveryRow>()).results ?? [];
}

const base = () => (h.env.JETHATCH_API_BASE || JETHATCH_API_BASE_DEFAULT);
const urlFor = (lane: Lane) => `${base()}/chat/sessions/${SESSION[lane]}/messages`;

/**
 * POSTs one directive and asserts, for the lanes expected to be delivered (in
 * lane order): one POST each, exact URL/headers/body, and the ledger rows.
 */
async function sendAndCheck(targets: unknown, expectLanes: Lane[], expectStored: { mode: string; json: string }) {
  const before = jh.calls.length;
  const iso = new Date(clock).toISOString();
  const res = await h.api("POST", "/api/directives", {
    cookie: admin, body: JSON.stringify({ body: BODY, targets, confirmed: true }),
  });
  expect(res.status).toBe(200);
  const out = await res.json() as { directive_id: number };
  const id = out.directive_id;
  expect(out).toMatchObject({ ok: true, recorded: true, directive_id: id, delivered: expectLanes.length, failed: 0, skipped: 0 });

  const posts = jh.calls.slice(before);
  const message = framed(id, iso);
  // Exactly one POST per requested lane, to that lane's orchestrator session, in lane order.
  expect(posts.map((p) => p.href)).toEqual(expectLanes.map(urlFor));
  for (const p of posts) {
    expect(p.method).toBe("POST");
    expect(p.auth).toBe(`Bearer ${JETHATCH_KEY}`);
    expect(p.ctype).toBe("application/json");
    expect(p.body).toBe(JSON.stringify({ content: message })); // byte-exact wire body
  }

  const row = await directive(id);
  expect(row).toMatchObject({
    author: ADMIN, created_at: iso, target_mode: expectStored.mode, targets_json: expectStored.json,
    body: BODY, message, delivered: expectLanes.length, failed: 0, skipped: 0,
  });

  const ledger = await deliveries(id);
  expect(ledger).toEqual(expectLanes.map((lane, i) => ({
    directive_id: id, agent_id: FLEET[lane].id, agent_name: FLEET[lane].name, lane,
    session_id: SESSION[lane], ok: 1, skipped: 0, error: null,
    message_id: `msg-${before + i + 1}`, sent_at: new Date(clock).toISOString(), // F87: real time; only Date is faked
  })));
  return id;
}

beforeEach(async () => {
  h = await createAuthHarness();
  h.env.JETHATCH_API_KEY = JETHATCH_KEY;
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_KEY;
  admin = await h.sessionFor(await h.seedUser({ email: ADMIN, role: "admin", client_id: null }));
  vi.useFakeTimers({ toFake: ["Date"] });
  pd = stubPipedrive();
  jh = stubJethatch();
  await setClock(T0);
});

afterEach(async () => {
  vi.useRealTimers();
  await h.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SLOW = 60_000;

describe("DIR-U-025: selected targets post to exactly those lanes and are stored as requested", () => {
  it("DIR-U-025: ['westi'] -> one POST to Westi's orchestrator session; byte-exact framed body; stored ['westi'] selected", async () => {
    const id = await sendAndCheck(["westi"], ["westi"], { mode: "selected", json: '["westi"]' });
    expect(id).toBe(1);
    // Fully literal pin of the first message on the wire (no helper involved).
    expect(jh.calls[0].href).toBe("https://app.jethatch.example/api/v1/chat/sessions/sess-orch-westi/messages");
    expect(jh.calls[0].body).toBe(
      '{"content":"[Outbound Deck directive #D-1 · from qa-admin-025@westpeak.example · 2026-10-02T15:10:00.000Z]\\n' +
      'Apply the following operating rules to the SDR process from now on. Acknowledge in this session, then continue your current cycle.\\n' +
      '—\\n## Inbound-reply handling — effective immediately\\n1. Answer every reply within the cycle.\\n2. Never cap-lock a thread that has a reply.\\tΩ €"}',
    );
    expect(jh.calls).toHaveLength(1);
    expect(pd).toEqual([]);
  }, SLOW);

  it("DIR-U-025 AC: ['westi','plqi'] -> exactly 2 posts (westi, plqi); target_mode 'selected', targets_json '[\"westi\",\"plqi\"]'", async () => {
    await sendAndCheck(["westi", "plqi"], ["westi", "plqi"], { mode: "selected", json: '["westi","plqi"]' });
    expect(jh.calls).toHaveLength(2);
  }, SLOW);

  it("DIR-U-025: ['plqi','bry'] -> 2 posts, plqi then bry; the ledger stamps each when its post resolved (F87)", async () => {
    await sendAndCheck(["plqi", "bry"], ["plqi", "bry"], { mode: "selected", json: '["plqi","bry"]' });
    expect(jh.calls.map((c) => c.path)).toEqual([
      "/api/v1/chat/sessions/sess-orch-plqi/messages", "/api/v1/chat/sessions/sess-orch-bry/messages",
    ]);
  }, SLOW);

  it("DIR-U-025: every ordered pair of the six lanes (30 sends) -> exactly those two sessions, lane order on the wire, request order in storage", async () => {
    let n = 0;
    for (const a of LANES) {
      for (const b of LANES) {
        if (a === b) continue;
        if (n++ > 0) {
          // 60 deliveries would cross DIRECTIVE_DAILY_CAP (20); each pair's ledger is
          // asserted inside sendAndCheck, then cleared so cap/cooldown don't interfere.
          await h.env.DB.prepare("DELETE FROM sdr_directive_deliveries").run();
          await setClock(clock + MIN);
        }
        const inLaneOrder = LANES.filter((l) => l === a || l === b);
        await sendAndCheck([a, b], inLaneOrder, { mode: "selected", json: JSON.stringify([a, b]) });
      }
    }
    expect(n).toBe(30);
    expect(jh.calls).toHaveLength(60);
    // Each lane received exactly 10 posts (it is in 10 of the 30 ordered pairs).
    for (const l of LANES) expect(jh.calls.filter((c) => c.path.includes(`/sess-orch-${l}/`))).toHaveLength(10);
  }, 240_000);

  it("DIR-U-025: 'all' -> 6 posts in lane order; stored target_mode 'all', targets_json '\"all\"' (literal, not expanded)", async () => {
    await sendAndCheck("all", [...LANES], { mode: "all", json: '"all"' });
    expect(jh.calls).toHaveLength(6);
  }, SLOW);

  it("DIR-U-025: an explicit list of all six (reverse order) -> same 6 sessions as 'all', lane order; stored as the requested list, 'selected'", async () => {
    const reversed = [...LANES].reverse();
    await sendAndCheck(reversed, [...LANES], { mode: "selected", json: JSON.stringify(reversed) });
    await advance();
    await sendAndCheck("all", [...LANES], { mode: "all", json: '"all"' });
    expect(jh.calls.slice(0, 6).map((c) => c.href)).toEqual(jh.calls.slice(6).map((c) => c.href));
  }, SLOW);

  it("DIR-U-025 AC: duplicates are not double-sent -- ['Westi','westi'], ['westi','westi'], ['plqi','PLQI','bry','plqi'] (clock advanced past cooldown)", async () => {
    await sendAndCheck(["Westi", "westi"], ["westi"], { mode: "selected", json: '["westi"]' });
    await advance();
    await sendAndCheck(["westi", "westi"], ["westi"], { mode: "selected", json: '["westi"]' });
    await advance();
    await sendAndCheck(["plqi", "PLQI", "bry", "plqi"], ["plqi", "bry"], { mode: "selected", json: '["plqi","bry"]' });
    await advance();
    await sendAndCheck(["BRY", "Westi"], ["westi", "bry"], { mode: "selected", json: '["bry","westi"]' });
    expect(jh.calls.map((c) => c.path.split("/")[5])).toEqual([
      "sess-orch-westi", "sess-orch-westi", "sess-orch-plqi", "sess-orch-bry", "sess-orch-westi", "sess-orch-bry",
    ]);
  }, SLOW);

  it("DIR-U-025 AC: a selected lane on cooldown is skipped while the other sends (delivered 1, skipped 1, plqi 'cooldown')", async () => {
    await sendAndCheck(["plqi"], ["plqi"], { mode: "selected", json: '["plqi"]' });
    await setClock(clock + 5 * MIN); // plqi still on cooldown, westi free
    const before = jh.calls.length;
    const iso = new Date(clock).toISOString();
    const res = await h.api("POST", "/api/directives", {
      cookie: admin, body: JSON.stringify({ body: BODY, targets: ["westi", "plqi"], confirmed: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, recorded: true, directive_id: 2, delivered: 1, failed: 0, skipped: 1 });
    expect(jh.calls.slice(before).map((c) => c.href)).toEqual([urlFor("westi")]);
    expect(jh.calls[before].body).toBe(JSON.stringify({ content: framed(2, iso) }));
    expect(await directive(2)).toMatchObject({ target_mode: "selected", targets_json: '["westi","plqi"]', delivered: 1, failed: 0, skipped: 1 });
    expect(await deliveries(2)).toEqual([
      { directive_id: 2, agent_id: FLEET.westi.id, agent_name: "Westi", lane: "westi", session_id: SESSION.westi,
        ok: 1, skipped: 0, error: null, message_id: "msg-2", sent_at: iso },
      // F58 (fix round 4): a skipped delivery names no session -- the ledger
      // records a session only when it was posted to.
      { directive_id: 2, agent_id: FLEET.plqi.id, agent_name: "plqi", lane: "plqi", session_id: null,
        ok: 0, skipped: 1, error: "cooldown", message_id: null, sent_at: new Date(clock).toISOString() },
    ]);
  }, SLOW);

  it("DIR-U-025: GET /api/directives history shows the same targets, mode, message and per-agent session ids for each send", async () => {
    const sends: { targets: unknown; lanes: Lane[]; mode: string; stored: unknown }[] = [
      { targets: ["westi"], lanes: ["westi"], mode: "selected", stored: ["westi"] },
      { targets: ["plqi", "bry"], lanes: ["plqi", "bry"], mode: "selected", stored: ["plqi", "bry"] },
      { targets: ["bry", "Westi", "westi"], lanes: ["westi", "bry"], mode: "selected", stored: ["bry", "westi"] },
      { targets: "all", lanes: [...LANES], mode: "all", stored: "all" },
    ];
    const ids: number[] = [];
    const isos: string[] = [];
    for (const [i, s] of sends.entries()) {
      if (i > 0) await advance();
      isos.push(new Date(clock).toISOString());
      ids.push(await sendAndCheck(s.targets, s.lanes, { mode: s.mode, json: JSON.stringify(s.stored) }));
    }
    const res = await h.api("GET", "/api/directives", { cookie: admin });
    expect(res.status).toBe(200);
    const list = await res.json() as { history: Array<Record<string, unknown> & { deliveries: DeliveryRow[] }> };
    expect(list.history.map((d) => d.id)).toEqual([...ids].reverse()); // newest first
    for (const [i, s] of sends.entries()) {
      const hist = list.history.find((d) => d.id === ids[i])!;
      expect(hist).toMatchObject({
        author: ADMIN, created_at: isos[i], target_mode: s.mode, targets: s.stored, body: BODY,
        message: framed(ids[i], isos[i]), delivered: s.lanes.length, failed: 0, skipped: 0,
      });
      // history orders deliveries by agent_name; compare as sets keyed by lane.
      const got = hist.deliveries.map((d) => [d.lane, d.session_id, d.agent_id, d.ok]).sort();
      const want = s.lanes.map((l) => [l, SESSION[l], FLEET[l].id, 1]).sort();
      expect(got).toEqual(want);
    }
    // GET is D1-only: still exactly the POSTs we made, nothing else upstream.
    expect(jh.calls.every((c) => c.method === "POST")).toBe(true);
    expect(jh.calls).toHaveLength(1 + 2 + 2 + 6);
  }, SLOW);
});
