// Cold Emailing Campaigns (2026-11-06, Pedro). Per-campaign funnel for the
// campaigns that matter: "NEW · <Brand> · <Kind>" (follow-ups only) and
// "LEGACY · <Brand> · <Source>" (running), Westpeak + PelicanIQ workspaces.
//
// Rules:
// - Instantly is READ-ONLY (campaign list, analytics, analytics/daily, the
//   leads/list search, GET campaign). Every call is claimed first in the
//   shared per-workspace daily budget (claimCalls).
// - runColdSync runs on its own cron (COLD_CRON, :05 and :35), at most every COLD_SYNC_EVERY_MIN.
// - Contacted / Replied / Positive come from Instantly per UTC day
//   (new leads contacted, unique replies -- Instantly already excludes
//   auto-replies there, they are reported separately -- unique opportunities).
//   Booked / Held / Won are deals traced to the campaign through the Adam
//   Stone reply note (sdr_ac_deal_rollup.campaign): bookings from
//   sdr_booking_events, held/won from sdr_funnel_pd_deals.
// - Routes read D1 only and are admin-only; D1 failure = 503.

import { addDays, ptDate } from "./aecore";
import { metTarget, RATE_TARGETS, RATES, type CoreMetric as Metric } from "./funnel";
import { campaignAnalytics, campaignDaily, campaignSteps, countUncontacted, instantlyReadKey, listCampaigns, listLeadVars } from "./instantly";
import { claimCalls, OB_WORKSPACES } from "./obcampaigns";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_cold_campaigns";
/** Own cron trigger (wrangler.toml) fires at :05 and :35; the 55-min gate makes it hourly. */
export const COLD_CRON = "5,35 * * * *";
export const COLD_SYNC_EVERY_MIN = 55;
export const COLD_SYNC_AT_KEY = "cold_campaigns.sync_at";
export const COLD_DAILY_DAYS = 14;
/** Leads-left count stops at this many pages (100 each): shown as "1,500+". */
export const COLD_LEFT_PAGES = 15;
export const COLD_SAMPLE_LEADS = 3;
export const COLD_SAMPLE_STEPS = 2;

const NAME_RE = /^(NEW|LEGACY)\s*·\s*([^·]+?)\s*·\s*(.+?)\s*$/;

export function parseColdName(name: string): { family: "NEW" | "LEGACY"; brand: string; kind: string } | null {
  const m = NAME_RE.exec(name);
  return m ? { family: m[1] as "NEW" | "LEGACY", brand: m[2], kind: m[3] } : null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function guard(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "cold_campaigns_unavailable" }, 503);
  }
}

const putSetting = (env: Env, key: string, value: string, at: string) => env.DB.prepare(
  "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) " +
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, value, at);

/** One workspace: list the NEW/LEGACY campaigns, lifetime stats, daily rows, leads left. */
async function syncWorkspace(env: Env, ws: string, now: Date): Promise<string | null> {
  const key = instantlyReadKey(env, ws);
  if (!key) return "no_key";
  if (!(await claimCalls(env, ws, now, 3))) return "budget";
  const found = new Map<string, { name: string; status: number | null }>();
  for (const search of ["NEW", "LEGACY"]) {
    const r = await listCampaigns(env, key, search);
    if (!r.ok) return `list_${r.error}`;
    for (const c of r.data) if (parseColdName(c.name)) found.set(c.id, { name: c.name, status: c.status });
  }
  const ids = [...found.keys()];
  const at = now.toISOString();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM sdr_cold_campaigns WHERE workspace = ? AND campaign_id NOT IN (SELECT value FROM json_each(?))`).bind(ws, JSON.stringify(ids)),
  ];
  if (!ids.length) { await env.DB.batch(stmts); return null; }
  const st = await campaignAnalytics(env, key, ids);
  if (!st.ok) return `analytics_${st.error}`;
  const byId = new Map(st.data.map((c) => [c.id, c]));
  const to = now.toISOString().slice(0, 10), from = addDays(to, -(COLD_DAILY_DAYS - 1));
  let error: string | null = null;
  for (const id of ids) {
    const f = found.get(id)!; const p = parseColdName(f.name)!; const c = byId.get(id);
    let left: number | null = null, capped = 0;
    // Leads left only matters for LEGACY (NEW is follow-ups only). Calls are
    // claimed per page actually read (2026-11-09: claiming 15 up front per
    // campaign twice an hour exhausted the shared Westpeak daily budget).
    if (p.family === "NEW" || (c?.leads ?? 0) === 0) left = 0;
    else {
      const u = await countUncontacted(env, key, id, COLD_LEFT_PAGES, undefined, () => claimCalls(env, ws, now, 1));
      if (u.ok) { left = u.data.count; capped = u.data.capped ? 1 : 0; } else error = `left_${u.error}`;
    }
    stmts.push(env.DB.prepare(
      `INSERT INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status, leads, contacted, bounced, leads_left, leads_left_capped, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (campaign_id) DO UPDATE SET workspace = excluded.workspace, name = excluded.name, family = excluded.family, brand = excluded.brand,
         kind = excluded.kind, status = excluded.status, leads = excluded.leads, contacted = excluded.contacted, bounced = excluded.bounced,
         leads_left = COALESCE(excluded.leads_left, sdr_cold_campaigns.leads_left),
         leads_left_capped = CASE WHEN excluded.leads_left IS NULL THEN sdr_cold_campaigns.leads_left_capped ELSE excluded.leads_left_capped END,
         fetched_at = excluded.fetched_at`,
    ).bind(id, ws, f.name, p.family, p.brand, p.kind, c?.status ?? f.status, c?.leads ?? 0, c?.contacted ?? 0, c?.bounced ?? 0, left, capped, at));
    if (!(await claimCalls(env, ws, now, 1))) { error = "budget"; continue; }
    const d = await campaignDaily(env, key, id, from, to);
    if (!d.ok) { error = `daily_${d.error}`; continue; }
    for (const r of d.data) {
      stmts.push(env.DB.prepare(
        `INSERT INTO sdr_cold_daily (campaign_id, day, sent, new_contacted, replies, auto_replies, positive, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (campaign_id, day) DO UPDATE SET sent = excluded.sent, new_contacted = excluded.new_contacted, replies = excluded.replies,
           auto_replies = excluded.auto_replies, positive = excluded.positive, fetched_at = excluded.fetched_at`,
      ).bind(id, r.day, r.sent, r.new_contacted, r.replies, r.auto_replies, r.positive, at));
    }
  }
  await env.DB.batch(stmts);
  return error;
}

/** The COLD_CRON slot, at most every COLD_SYNC_EVERY_MIN. Never throws. */
export async function runColdSync(env: Env, now = new Date(), force = false): Promise<{ ran: boolean; skipped?: string; errors?: string[] }> {
  try {
    const last = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(COLD_SYNC_AT_KEY).first<{ value: string }>();
    if (!force && last && now.getTime() - Date.parse(last.value) < COLD_SYNC_EVERY_MIN * 60_000) return { ran: false, skipped: "too_soon" };
    const at = now.toISOString();
    await putSetting(env, COLD_SYNC_AT_KEY, at, at).run();
    const errors: string[] = [];
    for (const ws of OB_WORKSPACES) {
      const e = await syncWorkspace(env, ws, now);
      if (e) errors.push(`${ws}:${e}`);
    }
    await putSetting(env, "cold_campaigns.status", JSON.stringify({ at, errors }), at).run();
    console.log(`${LOG} sync ${JSON.stringify({ errors })}`);
    return { ran: true, errors };
  } catch (err) {
    console.warn(`${LOG} sync_failed`, String(err).slice(0, 200));
    return { ran: false, skipped: "error" };
  }
}

type Counts = Record<Metric, number>;
const zero = (): Counts => ({ contacted: 0, replies: 0, positive: 0, booked: 0, held: 0, won: 0 });
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Rates in percent (2 dp) with the Reports targets. Pure. */
export function coldRates(c: Counts) {
  return RATES.map((r) => {
    const pct = c[r.den] ? Math.round((c[r.num] / c[r.den]) * 10_000) / 100 : null;
    const target = RATE_TARGETS[r.key] ?? null;
    return { key: r.key, label: r.label, pct, target, met: metTarget(pct, target) };
  });
}

/** Sun-Sat PT week containing `day`. */
export function weekOf(day: string): { from: string; to: string } {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  const from = addDays(day, -dow);
  return { from, to: addDays(from, 6) };
}

export function parseRange(url: URL, now: Date): { from: string; to: string } | string {
  const f = url.searchParams.get("from"), t = url.searchParams.get("to");
  if (!f && !t) return weekOf(ptDate(now.getTime()));
  if (!f || !t || !DAY_RE.test(f) || !DAY_RE.test(t) || f > t) return "invalid_range";
  if (Date.parse(t) - Date.parse(f) > 92 * 86_400_000) return "range_too_long";
  return { from: f, to: t };
}

interface CampRow { campaign_id: string; workspace: string; name: string; family: string; brand: string; kind: string; status: number | null;
  leads: number; contacted: number; bounced: number; leads_left: number | null; leads_left_capped: number; fetched_at: string }

/** GET /api/cold-campaigns?from=&to= */
export async function handleColdCampaigns(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  return guard(user, "list", async () => {
    const range = parseRange(url, now);
    if (typeof range === "string") return json({ ok: false, error: range }, 400);
    const { from, to } = range;
    const camps = (await env.DB.prepare("SELECT * FROM sdr_cold_campaigns ORDER BY family DESC, brand, kind").all<CampRow>()).results ?? [];
    const sums = (await env.DB.prepare(
      `SELECT campaign_id, SUM(new_contacted) contacted, SUM(replies) replies, SUM(positive) positive, SUM(sent) sent
       FROM sdr_cold_daily WHERE day >= ? AND day <= ? GROUP BY campaign_id`,
    ).bind(from, to).all<{ campaign_id: string; contacted: number; replies: number; positive: number; sent: number }>()).results ?? [];
    const today = now.toISOString().slice(0, 10);
    const pace = (await env.DB.prepare(
      "SELECT campaign_id, SUM(new_contacted) n FROM sdr_cold_daily WHERE day >= ? AND day <= ? GROUP BY campaign_id",
    ).bind(addDays(today, -7), addDays(today, -1)).all<{ campaign_id: string; n: number }>()).results ?? [];
    const booked = (await env.DB.prepare(
      `SELECT be.received_at AS at, r.campaign AS campaign FROM sdr_booking_events be JOIN sdr_ac_deal_rollup r ON r.deal_id = be.deal_id
       WHERE be.kind = 'created' AND be.old_invitee_uri IS NULL AND be.received_at >= ? AND be.received_at < ? AND r.campaign IS NOT NULL`,
    ).bind(addDays(from, -1), addDays(to, 2)).all<{ at: string; campaign: string }>()).results ?? [];
    const pd = (await env.DB.prepare(
      `SELECT d.metric AS metric, r.campaign AS campaign FROM sdr_funnel_pd_deals d JOIN sdr_ac_deal_rollup r ON r.deal_id = d.deal_id
       WHERE d.day >= ? AND d.day <= ? AND r.campaign IS NOT NULL`,
    ).bind(from, to).all<{ metric: "held" | "won"; campaign: string }>()).results ?? [];
    const status = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = 'cold_campaigns.status'").first<{ value: string }>();

    const byName = new Map(camps.map((c) => [norm(c.name), c.campaign_id]));
    const extra = new Map<string, Counts>();
    const bump = (name: string, m: Metric) => {
      const id = byName.get(norm(name));
      if (!id) return;
      const c = extra.get(id) ?? zero(); c[m]++; extra.set(id, c);
    };
    for (const b of booked) { const d = ptDate(Date.parse(b.at)); if (d >= from && d <= to) bump(b.campaign, "booked"); }
    for (const r of pd) bump(r.campaign, r.metric);
    const sumBy = new Map(sums.map((s) => [s.campaign_id, s]));
    const paceBy = new Map(pace.map((p) => [p.campaign_id, p.n]));

    const rows = camps.map((c) => {
      const s = sumBy.get(c.campaign_id); const x = extra.get(c.campaign_id) ?? zero();
      const counts: Counts = { contacted: s?.contacted ?? 0, replies: s?.replies ?? 0, positive: s?.positive ?? 0, booked: x.booked, held: x.held, won: x.won };
      const perDay = (paceBy.get(c.campaign_id) ?? 0) / 7;
      return {
        campaign_id: c.campaign_id, workspace: c.workspace, name: c.name, family: c.family, brand: c.brand, kind: c.kind, status: c.status,
        leads: c.leads, sent: s?.sent ?? 0, bounced_lifetime: c.bounced, leads_left: c.leads_left, leads_left_capped: c.leads_left_capped === 1,
        new_per_day: Math.round(perDay), days_left: c.leads_left !== null && perDay > 0 ? Math.round((c.leads_left / perDay) * 10) / 10 : null,
        counts, rates: coldRates(counts), fetched_at: c.fetched_at,
      };
    });
    const total = (pick: (r: (typeof rows)[number]) => boolean) => {
      const t = zero();
      for (const r of rows) if (pick(r)) for (const k of Object.keys(t) as Metric[]) t[k] += r.counts[k];
      return { counts: t, rates: coldRates(t) };
    };
    const brands = [...new Set(rows.map((r) => r.brand))];
    return json({
      ok: true, generated_at: now.toISOString(), from, to, sync: status ? JSON.parse(status.value) : null,
      rows,
      totals: { all: total(() => true), by_brand: brands.map((b) => ({ brand: b, ...total((r) => r.brand === b) })),
        by_family: ["NEW", "LEGACY"].map((f) => ({ family: f, ...total((r) => r.family === f) })) },
    });
  });
}

/** Instantly HTML body -> plain text (the sample shows text, never raw HTML). */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(div|p|li|h\d)>/gi, "\n").replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Fill {{var}} from a lead. Spintax ({{RANDOM | a | b}} or {{a|b|c}}) takes
 *  its first option; nested blocks resolve inside-out (a few passes). Sender
 *  variables become a placeholder; a missing variable is shown as [[name]]. */
export function renderTemplate(tpl: string, vars: Record<string, string>, missing: Set<string>): string {
  const lower = new Map(Object.entries(vars).map(([k, v]) => [k.toLowerCase(), v]));
  let out = tpl;
  for (let pass = 0; pass < 6; pass++) {
    const next = out.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, raw: string) => {
      if (/^random\s*\|/i.test(raw)) return raw.split("|")[1]?.trim() ?? "";
      if (raw.includes("|")) return raw.split("|")[0].trim();
      if (/^sendingaccount/i.test(raw) || /^accountsignature$/i.test(raw)) return `[${raw}]`;
      const v = vars[raw] ?? lower.get(raw.toLowerCase());
      if (v !== undefined && v !== "") return v;
      missing.add(raw);
      return `[[${raw}]]`;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

/** GET /api/cold-campaigns/:id/sample: the first steps rendered for a few
 *  random leads of the campaign. Live read (3 Instantly calls), admin only. */
export async function handleColdSample(env: Env, user: SdrUser, id: string, now = new Date()): Promise<Response> {
  return guard(user, "sample", async () => {
    const c = await env.DB.prepare("SELECT workspace, name FROM sdr_cold_campaigns WHERE campaign_id = ?").bind(id).first<{ workspace: string; name: string }>();
    if (!c) return json({ ok: false, error: "not_found" }, 404);
    const key = instantlyReadKey(env, c.workspace);
    if (!key) return json({ ok: false, error: "workspace_unconfigured" }, 503);
    if (!(await claimCalls(env, c.workspace, now, 2))) return json({ ok: false, error: "budget" }, 429);
    const steps = await campaignSteps(env, key, id);
    if (!steps.ok) return json({ ok: false, error: `instantly_${steps.error}` }, 502);
    const leads = await listLeadVars(env, key, id, 50);
    if (!leads.ok) return json({ ok: false, error: `instantly_${leads.error}` }, 502);
    const pool = [...leads.data];
    const picked: typeof pool = [];
    while (pool.length && picked.length < COLD_SAMPLE_LEADS) picked.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    const first = steps.data.slice(0, COLD_SAMPLE_STEPS);
    const samples = picked.map((l) => {
      const missing = new Set<string>();
      const out = first.map((s) => ({
        step: s.step, delay: s.delay,
        subject: renderTemplate(htmlToText(s.subject), l.vars, missing),
        body: renderTemplate(htmlToText(s.body), l.vars, missing),
      }));
      return { email: l.email, company: l.vars.companyName ?? null, website: l.vars.website ?? null, steps: out, missing: [...missing] };
    });
    return json({
      ok: true, campaign_id: id, name: c.name, total_steps: steps.data.length,
      templates: first.map((s) => ({ step: s.step, subject: htmlToText(s.subject), body: htmlToText(s.body) })),
      samples,
    });
  });
}

/** POST /api/cold-campaigns/sync (admin): refresh now. */
export async function handleColdSync(env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guard(user, "sync", async () => json({ ok: true, result: await runColdSync(env, now, true) }));
}
