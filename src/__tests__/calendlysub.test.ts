// /api/ingest/calendly-subscription (go-live 2026-10-29): the Worker manages
// its own Calendly org webhook subscription because the PAT lives only in
// the Worker. Real router on Miniflare D1; Calendly is a stateful stub on the
// CALENDLY_API_BASE origin that records every call.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, TOKEN, type Harness } from "./helpers/harness";
import { CALENDLY_PAT, CALENDLY_STUB_BASE, SIGNING_KEY, withBookingEnv } from "./helpers/bookingstub";
import { CALENDLY_ORGANIZATION_URI, calendlyWebhookCallbackUrl } from "../types";

const CALENDLY_WEBHOOK_CALLBACK_URL = calendlyWebhookCallbackUrl({ APP_BASE_URL: "https://outbound-deck.test" });

const URL_ = "https://outbound-deck.test/api/ingest/calendly-subscription";
interface Call { method: string; path: string; search: string; headers: Headers; body: string }
type Sub = Record<string, unknown>;

let h: Harness;
let calls: Call[];
let subs: Sub[];
let logs: string[];
let seq: number;
let failCreate: string | null;

const sub = (id: string, callback: string, state = "active"): Sub => ({
  uri: `https://api.calendly.com/webhook_subscriptions/${id}`, callback_url: callback, state,
  events: ["invitee.created"], scope: "organization", organization: CALENDLY_ORGANIZATION_URI,
  created_at: "2026-10-01T00:00:00.000000Z", updated_at: "x", creator: "u", retry_started_at: null,
});

beforeEach(async () => {
  h = await createHarness(true, true);
  withBookingEnv(h);
  calls = []; subs = []; logs = []; seq = 0; failCreate = null;
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  }
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (u.origin !== CALENDLY_STUB_BASE) return previous(input as RequestInfo, init);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ method, path: u.pathname, search: u.search, headers: new Headers(init?.headers), body });
    const res = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json" } });
    if (u.pathname === "/webhook_subscriptions" && method === "GET") return res({ collection: subs, pagination: { next_page: null } });
    if (u.pathname === "/webhook_subscriptions" && method === "POST") {
      if (failCreate) return res({ title: "Invalid Argument", message: failCreate }, 400);
      const b = JSON.parse(body) as Record<string, unknown>;
      const s = { ...sub(`NEW${++seq}`, String(b.url)), events: b.events, created_at: "2026-10-29T12:00:00.000000Z" };
      subs.push(s);
      return res({ resource: s }, 201);
    }
    const m = /^\/webhook_subscriptions\/([\w-]+)$/.exec(u.pathname);
    if (m && method === "DELETE") {
      subs = subs.filter((s) => !String(s.uri).endsWith(`/${m[1]}`));
      return new Response(null, { status: 204 });
    }
    return res({ title: "Resource Not Found" }, 404);
  });
});
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await h.dispose(); });

const call = (method: string, auth: string | null = `Bearer ${TOKEN}`) =>
  h.fetch(new Request(URL_, { method, headers: auth ? { Authorization: auth } : {} }));
const bodyOf = async (r: Response) => (await r.json()) as Record<string, unknown>;

describe("calendly-subscription", () => {
  it("SUB-U-001: no or wrong bearer is refused (403 unauthorized, like every ingest route) and never reaches Calendly", async () => {
    for (const auth of [null, "Bearer nope", `Basic ${TOKEN}`]) {
      for (const m of ["GET", "POST", "DELETE"]) {
        const r = await call(m, auth);
        expect(r.status).toBe(403);
        expect(await bodyOf(r)).toEqual({ ok: false, error: "unauthorized" });
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("SUB-U-002: GET lists the org subscriptions, projected, with the PAT bearer and a User-Agent", async () => {
    subs = [sub("A", CALENDLY_WEBHOOK_CALLBACK_URL), sub("B", "https://hooks.zapier.com/x", "disabled")];
    const r = await call("GET");
    expect(r.status).toBe(200);
    const b = await bodyOf(r);
    expect(b.subscriptions).toEqual([
      { uri: subs[0].uri, callback_url: CALENDLY_WEBHOOK_CALLBACK_URL, state: "active", events: ["invitee.created"], scope: "organization", created_at: "2026-10-01T00:00:00.000000Z" },
      { uri: subs[1].uri, callback_url: "https://hooks.zapier.com/x", state: "disabled", events: ["invitee.created"], scope: "organization", created_at: "2026-10-01T00:00:00.000000Z" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("Authorization")).toBe(`Bearer ${CALENDLY_PAT}`);
    expect(calls[0].headers.get("User-Agent")).toMatch(/OutboundDeck/);
    const q = new URLSearchParams(calls[0].search);
    expect(q.get("organization")).toBe(CALENDLY_ORGANIZATION_URI);
    expect(q.get("scope")).toBe("organization");
  });

  it("SUB-U-003: POST creates the org subscription with the exact body (201)", async () => {
    const r = await call("POST");
    expect(r.status).toBe(201);
    const b = await bodyOf(r);
    expect(b).toMatchObject({ ok: true, created: true, subscription: { callback_url: CALENDLY_WEBHOOK_CALLBACK_URL, state: "active", scope: "organization" } });
    const create = calls.filter((c) => c.method === "POST");
    expect(create).toHaveLength(1);
    expect(JSON.parse(create[0].body)).toEqual({
      url: CALENDLY_WEBHOOK_CALLBACK_URL, events: ["invitee.created", "invitee.canceled"],
      organization: "https://api.calendly.com/organizations/EXAMPLEORG000001", scope: "organization", signing_key: SIGNING_KEY,
    });
    expect(create[0].headers.get("User-Agent")).toMatch(/OutboundDeck/);
  });

  it("SUB-U-004: a second POST returns the existing active subscription and creates nothing", async () => {
    const first = await bodyOf(await call("POST"));
    const r = await call("POST");
    expect(r.status).toBe(200);
    const b = await bodyOf(r);
    expect(b).toMatchObject({ ok: true, created: false });
    expect((b.subscription as Sub).uri).toBe((first.subscription as Sub).uri);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(subs).toHaveLength(1);
  });

  it("SUB-U-005: POST with no signing key is 409 signing_key_unset and touches nothing", async () => {
    withBookingEnv(h, { signingKey: null });
    const r = await call("POST");
    expect(r.status).toBe(409);
    expect(await bodyOf(r)).toEqual({ ok: false, error: "signing_key_unset" });
    expect(calls).toHaveLength(0);
  });

  it("SUB-U-006: DELETE removes only our subscription (the rollback)", async () => {
    subs = [sub("Z", "https://hooks.zapier.com/x")];
    await call("POST");
    const r = await call("DELETE");
    expect(r.status).toBe(200);
    const b = await bodyOf(r);
    expect(b).toEqual({ ok: true, deleted: ["https://api.calendly.com/webhook_subscriptions/NEW1"] });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/webhook_subscriptions/NEW1"]);
    const after = await bodyOf(await call("GET"));
    expect((after.subscriptions as Sub[]).map((s) => s.callback_url)).toEqual(["https://hooks.zapier.com/x"]);
    expect(await bodyOf(await call("DELETE"))).toEqual({ ok: true, deleted: [] });
  });

  it("SUB-U-007: a disabled subscription for our callback is replaced, not returned", async () => {
    subs = [sub("OLD", CALENDLY_WEBHOOK_CALLBACK_URL, "disabled")];
    const r = await call("POST");
    expect(r.status).toBe(201);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/webhook_subscriptions/OLD"]);
    expect(subs.map((s) => s.uri)).toEqual(["https://api.calendly.com/webhook_subscriptions/NEW1"]);
  });

  it("SUB-U-008: neither the PAT nor the signing key appears in any response or log, even when Calendly echoes them", async () => {
    const bodies: string[] = [];
    for (const m of ["GET", "POST", "POST", "GET", "DELETE"]) bodies.push(await (await call(m)).text());
    failCreate = `bad signing_key ${SIGNING_KEY} for token ${CALENDLY_PAT}`;
    const r = await call("POST");
    expect(r.status).toBe(502);
    const t = await r.text();
    expect(t).toContain("[redacted]");
    bodies.push(t);
    const all = bodies.join("\n") + "\n" + logs.join("\n");
    expect(all).not.toContain(SIGNING_KEY);
    expect(all).not.toContain(CALENDLY_PAT);
    expect(logs.some((l) => l.startsWith("sdr_calendly_sub"))).toBe(true);
  });

  it("SUB-U-009: other methods are 405; no PAT is 409 calendly_pat_unset", async () => {
    expect((await call("PUT")).status).toBe(405);
    withBookingEnv(h, { pat: null });
    const r = await call("GET");
    expect(r.status).toBe(409);
    expect(await bodyOf(r)).toEqual({ ok: false, error: "calendly_pat_unset" });
    expect(calls).toHaveLength(0);
  });
});
