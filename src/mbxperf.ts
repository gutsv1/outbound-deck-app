// Mailbox Performance (GET /api/mailboxes/performance, admin only, 2026-12-04).
//
// One row per watched mailbox over a 7/14/30-day window, ranked by positive
// rate (positive leads / emails sent), tie-broken by reply rate (replies /
// emails sent), then by volume. Sources:
// - sdr_mh_mailboxes: the mailbox list, daily sending limit, lane, health.
// - Instantly GET /api/v2/accounts/analytics/daily: sent + replies per mailbox
//   per day (cached in-isolate for CACHE_MS; it is 30+ GETs for the fleet).
// - sdr_reply_deadlines: positive leads = DISTINCT lead_email with
//   tag = 'positive' whose reply landed in that mailbox (eaccount).
//
// Most reply rows arrive without `eaccount`, so runEaccountFill (minute cron)
// resolves it from the Instantly email id, newest first, FILL_PER_TICK rows a
// tick. A row Instantly cannot find in any workspace is stamped '' so it is
// never retried; a transient error leaves it NULL for the next tick. The page
// reports how much of the window is attributed (coverage) so a low positive
// rate during backfill is not mistaken for a bad mailbox.

import { analyticsBatches, dailyAccountAnalytics, getEmail, instantlyReadKey } from "./instantly";
import { MH_WORKSPACES, MH_WORKSPACES_SQL, type Env, type SdrUser } from "./types";

/** The page leaves out the SalesCanyon workspace (Pedro, 2026-12-04). */
export const PERF_WORKSPACES = MH_WORKSPACES.filter((w) => w !== "salescanyon");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export const PERF_WINDOWS = [7, 14, 30] as const;
const CACHE_MS = 10 * 60_000;
const PARALLEL = 4;
export const FILL_PER_TICK = 40;
const FILL_MAX_DAYS = 31;

type Agg = { sent: number; replies: number };
const cache = new Map<string, { at: number; by: Map<string, Agg>; errors: string[] }>();

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Positive rate desc, reply rate desc, sent desc, email asc; no-send rows last. */
export function rankRows<T extends { email: string; sent: number; positive_rate: number | null; reply_rate: number | null }>(rows: T[]): T[] {
  const v = (x: number | null) => (x === null ? -1 : x);
  return rows.slice().sort((a, b) =>
    v(b.positive_rate) - v(a.positive_rate) || v(b.reply_rate) - v(a.reply_rate) || b.sent - a.sent || a.email.localeCompare(b.email));
}

export const rate = (n: number, sent: number): number | null => (sent > 0 ? Math.round((n / sent) * 100_000) / 1000 : null);

async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
    while (i < jobs.length) { const k = i++; out[k] = await jobs[k](); }
  }));
  return out;
}

async function instantlyTotals(env: Env, byWs: Map<string, string[]>, start: string, end: string, fresh: boolean) {
  const ck = `${start}|${end}`;
  const hit = cache.get(ck);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit;
  const by = new Map<string, Agg>(); const errors: string[] = [];
  const jobs: (() => Promise<void>)[] = [];
  for (const [ws, emails] of byWs) {
    const key = instantlyReadKey(env, ws);
    if (!key) { errors.push(`${ws}: no key`); continue; }
    for (const batch of analyticsBatches(env, emails, start, end)) {
      jobs.push(async () => {
        const r = await dailyAccountAnalytics(env, key, batch, start, end);
        if (!r.ok) { errors.push(`${ws}: ${r.error}`); return; }
        for (const row of r.data) {
          const a = by.get(row.email) ?? { sent: 0, replies: 0 };
          a.sent += row.sent; a.replies += row.replies; by.set(row.email, a);
        }
      });
    }
  }
  await pool(jobs, PARALLEL);
  const entry = { at: Date.now(), by, errors: [...new Set(errors)] };
  if (errors.length === 0) cache.set(ck, entry);
  return entry;
}

type MbxRow = { email: string; domain: string; workspace: string; lane: string; daily_limit: number | null; status: number | null; level: string };

export async function handleMailboxPerformance(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "forbidden" }, 403);
  const daysReq = Number(url.searchParams.get("days") ?? 7);
  const days = (PERF_WINDOWS as readonly number[]).includes(daysReq) ? daysReq : 7;
  const end = day(now);
  const startD = new Date(now.getTime() - (days - 1) * 86_400_000);
  const start = day(startD);
  const sinceIso = `${start}T00:00:00.000Z`;

  const mbx = (await env.DB.prepare(
    `SELECT email, domain, workspace, lane, daily_limit, status, level FROM sdr_mh_mailboxes
      WHERE removed_at IS NULL AND workspace IN ${MH_WORKSPACES_SQL} AND workspace <> 'salescanyon'`,
  ).all<MbxRow>()).results ?? [];
  const byWs = new Map<string, string[]>();
  for (const m of mbx) { const l = byWs.get(m.workspace) ?? []; l.push(m.email); byWs.set(m.workspace, l); }

  const [inst, pos, cov] = await Promise.all([
    instantlyTotals(env, byWs, start, end, url.searchParams.get("fresh") === "1"),
    env.DB.prepare(
      `SELECT lower(eaccount) AS e, COUNT(DISTINCT lead_email) AS n FROM sdr_reply_deadlines
        WHERE tag = 'positive' AND received_at >= ?1 AND eaccount IS NOT NULL AND eaccount <> '' GROUP BY lower(eaccount)`,
    ).bind(sinceIso).all<{ e: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(eaccount IS NOT NULL AND eaccount <> '') AS attributed,
              SUM(tag = 'positive') AS pos_total, SUM(tag = 'positive' AND eaccount IS NOT NULL AND eaccount <> '') AS pos_attributed
         FROM sdr_reply_deadlines WHERE received_at >= ?1 AND workspace <> 'salescanyon'`,
    ).bind(sinceIso).first<{ total: number; attributed: number; pos_total: number; pos_attributed: number }>(),
  ]);
  const posBy = new Map((pos.results ?? []).map((r) => [r.e, Number(r.n)]));

  const rows = rankRows(mbx.map((m) => {
    const a = inst.by.get(m.email) ?? { sent: 0, replies: 0 };
    const positives = posBy.get(m.email) ?? 0;
    return {
      email: m.email, domain: m.domain, workspace: m.workspace, lane: m.lane, level: m.level, status: m.status,
      daily_limit: m.daily_limit, sent: a.sent, replies: a.replies, positives,
      positive_rate: rate(positives, a.sent), reply_rate: rate(a.replies, a.sent),
    };
  }));
  rows.forEach((r, i) => Object.assign(r, { rank: i + 1 }));

  return json({
    ok: true, days, from: start, to: end, windows: PERF_WINDOWS, workspaces: PERF_WORKSPACES,
    instantly: { at: new Date(inst.at).toISOString(), errors: inst.errors },
    coverage: {
      replies: Number(cov?.total ?? 0), attributed: Number(cov?.attributed ?? 0),
      positives: Number(cov?.pos_total ?? 0), positives_attributed: Number(cov?.pos_attributed ?? 0),
    },
    rows,
  });
}

/** Minute cron: resolve eaccount on recent reply rows from the Instantly email id. */
export async function runEaccountFill(env: Env, now: Date, limit = FILL_PER_TICK): Promise<{ filled: number; missing: number; failed: number }> {
  const since = new Date(now.getTime() - FILL_MAX_DAYS * 86_400_000).toISOString();
  const rows = (await env.DB.prepare(
    `SELECT id, workspace, email_id FROM sdr_reply_deadlines
      WHERE eaccount IS NULL AND email_id IS NOT NULL AND email_id <> '' AND received_at >= ?1 AND workspace <> 'salescanyon'
      ORDER BY received_at DESC LIMIT ?2`,
  ).bind(since, limit).all<{ id: number; workspace: string; email_id: string }>()).results ?? [];
  let filled = 0, missing = 0, failed = 0;
  const ups: D1PreparedStatement[] = [];
  await pool(rows.map((r) => async () => {
    const order = [r.workspace, "westpeak", "pelicaniq"];
    const keys = order.map((w) => instantlyReadKey(env, w)).filter((k, i, all): k is string => Boolean(k) && all.indexOf(k) === i);
    let transient = false;
    for (const key of keys) {
      const g = await getEmail(env, key, r.email_id);
      if (g.ok) {
        ups.push(env.DB.prepare("UPDATE sdr_reply_deadlines SET eaccount = ?1 WHERE id = ?2 AND eaccount IS NULL").bind(g.data.eaccount ?? "", r.id));
        if (g.data.eaccount) filled++; else missing++;
        return;
      }
      if (g.retryable) transient = true;
    }
    if (transient) { failed++; return; }
    ups.push(env.DB.prepare("UPDATE sdr_reply_deadlines SET eaccount = '' WHERE id = ?1 AND eaccount IS NULL").bind(r.id));
    missing++;
  }), 5);
  if (ups.length) await env.DB.batch(ups);
  return { filled, missing, failed };
}
