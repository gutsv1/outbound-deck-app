// Lead Automation engine fixtures (task 18): D1 seeds for rules, campaigns,
// runs and the 24h bounce table, plus ONE by-origin fetch stub that records
// every outbound call. Instantly answers campaigns/analytics (the 24h
// window), the leads/list not-contacted search (live recount) and GET
// campaigns/{id} (copy); the Slack hook records posts; ANY other origin
// (BuiltWith, ELV, DoH, ...) is recorded and answered 503, so "zero
// BuiltWith / ELV calls" is `others(up)` being empty. The real network is
// never reached.
import { vi } from "vitest";
import type { Env } from "../../types";

export const T0 = new Date("2026-12-03T21:00:00.000Z"); // 1:00 PM PT
export const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export const SLOW = 60_000;
export const at = (ms: number) => new Date(T0.getTime() + ms);
export const ago = (ms: number) => new Date(T0.getTime() - ms).toISOString();
export const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export type Json = Record<string, any>;

export const HOOK = "https://hooks.slack.test/services/T0LA/B0LA/la-hook";
export const INSTANTLY = "https://api.instantly.ai";
export const KEYS = {
  BUILTWITH_API_KEY: "sekrit-bw", ELV_API_KEY: "sekrit-elv", INSTANTLY_KEY_WESTPEAK: "k-westpeak",
  INSTANTLY_KEY_PELICANIQ: "k-pelicaniq", SLACK_WEBHOOK_LEAD_AUTOMATION: HOOK,
  LA_ENGINE_AVAILABLE: "1", // the Worker secret that makes the engine available (task 25)
};
export const setEnv = (env: Env, o: Record<string, string | undefined>) => Object.assign(env as unknown as Json, o);

/** Copy every brand's category table fills (services is in all three). */
export const SAFE_COPY = [{ subject: "{{Hi|Hey}} {{firstName|there}}", body: "We do {{services}} for {{companyName}}." }];

export interface Call { method: string; origin: string; path: string; query: URLSearchParams; ws: string | null; body: Json | null }
export interface Upstream {
  /** campaign id -> 24h analytics answer (absent = not in the answer). */
  analytics: Record<string, { sent: number; bounced: number; status?: number }>;
  /** campaign id -> live not-contacted count served by leads/list. */
  unsent: Record<string, number>;
  /** campaign id -> step copy (default SAFE_COPY). */
  copy: Record<string, { subject: string; body: string }[]>;
  /** Consulted first; a Response or Error replaces the normal answer. */
  fault?: (c: Call) => Response | Error | undefined;
  calls: Call[];
  slack: string[];
}

export const instantly = (up: Upstream) => up.calls.filter((c) => c.origin === INSTANTLY);
export const others = (up: Upstream) => up.calls.filter((c) => c.origin !== INSTANTLY && !c.origin.startsWith("https://hooks.slack."));
export const analyticsCalls = (up: Upstream) => instantly(up).filter((c) => c.path === "/api/v2/campaigns/analytics");
export const recountCalls = (up: Upstream) => instantly(up).filter((c) => c.path === "/api/v2/leads/list");

const WS_BY_KEY: Record<string, string> = { "k-westpeak": "westpeak", "k-pelicaniq": "pelicaniq" };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

export function stubUpstream(init: Partial<Upstream> = {}): Upstream {
  const up: Upstream = { analytics: {}, unsent: {}, copy: {}, calls: [], slack: [], ...init };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, reqInit?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (reqInit?.method ?? "GET").toUpperCase();
    let body: Json | null = null;
    try { body = reqInit?.body ? JSON.parse(String(reqInit.body)) : null; } catch { body = null; }
    const auth = new Headers(reqInit?.headers).get("Authorization") ?? "";
    const call: Call = { method, origin: url.origin, path: url.pathname, query: url.searchParams,
      ws: WS_BY_KEY[auth.replace(/^Bearer /, "")] ?? null, body };
    up.calls.push(call);
    if (url.href.startsWith("https://hooks.slack.")) {
      up.slack.push(String(body?.text ?? ""));
      return new Response("ok");
    }
    const f = up.fault?.(call);
    if (f instanceof Error) throw f;
    if (f) return f;
    if (url.origin !== INSTANTLY) return new Response("stub: not served", { status: 503 });
    if (!call.ws) return new Response("unauthorized", { status: 401 });
    if (method === "GET" && url.pathname === "/api/v2/campaigns/analytics") {
      return ok(url.searchParams.getAll("ids").filter((id) => up.analytics[id]).map((id) => ({
        campaign_id: id, campaign_name: `Campaign ${id.slice(-4)}`, campaign_status: up.analytics[id].status ?? 1,
        emails_sent_count: up.analytics[id].sent, bounced_count: up.analytics[id].bounced,
      })));
    }
    if (method === "POST" && url.pathname === "/api/v2/leads/list") {
      const total = up.unsent[String(body?.campaign)] ?? 0;
      const from = Number(body?.starting_after ?? 0);
      const n = Math.max(0, Math.min(100, total - from));
      const items = Array.from({ length: n }, (_, i) => ({ id: `l${from + i}`, email: `l${from + i}@x.example` }));
      return ok({ items, next_starting_after: from + n < total ? String(from + n) : null });
    }
    const m = /^\/api\/v2\/campaigns\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (method === "GET" && m) {
      const steps = (up.copy[m[1]] ?? SAFE_COPY).map((s) => ({ delay: 1, variants: [{ subject: s.subject, body: s.body }] }));
      return ok({ id: m[1], sequences: [{ steps }] });
    }
    return new Response("stub: not served", { status: 503 });
  });
  return up;
}

type H = { env: Env };
export const rows = async (h: H, sql: string, ...b: unknown[]) =>
  (await h.env.DB.prepare(sql).bind(...b).all<Json>()).results ?? [];
export const one = async (h: H, sql: string, ...b: unknown[]) => (await rows(h, sql, ...b))[0];

export async function setting(h: H, key: string, value: string) {
  await h.env.DB.prepare("INSERT OR REPLACE INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?)")
    .bind(key, value, ago(DAY)).run();
}
export const engineOn = (h: H) => setting(h, "lead_automation.engine", "on");

/** A LEGACY campaign, Active, synced 20 minutes ago. */
export async function seedCamp(h: H, n: number, o: Json = {}) {
  const c = { workspace: "westpeak", brand: "CloudPeak", status: 1, leads_left: 300, capped: 0, fetched_at: ago(20 * MIN), ...o };
  await h.env.DB.prepare(`INSERT OR REPLACE INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status,
    leads, contacted, bounced, leads_left, leads_left_capped, fetched_at) VALUES (?, ?, ?, 'LEGACY', ?, 'BuiltWith', ?, 3000,
    1000, 21, ?, ?, ?)`).bind(cid(n), c.workspace, `LEGACY · ${c.brand} · BuiltWith ${n}`, c.brand, c.status, c.leads_left,
    c.capped, c.fetched_at).run();
}

/** An ENABLED rule on campaign n (and the campaign unless camp === null). */
export async function seedRule(h: H, n: number, o: Json = {}, camp: Json | null = {}): Promise<number> {
  if (camp) await seedCamp(h, n, camp);
  const r = { name: `Rule ${n}`, workspace: camp?.workspace ?? "westpeak", brand: "cloudpeak", technologies_json: '["Shopify"]',
    countries_json: '["US"]', min_unsent: 500, daily_cap: 2000, state: "enabled", ...o };
  const row = await h.env.DB.prepare(`INSERT INTO lg_la_rules (name, campaign_id, campaign_name, workspace, brand,
    technologies_json, countries_json, min_unsent, daily_cap, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).bind(r.name, cid(n), `LEGACY · CloudPeak · BuiltWith ${n}`,
    r.workspace, r.brand, r.technologies_json, r.countries_json, r.min_unsent, r.daily_cap, r.state, ago(DAY), ago(DAY))
    .first<{ id: number }>();
  return row!.id;
}

let seq = 0;
export async function seedRun(h: H, o: Json = {}): Promise<number> {
  const row: Json = {
    run_key: `la_test${++seq}`, origin: "engine", trigger: "manual", source: "builtwith", status: "queued",
    technologies_json: '["Shopify"]', countries_json: '["US"]', workspace: "westpeak", brand: "cloudpeak",
    started_at: ago(MIN), created_at: ago(MIN), next_attempt_at: ago(MIN), ...o,
  };
  const cols = Object.keys(row);
  const r = await h.env.DB.prepare(
    `INSERT INTO lg_la_runs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...cols.map((c) => row[c])).first<{ id: number }>();
  return r!.id;
}

export async function seedBounce(h: H, n: number, sent: number, bounced: number, checkedAt = ago(5 * MIN)) {
  await h.env.DB.prepare("INSERT OR REPLACE INTO lg_la_bounce_24h (campaign_id, sent_24h, bounced_24h, checked_at) VALUES (?, ?, ?, ?)")
    .bind(cid(n), sent, bounced, checkedAt).run();
}

export const runRow = (h: H, id: number) => one(h, "SELECT * FROM lg_la_runs WHERE id = ?", id);
export const ruleRow = (h: H, id: number) => one(h, "SELECT * FROM lg_la_rules WHERE id = ?", id);
export const events = (h: H, runId: number) =>
  rows(h, "SELECT kind, stage, detail_json FROM lg_la_run_events WHERE run_id = ? ORDER BY id", runId);
export const ruleLog = (h: H) => rows(h, "SELECT rule_id, actor, action, detail_json FROM lg_la_rule_log ORDER BY id");
