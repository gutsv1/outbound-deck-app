// AID-RT-020..033 for AI reply drafts -- the AI Responder
// config API through the real router with createAuthHarness(): the admin
// gate on every route, the default state, the switch's confirm and
// preconditions, validation, the knowledge base CRUD with its soft delete
// and last-active guard, the two change logs, and the two safety pins: no
// secret value in any answer and no outbound request at all.
//
// Every config value here is a fake literal. Nothing reaches JetHatch: the
// suite wraps fetch with a recorder and AID-RT-032 expects it to stay empty.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const KEY = "fake-jh-key-AAAA1111";
const DRAFT_TOKEN = "fake-aidraft-token-BBBB2222";
const INGEST_TOKEN = "fake-sdr-ingest-token-CCCC3333";
const SLOW = 60_000;

let h: AuthHarness;
let admin: string;
let outbound: string[];
let realFetch: typeof globalThis.fetch;

type Json = Record<string, any>;
const all = async (sql: string): Promise<Json[]> => (await h.env.DB.prepare(sql).all<Json>()).results ?? [];
const get = async (cookie = admin): Promise<Json> => (await h.api("GET", "/api/airesponder", { cookie })).json();
const put = (body: unknown, cookie = admin) => h.api("PUT", "/api/airesponder/settings", { cookie, body });
const entry = (over: Json = {}) => ({
  title: "Westpeak pricing", category: "pricing", scope: "westpeak", content: "Plans are month-to-month.", active: true, ...over,
});
async function mk(over: Json = {}): Promise<number> {
  const res = await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: entry(over) });
  expect(res.status).toBe(200);
  return ((await res.json()) as Json).entry.id;
}
function configure(): void {
  const env = h.env as unknown as Record<string, string>;
  env.JETHATCH_API_KEY = KEY;
  env.AIDRAFT_BOARD_ID = "board-fake-1";
  env.AIDRAFT_AGENT_ID = "agent-fake-1";
  env.AIDRAFT_INGEST_TOKEN = DRAFT_TOKEN;
}
async function userWith(email: string, appRole: string): Promise<string> {
  const id = await h.seedUser({ email, role: appRole === "admin" ? "admin" : "member" });
  await h.env.DB.prepare("UPDATE sdr_users SET app_role = ? WHERE id = ?").bind(appRole, id).run();
  return h.sessionFor(id);
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "jasper@westpeak.example", role: "admin" }));
  outbound = [];
  realFetch = globalThis.fetch;
  // Miniflare talks to its own runtime over loopback; anything else is an
  // outbound request made by the Worker.
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) outbound.push(`${init?.method ?? "GET"} ${url}`);
    return realFetch(input, init);
  }) as typeof globalThis.fetch;
}, SLOW);

afterEach(async () => {
  globalThis.fetch = realFetch;
  await h.dispose();
});

describe("AI Responder config API", () => {
  it("AID-RT-020 Super Admin and Admin get 200; Manager, Team Member and Viewer get 403 on every /api/airesponder route", async () => {
    const id = await mk();
    const routes: Array<[string, string, unknown]> = [
      ["GET", "/api/airesponder", undefined],
      ["PUT", "/api/airesponder/settings", { daily_cap: 150 }],
      ["POST", "/api/airesponder/kb", entry({ title: "Second" })],
      ["PUT", `/api/airesponder/kb/${id}`, entry({ title: "Renamed" })],
    ];
    for (const role of ["manager", "member", "viewer"]) {
      const cookie = await userWith(`${role}@westpeak.example`, role);
      for (const [method, path, body] of [...routes, ["DELETE", `/api/airesponder/kb/${id}`, undefined] as [string, string, unknown]]) {
        const res = await h.api(method, path, { cookie, body });
        expect(res.status, `${role} ${method} ${path}`).toBe(403);
        expect(((await res.json()) as Json).ok).toBe(false);
      }
    }
    expect(await all("SELECT id FROM sdr_ai_kb")).toHaveLength(1);
    expect((await get()).settings.daily_cap).toBe(200);
    for (const cookie of [admin, await userWith("avery@westpeak.example", "admin")]) {
      for (const [method, path, body] of routes) {
        expect((await h.api(method, path, { cookie, body })).status, `${method} ${path}`).toBe(200);
      }
    }
    const second = await userWith("blake@westpeak.example", "admin");
    expect((await h.api("DELETE", `/api/airesponder/kb/${id}`, { cookie: second })).status).toBe(200);
    expect((await h.api("GET", "/api/airesponder")).status).toBe(401);
  }, SLOW);

  it("AID-RT-021 fresh database: enabled false, the five default types, three workspaces, cap 200, empty kb", async () => {
    const body = await get();
    expect(body.ok).toBe(true);
    expect(body.settings).toEqual({
      enabled: false, enabled_by: null, enabled_at: null,
      types: ["demo_request", "meeting_request", "interested", "info_request", "pricing_inquiry"],
      workspaces: ["westpeak", "inlume", "pelicaniq"], campaigns: [], daily_cap: 200,
    });
    expect(body.kb).toEqual([]);
    expect(body.today).toEqual({ cards: 0, ready: 0, drafting: 0, refused: 0, failed: 0, cap: 200 });
    expect(body.connection).toEqual({
      configured: false, missing: ["JETHATCH_API_KEY", "AIDRAFT_BOARD_ID", "AIDRAFT_AGENT_ID", "AIDRAFT_INGEST_TOKEN"],
      board_id_set: false, agent_id_set: false, last_card_at: null, last_error: null,
    });
    expect(body.options.workspaces).toEqual([
      { key: "westpeak", label: "Westpeak" }, { key: "inlume", label: "Inlume" }, { key: "pelicaniq", label: "PelicanIQ" },
    ]);
    expect(body.options.categories.map((c: Json) => c.key)).toEqual(["pricing", "offer", "objections", "tone", "do_not_say", "faq"]);
    expect(body.options.types).toContainEqual({ key: "demo_request", label: "Demo Request", locked: false });
    expect(body.options.types).toContainEqual({ key: "dnc", label: "Do Not Contact", locked: true });
    // Only the literal `on` enables: a hand-written value still reads as off.
    await h.env.DB.prepare("UPDATE sdr_settings SET value = 'ON' WHERE key = 'ai_responder.enabled'").run();
    expect((await get()).settings.enabled).toBe(false);
  }, SLOW);

  it("AID-RT-022 enabled:true without confirm is 400 confirm_required and nothing is stored", async () => {
    configure();
    await mk();
    for (const body of [{ enabled: true }, { enabled: true, confirm: "yes" }, { enabled: true, confirm: false, daily_cap: 50 }]) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "confirm_required" });
    }
    expect(await all("SELECT key, value FROM sdr_settings WHERE key LIKE 'ai_responder.%'")).toEqual([
      { key: "ai_responder.enabled", value: "off" },
    ]);
    expect(await all("SELECT id FROM sdr_settings_log WHERE key LIKE 'ai_responder.%'")).toEqual([]);
    expect(await all("SELECT id FROM sdr_ai_config_log WHERE action = 'settings_changed'")).toEqual([]);
  }, SLOW);

  it("AID-RT-023 enabling unconfigured is 409 with missing[]; with zero active entries it is 422 kb_empty", async () => {
    await mk();
    const env = h.env as unknown as Record<string, string>;
    env.JETHATCH_API_KEY = KEY;
    env.AIDRAFT_BOARD_ID = "  ";
    let res = await put({ enabled: true, confirm: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false, error: "jethatch_unconfigured", missing: ["AIDRAFT_BOARD_ID", "AIDRAFT_AGENT_ID", "AIDRAFT_INGEST_TOKEN"],
    });
    configure();
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET active = 0").run();
    res = await put({ enabled: true, confirm: true });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, error: "kb_empty" });
    expect((await get()).settings.enabled).toBe(false);
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET active = 1").run();
    res = await put({ enabled: true, confirm: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).settings.enabled).toBe(true);
  }, SLOW);

  it("AID-RT-024 enable and disable update sdr_settings and write one sdr_settings_log and one sdr_ai_config_log row each, with the actor", async () => {
    configure();
    await mk();
    const on = (await (await put({ enabled: true, confirm: true })).json()) as Json;
    expect(on.settings.enabled).toBe(true);
    expect(on.settings.enabled_by).toBe("jasper@westpeak.example");
    expect(on.settings.enabled_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(on.connection.configured).toBe(true);
    expect(await all("SELECT value, updated_by FROM sdr_settings WHERE key = 'ai_responder.enabled'")).toEqual([
      { value: "on", updated_by: "jasper@westpeak.example" },
    ]);
    // Turning off needs no confirm.
    const off = await put({ enabled: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as Json).settings).toMatchObject({ enabled: false, enabled_by: null, enabled_at: null });
    expect(await all("SELECT key, from_value, to_value, changed_by FROM sdr_settings_log WHERE key LIKE 'ai_responder.%' ORDER BY id")).toEqual([
      { key: "ai_responder.enabled", from_value: "off", to_value: "on", changed_by: "jasper@westpeak.example" },
      { key: "ai_responder.enabled", from_value: "on", to_value: "off", changed_by: "jasper@westpeak.example" },
    ]);
    const log = await all("SELECT actor_email, action, target, detail FROM sdr_ai_config_log WHERE action = 'settings_changed' ORDER BY id");
    expect(log.map((r) => [r.actor_email, r.target, JSON.parse(r.detail)])).toEqual([
      ["jasper@westpeak.example", "ai_responder.enabled", { before: "off", after: "on" }],
      ["jasper@westpeak.example", "ai_responder.enabled", { before: "on", after: "off" }],
    ]);
    // Only present, changed fields are written.
    await put({ daily_cap: 200, types: ["interested"] });
    expect(await all("SELECT key, value FROM sdr_settings WHERE key LIKE 'ai_responder.%' ORDER BY key")).toEqual([
      { key: "ai_responder.enabled", value: "off" }, { key: "ai_responder.types", value: '["interested"]' },
    ]);
    expect(await all("SELECT id FROM sdr_settings_log WHERE key LIKE 'ai_responder.%'")).toHaveLength(3);
  }, SLOW);

  it("AID-RT-025 types containing dnc or an unknown key is 400 bad_input with field types", async () => {
    for (const types of [["interested", "dnc"], ["not_interested"], ["made_up"], "interested", [7]]) {
      const res = await put({ types });
      expect(res.status, JSON.stringify(types)).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "bad_input", field: "types" });
    }
    expect((await get()).settings.types).toHaveLength(5);
    const ok = (await (await put({ types: ["Follow_Up", "interested"] })).json()) as Json;
    expect(ok.settings.types).toEqual(["follow_up", "interested"]);
  }, SLOW);

  // TASK-004-017 (finding c): a locked type written into the setting by hand is
  // never used by the drain, so the page must not report it as switched on.
  it("AID-RT-025b a locked type or an unknown workspace written straight into sdr_settings is not reported as set", async () => {
    await h.env.DB.prepare(
      "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES ('ai_responder.types', ?, NULL, '2026-12-01T00:00:00.000Z')",
    ).bind(JSON.stringify(["interested", "dnc", "not_interested"])).run();
    await h.env.DB.prepare(
      "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES ('ai_responder.workspaces', ?, NULL, '2026-12-01T00:00:00.000Z')",
    ).bind(JSON.stringify(["westpeak", "salescanyon", "made_up"])).run();
    const j = await get();
    // The stored row still says all three; the page is told only what can apply.
    expect(await all("SELECT value FROM sdr_settings WHERE key = 'ai_responder.types'")).toEqual([
      { value: JSON.stringify(["interested", "dnc", "not_interested"]) },
    ]);
    expect(j.settings.types).toEqual(["interested"]);
    for (const k of ["dnc", "not_interested"]) expect(j.settings.types).not.toContain(k);
    expect(j.settings.workspaces).toEqual(["westpeak"]);
    // Everything offered is still offered: this filters the answer, not the options.
    expect((j.options.types as Json[]).map((t) => t.key)).toContain("dnc");
  }, SLOW);

  it("AID-RT-026 unknown workspace, cap 0 and 2001, 21 campaign fragments and an 81-char fragment are 400", async () => {
    const cases: Array<[Json, string]> = [
      [{ workspaces: ["westpeak", "bryt"] }, "workspaces"],
      [{ workspaces: ["salescanyon"] }, "workspaces"],
      [{ daily_cap: 0 }, "daily_cap"],
      [{ daily_cap: 2001 }, "daily_cap"],
      [{ daily_cap: 1.5 }, "daily_cap"],
      [{ daily_cap: "200" }, "daily_cap"],
      [{ campaigns: Array.from({ length: 21 }, (_, i) => `c${i}`) }, "campaigns"],
      [{ campaigns: ["x".repeat(81)] }, "campaigns"],
      [{ enabled: "on" }, "enabled"],
    ];
    for (const [body, field] of cases) {
      const res = await put(body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "bad_input", field });
    }
    expect(await all("SELECT key FROM sdr_settings WHERE key LIKE 'ai_responder.%'")).toHaveLength(1);
    const ok = await put({
      workspaces: ["inlume"], daily_cap: 2000, campaigns: [...Array.from({ length: 19 }, (_, i) => `c${i}`), "x".repeat(80)],
    });
    expect(ok.status).toBe(200);
    const s = ((await ok.json()) as Json).settings;
    expect([s.workspaces, s.daily_cap, s.campaigns.length]).toEqual([["inlume"], 2000, 20]);
    expect((await put({ daily_cap: 1 })).status).toBe(200);
    // A 20 x 80 list still logs within the 2,000-char detail limit.
    for (const r of await all("SELECT detail FROM sdr_ai_config_log")) expect(r.detail.length).toBeLessThanOrEqual(2000);
  }, SLOW);

  it("AID-RT-027 knowledge base create and update round-trip; updated_by and updated_at change; each change is logged", async () => {
    const created = await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: entry({ content: "Line one.\nLine two." }) });
    const e = ((await created.json()) as Json).entry;
    expect(e).toMatchObject({
      title: "Westpeak pricing", category: "pricing", scope: "westpeak", content: "Line one.\nLine two.",
      active: true, used_7d: 0, updated_by: "jasper@westpeak.example",
    });
    expect((await get()).kb).toEqual([e]);
    await h.env.DB.prepare("UPDATE sdr_ai_kb SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(e.id).run();
    const other = await userWith("avery@westpeak.example", "admin");
    const long = "y".repeat(4000);
    const res = await h.api("PUT", `/api/airesponder/kb/${e.id}`, {
      cookie: other, body: { title: "Tone of voice", category: "tone", scope: "all", content: long, active: false },
    });
    expect(res.status).toBe(200);
    const u = ((await res.json()) as Json).entry;
    expect(u).toMatchObject({ id: e.id, title: "Tone of voice", category: "tone", scope: "all", content: long, active: false, updated_by: "avery@westpeak.example" });
    expect(u.updated_at > "2026-01-01T00:00:00.000Z").toBe(true);
    expect((await get()).kb).toEqual([u]);
    // A partial update keeps the fields it does not name.
    const part = ((await (await h.api("PUT", `/api/airesponder/kb/${e.id}`, { cookie: admin, body: { active: true } })).json()) as Json).entry;
    expect(part).toMatchObject({ title: "Tone of voice", content: long, active: true, updated_by: "jasper@westpeak.example" });
    const log = await all("SELECT actor_email, action, target, detail FROM sdr_ai_config_log ORDER BY id");
    expect(log.map((r) => [r.actor_email, r.action, r.target])).toEqual([
      ["jasper@westpeak.example", "kb_created", `kb:${e.id}`],
      ["avery@westpeak.example", "kb_updated", `kb:${e.id}`],
      ["jasper@westpeak.example", "kb_updated", `kb:${e.id}`],
    ]);
    for (const r of log) expect(r.detail.length).toBeLessThanOrEqual(2000);
    expect(JSON.parse(log[1].detail).after.content.length).toBeLessThan(400);
    expect(JSON.parse(log[1].detail).before.title).toBe("Westpeak pricing");
  }, SLOW);

  it("AID-RT-028 blank or 121-char title, blank or 4,001-char content, unknown category or scope are 400 with field", async () => {
    const id = await mk();
    const cases: Array<[Json, string]> = [
      [{ title: "   " }, "title"], [{ title: "t".repeat(121) }, "title"], [{ title: "a\u0007b" }, "title"], [{ title: 5 }, "title"],
      [{ content: " \n " }, "content"], [{ content: "c".repeat(4001) }, "content"], [{ content: "a\u0000b" }, "content"],
      [{ category: "secrets" }, "category"], [{ scope: "bryt" }, "scope"], [{ active: "yes" }, "active"],
    ];
    for (const [over, field] of cases) {
      for (const res of [
        await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: entry(over) }),
        await h.api("PUT", `/api/airesponder/kb/${id}`, { cookie: admin, body: entry(over) }),
      ]) {
        expect(res.status, field).toBe(400);
        expect(await res.json()).toEqual({ ok: false, error: "bad_input", field });
      }
    }
    expect((await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: "{not json" })).status).toBe(400);
    expect((await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: { category: "faq" } })).status).toBe(400);
    expect(await mk({ title: "t".repeat(120), content: "c".repeat(4000) })).toBeGreaterThan(id);
    expect((await h.api("PUT", "/api/airesponder/kb/999", { cookie: admin, body: entry() })).status).toBe(404);
    // 200 live entries is the limit; deleted ones do not count.
    await h.env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 198) " +
        "INSERT INTO sdr_ai_kb (title, category, scope, content, active, created_at, updated_at) " +
        "SELECT 'bulk ' || i, 'faq', 'all', 'x', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z' FROM n",
    ).run();
    const full = await h.api("POST", "/api/airesponder/kb", { cookie: admin, body: entry() });
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ ok: false, error: "kb_limit" });
    expect((await h.api("DELETE", `/api/airesponder/kb/${id}`, { cookie: admin })).status).toBe(200);
    await mk({ title: "fits again" });
  }, SLOW);

  it("AID-RT-029 a deleted entry is gone from GET, a second delete is 404, and the row is kept with deleted_at", async () => {
    const id = await mk();
    const keep = await mk({ title: "Kept" });
    const res = await h.api("DELETE", `/api/airesponder/kb/${id}`, { cookie: admin });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id });
    expect((await get()).kb.map((e: Json) => e.id)).toEqual([keep]);
    for (const [method, body] of [["DELETE", undefined], ["PUT", entry()]] as Array<[string, unknown]>) {
      const again = await h.api(method, `/api/airesponder/kb/${id}`, { cookie: admin, body });
      expect(again.status).toBe(404);
      expect(await again.json()).toEqual({ ok: false, error: "not_found" });
    }
    const rows = await all(`SELECT title, deleted_at FROM sdr_ai_kb WHERE id = ${id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Westpeak pricing");
    expect(rows[0].deleted_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const log = await all("SELECT action, target, actor_email FROM sdr_ai_config_log WHERE action = 'kb_deleted'");
    expect(log).toEqual([{ action: "kb_deleted", target: `kb:${id}`, actor_email: "jasper@westpeak.example" }]);
    expect((await h.api("DELETE", "/api/airesponder/kb/1234567890123", { cookie: admin })).status).toBe(404);
  }, SLOW);

  it("AID-RT-030 deleting or deactivating the last active entry while enabled is 409 last_active_entry", async () => {
    configure();
    const id = await mk();
    const spare = await mk({ title: "Inactive spare", active: false });
    expect((await put({ enabled: true, confirm: true })).status).toBe(200);
    for (const res of [
      await h.api("DELETE", `/api/airesponder/kb/${id}`, { cookie: admin }),
      await h.api("PUT", `/api/airesponder/kb/${id}`, { cookie: admin, body: { active: false } }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ ok: false, error: "last_active_entry" });
    }
    expect(await all("SELECT id, active, deleted_at FROM sdr_ai_kb ORDER BY id")).toEqual([
      { id, active: 1, deleted_at: null }, { id: spare, active: 0, deleted_at: null },
    ]);
    // Editing it while it stays active, and deleting an inactive one, are fine.
    expect((await h.api("PUT", `/api/airesponder/kb/${id}`, { cookie: admin, body: { title: "Edited" } })).status).toBe(200);
    expect((await h.api("DELETE", `/api/airesponder/kb/${spare}`, { cookie: admin })).status).toBe(200);
    // With a second active entry the first can go; then the guard is back.
    const second = await mk({ title: "Second" });
    expect((await h.api("DELETE", `/api/airesponder/kb/${id}`, { cookie: admin })).status).toBe(200);
    expect((await h.api("DELETE", `/api/airesponder/kb/${second}`, { cookie: admin })).status).toBe(409);
    // Switch off first, and the last entry can be removed.
    expect((await put({ enabled: false })).status).toBe(200);
    expect((await h.api("DELETE", `/api/airesponder/kb/${second}`, { cookie: admin })).status).toBe(200);
    // No switch row at all reads as off, not as a refusal.
    const last = await mk({ title: "Last" });
    await h.env.DB.prepare("DELETE FROM sdr_settings WHERE key = 'ai_responder.enabled'").run();
    expect((await h.api("PUT", `/api/airesponder/kb/${last}`, { cookie: admin, body: { active: false } })).status).toBe(200);
  }, SLOW);

  /** Every route once, good and bad, as text. */
  async function sweep(): Promise<string> {
    const id = await mk();
    await mk({ title: "Other" });
    const calls: Array<[string, string, unknown]> = [
      ["GET", "/api/airesponder", undefined],
      ["PUT", "/api/airesponder/settings", { enabled: true }],
      ["PUT", "/api/airesponder/settings", { enabled: true, confirm: true, daily_cap: 300, campaigns: ["Bakery"] }],
      ["PUT", "/api/airesponder/settings", { types: ["dnc"] }],
      ["POST", "/api/airesponder/kb", entry({ title: "" })],
      ["PUT", `/api/airesponder/kb/${id}`, entry({ content: "Changed." })],
      ["DELETE", `/api/airesponder/kb/${id}`, undefined],
      ["DELETE", `/api/airesponder/kb/${id}`, undefined],
      ["PUT", "/api/airesponder/settings", { enabled: false }],
      ["GET", "/api/airesponder", undefined],
    ];
    let text = "";
    for (const [method, path, body] of calls) text += await (await h.api(method, path, { cookie: admin, body })).text();
    return text;
  }

  it("AID-RT-031 no response contains the value of JETHATCH_API_KEY, AIDRAFT_INGEST_TOKEN or OUTBOUND_DECK_INGEST_TOKEN; connection is booleans and names", async () => {
    (h.env as unknown as Record<string, string>).OUTBOUND_DECK_INGEST_TOKEN = INGEST_TOKEN;
    const unconfigured = await sweep();
    configure();
    const text = unconfigured + (await sweep());
    for (const secret of [KEY, DRAFT_TOKEN, INGEST_TOKEN, "board-fake-1", "agent-fake-1"]) expect(text).not.toContain(secret);
    expect(text).toContain('"error":"jethatch_unconfigured"');
    const c = (await get()).connection;
    expect(c).toEqual({ configured: true, missing: [], board_id_set: true, agent_id_set: true, last_card_at: null, last_error: null });
    (h.env as unknown as Record<string, string>).AIDRAFT_INGEST_TOKEN = "";
    expect((await get()).connection).toMatchObject({ configured: false, missing: ["AIDRAFT_INGEST_TOKEN"], board_id_set: true });
  }, SLOW);

  it("AID-RT-032 zero outbound requests across every /api/airesponder call", async () => {
    await sweep();
    configure();
    (h.env as unknown as Record<string, string>).JETHATCH_API_BASE = "https://jethatch.invalid/api/v1";
    const text = await sweep();
    expect(text).toContain('"enabled":true');
    expect(outbound).toEqual([]);
    // And the module cannot make one: no fetch, and only the three imports.
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "airesponder.ts"), "utf8");
    const code = src.replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bfetch\b/);
    expect([...code.matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]).sort()).toEqual(["./aidraftcore", "./types", "./types", "./users"]);
  }, SLOW);

  it("AID-RT-033 used_7d counts drafts from the last 7 days whose kb_used contains the entry", async () => {
    const a = await mk();
    const b = await mk({ title: "B" });
    const c = await mk({ title: "C" });
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const drafts: Array<[string | null, string, string, string | null]> = [
      [JSON.stringify([a, b]), ago(0), "ready", ago(0)],
      [JSON.stringify([a]), ago(6), "refused", ago(6)],
      [JSON.stringify([a, a]), ago(1), "ready", ago(1)],
      [JSON.stringify([a, b]), ago(8), "ready", ago(8)],
      [null, ago(0), "drafting", ago(0)],
      ["not json", ago(0), "failed", null],
      [JSON.stringify([a * 10 + 7]), ago(0), "queued", null],
    ];
    let n = 0;
    for (const [used, at, status, card] of drafts) {
      n += 1;
      await h.env.DB.prepare(
        "INSERT INTO sdr_ai_drafts (deadline_id, attempt, \"trigger\", status, workspace, lead_email, token_hash, kb_used, error, card_created_at, created_at, updated_at) " +
          "VALUES (?, 1, 'auto', ?, 'westpeak', 'lead@example.com', 'hash', ?, ?, ?, ?, ?)",
      ).bind(n, status, used, status === "failed" ? "jethatch_rate_limited" : null, card, at, at).run();
    }
    const body = await get();
    expect(body.kb.map((e: Json) => [e.id, e.used_7d])).toEqual([[a, 3], [b, 1], [c, 0]]);
    expect(body.connection.last_error).toBe("jethatch_rate_limited");
    expect(body.connection.last_card_at).toBe(drafts[0][3]);
    expect(body.today.failed).toBe(1);
    expect(body.today.cap).toBe(200);
    const one = await h.api("PUT", `/api/airesponder/kb/${a}`, { cookie: admin, body: { title: "A2" } });
    expect(((await one.json()) as Json).entry.used_7d).toBe(3);
  }, SLOW);
});
