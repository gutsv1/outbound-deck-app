// A/B Tests (sc-00001, 2026-11-04, Pedro). Reports > A/B Tests.
//
// WHY: outbound A/B tests run WITHOUT Instantly's A/B feature -- each arm is
// its own Instantly campaign -- and Outbound Deck is the record, not a sheet.
// Rules:
// - Instantly is READ-ONLY here: campaignAnalytics() (GET) and
//   listLeadsPage() (the leads/list search) from src/instantly.ts with the
//   workspace's read key (instantlyReadKey, as obcampaigns.ts). No write.
// - every call is CLAIMED first in sdr_mh_calls (claimCalls, the shared
//   per-workspace daily budget); over budget = no call, the previous
//   positive count is carried and marked incomplete.
// - runAbSnapshots() rides the */10 audit slot, at most every
//   AB_SYNC_EVERY_MIN, and upserts TODAY's (UTC) row per arm. Campaign
//   numbers are lifetime totals, so each day's row is the cumulative value.
// - the routes read D1 only; a missing table / D1 error = 503
//   ab_tests_unavailable, never a 500.
// - every route is admin-only (Reports is admin-only; members are client
//   tenants and must not see Westpeak's outbound numbers).
// - every rate and verdict is computed here (src/abstats.ts); public/abtests.js
//   only draws them. Log tag sdr_ab_tests.

import { AB_ALPHA, AB_MIN_CONTACTED, AB_MIN_EVENTS, armRates, collectPositives, compareKpi, type ArmCounts } from "./abstats";
import { campaignAnalytics, instantlyReadKey, INSTANTLY_WORKSPACES, LEADS_PAGE_LIMIT, listBouncedLeadsPage, listCampaignReplies, listLeadsPage, type BouncedLead, type CampaignReply } from "./instantly";
import { claimCalls } from "./obcampaigns";
import { readBody } from "./obshared";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_ab_tests";
export const AB_SYNC_EVERY_MIN = 55;
/** Lead pages read per arm per run (100 each): 3,000 leads. */
export const AB_MAX_LEAD_PAGES = 30;
export const AB_MAX_ARMS = 4;
export const AB_SYNC_AT_KEY = "ab_tests.sync_at";
/** The A/B reads have their OWN daily call ledger row ("ab:<workspace>"),
 *  same cap as the mailbox-health one. Sharing the workspace row starved the
 *  hourly snapshot: the sweeps spend the full 3,000 calls every day, so after
 *  the first read of the day every refresh was refused ("budget"). */
export const abBudgetKey = (ws: string) => `ab:${ws}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TestRow { id: number; name: string; hypothesis: string | null; workspace: string; status: string; started_at: string; ended_at: string | null; created_by: string }
export interface ArmRow { test_id: number; position: number; label: string; campaign_id: string }
export interface SnapRow {
  test_id: number; campaign_id: string; day: string; leads: number; contacted: number; sent: number; replies: number;
  positive: number | null; bounced: number; opportunities: number | null; positive_complete: number; status: number | null; fetched_at: string;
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
    return json({ ok: false, error: "ab_tests_unavailable" }, 503);
  }
}

/** Unique positive leads of one campaign, paging leads/list. `pages` is the
 *  budget already claimed; complete = the last page was reached. */
async function countPositives(env: Env, key: string, campaignId: string, pages: number): Promise<{ positive: number; complete: boolean; error: string | null }> {
  const seen = new Set<string>();
  let after: string | null = null;
  for (let i = 0; i < pages; i++) {
    const r = await listLeadsPage(env, key, campaignId, after);
    if (!r.ok) return { positive: seen.size, complete: false, error: r.error };
    collectPositives(r.data.items, seen);
    after = r.data.next_starting_after;
    if (!after || r.data.items.length < LEADS_PAGE_LIMIT) return { positive: seen.size, complete: true, error: null };
  }
  return { positive: seen.size, complete: false, error: "page_cap" };
}

async function lastPositive(env: Env, testId: number, campaignId: string): Promise<number | null> {
  const r = await env.DB.prepare(
    "SELECT positive FROM sdr_ab_snapshots WHERE test_id = ? AND campaign_id = ? AND positive IS NOT NULL ORDER BY positive_complete DESC, day DESC LIMIT 1",
  ).bind(testId, campaignId).first<{ positive: number }>();
  return r?.positive ?? null;
}

const UPSERT_SNAP = `INSERT INTO sdr_ab_snapshots (test_id, campaign_id, day, leads, contacted, sent, replies, positive, bounced,
  opportunities, positive_complete, status, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (test_id, campaign_id, day) DO UPDATE SET leads = excluded.leads, contacted = excluded.contacted,
  sent = excluded.sent, replies = excluded.replies, positive = excluded.positive, bounced = excluded.bounced,
  opportunities = excluded.opportunities, positive_complete = excluded.positive_complete, status = excluded.status,
  fetched_at = excluded.fetched_at`;

/** One live read of a test's arms -> today's snapshot rows. Never throws on
 *  an Instantly failure (returns the error code); D1 errors propagate. */
export async function refreshTest(env: Env, test: TestRow, arms: ArmRow[], now = new Date()): Promise<{ ok: boolean; error: string | null; arms: number }> {
  const key = instantlyReadKey(env, test.workspace);
  if (!key) return { ok: false, error: "no_key", arms: 0 };
  if (!arms.length) return { ok: true, error: null, arms: 0 };
  if (!(await claimCalls(env, abBudgetKey(test.workspace), now, 1))) return { ok: false, error: "budget", arms: 0 };
  const stats = await campaignAnalytics(env, key, arms.map((a) => a.campaign_id));
  if (!stats.ok) return { ok: false, error: stats.error, arms: 0 };
  const byId = new Map(stats.data.map((c) => [c.id, c]));
  const day = now.toISOString().slice(0, 10);
  const at = now.toISOString();
  const stmts: D1PreparedStatement[] = [];
  let error: string | null = null;
  for (const a of arms) {
    const c = byId.get(a.campaign_id);
    const leads = c?.leads ?? 0;
    let positive: number | null = 0;
    let complete = true;
    if (leads > 0) {
      const pages = Math.min(AB_MAX_LEAD_PAGES, Math.ceil(leads / LEADS_PAGE_LIMIT) + 1);
      const r = (await claimCalls(env, abBudgetKey(test.workspace), now, pages))
        ? await countPositives(env, key, a.campaign_id, pages)
        : { positive: 0, complete: false, error: "budget" };
      complete = r.complete;
      positive = r.complete ? r.positive : (await lastPositive(env, test.id, a.campaign_id)) ?? r.positive;
      if (r.error) error = r.error;
    }
    stmts.push(env.DB.prepare(UPSERT_SNAP).bind(test.id, a.campaign_id, day, leads, c?.contacted ?? 0, c?.sent ?? 0,
      c?.replies ?? 0, positive, c?.bounced ?? 0, c?.opportunities ?? null, complete ? 1 : 0, c?.status ?? null, at));
  }
  await env.DB.batch(stmts);
  return { ok: error === null, error, arms: arms.length };
}

async function loadArms(env: Env, ids: number[]): Promise<ArmRow[]> {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    "SELECT test_id, position, label, campaign_id FROM sdr_ab_arms WHERE test_id IN (SELECT value FROM json_each(?)) ORDER BY test_id, position",
  ).bind(JSON.stringify(ids)).all<ArmRow>();
  return results ?? [];
}

/** The every-ten-minutes audit slot: refresh every ACTIVE test at most every AB_SYNC_EVERY_MIN. Never throws. */
export async function runAbSnapshots(env: Env, now = new Date(), force = false): Promise<{ ran: boolean; skipped?: string; tests?: number; errors?: string[] }> {
  try {
    const last = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(AB_SYNC_AT_KEY).first<{ value: string }>();
    if (!force && last && now.getTime() - Date.parse(last.value) < AB_SYNC_EVERY_MIN * 60_000) return { ran: false, skipped: "too_soon" };
    const at = now.toISOString();
    await env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(AB_SYNC_AT_KEY, at, at).run();
    const { results } = await env.DB.prepare("SELECT id, name, hypothesis, workspace, status, started_at, ended_at, created_by FROM sdr_ab_tests WHERE status = 'active' ORDER BY id").all<TestRow>();
    const tests = results ?? [];
    const arms = await loadArms(env, tests.map((t) => t.id));
    const errors: string[] = [];
    for (const t of tests) {
      const r = await refreshTest(env, t, arms.filter((a) => a.test_id === t.id), now);
      if (r.error) errors.push(`${t.id}:${r.error}`);
    }
    console.log(`${LOG} snapshots ${JSON.stringify({ tests: tests.length, errors })}`);
    return { ran: true, tests: tests.length, errors };
  } catch (err) {
    console.warn(`${LOG} snapshots_failed`, String(err).slice(0, 200));
    return { ran: false, skipped: "error" };
  }
}

const STATUS_TEXT: Record<string, string> = { "0": "Draft", "1": "Active", "2": "Paused", "3": "Completed", "4": "Running subsequences" };

/** One test as the UI draws it: latest snapshot per arm, rates, the two
 *  verdicts and the cumulative daily trend. Pure. */
export function testView(t: TestRow, arms: ArmRow[], snaps: SnapRow[]) {
  const mine = arms.filter((a) => a.test_id === t.id).sort((a, b) => a.position - b.position);
  const rows = snaps.filter((s) => s.test_id === t.id);
  const latest = (cid: string) => rows.filter((s) => s.campaign_id === cid).sort((a, b) => (a.day < b.day ? 1 : -1))[0] ?? null;
  const armViews = mine.map((a) => {
    const s = latest(a.campaign_id);
    const counts: ArmCounts = { contacted: s?.contacted ?? 0, sent: s?.sent ?? 0, replies: s?.replies ?? 0, positive: s ? s.positive : null, bounced: s?.bounced ?? 0 };
    return {
      position: a.position, label: a.label, campaign_id: a.campaign_id,
      campaign_status: s?.status ?? null, campaign_status_text: s && s.status !== null ? STATUS_TEXT[String(s.status)] ?? "Unknown" : null,
      leads: s?.leads ?? 0, ...counts, opportunities: s?.opportunities ?? null,
      positive_complete: s ? s.positive_complete === 1 : false, day: s?.day ?? null, fetched_at: s?.fetched_at ?? null,
      ...armRates(counts),
    };
  });
  const counts = armViews.map((a) => ({ contacted: a.contacted, sent: a.sent, replies: a.replies, positive: a.positive, bounced: a.bounced }));
  const days = [...new Set(rows.map((s) => s.day))].sort();
  const trend = {
    days,
    arms: mine.map((a) => {
      const byDay = new Map(rows.filter((s) => s.campaign_id === a.campaign_id).map((s) => [s.day, s]));
      const pick = (f: (s: SnapRow) => number | null) => days.map((d) => (byDay.has(d) ? f(byDay.get(d)!) : null));
      return {
        label: a.label,
        reply_pct: pick((s) => armRates({ ...s, positive: s.positive }).reply_pct),
        positive_pct: pick((s) => armRates({ ...s, positive: s.positive }).positive_pct),
        bounce_pct: pick((s) => armRates({ ...s, positive: s.positive }).bounce_pct),
      };
    }),
  };
  const fetched = armViews.map((a) => a.fetched_at).filter((v): v is string => !!v).sort();
  return {
    id: t.id, name: t.name, hypothesis: t.hypothesis, workspace: t.workspace, status: t.status,
    started_at: t.started_at, ended_at: t.ended_at, created_by: t.created_by,
    fetched_at: fetched.length ? fetched[fetched.length - 1] : null,
    arms: armViews,
    verdicts: { reply: compareKpi("reply", counts), positive: compareKpi("positive", counts), bounce: compareKpi("bounce", counts) },
    trend,
  };
}

const THRESHOLDS = { alpha: AB_ALPHA, min_contacted: AB_MIN_CONTACTED, min_events: AB_MIN_EVENTS, sync_every_min: AB_SYNC_EVERY_MIN };
const TEST_COLS = "id, name, hypothesis, workspace, status, started_at, ended_at, created_by";

async function views(env: Env, id: number | null) {
  const q = id === null
    ? env.DB.prepare(`SELECT ${TEST_COLS} FROM sdr_ab_tests ORDER BY status = 'ended', started_at DESC, id DESC`)
    : env.DB.prepare(`SELECT ${TEST_COLS} FROM sdr_ab_tests WHERE id = ?`).bind(id);
  const tests = (await q.all<TestRow>()).results ?? [];
  const ids = tests.map((t) => t.id);
  const arms = await loadArms(env, ids);
  const snaps = ids.length ? ((await env.DB.prepare(
    `SELECT test_id, campaign_id, day, leads, contacted, sent, replies, positive, bounced, opportunities, positive_complete, status, fetched_at
     FROM sdr_ab_snapshots WHERE test_id IN (SELECT value FROM json_each(?)) ORDER BY day`,
  ).bind(JSON.stringify(ids)).all<SnapRow>()).results ?? []) : [];
  return tests.map((t) => testView(t, arms, snaps));
}

/** GET /api/ab-tests */
export async function handleAbTestsList(env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guard(user, "list", async () => json({ ok: true, generated_at: now.toISOString(), thresholds: THRESHOLDS, tests: await views(env, null) }));
}

/** GET /api/ab-tests/:id */
export async function handleAbTestGet(env: Env, user: SdrUser, id: number, now = new Date()): Promise<Response> {
  return guard(user, "get", async () => {
    const [test] = await views(env, id);
    if (!test) return json({ ok: false, error: "not_found" }, 404);
    return json({ ok: true, generated_at: now.toISOString(), thresholds: THRESHOLDS, test });
  });
}

type NewTest = { name: string; hypothesis: string | null; workspace: string; arms: { label: string; campaign_id: string }[] };

/** Validated create body, or an error code. */
export function parseNewTest(b: Record<string, unknown> | null): NewTest | string {
  if (!b) return "invalid_json";
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 200) return "invalid_name";
  const hyp = typeof b.hypothesis === "string" && b.hypothesis.trim() ? b.hypothesis.trim().slice(0, 1000) : null;
  const ws = typeof b.workspace === "string" ? b.workspace.trim().toLowerCase() : "";
  if (!(INSTANTLY_WORKSPACES as readonly string[]).includes(ws)) return "invalid_workspace";
  if (!Array.isArray(b.arms) || b.arms.length < 2 || b.arms.length > AB_MAX_ARMS) return "invalid_arms";
  const arms: NewTest["arms"] = [];
  for (const raw of b.arms) {
    const a = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const label = typeof a.label === "string" ? a.label.trim() : "";
    const cid = typeof a.campaign_id === "string" ? a.campaign_id.trim().toLowerCase() : "";
    if (!label || label.length > 60) return "invalid_arm_label";
    if (!UUID_RE.test(cid)) return "invalid_campaign_id";
    if (arms.some((x) => x.campaign_id === cid)) return "duplicate_campaign";
    if (arms.some((x) => x.label.toLowerCase() === label.toLowerCase())) return "duplicate_label";
    arms.push({ label, campaign_id: cid });
  }
  return { name, hypothesis: hyp, workspace: ws, arms };
}

/** POST /api/ab-tests (admin): create, check the campaigns exist (read), snapshot now. */
export async function handleAbTestCreate(request: Request, env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guard(user, "create", async () => {
    const p = parseNewTest(await readBody(request));
    if (typeof p === "string") return json({ ok: false, error: p }, 400);
    const key = instantlyReadKey(env, p.workspace);
    if (!key) return json({ ok: false, error: "workspace_unconfigured" }, 400);
    if (await claimCalls(env, p.workspace, now, 1)) {
      const st = await campaignAnalytics(env, key, p.arms.map((a) => a.campaign_id));
      if (st.ok) {
        const found = new Set(st.data.map((c) => c.id.toLowerCase()));
        const missing = p.arms.filter((a) => !found.has(a.campaign_id)).map((a) => a.campaign_id);
        if (missing.length) return json({ ok: false, error: "campaign_not_found", missing }, 400);
      }
    }
    const at = now.toISOString();
    // One D1 batch = one transaction: the arms take the id the test just got.
    const res = await env.DB.batch([
      env.DB.prepare("INSERT INTO sdr_ab_tests (name, hypothesis, workspace, status, started_at, created_by) VALUES (?, ?, ?, 'active', ?, ?)")
        .bind(p.name, p.hypothesis, p.workspace, at, user.email),
      ...p.arms.map((a, i) => env.DB.prepare("INSERT INTO sdr_ab_arms (test_id, position, label, campaign_id) VALUES ((SELECT max(id) FROM sdr_ab_tests), ?, ?, ?)")
        .bind(i, a.label, a.campaign_id)),
    ]);
    const id = Number(res[0].meta.last_row_id);
    const row: TestRow = { id, name: p.name, hypothesis: p.hypothesis, workspace: p.workspace, status: "active", started_at: at, ended_at: null, created_by: user.email };
    const r = await refreshTest(env, row, await loadArms(env, [id]), now);
    console.log(`${LOG} created ${JSON.stringify({ id, arms: p.arms.length, refresh: r.error ?? "ok" })}`);
    const [fresh] = await views(env, id);
    return json({ ok: true, test: fresh, refresh: r.error ?? "ok" }, 201);
  });
}

/** POST /api/ab-tests/:id/end (admin). */
export async function handleAbTestEnd(env: Env, user: SdrUser, id: number, now = new Date()): Promise<Response> {
  return guard(user, "end", async () => {
    const r = await env.DB.prepare("UPDATE sdr_ab_tests SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'active'")
      .bind(now.toISOString(), id).run();
    if ((r.meta.changes ?? 0) !== 1) {
      const t = await env.DB.prepare("SELECT status FROM sdr_ab_tests WHERE id = ?").bind(id).first<{ status: string }>();
      return t ? json({ ok: false, error: "already_ended" }, 409) : json({ ok: false, error: "not_found" }, 404);
    }
    console.log(`${LOG} ended ${JSON.stringify({ id })}`);
    const [test] = await views(env, id);
    return json({ ok: true, test });
  });
}

// ---------------------------------------------------------------------------
// Drill-down (2026-11-06, Pedro): the replies and the bounces of one arm.
// GET /api/ab-tests/:id/arms/:pos/messages?kind=replies|bounces. Live reads,
// admin only, counted against the workspace call budget like the snapshot.

export const AB_REPLY_PAGES = 3;
export const AB_BOUNCE_PAGES = 15;
const AB_MX_LOOKUPS = 80;

/** Helpdesk tickets, out-of-office and other machine answers -- not a person. */
const AUTO_RE = /request received|\bticket\b|we(?:'ve| have)? (?:got|received) your|thank(?:s| you) for (?:contacting|reaching|your (?:email|message|inquiry|interest|note))|auto(?:matic)?[- ]?(?:reply|response)|out of (?:the )?office|\booo\b|zendesk|freshdesk|gorgias|help ?scout|do not reply|no-?reply|will (?:get back|respond) to you|within (?:\d+|one|two|24|48) (?:business )?(?:hours|days)|has been received|support team will|reply above this line|rate your experience|handed (?:your (?:email|message|request)|you off)|your (?:request|case|ticket) (?:has|is|number|#)|case (?:number|#)|\bi can help with\b|customer (?:service|support|care) (?:agent|team|representative)|we(?:'ll| will) be in touch|virtual assistant|ai assistant|this is an automated/i;

export function replyKind(r: { from: string | null; subject: string | null; text: string }): "auto" | "human" {
  return AUTO_RE.test(`${r.from ?? ""}\n${r.subject ?? ""}\n${r.text.slice(0, 600)}`) ? "auto" : "human";
}

/** Instantly's esp_code (recipient's mail provider). */
export const ESP_NAMES: Record<number, string> = { 0: "Pending", 1: "Google", 2: "Microsoft", 3: "Zoho", 9: "Yahoo", 10: "Yandex", 12: "Web.de", 13: "Libero", 999: "Other provider", 1000: "No provider found" };

export type BounceReason = "no_domain" | "no_mail_server" | "mailbox_rejected" | "unknown";
export const BOUNCE_REASON_TEXT: Record<BounceReason, string> = {
  no_domain: "Domain does not exist",
  no_mail_server: "Domain has no mail server (cannot receive email)",
  mailbox_rejected: "Domain receives email; the mailbox was rejected (does not exist, full or blocked)",
  unknown: "Could not determine",
};

/** DNS-over-HTTPS MX (then A) lookup -> why mail to this domain bounces. */
export async function mxReason(domain: string, fetcher: typeof fetch = fetch): Promise<BounceReason> {
  const q = async (type: string) => {
    const r = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
      { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`doh_${r.status}`);
    return (await r.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
  };
  try {
    const mx = await q("MX");
    if (mx.Status === 3) return "no_domain";
    const hosts = (mx.Answer ?? []).filter((a) => a.type === 15 && !/^0\s+\.?$/.test(a.data.trim()));
    if (hosts.length) return "mailbox_rejected";
    const a = await q("A");
    return (a.Answer ?? []).some((x) => x.type === 1) ? "mailbox_rejected" : "no_mail_server";
  } catch {
    return "unknown";
  }
}

export async function handleAbArmMessages(env: Env, user: SdrUser, id: number, pos: number, kind: string, now = new Date(), fetcher: typeof fetch = fetch): Promise<Response> {
  return guard(user, "messages", async () => {
    if (kind !== "replies" && kind !== "bounces") return json({ ok: false, error: "bad_kind" }, 400);
    const test = await env.DB.prepare("SELECT * FROM sdr_ab_tests WHERE id = ?").bind(id).first<TestRow>();
    if (!test) return json({ ok: false, error: "not_found" }, 404);
    const arm = (await loadArms(env, [id])).find((a) => a.position === pos);
    if (!arm) return json({ ok: false, error: "not_found" }, 404);
    const key = instantlyReadKey(env, test.workspace);
    if (!key) return json({ ok: false, error: "no_key" }, 503);
    const pages = kind === "replies" ? AB_REPLY_PAGES : AB_BOUNCE_PAGES;
    if (!(await claimCalls(env, abBudgetKey(test.workspace), now, pages))) return json({ ok: false, error: "budget" }, 429);
    const base = { ok: true, generated_at: now.toISOString(), test_id: id, arm: { position: arm.position, label: arm.label, campaign_id: arm.campaign_id }, kind };
    let after: string | null = null; let complete = false;
    if (kind === "replies") {
      const items: CampaignReply[] = [];
      for (let i = 0; i < pages; i++) {
        const r = await listCampaignReplies(env, key, arm.campaign_id, after);
        if (!r.ok) return json({ ok: false, error: r.error }, 502);
        items.push(...r.data.items); after = r.data.next_starting_after;
        if (!after || r.data.items.length < 100) { complete = true; break; }
      }
      const rows = items.map((r) => ({ ...r, kind: replyKind(r) }));
      const leads = new Set(rows.map((r) => r.lead));
      const human = new Set(rows.filter((r) => r.kind === "human").map((r) => r.lead));
      return json({ ...base, complete, summary: { messages: rows.length, leads: leads.size, human_leads: human.size, auto_leads: leads.size - human.size }, items: rows });
    }
    const items: BouncedLead[] = [];
    for (let i = 0; i < pages; i++) {
      const r = await listBouncedLeadsPage(env, key, arm.campaign_id, after);
      if (!r.ok) return json({ ok: false, error: r.error }, 502);
      items.push(...r.data.items); after = r.data.next_starting_after;
      if (!after || r.data.seen < LEADS_PAGE_LIMIT) { complete = true; break; }
    }
    const domains = [...new Set(items.map((b) => b.email.split("@")[1]).filter(Boolean))].slice(0, AB_MX_LOOKUPS);
    const reasons = new Map<string, BounceReason>();
    await Promise.all(domains.map(async (d) => reasons.set(d, await mxReason(d, fetcher))));
    const rows = items.map((b) => {
      const reason = reasons.get(b.email.split("@")[1]) ?? "unknown";
      return { ...b, provider: b.esp_code === null ? null : ESP_NAMES[b.esp_code] ?? `Code ${b.esp_code}`, reason, reason_text: BOUNCE_REASON_TEXT[reason] };
    });
    const by: Record<string, number> = {};
    for (const r of rows) by[r.reason] = (by[r.reason] ?? 0) + 1;
    return json({ ...base, complete, summary: { bounced: rows.length, by_reason: by }, items: rows });
  });
}
