// SDR-U-001..029 for TASK-004-001 -- POST /api/ingest/sdr-event through the
// real router: route order, the fail-closed bearer, unknown-key tolerance,
// the 202-and-count drops, and exactly-once on replay.
//
// The exactly-once cases are the point of the file. The agents post with
// `|| true` and retry on timeout, so a replay is the common shape; what is
// pinned is that the SECOND delivery writes nothing and moves nothing, and
// that this holds even when the server would otherwise increment (SDR-U-018).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHarness,
  cycleEvent,
  dealEvent,
  sdrEventRequest,
  TOKEN,
  type Harness,
} from "./helpers/harness";
import { createAuthHarness } from "./helpers/auth";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

const post = (body: unknown, auth?: string | null) => h.fetch(sdrEventRequest(body, auth));

describe("route order and auth (SDR-U-001..008)", () => {
  it("SDR-U-001: a valid bearer with no session cookie reaches the handler", async () => {
    const res = await post(dealEvent(800153, "fu_sent", { fu_count: 2 }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.applied).toBe(true);
    expect(await h.dealEvents(800153)).toHaveLength(1);
  });

  it("SDR-U-002: GET is the handler's 405, not the gate's 401", async () => {
    const res = await h.fetch(sdrEventRequest(null, `Bearer ${TOKEN}`, "GET"));
    expect(res.status).toBe(405);
    expect(((await res.json()) as { error: string }).error).toBe("method_not_allowed");
  });

  it("SDR-U-003: fails closed when the secret is unset", async () => {
    const closed = await createHarness(false);
    try {
      const res = await closed.fetch(sdrEventRequest(dealEvent(1, "fu_sent")));
      expect(res.status).toBe(403);
      expect(await closed.dealEvents()).toHaveLength(0);
      const rej = await closed.rejections();
      expect(rej).toHaveLength(1);
      expect(rej[0].route).toBe("sdr-event");
      expect(String(rej[0].last_detail)).toContain("secret_unset");
    } finally {
      await closed.dispose();
    }
  });

  it("SDR-U-004/005/006: absent, not-bearer, prefix and superstring are all 403", async () => {
    for (const auth of [null, "Basic abc", `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${TOKEN}x`]) {
      const res = await post(dealEvent(1, "fu_sent"), auth);
      expect(res.status).toBe(403);
    }
    expect(await h.dealEvents()).toHaveLength(0);
  });

  it("SDR-U-007: bad bearer AND malformed body is still 403, never 400", async () => {
    const res = await post("not json", "Bearer wrong");
    expect(res.status).toBe(403);
  });

  it("SDR-U-008: non-JSON and non-object bodies are 400 invalid_json, counted", async () => {
    expect((await post("not json")).status).toBe(400);
    expect((await post([1, 2])).status).toBe(400);
    expect(await h.dealEvents()).toHaveLength(0);
    expect((await h.rejections()).some((r) => r.code === "invalid_json")).toBe(true);
  });
});

describe("tolerance and drops (SDR-U-009..016, 022..026)", () => {
  it("SDR-U-009: unknown keys are ignored and land only in raw", async () => {
    const extra: Record<string, unknown> = {};
    for (let i = 0; i < 15; i += 1) extra[`unknown_${i}`] = { nested: [i, { deep: true }] };
    const res = await post(dealEvent(1, "fu_sent", extra));
    expect(res.status).toBe(200);
    const [row] = await h.dealEvents(1);
    expect(String(row.raw)).toContain("unknown_14");
    expect(Object.keys(row)).not.toContain("unknown_0");
  });

  it("SDR-U-010: unknown agent is 202 ignored, counted, writes nothing", async () => {
    const res = await post(dealEvent(1, "fu_sent", { agent: "warren" }));
    expect(res.status).toBe(202);
    expect(((await res.json()) as { ignored: string }).ignored).toBe("unknown_agent");
    expect(await h.dealEvents()).toHaveLength(0);
    const rej = await h.rejections();
    expect(rej[0].code).toBe("unknown_agent");
    expect(String(rej[0].last_detail)).toContain("warren");
  });

  it("SDR-U-011: an inactive lane is unknown_agent", async () => {
    await h.env.DB.prepare("UPDATE sdr_lanes SET active = 0 WHERE key = 'plqi'").run();
    const res = await post(dealEvent(1, "fu_sent", { agent: "plqi" }));
    expect(res.status).toBe(202);
  });

  it("SDR-U-012: an unknown action is stored as other with the original in raw", async () => {
    await post(dealEvent(1, "scenario_q"));
    const [row] = await h.dealEvents(1);
    expect(row.action).toBe("other");
    expect(String(row.raw)).toContain("scenario_q");
    const [deal] = await h.deals();
    expect(deal.last_action).toBe("other");
    expect(deal.status).toBe("open");
  });

  it("SDR-U-013/014: unknown kind and missing/bad deal_id are 202", async () => {
    expect(((await (await post(dealEvent(1, "x", { kind: "foo" }))).json()) as { ignored: string }).ignored).toBe("unknown_kind");
    for (const deal_id of [undefined, "abc", -4]) {
      const res = await post({ ...dealEvent(1, "fu_sent"), deal_id });
      expect(res.status).toBe(202);
      expect(((await res.json()) as { ignored: string }).ignored).toBe("deal_id_required");
    }
  });

  it("SDR-U-015/016: a numeric-string deal_id and an upper-case agent are accepted", async () => {
    const res = await post(dealEvent(800153, "fu_sent", { deal_id: "800153", agent: "WESTI" }));
    expect(res.status).toBe(200);
    const [deal] = await h.deals();
    expect(deal.deal_id).toBe(800153);
    expect(deal.lane).toBe("westi");
  });

  it("SDR-U-022: a far-future occurred_at is clamped to receipt time", async () => {
    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    await post(dealEvent(1, "fu_sent", { occurred_at: future }));
    const [row] = await h.dealEvents(1);
    expect(Date.parse(String(row.occurred_at))).toBeLessThan(Date.now() + 60_000);
  });

  it("SDR-U-023/024: note and raw are capped; the bearer never lands anywhere", async () => {
    const res = await post(dealEvent(1, "fu_sent", { note: "n".repeat(2000), pad: "p".repeat(20000) }));
    expect(res.status).toBe(200);
    const [row] = await h.dealEvents(1);
    expect(String(row.note)).toHaveLength(500);
    expect(String(row.raw).length).toBeLessThanOrEqual(8192);
    expect(String(row.raw)).not.toContain(TOKEN);
  });

  it("SDR-U-025/026: cycle events keep integer counters and touch no deal", async () => {
    const res = await post(cycleEvent("bry", { cycle: { phase1: "lots", queue_added: 14, weird: 3, budget_guard: true } }));
    expect(res.status).toBe(200);
    const [row] = await h.dealEvents();
    expect(row.deal_id).toBeNull();
    expect(JSON.parse(String(row.cycle_json))).toEqual({ queue_added: 14, weird: 3, budget_guard: true });
    expect(await h.deals()).toHaveLength(0);
    const bare = await post(cycleEvent("bry", { cycle: undefined }));
    expect(((await bare.json()) as { applied: boolean }).applied).toBe(true);
    expect((await h.dealEvents())[1].cycle_json).toBe("{}");
  });
});

describe("exactly-once (SDR-U-017..020, 027, 028)", () => {
  it("SDR-U-017: the same body twice writes once and derives once", async () => {
    const body = dealEvent(800153, "fu_sent", { fu_count: 2 });
    const first = (await (await post(body)).json()) as Record<string, unknown>;
    const second = (await (await post(body)).json()) as Record<string, unknown>;
    expect(first.applied).toBe(true);
    expect(second.deduped).toBe(true);
    expect(await h.dealEvents(800153)).toHaveLength(1);
    const [deal] = await h.deals();
    expect(deal.event_count).toBe(1);
    expect(deal.fu_count).toBe(2);
  });

  it("SDR-U-018: a replayed fu_sent WITHOUT fu_count does not increment", async () => {
    const body = dealEvent(1, "fu_sent");
    await post(body);
    await post(body);
    expect((await h.deals())[0].fu_count).toBe(1);
  });

  it("SDR-U-019/020: derived event_id dedupes with occurred_at, not without", async () => {
    const withAt = { agent: "westi", kind: "deal", deal_id: 5, action: "hold", occurred_at: "2026-09-25T10:00:00Z" };
    await post(withAt);
    expect(((await (await post(withAt)).json()) as { deduped: boolean }).deduped).toBe(true);
    const noAt = { agent: "westi", kind: "deal", deal_id: 6, action: "hold" };
    const a = (await (await post(noAt)).json()) as Record<string, unknown>;
    expect(a.occurred_at_defaulted).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    await post(noAt);
    expect(await h.dealEvents(6)).toHaveLength(2);
  });

  it("SDR-U-027: an out-of-order event is appended but not applied", async () => {
    await post(dealEvent(1, "fu_sent", { event_id: "a", occurred_at: "2026-09-25T12:00:00Z", fu_count: 3 }));
    const res = await post(dealEvent(1, "hold", { event_id: "b", occurred_at: "2026-09-25T11:00:00Z" }));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.applied).toBe(false);
    expect(body.reason).toBe("out_of_order");
    const rows = await h.dealEvents(1);
    expect(rows.find((r) => r.event_id === "b")?.applied).toBe(0);
    const [deal] = await h.deals();
    expect(deal.last_action).toBe("fu_sent");
    expect(deal.hold_reason).toBeNull();
    expect(deal.event_count).toBe(1);
  });

  it("SDR-U-028: a second lane reporting the same deal takes over and is flagged", async () => {
    await post(dealEvent(1, "fu_sent", { occurred_at: "2026-09-25T12:00:00Z" }));
    await post(dealEvent(1, "hold", { agent: "saleout", occurred_at: "2026-09-25T13:00:00Z" }));
    const [deal] = await h.deals();
    expect(deal.lane).toBe("saleout");
    expect(deal.lane_changed_at).toBe("2026-09-25T13:00:00.000Z");
  });
});

describe("counting reaches /api/health (SDR-U-021, GAP-1)", () => {
  it("an unknown_agent drop shows in rejections_24h_by_code", async () => {
    const a = await createAuthHarness();
    try {
      await a.fetch(sdrEventRequest(dealEvent(1, "fu_sent", { agent: "warren" })));
      const admin = await a.sessionFor(await a.seedUser({ email: "t@westpeak.example", role: "admin", client_id: null }));
      const res = await a.api("GET", "/api/health", { cookie: admin });
      const body = (await res.json()) as { rejections_24h_by_code: Record<string, number> };
      expect(body.rejections_24h_by_code.unknown_agent).toBe(1);
    } finally {
      await a.dispose();
    }
  });
});
