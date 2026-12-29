// Loading-stage fixtures for the engine suites (task 21). POST
// /api/v2/leads/add is answered by the existing Instantly stub's ledger
// (ixaddleads.ts: skip_if_in_workspace, idempotency replay, faults) layered
// over the laengfx recording stub, so every call is still in up.calls and
// any other request keeps its laengfx answer. Seeds put a run straight into
// running/loading with verified leads. Fictional .example domains only.
import { vi } from "vitest";
import { createAddLeadsLedger, type IxAddLeadsOpts, type IxAddResult } from "./ixaddleads";
import { ago, cid, DAY, engineOn, INSTANTLY, seedRule, seedRun, T0, type Call, type Json, type Upstream } from "./laengfx";

export { createdLeads } from "./ixaddleads";

const WS_BY_KEY: Record<string, string> = { "k-westpeak": "westpeak", "k-pelicaniq": "pelicaniq" };
const ADD = "/api/v2/leads/add";

/** One leads/add call: parsed body + what the ledger did with it. */
export interface AddCall { ws: string | null; body: Json; result?: IxAddResult }

/** Install the leads/add ledger over the current (laengfx) fetch. */
export function stubAddLeads(up: Upstream, opts: IxAddLeadsOpts = {}): AddCall[] {
  const adds: AddCall[] = [];
  const ledger = createAddLeadsLedger(opts);
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.origin !== INSTANTLY || method !== "POST" || url.pathname !== ADD) return previous(input as RequestInfo, init);
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    const ws = WS_BY_KEY[auth.replace(/^Bearer /, "")] ?? null;
    const body = JSON.parse(String(init?.body ?? "{}")) as Json;
    const call: Call = { method, origin: url.origin, path: url.pathname, query: url.searchParams, ws, body };
    up.calls.push(call);
    const a: AddCall = { ws, body };
    adds.push(a);
    if (!ws) return new Response("unauthorized", { status: 401 });
    return ledger.answer(ws, body, init?.signal, (r) => { a.result = r; });
  });
  return adds;
}

export const addEmails = (a: AddCall): string[] => (a.body.leads as Json[]).map((l) => String(l.email));

type H = { env: { DB: D1Database } };

/** An enabled rule on campaign n + its run in running/loading with `k`
 *  verified leads (domains v1..vk.example, GB, Shopify). */
export async function loadingRun(h: H, n: number, k: number, o: { rule?: Json; run?: Json; camp?: Json } = {}) {
  await engineOn(h as never);
  const ruleId = await seedRule(h as never, n, { daily_cap: 2000, ...o.rule }, { ...o.camp });
  const ws = o.camp?.workspace ?? "westpeak";
  const runId = await seedRun(h as never, {
    rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "loading", goal: 2000, stock_before: 300,
    pulled: k + 4, filtered_out: 4, eligible: k, verified: k, workspace: ws, brand: "cloudpeak",
    cursor_json: JSON.stringify({ v: 1, lang_id: 0, lang_retry: {}, elv: { phase: "uploaded", at: ago(DAY), list_id: "list1",
      emails: Array.from({ length: k }, (_, i) => `jane@v${i + 1}.example`) } }),
    ...o.run,
  });
  await addLeadRows(h, runId, ruleId, n, ws, k, "v", "verified", "ok");
  // Since 0070 an ELV-verified lead carries verified_at = the upload time
  // (cursor elv.at); a failed / skipped run keeps such leads adoptable
  // (TASK-004-027 releases only undated or older ones).
  await h.env.DB.prepare("UPDATE lg_la_leads SET verified_at = ? WHERE run_id = ?").bind(ago(DAY), runId).run();
  return { ruleId, runId };
}

/** Bulk insert k lead rows `<p>1.example`..: one statement (json_each). */
export async function addLeadRows(
  h: H, runId: number, ruleId: number, n: number, ws: string, k: number, p: string, state: string, elv: string | null,
  createdAt = T0.toISOString(),
) {
  const nums = Array.from({ length: k }, (_, i) => i + 1);
  await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, first_name,
    company, website, country, vertical, tech, vars_json, elv_result, state, exclude_reason, created_at)
    SELECT ?1, ?2, ?3, 'cloudpeak', ?4, ?5 || value || '.example', 'jane@' || ?5 || value || '.example',
    CASE WHEN value % 2 = 0 THEN '' ELSE 'Jane' END, ?5 || value || ' Co', 'https://' || ?5 || value || '.example',
    'GB', 'Shopping', 'Shopify', '{"services":"web design","examples":"a, b"}', ?6, ?7,
    CASE WHEN ?7 = 'excluded' THEN 'unverified' END, ?8 FROM json_each(?9)`)
    .bind(runId, ruleId, ws, cid(n), p, elv, state, createdAt, JSON.stringify(nums)).run();
}
