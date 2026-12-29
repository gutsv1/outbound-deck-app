// MCP server (2026-11-08) -- POST /mcp, Streamable HTTP transport, JSON only.
//
// ── INVARIANTS ──────────────────────────────────────────────────────────────
//
//   1. READ-ONLY UNLESS MARKED. Every tool is a request against an existing
//      admin route, dispatched in-process through the SAME apiRouter the SPA
//      uses (passed in by src/index.ts -- importing it here would be a cycle).
//      Tools are GETs by default. A tool reaches a POST only when its entry
//      says `method: "POST"` (2026-12-07: the Customizer tools, which queue a
//      job -- nothing edits, deletes or loads leads). Those carry
//      readOnlyHint false so clients ask before calling them.
//   2. ONE SOURCE OF TRUTH. Tools reuse the route handlers, so scoping, admin
//      gates, budget gates and caches all behave exactly as on the page.
//   3. BEARER ONLY. A personal token from src/mcptokens.ts; no cookie is read
//      and the session gate's cross-origin check does not apply (this is not a
//      browser route). 401 carries WWW-Authenticate so clients prompt.
//   4. 60 CALLS / MINUTE / TOKEN, counted from sdr_mcp_calls, which is also
//      the audit trail (one row per tools/call, including refused ones).
//   5. Stateless: no Mcp-Session-Id, no SSE. GET/DELETE answer 405 as the
//      spec allows for a server that does not offer a stream.
import type { Env, SdrUser } from "./types";
import { resolveApiToken } from "./mcptokens";
import { CZ_PROFILES } from "./czcore";
import { CZ_MAX_UPLOAD_BYTES } from "./types";

export type ApiDispatch = (request: Request, url: URL, user: SdrUser) => Promise<Response>;

export const MCP_RATE_PER_MIN = 60;
export const MCP_TEXT_CAP = 200_000;
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "outbound-deck", title: "Outbound Deck", version: "1.2.0" };
const INSTRUCTIONS =
  "Read-only access to Outbound Deck, Westpeak's SDR operations console: SDR deals and lanes, " +
  "reply SLA, intent audit, demo bookings and the booking-event audit, daily/trend/funnel " +
  "reports (including cold calling per SDR), mailbox health, cold campaigns, A/B tests, AE load " +
  "and roster, fleet directives and system status, plus the lead Customizer: search BuiltWith (search_builtwith), " +
  "queue personalization from BuiltWith (customize_builtwith) or from your own CSV (customize_leads), watch the job " +
  "(get_customizer_job) and fetch the personalized leads (get_customized_leads, filter loadable = verified emails). " +
  "Customizer jobs take minutes to hours; poll get_customizer_job until state is ready. Only the customize_* tools " +
  "change anything (they queue a job). Every tool returns the same JSON the Outbound Deck UI shows. For 'are bookings " +
  "healthy / did every demo land', call audit_booking_events first: list_bookings is the raw " +
  "ledger. Times are UTC ISO-8601 unless a field says PT.";

type Prop = { type: "string" | "integer"; description: string; enum?: (string | number)[] };
interface Tool {
  name: string;
  title: string;
  description: string;
  path: string; // may contain {param} placeholders filled from `pathParams`
  props?: Record<string, Prop>;
  pathParams?: Record<string, RegExp>;
  required?: string[];
  defaults?: Record<string, string | number>;
  /** POST instead of GET; the default is a read-only GET. */
  method?: "POST";
  /** Argument sent as the request body (text/csv) instead of the query. */
  bodyArg?: string;
  /** Talks to a third party (BuiltWith). */
  openWorld?: boolean;
  /** Has side effects even though it is a GET (spends a BuiltWith technology slot). */
  sideEffect?: boolean;
}

const s = (description: string, e?: string[]): Prop => ({ type: "string", description, ...(e ? { enum: e } : {}) });
const n = (description: string, e?: number[]): Prop => ({ type: "integer", description, ...(e ? { enum: e } : {}) });
const ID = /^\d{1,12}$/;
const CZ_ID = /^cz_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROFILES = Object.keys(CZ_PROFILES);
const BW_COUNTRY = "Two-letter country code, default US (US, CA, GB, IE and other supported demo countries).";

export const TOOLS: Tool[] = [
  { name: "get_status", title: "System status", path: "/api/status", description: "Outbound Deck health: worker liveness, Pipedrive API budget, ingest rejections." },
  { name: "list_deals", title: "SDR deals", path: "/api/deals", description: "SDR deals worked by the Adam Stone agent lanes, newest activity first.",
    props: { lane: s("Lane key, e.g. westi, saleout, salein, plqi, inlu, bry."), kind: s("Deal kind filter."), agent: s("Agent filter."), limit: n("Max rows.") } },
  { name: "get_deal", title: "SDR deal detail", path: "/api/deals/{deal_id}", description: "One SDR deal with its event timeline.",
    props: { deal_id: s("Pipedrive deal id (digits).") }, pathParams: { deal_id: ID }, required: ["deal_id"] },
  { name: "get_deal_drift", title: "Deal drift", path: "/api/deals/drift", description: "Deals where Outbound Deck and Pipedrive disagree (last nightly reconcile)." },
  { name: "get_deal_cycles", title: "Deal cycles", path: "/api/deals/cycles", description: "Deal cycle-time stats per lane." },
  { name: "list_agents", title: "Agent fleet", path: "/api/agents", description: "JetHatch SDR agent fleet: state, last run, stalls." },
  { name: "get_reply_sla", title: "Reply SLA", path: "/api/sla", description: "Inbound reply -> first AI reply latency per lane, breaches over 4h, cap-locked threads.",
    props: { days: n("Window in days (default 14).", [7, 14]) }, defaults: { days: 14 } },
  { name: "list_intent_audit", title: "Intent audit", path: "/api/audit", description: "Adam Stone note intent audit rows (would_create / created / skipped).",
    props: { lane: s("Lane key."), intent: s("Intent filter."), action: s("Action filter."), deal_id: s("Pipedrive deal id."), limit: n("Max rows.") } },
  { name: "list_bookings", title: "Demo bookings", path: "/api/bookings", description: "Calendly demo bookings and their Pipedrive processing state, newest first. The raw ledger: use audit_booking_events for a verdict on whether the pipeline is healthy.",
    props: { status: s("Processing status filter: done, no_deal, pending, failed, ignored (default all)."), route: s("Booking route filter: outbound, plq, inlume."), company: s("Alias of route."), kind: s("Created bookings or their cancellations.", ["created", "canceled"]), deal_id: s("Only events processed against this Pipedrive deal id."), days: n("Look-back days.", [1, 7, 30]), window: s("Alias of days."), limit: n("Max rows (1-200).") } },
  { name: "audit_booking_events", title: "Booking event audit", path: "/api/bookings/audit", description: "Audit the Calendly booking ledger for a window: a verdict (ok / attention / degraded), a headline, status counts and only the findings that fired, each with the offending events and the steps the drain never finished. Catches failed events, overdue retries, events never picked up, rows settled done without their VIP DEMO activity or cancel note, Slack cards never settled, bookings with no open deal, unrouted Calendly teams, a silent webhook and stuck/dead no-deal alerts. Read-only; a retry is a human decision on Outbound Deck > Bookings.",
    props: { days: n("Window in days.", [1, 3, 7, 14, 30]), route: s("Company route key: outbound, plq, inlume (default all).") } },
  { name: "get_report_daily", title: "Daily report", path: "/api/reports/daily", description: "The daily SDR report for one day (sends, replies, bookings per lane).",
    props: { day: s("Day as YYYY-MM-DD. Defaults to the latest.") } },
  { name: "get_report_trend", title: "Trend report", path: "/api/reports/trend", description: "Daily report metrics as a trend.",
    props: { days: n("Number of days."), to: s("Last day, YYYY-MM-DD.") } },
  { name: "get_report_bookings", title: "Bookings report", path: "/api/reports/bookings", description: "Booked and held demos report.",
    props: { day: s("Day as YYYY-MM-DD.") } },
  { name: "get_report_cold_calling", title: "Cold calling per SDR", path: "/api/reports/cold-calling", description: "Per-SDR cold-calling (dialer) report for a date range: dialed, connected, booked, callback, dnc, voicemail, bad_number, talk_sec, active_min, days_active and the derived rates for each SDR with its per-day breakdown, plus team totals and a team daily series. Days are Pacific dates.",
    props: { from: s("Start day, YYYY-MM-DD (pass with to). Both omitted = this PT week."), to: s("End day, YYYY-MM-DD (with from). The range may not exceed 92 days."), co: s("Brand filter.", ["WP", "PLQ", "INV", "OTHER"]) } },
  { name: "get_report_funnel", title: "Full funnel", path: "/api/reports/funnel", description: "Full outbound funnel for a week (default), a month or a custom range (<= 93 days): rollup of all brands + per brand (Westpeak/CloudPeak, PelicanIQ, Inlume); cold emailing (contacted, replies, positives, booked), cold calling (dialed, connected, booked) and combined (booked, held, won) with rates vs targets. Demos booked = the Pipedrive Demo Booked filters per day. Month/custom tables are grouped by Sun-Sat week; 'daily' carries per-day tables.",
    props: { week: s("Any day in the week, YYYY-MM-DD."), month: s("A month, YYYY-MM (instead of week)."), from: s("Custom range start, YYYY-MM-DD (with to)."), to: s("Custom range end, YYYY-MM-DD (with from).") } },
  { name: "get_mailbox_health", title: "Mailbox health", path: "/api/mailboxes", description: "Mailbox fleet health summary across Instantly workspaces." },
  { name: "list_mailbox_domains", title: "Mailbox domains", path: "/api/mailboxes/domains", description: "Sending domains with health scores, DNS and blocklist state." },
  { name: "get_mailbox_domain", title: "Mailbox domain", path: "/api/mailboxes/domains/{domain}", description: "One sending domain with its mailboxes.",
    props: { domain: s("Domain, e.g. trywestpeak.example.") }, pathParams: { domain: /^[A-Za-z0-9.-]{1,253}$/ }, required: ["domain"] },
  { name: "list_mailbox_events", title: "Mailbox events", path: "/api/mailboxes/events", description: "Mailbox health event feed.",
    props: { kind: s("Event kind filter."), days: n("Look-back days."), before: s("Cursor.") } },
  { name: "list_outbound_campaigns", title: "Outbound campaigns", path: "/api/outbound/campaigns", description: "Outbound Instantly campaigns and their gate state." },
  { name: "list_cold_campaigns", title: "Cold emailing campaigns", path: "/api/cold-campaigns", description: "Cold emailing campaign funnel (NEW and LEGACY campaigns).",
    props: { from: s("Start day YYYY-MM-DD."), to: s("End day YYYY-MM-DD.") } },
  { name: "list_ab_tests", title: "A/B tests", path: "/api/ab-tests", description: "Cold email A/B tests with per-arm results." },
  { name: "get_ab_test", title: "A/B test", path: "/api/ab-tests/{id}", description: "One A/B test with arm stats and significance.",
    props: { id: s("A/B test id (digits).") }, pathParams: { id: ID }, required: ["id"] },
  { name: "get_ae_load", title: "AE load", path: "/api/ae-load", description: "Account executive demo load and availability." },
  { name: "list_ae_roster", title: "AE roster", path: "/api/ae-roster", description: "Account executive roster and routing settings." },
  { name: "list_directives", title: "Fleet directives", path: "/api/directives", description: "Directives sent to the SDR agent fleet and their deliveries." },
  // Customizer (2026-12-07): BuiltWith -> personalization -> leads back.
  { name: "search_builtwith", title: "Search BuiltWith", path: "/api/customizer/builtwith", openWorld: true, sideEffect: true,
    description: "Find businesses on BuiltWith. BuiltWith searches by TECHNOLOGY a website uses, in one country; to target an INDUSTRY, " +
      "pick technologies that industry uses and add industry to keep only matching sites. Examples: restaurants -> Toast, TouchBistro, " +
      "OpenTable, Resy, Popmenu, BentoBox, ChowNow (industry \"Food And Drink\"); medical / dental / clinics -> Jane, NexHealth, Zocdoc, " +
      "Weave, Solutionreach (industry \"Health\"); construction / trades / home services -> Jobber, Housecall Pro, ServiceTitan, Houzz " +
      "(industry \"Business And Industrial, Home And Garden\"); online stores -> Shopify, WooCommerce, BigCommerce. Use BuiltWith's exact " +
      "technology name. industry matches BuiltWith's site category (comma-separate several); industries_seen lists the categories found. " +
      "Returns one lead per site with its best contact (named owner when BuiltWith has one, else the main inbox), up to 500 inline; pass " +
      "next_offset back as offset for more. COST: each technology not yet used this period spends one BuiltWith technology slot from the " +
      "team's monthly allowance; reusing a technology is free. If BuiltWith refuses (builtwith_tech_limit / tech_slots_exhausted) the " +
      "allowance is used up: only the technologies in `unlocked` work until it resets.",
    props: { technology: s("BuiltWith technology name, e.g. Shopify, Toast, Jane, Jobber."), country: s(BW_COUNTRY),
      industry: s("Optional site category filter, e.g. Food And Drink, Health, Business And Industrial. Comma-separate several."),
      pages: n("BuiltWith pages to walk, 1-5 (default 1, or 3 with industry). Each page is up to ~2,000 sites; no extra slot cost."),
      offset: s("next_offset from a previous call, to continue.") },
    required: ["technology"] },
  { name: "customize_builtwith", title: "Customize leads from BuiltWith", path: "/api/customizer/builtwith/jobs", method: "POST", openWorld: true,
    description: "Same search as search_builtwith (technology + country, optional industry and pages), then queue the matching leads in " +
      "the Customizer for personalization. Returns the queued job (job.id). Then poll get_customizer_job and fetch results with " +
      "get_customized_leads. Pass next_offset back as offset to continue. Profile plq = PelicanIQ copy (default). Same slot cost rules.",
    props: { technology: s("BuiltWith technology name, e.g. Shopify, Toast."), country: s(BW_COUNTRY),
      industry: s("Optional site category filter, e.g. Food And Drink, Health."), pages: n("BuiltWith pages to walk, 1-5."),
      offset: s("next_offset from a previous search/customize call."),
      profile: s("Template profile: plq (PelicanIQ, default), westpeak or inlume.", PROFILES), max_leads: n("Optional cap on leads queued."),
      filename: s("Optional job name shown in Outbound Deck.") },
    required: ["technology"] },
  { name: "customize_leads", title: "Customize a lead list (CSV)", path: "/api/customizer/jobs", method: "POST", bodyArg: "csv",
    description: "Queue your own lead list for personalization. csv = the full CSV text, comma separated, header row first, max 20,000 rows. Accepted layouts: a BuiltWith export, a StoreLeads export, or a simple list with columns website, company_name, email (optional first_name, last_name, title, phone, country, city, industry). Returns the queued job (job.id).",
    props: { csv: s("The CSV text, header row first."), profile: s("Template profile: plq (PelicanIQ), westpeak or inlume.", PROFILES), filename: s("Job name shown in Outbound Deck, e.g. shopify-us.csv.") },
    required: ["csv", "profile"] },
  { name: "list_customizer_jobs", title: "Customizer jobs", path: "/api/customizer/jobs", description: "The 50 newest Customizer jobs with state (queued / running / ready / failed / cancelled), progress and row counts." },
  { name: "get_customizer_job", title: "Customizer job", path: "/api/customizer/jobs/{job_id}",
    description: "One Customizer job: state, stage progress, row counts (loadable = verified email, excluded = catch-all/invalid/nothing extracted) and its event history. Personalized leads are available once state is ready.",
    props: { job_id: s("Job id, cz_...") }, pathParams: { job_id: CZ_ID }, required: ["job_id"] },
  { name: "get_customized_leads", title: "Customized leads", path: "/api/customizer/jobs/{job_id}/rows",
    description: "The personalized leads of a Customizer job, 100 per page: company, website, email, first_name, the personalization fields (services, examples), email verification (elv_result, loadable) and the rendered first-email preview (subject, body). filter loadable (default) = verified emails ready to send. Page through with page until page = pages.",
    props: { job_id: s("Job id, cz_..."), filter: s("Which rows: loadable (default), all, excluded, approved, rejected, edited.", ["loadable", "all", "excluded", "approved", "rejected", "edited"]),
      page: n("Page number, from 1."), q: s("Optional search on company / email / website.") },
    pathParams: { job_id: CZ_ID }, required: ["job_id"], defaults: { filter: "loadable" } },
];

export function toolSchemas() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: { type: "object", properties: t.props ?? {}, required: t.required ?? [], additionalProperties: false },
    annotations: {
      readOnlyHint: !t.method && !t.sideEffect, destructiveHint: false, idempotentHint: !t.method, openWorldHint: !!t.openWorld,
    },
  }));
}

/** Tool args -> "/api/...?..." or an error string. Unknown args are refused. */
export function buildPath(tool: Tool, args: Record<string, unknown>): string | { error: string } {
  const props = tool.props ?? {};
  for (const k of Object.keys(args)) if (!(k in props)) return { error: `unknown argument: ${k}` };
  for (const r of tool.required ?? []) if (args[r] === undefined || args[r] === "") return { error: `missing argument: ${r}` };
  let path = tool.path;
  const qs = new URLSearchParams();
  for (const [k, raw] of Object.entries({ ...(tool.defaults ?? {}), ...args })) {
    if (raw === undefined || raw === null || raw === "") continue;
    if (k === tool.bodyArg) continue; // sent as the body by callTool
    const p = props[k];
    let v: string;
    if (p.type === "integer") {
      const num = Number(raw);
      if (!Number.isInteger(num)) return { error: `${k} must be an integer` };
      v = String(num);
    } else {
      if (typeof raw !== "string" && typeof raw !== "number") return { error: `${k} must be a string` };
      v = String(raw);
      if (v.length > 200) return { error: `${k} is too long` };
    }
    if (p.enum && !p.enum.map(String).includes(v)) return { error: `${k} must be one of ${p.enum.join(", ")}` };
    const re = tool.pathParams?.[k];
    if (re) {
      if (!re.test(v)) return { error: `invalid ${k}` };
      path = path.replace(`{${k}}`, encodeURIComponent(v));
    } else qs.set(k, v);
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

function rpc(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcErr(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function out(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}
const toolText = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });

async function rateLimited(env: Env, tokenId: number): Promise<boolean> {
  const since = new Date(Date.now() - 60_000).toISOString();
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM sdr_mcp_calls WHERE token_id = ? AND called_at > ?")
    .bind(tokenId, since)
    .first<{ c: number }>();
  return (row?.c ?? 0) >= MCP_RATE_PER_MIN;
}

async function logCall(env: Env, tokenId: number, tool: string, status: number): Promise<void> {
  try {
    await env.DB.prepare("INSERT INTO sdr_mcp_calls (token_id, tool, status, called_at) VALUES (?, ?, ?, ?)")
      .bind(tokenId, tool.slice(0, 80), status, new Date().toISOString())
      .run();
  } catch (err) {
    console.warn("sdr_mcp", "audit insert failed", String(err).slice(0, 120));
  }
}

async function callTool(
  env: Env, origin: string, dispatch: ApiDispatch, user: SdrUser, tokenId: number, params: Record<string, unknown>,
) {
  const name = typeof params.name === "string" ? params.name : "";
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { error: { code: -32602, message: `Unknown tool: ${name}` } };
  if (await rateLimited(env, tokenId)) {
    await logCall(env, tokenId, name, 429);
    return { result: toolText(`Rate limit: ${MCP_RATE_PER_MIN} calls per minute per token. Try again shortly.`, true) };
  }
  const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
  const path = buildPath(tool, args);
  if (typeof path !== "string") {
    await logCall(env, tokenId, name, 400);
    return { result: toolText(path.error, true) };
  }
  const url = new URL(path, origin);
  let init: RequestInit = { method: "GET", headers: { Accept: "application/json" } };
  if (tool.method === "POST") {
    let body: Uint8Array | undefined;
    if (tool.bodyArg) {
      const raw = args[tool.bodyArg];
      if (typeof raw !== "string" || !raw.trim()) {
        await logCall(env, tokenId, name, 400);
        return { result: toolText(`${tool.bodyArg} must be non-empty text`, true) };
      }
      body = new TextEncoder().encode(raw);
      if (body.byteLength > CZ_MAX_UPLOAD_BYTES) {
        await logCall(env, tokenId, name, 413);
        return { result: toolText(`${tool.bodyArg} is too large (max ${CZ_MAX_UPLOAD_BYTES} bytes)`, true) };
      }
    }
    init = { method: "POST", headers: { Accept: "application/json", "Content-Type": "text/csv; charset=utf-8",
      "Content-Length": String(body?.byteLength ?? 0) }, body: body ?? new Uint8Array() };
  }
  const res = await dispatch(new Request(url.toString(), init), url, user);
  await logCall(env, tokenId, name, res.status);
  let text = await res.text();
  if (text.length > MCP_TEXT_CAP) text = text.slice(0, MCP_TEXT_CAP) + `\n…[truncated at ${MCP_TEXT_CAP} chars; narrow the query]`;
  return { result: toolText(text, res.status >= 400) };
}

export async function handleMcp(request: Request, env: Env, dispatch: ApiDispatch): Promise<Response> {
  if (request.method !== "POST") return out({ ok: false, error: "method_not_allowed" }, 405, { Allow: "POST" });
  const auth = await resolveApiToken(request, env);
  if (!auth) {
    return out(rpcErr(null, -32001, "Unauthorized: send Authorization: Bearer obd_… (create one on Outbound Deck > Integrations)"), 401, {
      "WWW-Authenticate": 'Bearer realm="outbound-deck"',
    });
  }
  // last_used_at, at most once a minute per token.
  const nowIso = new Date().toISOString();
  await env.DB.prepare("UPDATE sdr_api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
    .bind(nowIso, auth.tokenId, new Date(Date.now() - 60_000).toISOString())
    .run();

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return out(rpcErr(null, -32700, "Parse error"), 400);
  }
  const origin = new URL(request.url).origin;
  const batch = Array.isArray(payload);
  const msgs = (batch ? payload : [payload]) as Record<string, unknown>[];
  if (!msgs.length) return out(rpcErr(null, -32600, "Invalid Request"), 400);

  const replies: unknown[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      if (m && typeof m === "object" && "id" in m && !("method" in m)) continue; // a response from the client: ignore
      replies.push(rpcErr((m as Record<string, unknown>)?.id, -32600, "Invalid Request"));
      continue;
    }
    const isNotification = !("id" in m);
    const id = m.id;
    const params = (m.params && typeof m.params === "object" ? m.params : {}) as Record<string, unknown>;
    if (isNotification) continue; // notifications/initialized, cancelled, ... -> nothing to answer
    switch (m.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        replies.push(rpc(id, {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }));
        break;
      }
      case "ping":
        replies.push(rpc(id, {}));
        break;
      case "tools/list":
        replies.push(rpc(id, { tools: toolSchemas() }));
        break;
      case "tools/call": {
        const r = await callTool(env, origin, dispatch, auth.user, auth.tokenId, params);
        replies.push("error" in r && r.error ? rpcErr(id, r.error.code, r.error.message) : rpc(id, r.result));
        break;
      }
      case "resources/list":
        replies.push(rpc(id, { resources: [] }));
        break;
      case "prompts/list":
        replies.push(rpc(id, { prompts: [] }));
        break;
      default:
        replies.push(rpcErr(id, -32601, `Method not found: ${m.method}`));
    }
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return out(batch ? replies : replies[0]);
}
