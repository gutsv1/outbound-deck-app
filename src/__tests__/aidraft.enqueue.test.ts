// AI reply drafts, automatic trigger: POST /api/ingest/reply-sla
// through the real router. The pinned behaviours:
//   - the ingest response (status, headers, body bytes) and the lane ping are
//     the same with the feature on and off
//   - a qualifying warm reply queues exactly one draft row; a re-post, a
//     concurrent pair and a non-qualifying reply never add one
//   - enqueue never breaks ingest (table missing) and never calls JetHatch's
//     cards endpoint
// Every outbound request is caught by a fetch spy; nothing reaches a network.

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { JH_AGENT, JH_BASE, JH_BOARD, JH_KEY } from "./helpers/jhcards";
import { draftTokenFor, enqueueAiDraft, isAiDraftConfigured, tokenHashFor } from "../aidraft";

const INGEST_TOKEN = "aidraft-test-ingest-token";
const RECEIVED_AT = new Date(Date.now() - 5 * 60_000).toISOString();
const WARM = {
  workspace: "westpeak",
  lead_email: "lead@example.com",
  email_id: "em-123",
  received_at: RECEIVED_AT,
  subject: "Re: quick question",
  body_text: "Sounds good, can you send me the details and a demo link?",
};

interface Call { url: string; method: string; body: string }
const open: Harness[] = [];
let calls: Call[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  calls = [];
  for (const h of open.splice(0)) await h.dispose();
});

function spyFetch(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    calls.push({ url, method: String(init?.method ?? "GET").toUpperCase(), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ id: "m1" }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}

const setSetting = (h: Harness, key: string, value: string) =>
  h.env.DB.prepare(
    "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, 'test', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(`ai_responder.${key}`, value, RECEIVED_AT).run();

/** A harness with a running Westi session (so the lane ping is sent), the
 *  four configuration values, one knowledge base entry and the switch. */
async function setup(on: boolean): Promise<Harness> {
  const h = await createHarness();
  open.push(h);
  Object.assign(h.env, {
    JETHATCH_API_KEY: JH_KEY, JETHATCH_API_BASE: JH_BASE,
    AIDRAFT_BOARD_ID: JH_BOARD, AIDRAFT_AGENT_ID: JH_AGENT, AIDRAFT_INGEST_TOKEN: INGEST_TOKEN,
  });
  const ts = new Date().toISOString();
  await h.env.DB.prepare(
    "INSERT INTO sdr_agent_run_samples (agent_id, sampled_at, cpu_usage, session_updated_at, session_id, agent_name, agent_status) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind("8171164c-3a44-451b-a43c-36001de07dfd", ts, 0.0, ts, "sess-westi", "Westi", "running").run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_ai_kb (title, category, scope, content, active, created_at, updated_at) VALUES ('Tone', 'tone', 'all', 'Short and friendly.', 1, ?, ?)",
  ).bind(ts, ts).run();
  await setSetting(h, "enabled", on ? "on" : "off");
  spyFetch();
  return h;
}

const post = (h: Harness, body: unknown) =>
  h.fetch(new Request("https://outbound-deck.test/api/ingest/reply-sla", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  }));

const drafts = async (h: Harness) =>
  (await h.env.DB.prepare("SELECT * FROM sdr_ai_drafts ORDER BY id").all<Record<string, unknown>>()).results ?? [];
const deadlines = async (h: Harness) =>
  (await h.env.DB.prepare("SELECT id FROM sdr_reply_deadlines ORDER BY id").all<{ id: number }>()).results ?? [];

/** Status, sorted headers and raw body of one ingest, plus its lane ping. */
async function capture(on: boolean) {
  const h = await setup(on);
  const res = await post(h, WARM);
  const out = {
    status: res.status,
    headers: [...res.headers.entries()].sort(),
    text: await res.text(),
    pings: calls.filter((c) => c.url.includes("/chat/sessions/")).map((c) => ({ url: c.url, method: c.method, body: c.body })),
    queued: (await drafts(h)).length,
  };
  calls = [];
  return out;
}

describe("automatic trigger at reply ingest", () => {
  it("AID-U-020 the reply-SLA response is byte-identical with the switch off and on", async () => {
    const off = await capture(false);
    const on = await capture(true);
    expect(off.queued).toBe(0);
    expect(on.queued).toBe(1);
    expect(on.status).toBe(200);
    expect(on.status).toBe(off.status);
    expect(on.headers).toEqual(off.headers);
    expect(on.text).toBe(off.text);
    expect(on.text).toBe('{"ok":true,"warm":true,"lane":"westi","pinged":true,"ping_error":null,"id":1}');
  });

  it("AID-U-021 a qualifying reply queues one draft: queued, attempt 1, trigger auto, 64-hex token hash", async () => {
    const h = await setup(true);
    expect(isAiDraftConfigured(h.env)).toEqual({ configured: true, missing: [] });
    const res = await post(h, WARM);
    const id = ((await res.json()) as { id: number }).id;
    const rows = await drafts(h);
    expect(rows).toHaveLength(1);
    const d = rows[0];
    expect(d).toMatchObject({
      deadline_id: id, status: "queued", attempt: 1, trigger: "auto", requested_by: null,
      workspace: "westpeak", lead_email: "lead@example.com", create_attempts: 0, card_id: null,
    });
    expect(typeof d.qualified_type).toBe("string");
    expect(String(d.token_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(d.next_attempt_at).toBe(d.created_at);
    expect(d.updated_at).toBe(d.created_at);
    // The stored hash is the hash of the token the drain will rebuild (A3).
    const token = await draftTokenFor(h.env, id, String(d.created_at));
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await tokenHashFor(token)).toBe(d.token_hash);
    expect(JSON.stringify(d)).not.toContain(token);
  });

  it("AID-U-022 a re-post and a concurrent pair leave exactly one draft per reply", async () => {
    const h = await setup(true);
    await post(h, WARM);
    const again = await post(h, WARM);
    expect(((await again.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    expect(await drafts(h)).toHaveLength(1);

    // Two webhooks for one new reply at the same moment.
    const other = { ...WARM, lead_email: "pair@example.com", email_id: "em-pair" };
    const pair = await Promise.all([post(h, other), post(h, other)]);
    expect(pair.map((r) => r.status)).toEqual([200, 200]);
    // Even when both pass the ingest dedupe read and leave two ledger rows,
    // only the earliest row is drafted.
    expect((await drafts(h)).filter((d) => d.lead_email === "pair@example.com")).toHaveLength(1);
    // The window that decides "same reply" is the ingest dedupe window.
    const win = (f: string, name: string) =>
      new RegExp(`const ${name} = (\\d+);`).exec(readFileSync(join(__dirname, "..", f), "utf8"))?.[1];
    expect(win("aidraft.ts", "TWIN_WINDOW_MIN")).toBe(win("replysla.ts", "DEDUPE_WINDOW_MIN"));
    expect(win("aidraft.ts", "TWIN_WINDOW_MIN")).toBeDefined();

    // Two enqueues for the same reply row at the same moment: one row.
    const row = { id: 9001, workspace: "westpeak", lead_email: "race@example.com", state: "open", response_type: null, tag: null, body: WARM.body_text };
    const now = new Date();
    await Promise.all([enqueueAiDraft(h.env, row, now), enqueueAiDraft(h.env, row, now), enqueueAiDraft(h.env, row, new Date(now.getTime() + 1000))]);
    expect((await drafts(h)).filter((d) => d.deadline_id === 9001)).toHaveLength(1);
  });

  it("AID-U-023 non-qualifying replies queue nothing (switch off, negative, auto-reply, bryt, unticked type)", async () => {
    const h = await setup(true);
    const send = async (lead: string, extra: Record<string, unknown>) => {
      const res = await post(h, { ...WARM, lead_email: lead, email_id: `em-${lead}`, ...extra });
      expect(res.status).toBe(200);
    };
    await send("neg@example.com", { body_text: "Not interested, please stop emailing me." });
    expect(await drafts(h)).toHaveLength(0);
    await send("ooo@example.com", { subject: "Automatic reply: quick question", body_text: "I am out of the office until Monday with limited access to email." });
    expect(await drafts(h)).toHaveLength(0);
    // The same texts on a row that did reach enqueue as warm are refused too.
    const direct = { workspace: "westpeak", lead_email: "d@example.com", state: "open", response_type: null, tag: null };
    await enqueueAiDraft(h.env, { ...direct, id: 9101, body: "Not interested, please stop emailing me." }, new Date());
    await enqueueAiDraft(h.env, { ...direct, id: 9102, body: "I am out of the office until Monday with limited access to email." }, new Date());
    expect(await drafts(h)).toHaveLength(0);
    await send("bryt@example.com", { workspace: "bryt" });
    expect(await drafts(h)).toHaveLength(0);

    await setSetting(h, "types", "[]");
    await send("untick@example.com", {});
    expect(await drafts(h)).toHaveLength(0);
    await h.env.DB.prepare("DELETE FROM sdr_settings WHERE key = 'ai_responder.types'").run();

    await setSetting(h, "enabled", "off");
    await send("off@example.com", {});
    expect(await drafts(h)).toHaveLength(0);
    // Only the literal `on` enables.
    await setSetting(h, "enabled", "ON");
    await send("upper@example.com", {});
    expect(await drafts(h)).toHaveLength(0);

    // Control: the same harness does queue once the reply qualifies, so the
    // zeros above are refusals and not a broken setup.
    await setSetting(h, "enabled", "on");
    await send("ok@example.com", {});
    const rows = await drafts(h);
    expect(rows.map((d) => d.lead_email)).toEqual(["ok@example.com"]);

    // Also nothing without configuration or without a knowledge base entry.
    h.env.AIDRAFT_BOARD_ID = "  ";
    expect(isAiDraftConfigured(h.env)).toEqual({ configured: false, missing: ["AIDRAFT_BOARD_ID"] });
    await send("unconfigured@example.com", {});
    h.env.AIDRAFT_BOARD_ID = JH_BOARD;
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET active = 0").run();
    await send("nokb@example.com", {});
    expect(await drafts(h)).toHaveLength(1);
  });

  it("AID-U-024 with sdr_ai_drafts missing the ingest still answers 200 with the same body and logs a sdr_ai_draft warning", async () => {
    const h = await setup(true);
    await h.env.DB.prepare("DROP TABLE sdr_ai_drafts").run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post(h, WARM);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true,"warm":true,"lane":"westi","pinged":true,"ping_error":null,"id":1}');
    expect(warn.mock.calls.some((c) => String(c[0]).startsWith("sdr_ai_draft "))).toBe(true);
    expect(await deadlines(h)).toHaveLength(1);
  });

  it("AID-U-025 no request reaches the JetHatch cards endpoint during the POST", async () => {
    const h = await setup(true);
    await post(h, WARM);
    expect(await drafts(h)).toHaveLength(1);
    expect(calls.filter((c) => /\/boards\/|\/cards/.test(c.url))).toEqual([]);
    // The lane ping is the only outbound request of the whole ingest.
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${JH_BASE}/chat/sessions/sess-westi/messages`]);
  });

  it("AID-U-026 the postSessionMessage request (URL and body) is identical with the feature on and off", async () => {
    const off = await capture(false);
    const on = await capture(true);
    expect(on.queued).toBe(1);
    expect(off.pings).toHaveLength(1);
    expect(off.pings[0].url).toBe(`${JH_BASE}/chat/sessions/sess-westi/messages`);
    expect(on.pings).toEqual(off.pings);
  });
});
