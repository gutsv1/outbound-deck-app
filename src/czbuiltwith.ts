// Customizer <- BuiltWith (2026-12-07): search BuiltWith and queue a Customizer
// job straight from the results, for the MCP server (PelicanIQ self-serve).
//
// WHY this file exists: PelicanIQ sends from its own platform, not Instantly,
// so its team needs "find sites on BuiltWith -> personalize -> get the rows
// back" without the Lead Automation engine (which loads into Instantly).
//
// Rules:
//  - Admin only, like every Customizer route.
//  - BuiltWith is reached ONLY through builtwith.listTechnology (list-api;
//    purchase tools are structurally unreachable there). One page per call.
//  - Technology slots are metered in the SAME table as Lead Automation
//    (lg_la_tech_usage, via 'outbound-deck'), and a NEW technology is refused once
//    the period's slots are full, so the LA page meter stays the truth.
//  - The queued job goes through handleCustomizerUpload unchanged: one set of
//    upload rules (source sniffing, row cap, R2 keys) for every entry point.
import { listTechnology, type BwRecord } from "./builtwith";
import { handleCustomizerUpload } from "./customizer";
import { isUploadProfile } from "./czcore";
import { selectContact, techPeriod, techSlotLimit, toBuiltWithCountry } from "./lacore";
import type { Env, SdrUser } from "./types";

const TECH_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+&'()\/-]{0,79}$/;
const OFFSET_RE = /^[A-Za-z0-9_\-=+\/.]{1,200}$/;
/** Leads returned inline by a search (the rest stay countable via `leads`). */
export const BW_SEARCH_MAX_RETURN = 500;
export const CZ_BW_COLUMNS = ["website", "company_name", "email", "first_name", "last_name", "title", "country", "city", "industry"] as const;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export interface CzBwLead {
  website: string; company_name: string; email: string; first_name: string; last_name: string;
  title: string; country: string; city: string; industry: string;
}

/** One lead per site: the best contact (owner/founder before role inboxes).
 *  Sites with no usable email are dropped -- the Customizer needs one. */
export function leadsOf(records: readonly BwRecord[], searched = ""): CzBwLead[] {
  const out: CzBwLead[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (!r.domain || seen.has(r.domain)) continue;
    const c = selectContact(r.contacts, r.domain);
    if (!c) continue;
    seen.add(r.domain);
    const parts = (c.name || "").trim().split(/\s+/);
    const last = parts.length > 1 ? parts.slice(1).join(" ") : "";
    out.push({
      website: r.domain, company_name: r.company, email: c.email, first_name: c.first_name || "",
      last_name: c.first_name ? last : "", title: c.title || "", country: r.country || searched, city: r.city, industry: r.vertical,
    });
  }
  return out;
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export function leadsCsv(leads: readonly CzBwLead[]): string {
  const lines = [CZ_BW_COLUMNS.join(",")];
  for (const l of leads) lines.push(CZ_BW_COLUMNS.map((k) => cell(l[k] ?? "")).join(","));
  return lines.join("\n") + "\n";
}

interface Params { tech: string; country: string; offset: string | null; industry: string; pages: number }
/** Pages walked per call: 1 by default, up to 5 when filtering by industry. */
export const BW_MAX_PAGES = 5;
function params(url: URL): Params | Response {
  const tech = (url.searchParams.get("technology") ?? "").trim();
  if (!TECH_RE.test(tech)) return json({ ok: false, error: "invalid_technology" }, 400);
  const raw = (url.searchParams.get("country") ?? "US").trim().toUpperCase();
  if (!toBuiltWithCountry(raw)) return json({ ok: false, error: "invalid_country", hint: "two-letter code of a supported country, e.g. US, CA, GB, IE" }, 400);
  const offset = url.searchParams.get("offset");
  if (offset !== null && offset !== "" && !OFFSET_RE.test(offset)) return json({ ok: false, error: "invalid_offset" }, 400);
  const industry = (url.searchParams.get("industry") ?? "").trim().slice(0, 80);
  const pr = url.searchParams.get("pages");
  const pages = pr ? Math.floor(Number(pr)) : industry ? 3 : 1;
  if (!Number.isFinite(pages) || pages < 1 || pages > BW_MAX_PAGES) return json({ ok: false, error: "invalid_pages", max: BW_MAX_PAGES }, 400);
  return { tech, country: raw === "UK" ? "GB" : raw, offset: offset || null, industry, pages };
}

/** Case-insensitive "any word of the filter appears in the site's BuiltWith vertical". */
export function industryMatch(vertical: string, industry: string): boolean {
  if (!industry) return true;
  const v = vertical.toLowerCase();
  return industry.toLowerCase().split(/[,|]/).map((w) => w.trim()).filter(Boolean).some((w) => v.includes(w));
}

const LIMIT_HINT = "BuiltWith refused a NEW technology: the BuiltWith account's monthly technology allowance is used up " +
  "(it counts every technology the team pulled this period, on the website and through Outbound Deck). Technologies already " +
  "used this period still work at no extra cost -- see `unlocked`. New ones work again after the allowance resets.";

async function unlocked(env: Env, period: string): Promise<string[]> {
  return ((await env.DB.prepare("SELECT tech FROM lg_la_tech_usage WHERE period_start = ? ORDER BY calls DESC LIMIT 200")
    .bind(period).all<{ tech: string }>()).results ?? []).map((t) => t.tech);
}

/** Slot check + up to p.pages list-api pages + meter. A Response is a refusal. */
async function pullPages(env: Env, p: Params, now: Date) {
  const set = new Map(((await env.DB.prepare(
    "SELECT key, value FROM sdr_settings WHERE key IN ('lead_automation.bw_tech_limit', 'lead_automation.bw_period_day')",
  ).all<{ key: string; value: string }>()).results ?? []).map((s) => [s.key, s.value]));
  const period = techPeriod(now, set.get("lead_automation.bw_period_day")).period_start;
  const limit = techSlotLimit(set.get("lead_automation.bw_tech_limit"));
  // lower-cased -> stored spelling: "shopify" reuses the "Shopify" slot (as lapull does).
  const used = new Map(((await env.DB.prepare("SELECT tech FROM lg_la_tech_usage WHERE period_start = ?")
    .bind(period).all<{ tech: string }>()).results ?? []).map((t) => [t.tech.toLowerCase(), t.tech]));
  const stored = used.get(p.tech.toLowerCase());
  const isNew = stored === undefined;
  if (isNew && used.size >= limit) {
    return json({ ok: false, error: "tech_slots_exhausted", slots: { used: used.size, limit, period_start: period },
      hint: LIMIT_HINT, unlocked: [...used.values()] }, 409);
  }
  const records: BwRecord[] = [];
  let offset = p.offset; let exhausted = false; let walked = 0;
  for (let i = 0; i < p.pages; i++) {
    const res = await listTechnology(env, p.tech, p.country, offset);
    if (!res.ok) {
      if (walked > 0) break; // keep what the earlier pages gave
      if (res.code === "builtwith_tech_limit") {
        return json({ ok: false, error: "builtwith_tech_limit", hint: LIMIT_HINT, unlocked: await unlocked(env, period) }, 409);
      }
      const status = res.code === "builtwith_unknown_tech" ? 400 : 502;
      return json({ ok: false, error: res.code, detail: res.detail,
        ...(res.code === "builtwith_unknown_tech" ? { hint: "Use BuiltWith's exact technology name, e.g. Shopify, WooCommerce, Toast, OpenTable." } : {}) }, status);
    }
    walked++;
    records.push(...res.page.records);
    offset = res.page.next_offset; exhausted = res.page.exhausted;
    if (exhausted || !offset) break;
  }
  await env.DB.prepare(`INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via)
    VALUES (?, ?, ?, ?, 'outbound-deck') ON CONFLICT (period_start, tech) DO UPDATE SET calls = calls + excluded.calls`)
    .bind(period, stored ?? p.tech, now.toISOString(), walked).run().catch((e) => console.warn("sdr_cz_bw", "meter", String(e).slice(0, 120)));
  const verticals: Record<string, number> = {};
  for (const r of records) { const v = r.vertical || "(none)"; verticals[v] = (verticals[v] ?? 0) + 1; }
  const matched = records.filter((r) => industryMatch(r.vertical, p.industry));
  return { records: matched, sites: records.length, pages: walked, next_offset: exhausted ? null : offset, exhausted, verticals,
    slots: { used: used.size + (isNew ? 1 : 0), limit, period_start: period } };
}

const topVerticals = (v: Record<string, number>) =>
  Object.fromEntries(Object.entries(v).sort((a, b) => b[1] - a[1]).slice(0, 15));

// GET /api/customizer/builtwith?technology=&country=&offset=&industry=&pages=
export async function handleBuiltWithSearch(env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const p = params(url);
  if (p instanceof Response) return p;
  try {
    const r = await pullPages(env, p, now);
    if (r instanceof Response) return r;
    const leads = leadsOf(r.records, p.country);
    return json({
      ok: true, technology: p.tech, country: p.country, industry: p.industry || null, pages: r.pages,
      sites: r.sites, sites_in_industry: r.records.length, leads: leads.length,
      returned: Math.min(leads.length, BW_SEARCH_MAX_RETURN), rows: leads.slice(0, BW_SEARCH_MAX_RETURN),
      industries_seen: topVerticals(r.verticals), next_offset: r.next_offset, exhausted: r.exhausted, slots: r.slots,
    });
  } catch (err) {
    console.warn("sdr_cz_bw_search", String(err).slice(0, 200));
    return json({ ok: false, error: "builtwith_unavailable" }, 503);
  }
}

// POST /api/customizer/builtwith/jobs?technology=&country=&offset=&industry=&pages=&profile=&max_leads=&filename=
export async function handleBuiltWithJob(request: Request, env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const profile = url.searchParams.get("profile") || "plq";
  if (!isUploadProfile(profile)) return json({ ok: false, error: "invalid_profile" }, 400);
  const p = params(url);
  if (p instanceof Response) return p;
  const maxRaw = url.searchParams.get("max_leads");
  const max = maxRaw ? Math.floor(Number(maxRaw)) : 0;
  if (maxRaw && (!Number.isFinite(max) || max < 1)) return json({ ok: false, error: "invalid_max_leads" }, 400);
  try {
    const r = await pullPages(env, p, now);
    if (r instanceof Response) return r;
    let leads = leadsOf(r.records, p.country);
    if (max) leads = leads.slice(0, max);
    const meta = { technology: p.tech, country: p.country, industry: p.industry || null, pages: r.pages, sites: r.sites,
      sites_in_industry: r.records.length, next_offset: r.next_offset, exhausted: r.exhausted, slots: r.slots };
    if (!leads.length) {
      return json({ ok: false, error: "no_leads", ...meta, industries_seen: topVerticals(r.verticals) }, 404);
    }
    const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const slug = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const filename = url.searchParams.get("filename")
      || `bw-${slug(p.tech)}-${p.country.toLowerCase()}${p.industry ? "-" + slug(p.industry).slice(0, 30) : ""}-${stamp}.csv`;
    const body = new TextEncoder().encode(leadsCsv(leads));
    const upUrl = new URL("/api/customizer/jobs", url.origin);
    upUrl.searchParams.set("profile", profile);
    upUrl.searchParams.set("filename", filename);
    const up = await handleCustomizerUpload(new Request(upUrl.toString(), {
      method: "POST", headers: { "Content-Type": "text/csv", "Content-Length": String(body.byteLength) }, body,
    }), env, user, upUrl, now);
    const out = (await up.json()) as Record<string, unknown>;
    return json({ ...out, ...meta, leads: leads.length }, up.status);
  } catch (err) {
    console.warn("sdr_cz_bw_job", String(err).slice(0, 200));
    return json({ ok: false, error: "customizer_unavailable" }, 503);
  }
}
