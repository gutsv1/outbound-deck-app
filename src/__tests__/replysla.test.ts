// Reply-SLA endpoint (2026-10-28): POST /api/ingest/reply-sla through the
// real router. The pinned behaviours:
//   - bearer gate identical to the other ingest routes (fail closed, 405 not 401)
//   - warm replies stamp a 60-min deadline row and (with a lane session
//     sample) ping the lane via postSessionMessage
//   - non-warm replies are 'skipped' rows with the reason, no ping
//   - exact-once on replay: a duplicate webhook changes nothing
//   - markAnswered closes open/overdue rows with latency; later replies stay open
//   - the SLA tick flips past-deadline open rows to overdue and alerts, but
//     only Slack-pages for the alert workspaces (SalesCanyon by default)
//   - 10-30 fixes: courtesy openers with an ask stay warm, uuid-based close,
//     re-delivery dedupe across email ids/workspaces, bryt -> bry

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ptToUtcIso, ymd } from "./helpers/ptslots";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { handleSendReply } from "../sendreply";
import { markAnswered, runSendNowTick, runSlaTick } from "../replysla";
import type { Env } from "../types";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  // Seed Westi's newest run sample so the lane lookup finds a running agent
  // with a session (the ping path).
  await h.env.DB.prepare(
    "INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id, agent_name, agent_status) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind("8171164c-3a44-451b-a43c-36001de07dfd", new Date().toISOString(), 0.0, new Date().toISOString(), "sess-westi", "Westi", "running").run();
});

afterEach(async () => {
  await h.dispose();
});

const post = (body: unknown, auth: string | null = `Bearer ${TOKEN}`) =>
  h.fetch(
    new Request("https://outbound-deck.test/api/ingest/reply-sla", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    }),
  );

const WARM = {
  workspace: "westpeak",
  lead_email: "lead@example.com",
  email_id: "em-123",
  received_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  subject: "Re: quick question",
  body_text: "Sounds good, can you send me the details and a demo link?",
};

const rows = async () =>
  (await h.env.DB.prepare("SELECT * FROM sdr_reply_deadlines ORDER BY id").all<Record<string, unknown>>()).results ?? [];

describe("reply-sla auth + routing", () => {
  it("fails closed on an unset secret", async () => {
    const closed = await createHarness(false);
    try {
      const res = await closed.fetch(new Request("https://outbound-deck.test/api/ingest/reply-sla", { method: "POST", body: "{}" }));
      expect(res.status).toBe(403);
      const rej = await closed.rejections();
      expect(rej).toHaveLength(1);
      expect(rej[0].route).toBe("reply-sla");
    } finally {
      await closed.dispose();
    }
  });

  it("GET answers the handler's 405, not the gate's 401", async () => {
    const res = await h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-sla", { method: "GET" }));
    expect(res.status).toBe(405);
    expect(((await res.json()) as { error: string }).error).toBe("method_not_allowed");
  });

  it("missing required fields answers 400 and writes nothing", async () => {
    const res = await post({ workspace: "westpeak" });
    expect(res.status).toBe(400);
    expect(await rows()).toHaveLength(0);
  });

  it("an invalid received_at answers 400", async () => {
    const res = await post({ ...WARM, received_at: "not-a-date" });
    expect(res.status).toBe(400);
  });

  it("an epoch-ms received_at is accepted", async () => {
    const res = await post({ ...WARM, received_at: Date.now() - 60_000 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { warm: boolean }).warm).toBe(true);
  });
});

describe("reply-sla classification + deadline", () => {
  it("a warm reply stamps an open row with a +60min deadline and pings the lane", async () => {
    const res = await post(WARM);
    const body = (await res.json()) as { ok: boolean; warm: boolean; lane: string | null; pinged: boolean };
    expect(body.ok).toBe(true);
    expect(body.warm).toBe(true);
    expect(body.lane).toBe("westi");
    expect(body.pinged).toBe(false); // no JetHatch key in the test env -> ping fails closed, row still written
    const rs = await rows();
    expect(rs).toHaveLength(1);
    const r = rs[0];
    expect(r.state).toBe("open");
    expect(r.lane).toBe("westi");
    expect(Date.parse(r.deadline_at as string) - Date.parse(r.received_at as string)).toBe(60 * 60_000);
    expect(r.ping_error).toBeTruthy();
  });

  it("an auto-reply is skipped with the reason and never pinged", async () => {
    const res = await post({ ...WARM, body_text: "I am out of the office until Monday with limited access to email." });
    const body = (await res.json()) as { warm: boolean; reason: string };
    expect(body.warm).toBe(false);
    expect(body.reason).toBe("auto_or_no_or_bulk");
    const rs = await rows();
    expect(rs).toHaveLength(1);
    expect(String(rs[0].state)).toBe("skipped");
    expect(String(rs[0].preview)).toContain("skipped:auto_or_no_or_bulk");
  });

  it("a hard no is skipped", async () => {
    await post({ ...WARM, body_text: "No thanks, we are not interested at this time." });
    const rs = await rows();
    expect(String(rs[0].state)).toBe("skipped");
  });

  it("a bulk/newsletter reply is skipped even with a question mark", async () => {
    await post({ ...WARM, body_text: "Our 20% off sale starts today! Click here to view it in your browser. Questions?" });
    const rs = await rows();
    expect(String(rs[0].state)).toBe("skipped");
  });

  it("a blank or signature-only body is skipped", async () => {
    await post({ ...WARM, body_text: "Best regards, John" });
    const rs = await rows();
    expect(String(rs[0].state)).toBe("skipped");
  });

  it("a denylisted domain is skipped", async () => {
    await post({ ...WARM, lead_email: "someone@itanopu-masil.example", body_text: "Yes, I am interested in a demo. When are you available?" });
    const rs = await rows();
    expect(String(rs[0].state)).toBe("skipped");
  });

  it("a workspace with no lane maps lane=null with 202-style ok", async () => {
    const res = await post({ ...WARM, workspace: "salescanyon_ws3" });
    const body = (await res.json()) as { ok: boolean; lane: string | null };
    expect(body.ok).toBe(true);
    expect(body.lane).toBeNull();
    const rs = await rows();
    expect(String(rs[0].state)).toBe("open");
    expect(String(rs[0].ping_error)).toBe("no_lane_for_workspace");
  });

  it("a replay of the same webhook dedupes to the first row", async () => {
    await post(WARM);
    const second = await post({ ...WARM, body_text: "totally different body that would classify the same" });
    expect(((await second.json()) as { duplicate: boolean }).duplicate).toBe(true);
    const rs = await rows();
    expect(rs).toHaveLength(1);
  });

  it("a second email from the same lead 20+ min later gets its own row", async () => {
    await post(WARM);
    await post({ ...WARM, email_id: "em-456", received_at: new Date(Date.parse(WARM.received_at) + 20 * 60_000).toISOString() });
    const rs = await rows();
    expect(rs).toHaveLength(2);
  });

  it("a webhook re-delivery with a NEW email id and another workspace dedupes (10-29 storm)", async () => {
    await post(WARM);
    const again = await post({ ...WARM, workspace: "bryt", email_id: "em-redelivered", received_at: new Date(Date.parse(WARM.received_at) + 40_000).toISOString() });
    expect(((await again.json()) as { duplicate: boolean }).duplicate).toBe(true);
    expect(await rows()).toHaveLength(1);
  });

  it("a courtesy opener with an explicit ask is warm (House of Aureon / Kavati)", async () => {
    const res = await post({ ...WARM, body_text: "Thank you for reaching out, could you please send more information about how this works for our studio?" });
    expect(((await res.json()) as { warm: boolean }).warm).toBe(true);
  });

  it("a courtesy acknowledgement with no ask is still skipped", async () => {
    const res = await post({ ...WARM, body_text: "Thank you for contacting us. Our team will get back to you as soon as possible." });
    expect(((await res.json()) as { warm: boolean }).warm).toBe(false);
  });

  it("autoresponders that direct US (\"please call\", \"please provide\") stay skipped", async () => {
    for (const body_text of [
      "Thank you for contacting Oxfordshire Stoves & Interiors. We are busy, replies may take longer. We will get back to you as soon as we can. If urgent, please call the showroom.",
      "Hey there! Thank you for contacting our Customer Services Team. Your email is very important to us, and we aim to get back to you as soon as possible. Please provide us with your order number.",
    ]) {
      const res = await post({ ...WARM, email_id: `em-${body_text.length}`, lead_email: `${body_text.length}@example.com`, body_text });
      expect(((await res.json()) as { warm: boolean }).warm).toBe(false);
    }
  });

  it("a hard auto-reply marker beats an ask", async () => {
    const res = await post({ ...WARM, body_text: "Thank you for your email. I am out of the office until Monday; could you please send it again then?" });
    expect(((await res.json()) as { warm: boolean }).warm).toBe(false);
  });

  it("the bryt workspace maps to Bry", async () => {
    const res = await post({ ...WARM, workspace: "bryt" });
    expect(((await res.json()) as { lane: string | null }).lane).toBe("bry");
  });
});

describe("markAnswered + SLA tick", () => {
  it("markAnswered closes an open deadline with latency recorded", async () => {
    await post(WARM);
    const sentAt = new Date(Date.parse(WARM.received_at) + 12 * 60_000);
    await markAnswered(h.env, WARM.lead_email, null, sentAt);
    const rs = await rows();
    expect(String(rs[0].state)).toBe("answered");
    expect(Math.round(Number(rs[0].latency_min))).toBe(12);
    expect(rs[0].answered_at).toBeTruthy();
  });

  it("markAnswered leaves a LATER reply open (a send cannot answer a future reply)", async () => {
    await post(WARM);
    const later = new Date(Date.parse(WARM.received_at) + 45 * 60_000);
    await post({ ...WARM, email_id: "em-789", received_at: later.toISOString() });
    await markAnswered(h.env, WARM.lead_email, null, later);
    const rs = await rows();
    const byId = new Map(rs.map((r) => [r.email_id as string, r]));
    expect(String(byId.get("em-123")!.state)).toBe("answered");
    expect(String(byId.get("em-789")!.state)).toBe("open");
  });

  it("markAnswered is a no-op for an unknown lead and never throws", async () => {
    await expect(markAnswered(h.env, "nobody@nowhere.test", "no-such-uuid", new Date())).resolves.toBeUndefined();
    expect(await rows()).toHaveLength(0);
  });

  it("markAnswered closes by reply_to_uuid alone, plus the lead's earlier replies", async () => {
    const first = new Date(Date.now() - 90 * 60_000);
    await post({ ...WARM, email_id: "em-old", received_at: first.toISOString() });
    await post(WARM); // em-123, 5 min ago
    await markAnswered(h.env, null, "em-123", new Date());
    const rs = await rows();
    expect(rs.map((r) => String(r.state))).toEqual(["answered", "answered"]);
  });

  it("markAnswered with a uuid no deadline carries closes nothing", async () => {
    await post(WARM);
    await markAnswered(h.env, null, "uuid-unknown", new Date());
    expect(String((await rows())[0].state)).toBe("open");
  });

  it("the tick flips a past-deadline open row to overdue (once)", async () => {
    const received = new Date(Date.now() - 70 * 60_000);
    await post({ ...WARM, workspace: "salescanyon", received_at: received.toISOString() });
    await post({ ...WARM, workspace: "westpeak", lead_email: "other@example.com", email_id: "em-wp", received_at: received.toISOString() });
    const alerts: string[] = [];
    const env = { ...h.env, SLACK_WEBHOOK_URL: "https://slack.test/hook" } as Env;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.startsWith("https://slack.test/hook")) {
        alerts.push(JSON.parse(String(init?.body ?? "{}")).text);
        return new Response("ok");
      }
      return new Response("{}");
    });
    try {
      await runSlaTick(env);
      // Both rows flip; only the SalesCanyon one pages (Abe's scope).
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("salescanyon");
      expect(alerts[0]).toContain("70 min old");
      let rs = await rows();
      expect(rs.map((r) => String(r.state))).toEqual(["overdue", "overdue"]);
      // A second tick does NOT re-alert: the state flip is the dedupe.
      await runSlaTick(env);
      expect(alerts).toHaveLength(1);
      // ...and markAnswered still closes an overdue row.
      await markAnswered(h.env, WARM.lead_email, null, new Date(received.getTime() + 80 * 60_000));
      rs = await rows();
      expect(String(rs[0].state)).toBe("answered");
      expect(Math.round(Number(rs[0].latency_min))).toBe(80);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("send-reply marks the deadline answered", () => {
  it("a successful send-reply closes the deadline by reply_to_uuid (no lead_email, as the lanes call it)", async () => {
    await post(WARM);
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
      const ok = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
      if (url.hostname === "api.instantly.ai" && url.pathname === "/api/v2/emails/reply") return ok({ id: "em-x" });
      if (url.hostname === "api.instantly.ai" && /^\/api\/v2\/emails\/[^/]+$/.test(url.pathname) && (init?.method ?? "GET") === "GET") return ok({ error: "not_found" }, 404); // R4/Q3: the send-reply guard fallback lookup, never the real network
      if (url.hostname === "api.calendly.com") {
        if (url.pathname === "/users/me") return ok({ resource: { current_organization: "O" } });
        if (url.pathname === "/event_types") return ok({ collection: [{ uri: "ET", duration: 30, scheduling_url: "https://calendly.com/demos-example/pick-a-time-for-a-demo", locations: [] }], pagination: { next_page: null } });
        if (url.pathname === "/event_type_available_times") return ok({ collection: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ status: "available", start_time: ptToUtcIso(ymd(new Date(Date.now() + d * 86400_000)), 10) })) });
      }
      // 2026-11-12 existing-customer guard: no person, never the real network.
      if (url.hostname.endsWith("pipedrive.com") && url.pathname.endsWith("/persons/search")) return ok({ success: true, data: { items: [] } });
      if (url.hostname.endsWith("pipedrive.com") && /\/deals\/\d+$/.test(url.pathname)) return ok({ success: true, data: { id: 1, user_id: { id: 1000107 }, status: "open" } });
      return previous(input, init);
    });
    try {
      (h.env as unknown as Record<string, string>).INSTANTLY_KEY_WESTPEAK = "inst-key";
      const sent = await handleSendReply(
        new Request("https://outbound-deck.test/api/ingest/send-reply", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({
            agent: "westi", deal_id: 800153, workspace: "westpeak",
            reply_to_uuid: "em-123", eaccount: "ann@westpeak.example", subject: "Re: quick question",
            body_text: "Here are the details, happy to walk you through a demo.",
            inbound: "Sounds good, can you send me the details and a demo link?",
          }),
        }),
        h.env,
      );
      expect(((await sent.json()) as { sent: boolean }).sent).toBe(true);
      const rs = await rows();
      expect(String(rs[0].state)).toBe("answered");
      expect(Number(rs[0].latency_min)).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("SalesCanyon 15-20 min rule (2026-11-25)", () => {
  const SC = { ...WARM, workspace: "salescanyon", lead_email: "sc@example.com", email_id: "em-sc" };
  const seedSaleout = () =>
    h.env.DB.prepare(
      "INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id, agent_name, agent_status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind("agent-saleout", new Date().toISOString(), 0.0, new Date().toISOString(), "sess-saleout", "Saleout", "running").run();
  const withPings = async (fn: (sent: string[]) => Promise<void>) => {
    h.env.JETHATCH_API_KEY = "test-jethatch-key";
    const sent: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/chat/sessions/sess-saleout/messages")) sent.push(JSON.parse(String(init?.body ?? "{}")).content);
      return new Response(JSON.stringify({ id: "m1" }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    try { await fn(sent); } finally { spy.mockRestore(); }
  };

  it("stamps a 30-min deadline and tells the lane 15-20; other workspaces keep 60", async () => {
    await seedSaleout();
    await withPings(async (sent) => {
      await post(SC);
      await post(WARM);
      const rs = await rows();
      expect(Date.parse(rs[0].deadline_at as string) - Date.parse(rs[0].received_at as string)).toBe(30 * 60_000);
      expect(Date.parse(rs[1].deadline_at as string) - Date.parse(rs[1].received_at as string)).toBe(60 * 60_000);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("send 15-20 min after the lead wrote");
      expect(sent[0]).toContain("never sooner than 15");
    });
  });

  it("send-now ping fires once at minute 15, not before, not for answered or other workspaces", async () => {
    await seedSaleout();
    await withPings(async (sent) => {
      const t0 = Date.parse(SC.received_at);
      await post(SC);
      await post(WARM);
      sent.length = 0;
      await runSendNowTick(h.env, new Date(t0 + 14 * 60_000));
      expect(sent).toHaveLength(0);
      await runSendNowTick(h.env, new Date(t0 + 15 * 60_000));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("sc@example.com");
      await runSendNowTick(h.env, new Date(t0 + 16 * 60_000));
      expect(sent).toHaveLength(1);
      expect((await rows())[0].send_pinged_at).toBeTruthy();
      expect((await rows())[1].send_pinged_at).toBeNull();

      await post({ ...SC, lead_email: "done@example.com", email_id: "em-done" });
      await markAnswered(h.env, "done@example.com", null, new Date(t0 + 5 * 60_000));
      sent.length = 0; // drop the first-ping the ingest just sent
      await runSendNowTick(h.env, new Date(t0 + 20 * 60_000));
      expect(sent).toHaveLength(0);
    });
  });
});

