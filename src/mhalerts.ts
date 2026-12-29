// Mailbox Health Bar -- Slack alerts (spec section 8, MH-7).
//
// -- WHY THIS EXISTS -------------------------------------------------------
//
// The October SalesCanyon outage sent nothing for 2.5 days and nobody was
// told; leads twice told us our mail sat in their junk folder and nobody was
// told either. This module turns those signals into ONE batched, deduped
// Slack message on #mailbox-health (SLACK_WEBHOOK_MAILBOX_HEALTH only).
//
// -- RULES -----------------------------------------------------------------
//
// - Queue = sdr_mh_alerts. queueAlert() is one INSERT ... ON CONFLICT
//   (dedupe_key) DO NOTHING: the KEY is the dedupe window (alertKeys):
//   domain_red once per red episode (level_since), spam once per lead per
//   mailbox, spike once per workspace per UTC 2-hour bucket, stall once per
//   workspace per UTC day. queueAlert never throws (the reply hop calls it).
// - Flush: due when the oldest pending row is >= MH_ALERT_FLUSH_MINUTES old,
//   or at once when a spike/stall is pending. Rows are CLAIMED first (one
//   guarded UPDATE ... RETURNING, token + lease, migration 0029) so two
//   overlapping flushes never post the same row; only the owner settles.
// - One flush = one POST of buildDigest() (pure): <= MH_ALERT_MAX_ITEMS lines,
//   then "...and N more"; every claimed row settles with the same outcome.
// - Slack 2xx -> sent. 403/404/410 -> failed after ONE try (decision A1,
//   SLACK_TERMINAL_STATUSES). 5xx/429/timeout/network -> attempt counted,
//   back to pending after a backoff (S5: claimed_until = now + min(5 x
//   2^(attempt-1), 30) min), failed at MH_ALERT_MAX_ATTEMPTS. Unset/blank secret ->
//   unconfigured, logged only, never replayed when the secret appears.
// - Every lead- or mailbox-derived string goes through slackEscape(), so a
//   "<!channel>" phrase cannot ping. The digest never carries a reply body.
// - The webhook URL is the credential: never logged, never in last_error
//   (postSlackCard's detail is URL-free).
// - First sweep after deploy is a BASELINE (A2): isAlertBaseline() +
//   shouldAlertDomainRed() let the sweep (task 9) skip domain_red on it.
// - Detectors read existing tables only: checkSendSpike over sdr_sent_replies
//   (attempt = sent = 1 OR error IS NOT NULL, so guard refusals and drafts,
//   recorded sent = 0 with no error, never count), checkSendStall over
//   sdr_reply_deadlines + sdr_sent_replies, both via the 0027/0029 indexes.
// Imports ./types and ./bookingcards (itself ./types only): no cycle with
// replysla.ts, which will import this module (task 10). Log tag sdr_mh_alert.

import { postSlackCard, slackEscape } from "./bookingcards";
import { INSTANTLY_WORKSPACES } from "./instantly";
import {
  MH_ALERT_CLAIM_LEASE_MINUTES,
  MH_ALERT_CLAIM_LIMIT,
  MH_ALERT_FLUSH_MINUTES,
  MH_ALERT_MAX_ATTEMPTS,
  MH_ALERT_RETRY_BASE_MINUTES,
  MH_ALERT_RETRY_MAX_MINUTES,
  MH_ALERT_MAX_ITEMS,
  MH_SPIKE_FAIL_RATE,
  MH_SPIKE_MIN_ATTEMPTS,
  MH_SPIKE_WINDOW_MIN,
  MH_STALL_HOURS,
  MH_STALL_MIN_OPEN,
  type Env,
} from "./types";

const TAG = "sdr_mh_alert";

/** Alert kinds, in digest order (mockup F: RED, SPAM, SPIKE, STALL). */
export const MH_ALERT_KINDS = ["domain_red", "spam_report", "send_spike", "send_stall"] as const;
export type MhAlertKind = (typeof MH_ALERT_KINDS)[number];
/** Kinds that flush at once instead of waiting for the 15-min batch. */
const URGENT_KINDS = "'send_spike', 'send_stall'";

export interface DomainRedPayload {
  domain: string; lane: string | null; workspace: string | null; score: number | null; reasons?: string[];
}
export interface SpamReportPayload {
  lead_email: string; eaccount: string | null; email_id: string | null; workspace: string; phrase: string | null;
}
export interface SendSpikePayload {
  workspace: string; attempts: number; failed: number; window_min: number; top_errors: { code: string; n: number }[];
}
export interface SendStallPayload { workspace: string; open: number; hours: number; oldest_min: number | null }

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** "YYYY-MM-DDTHH" with HH floored to an even UTC hour (00, 02, ... 22). */
export function twoHourBucket(d: Date): string {
  const h = Math.floor(d.getUTCHours() / 2) * 2;
  return `${utcDay(d)}T${String(h).padStart(2, "0")}`;
}

/** Dedupe keys (spec section 8). The key IS the re-alert window. */
export const alertKeys = {
  domainRed: (domain: string, levelSince: string): string => `domain_red:${domain.toLowerCase()}:${levelSince}`,
  spam: (lead: string, eaccount: string | null, emailId: string | null): string =>
    `spam:${lead.toLowerCase()}:${eaccount?.toLowerCase() || emailId || "unknown"}`,
  spike: (workspace: string, now: Date): string => `spike:${workspace}:${twoHourBucket(now)}`,
  stall: (workspace: string, now: Date): string => `stall:${workspace}:${utcDay(now)}`,
};

/** Queue one alert. true = a new row; false = deduped (or the write failed,
 *  logged). Never throws: the reply-sla hop must not fail on an alert. */
export async function queueAlert(
  env: Env, kind: MhAlertKind, dedupeKey: string, payload: object, now = new Date(),
): Promise<boolean> {
  try {
    const r = await env.DB.prepare(
      `INSERT INTO sdr_mh_alerts (dedupe_key, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
    ).bind(dedupeKey, kind, JSON.stringify(payload), now.toISOString()).run();
    const queued = r.meta.changes === 1;
    if (queued) console.log(`${TAG} ${JSON.stringify({ queued: true, kind, key: dedupeKey })}`);
    return queued;
  } catch (err) {
    console.warn(`${TAG} ${JSON.stringify({ queue_failed: true, kind, error: String(err).slice(0, 160) })}`);
    return false;
  }
}

// -- domain_red baseline (A2), for the scoring phase (task 9) --------------

/** True when `sweepId` is the first sweep to be scored, i.e. no EARLIER sweep
 *  finished as complete or partial. On a baseline sweep the scorer writes
 *  level_red feed events (C3) but queues no domain_red Slack alert (A2).
 *  A D1 error answers true: a missed alert beats a 141-line first digest. */
export async function isAlertBaseline(env: Env, sweepId: number): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS x FROM sdr_mh_sweeps
        WHERE id < ? AND status IN ('complete', 'partial') AND finished_at IS NOT NULL LIMIT 1`,
    ).bind(sweepId).first<{ x: number }>();
    return !row;
  } catch (err) {
    console.warn(`${TAG} ${JSON.stringify({ baseline_check_failed: true, error: String(err).slice(0, 160) })}`);
    return true;
  }
}

export interface DomainRedCheck {
  /** Level after this sweep. */
  level: string | null;
  /** sdr_mh_domains.prev_level: the level before this sweep (null = first sighting). */
  prevLevel: string | null;
  /** At least one rated mailbox (an unrated domain never alerts). */
  rated: boolean;
  /** Its workspace did not finish this sweep (C5): frozen, never alerts. */
  stale: boolean;
  /** isAlertBaseline() for this sweep. */
  baseline: boolean;
}

/** Spec section 8: a rated domain that turned red since the previous scored
 *  sweep, not on the baseline sweep, not stale. Key it with
 *  alertKeys.domainRed(domain, level_since) so one red episode = one alert.
 *  Code review S4 (II4): a domain's FIRST scored sighting (prevLevel null) is
 *  its own baseline whichever sweep it lands on (a workspace keyed late, or
 *  stale on sweep 1), so it never turns into a burst of red alerts (A2). */
export function shouldAlertDomainRed(c: DomainRedCheck): boolean {
  return c.level === "red" && c.prevLevel !== null && c.prevLevel !== "red" && c.rated && !c.stale && !c.baseline;
}

// -- digest (pure) ---------------------------------------------------------

export interface DigestAlert { kind: string; payload: Record<string, unknown> }
export interface DigestOptions { appBaseUrl: string; guardsActive?: boolean }

const LABELS: Record<MhAlertKind, [string, string]> = {
  domain_red: ["domain red", "domains red"],
  spam_report: ["spam report", "spam reports"],
  send_spike: ["send spike", "send spikes"],
  send_stall: ["send stall", "send stalls"],
};
/** Digest line order (visual fix batch): urgent kinds first. */
const DIGEST_LINE_ORDER: readonly MhAlertKind[] = ["send_stall", "send_spike", "domain_red", "spam_report"];
const isKind = (k: string): k is MhAlertKind => (MH_ALERT_KINDS as readonly string[]).includes(k);
const esc = (v: unknown): string => (typeof v === "string" ? slackEscape(v) : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "5 h 52 min", "40 min". */
export function durationText(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

function digestLine(a: DigestAlert): string {
  const p = a.payload ?? {};
  switch (a.kind) {
    case "domain_red": {
      const where = [esc(p.lane), esc(p.workspace)].filter(Boolean).join(", ");
      const hp = num(p.score);
      const why = list(p.reasons).map(esc).filter(Boolean).join(", ");
      return `• *RED* ${esc(p.domain)}${where ? ` (${where})` : ""}${hp !== null ? ` HP ${hp}` : ""}${why ? ` — ${why}` : ""}`;
    }
    case "spam_report": {
      const who = esc(p.eaccount) || `${esc(p.workspace)} (mailbox unknown, lead ${esc(p.lead_email)})`;
      const phrase = esc(p.phrase);
      return `• *SPAM* ${who}${phrase ? ` — lead: “${phrase}”` : ""}`;
    }
    case "send_spike": {
      const w = num(p.window_min) ?? MH_SPIKE_WINDOW_MIN;
      const errs = list(p.top_errors).slice(0, 3).map((e) => {
        const o = (e ?? {}) as Record<string, unknown>;
        return `${esc(o.code)} ×${num(o.n) ?? 0}`;
      });
      return `• *SPIKE* ${esc(p.workspace)} — ${num(p.failed) ?? 0} of ${num(p.attempts) ?? 0} sends failed in ` +
        `${w === 60 ? "the last hour" : `the last ${w} min`}${errs.length ? ` (${errs.join(", ")})` : ""}`;
    }
    case "send_stall": {
      const oldest = num(p.oldest_min);
      return `• *STALL* ${esc(p.workspace)} — 0 replies sent in ${num(p.hours) ?? MH_STALL_HOURS} h while ` +
        `${num(p.open) ?? 0} warm replies are waiting${oldest !== null ? ` (oldest ${durationText(oldest)})` : ""}`;
    }
    default:
      return `• *ALERT* ${esc(a.kind)}`;
  }
}

/** One Slack message for a flush (mockup F). Header counts each kind (a
 *  digest of exactly one alert names it without a count: "send stall"),
 *  in bold, then <= MH_ALERT_MAX_ITEMS lines grouped by kind (STALL, SPIKE,
 *  RED, SPAM), then "…and N more",
 *  then the footer: the SHADOW sentence when a domain or spam line is in the
 *  batch (those are what bench/guards would act on), and the screen link.
 *  Pure. [] -> "" (the caller never posts an empty digest). */
export function buildDigest(alerts: readonly DigestAlert[], opts: DigestOptions): string {
  if (alerts.length === 0) return "";
  // Lines: most urgent kind first (STALL, SPIKE, RED, SPAM), then in the
  // order given (the flush claims by id = by time), so a spike never hides
  // in "…and N more" behind spam lines. The header keeps mockup F's order.
  const lineRank = (k: string): number => (isKind(k) ? DIGEST_LINE_ORDER.indexOf(k) : DIGEST_LINE_ORDER.length);
  const headRank = (k: string): number => (isKind(k) ? MH_ALERT_KINDS.indexOf(k) : MH_ALERT_KINDS.length);
  const order = (rank: (k: string) => number) =>
    alerts.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a.kind) - rank(y.a.kind) || x.i - y.i).map((x) => x.a);
  const sorted = order(lineRank);
  const counts = new Map<string, number>();
  for (const a of order(headRank)) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
  const parts: string[] = [];
  for (const [kind, n] of counts) {
    const [one, many] = isKind(kind) ? LABELS[kind] : ["other alert", "other alerts"];
    parts.push(alerts.length === 1 ? one : `${n} ${n === 1 ? one : many}`);
  }
  const lines = [`:rotating_light: *Mailbox health — ${parts.join(", ")}*`];
  for (const a of sorted.slice(0, MH_ALERT_MAX_ITEMS)) lines.push(digestLine(a));
  const more = sorted.length - MH_ALERT_MAX_ITEMS;
  if (more > 0) lines.push(`…and ${more} more`);
  const link = `${opts.appBaseUrl.replace(/\/+$/, "")}/mailboxes`;
  const actionable = counts.has("domain_red") || counts.has("spam_report");
  if (!actionable) lines.push(link);
  else if (opts.guardsActive) lines.push(`Guards are ACTIVE; bench is in SHADOW: nothing was paused. ${link}`);
  else lines.push(`Guards and bench are in SHADOW: nothing was paused or blocked. ${link}`);
  return lines.join("\n");
}

// -- flush -----------------------------------------------------------------

export type FlushOutcome = "idle" | "waiting" | "busy" | "sent" | "retry" | "failed" | "unconfigured" | "error";
export interface FlushResult { outcome: FlushOutcome; rows: number; status?: number }

const FREE = "(claimed_until IS NULL OR claimed_until <= ?)";
const DUE_SQL =
  `SELECT COUNT(*) AS n, MIN(created_at) AS oldest,
          SUM(CASE WHEN kind IN (${URGENT_KINDS}) THEN 1 ELSE 0 END) AS urgent
     FROM sdr_mh_alerts WHERE state = 'pending' AND ${FREE}`;
/** THE claim: only rows still pending with a free lease are taken, inside
 *  one statement, so a concurrent flush gets the rest (or nothing). */
const CLAIM_SQL =
  `UPDATE sdr_mh_alerts SET claimed_by = ?, claimed_until = ?
    WHERE id IN (SELECT id FROM sdr_mh_alerts WHERE state = 'pending' AND ${FREE} ORDER BY id LIMIT ?)
      AND state = 'pending' AND ${FREE}
   RETURNING id, kind, dedupe_key, payload_json`;
const RELEASE = "claimed_by = NULL, claimed_until = NULL";
const OWNED = "WHERE claimed_by = ? AND state = 'pending'";

interface ClaimedRow { id: number; kind: string; dedupe_key: string; payload_json: string }

/** The one webhook this module may use. Blank = unset (R-4, no fallback). */
function webhookUrl(env: Env): string | null {
  const v = env.SLACK_WEBHOOK_MAILBOX_HEALTH;
  return (typeof v === "string" ? v.trim() : "") || null;
}

function parsePayload(s: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Flush the queue if due (see header). Called every minute tick by the
 *  sweep job, whatever state the sweep is in. Never throws. */
export async function flushAlerts(env: Env, now = new Date()): Promise<FlushResult> {
  const at = now.toISOString();
  try {
    const due = await env.DB.prepare(DUE_SQL).bind(at)
      .first<{ n: number; oldest: string | null; urgent: number | null }>();
    if (!due || !due.n) return { outcome: "idle", rows: 0 };
    const cutoff = new Date(now.getTime() - MH_ALERT_FLUSH_MINUTES * 60_000).toISOString();
    if (!(due.urgent ?? 0) && !(due.oldest !== null && due.oldest <= cutoff)) return { outcome: "waiting", rows: 0 };

    const token = crypto.randomUUID();
    const lease = new Date(now.getTime() + MH_ALERT_CLAIM_LEASE_MINUTES * 60_000).toISOString();
    const claimed = await env.DB.prepare(CLAIM_SQL).bind(token, lease, at, MH_ALERT_CLAIM_LIMIT, at)
      .all<ClaimedRow>();
    const rows = (claimed.results ?? []).sort((a, b) => a.id - b.id);
    if (rows.length === 0) return { outcome: "busy", rows: 0 };

    const url = webhookUrl(env);
    if (!url) {
      await env.DB.prepare(`UPDATE sdr_mh_alerts SET state = 'unconfigured', ${RELEASE} ${OWNED}`).bind(token).run();
      for (const r of rows) console.log(`${TAG} ${JSON.stringify({ delivered: false, kind: r.kind, key: r.dedupe_key })}`);
      return { outcome: "unconfigured", rows: rows.length };
    }

    const text = buildDigest(
      rows.map((r) => ({ kind: r.kind, payload: parsePayload(r.payload_json) })),
      { appBaseUrl: env.APP_BASE_URL, guardsActive: env.MH_GUARD_MODE === "active" },
    );
    const res = await postSlackCard(url, text);
    const detail = res.detail.slice(0, 200);
    let outcome: FlushOutcome;
    if (res.ok) {
      outcome = "sent";
      await env.DB.prepare(
        `UPDATE sdr_mh_alerts SET state = 'sent', sent_at = ?, attempts = attempts + 1, last_error = NULL, ${RELEASE} ${OWNED}`,
      ).bind(at, token).run();
    } else if (res.dead) {
      outcome = "failed";
      await env.DB.prepare(
        `UPDATE sdr_mh_alerts SET state = 'failed', attempts = attempts + 1, last_error = ?, ${RELEASE} ${OWNED}`,
      ).bind(detail, token).run();
      console.warn(`sdr_mh_alert_dead ${JSON.stringify({ status: res.status, rows: rows.length })}`);
    } else {
      outcome = "retry";
      // S5: back off. claimed_by is released, claimed_until is the
      // not-before time (FREE), min(base x 2^attempts, max) minutes ahead.
      await env.DB.prepare(
        `UPDATE sdr_mh_alerts SET attempts = attempts + 1, last_error = ?,
                state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
                claimed_by = NULL,
                claimed_until = CASE WHEN attempts + 1 >= ? THEN NULL
                  ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || MIN(? * (1 << attempts), ?) || ' minutes') END
          ${OWNED}`,
      ).bind(detail, MH_ALERT_MAX_ATTEMPTS, MH_ALERT_MAX_ATTEMPTS, at,
        MH_ALERT_RETRY_BASE_MINUTES, MH_ALERT_RETRY_MAX_MINUTES, token).run();
    }
    console.log(`${TAG} ${JSON.stringify({ delivered: res.ok, outcome, status: res.status, rows: rows.length })}`);
    return { outcome, rows: rows.length, status: res.status };
  } catch (err) {
    console.warn(`${TAG} ${JSON.stringify({ flush_failed: true, error: String(err).slice(0, 160) })}`);
    return { outcome: "error", rows: 0 };
  }
}

// -- detectors -------------------------------------------------------------

/** Lanes send SalesCanyon "WS 2" threads as workspace=salescanyon
 *  (sendreply.ts, 2026-10-14), while the reply webhook may label the
 *  inbound salescanyon_ws2. Both detectors judge the pair as ONE sender. */
const SEND_GROUP: Readonly<Record<string, string>> = { salescanyon_ws2: "salescanyon" };
/** Spike / stall judge SENDS, so they watch the send-reply workspaces
 *  (INSTANTLY_WORKSPACES), not MH_WORKSPACES: inlume is not an MH workspace
 *  (its mailboxes are read through westpeak) but send-reply still accepts it. */
export const SEND_WORKSPACES: readonly string[] = INSTANTLY_WORKSPACES;
const groupOf = (ws: string): string => SEND_GROUP[ws] ?? ws;
const membersOf = (g: string): string[] => SEND_WORKSPACES.filter((w) => groupOf(w) === g);
const inList = (n: number): string => Array(n).fill("?").join(", ");
/** Integer form of MH_SPIKE_FAIL_RATE so 3 of 10 is exactly 30 %. */
const FAIL_PCT = Math.round(MH_SPIKE_FAIL_RATE * 100);

export interface SpikeResult { workspace: string; attempts: number; failed: number; spike: boolean; queued: boolean }

/** >= MH_SPIKE_MIN_ATTEMPTS attempts that reached Instantly in the last
 *  MH_SPIKE_WINDOW_MIN minutes with >= 30 % failed -> queue send_spike (key
 *  per workspace per UTC 2-hour bucket). Attempt = sent = 1 OR error IS NOT
 *  NULL; a guard refusal / draft (sent = 0, no error) is not one. Uses
 *  idx_sdr_sent_replies_workspace (0029). Never throws. */
export async function checkSendSpike(env: Env, now = new Date()): Promise<SpikeResult[]> {
  try {
    const from = new Date(now.getTime() - MH_SPIKE_WINDOW_MIN * 60_000).toISOString();
    const to = now.toISOString();
    const ws = [...SEND_WORKSPACES];
    const rows = await env.DB.prepare(
      `SELECT workspace,
              SUM(CASE WHEN sent = 1 OR error IS NOT NULL THEN 1 ELSE 0 END) AS attempts,
              SUM(CASE WHEN sent = 0 AND error IS NOT NULL THEN 1 ELSE 0 END) AS failed
         FROM sdr_sent_replies
        WHERE workspace IN (${inList(ws.length)}) AND created_at >= ? AND created_at <= ?
        GROUP BY workspace`,
    ).bind(...ws, from, to).all<{ workspace: string; attempts: number; failed: number }>();
    const byGroup = new Map<string, { attempts: number; failed: number }>();
    for (const r of rows.results ?? []) {
      const g = byGroup.get(groupOf(r.workspace)) ?? { attempts: 0, failed: 0 };
      g.attempts += r.attempts ?? 0;
      g.failed += r.failed ?? 0;
      byGroup.set(groupOf(r.workspace), g);
    }
    const out: SpikeResult[] = [];
    for (const [workspace, { attempts, failed }] of byGroup) {
      const spike = attempts >= MH_SPIKE_MIN_ATTEMPTS && failed * 100 >= attempts * FAIL_PCT;
      let queued = false;
      if (spike) {
        const top = await topErrors(env, membersOf(workspace), from, to);
        const payload: SendSpikePayload = { workspace, attempts, failed, window_min: MH_SPIKE_WINDOW_MIN, top_errors: top };
        queued = await queueAlert(env, "send_spike", alertKeys.spike(workspace, now), payload, now);
      }
      out.push({ workspace, attempts, failed, spike, queued });
    }
    return out;
  } catch (err) {
    console.warn(`${TAG} ${JSON.stringify({ spike_check_failed: true, error: String(err).slice(0, 160) })}`);
    return [];
  }
}

/** The three most common failure codes ("instantly_404" from
 *  "instantly_404: <body>"). Only the code reaches Slack, never the body. */
async function topErrors(env: Env, ws: string[], from: string, to: string): Promise<{ code: string; n: number }[]> {
  const rows = await env.DB.prepare(
    `SELECT error FROM sdr_sent_replies
      WHERE workspace IN (${inList(ws.length)}) AND created_at >= ? AND created_at <= ?
        AND sent = 0 AND error IS NOT NULL`,
  ).bind(...ws, from, to).all<{ error: string }>();
  const counts = new Map<string, number>();
  for (const r of rows.results ?? []) {
    const code = (r.error.split(":")[0] ?? "").trim().slice(0, 40) || "unknown";
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].map(([code, n]) => ({ code, n }))
    .sort((a, b) => b.n - a.n || a.code.localeCompare(b.code)).slice(0, 3);
}

export interface StallResult { workspace: string; open: number; stall: boolean; queued: boolean }

/** >= MH_STALL_MIN_OPEN warm deadlines open/overdue and NO sent = 1 row in
 *  the last MH_STALL_HOURS -> queue send_stall (key per workspace per UTC
 *  day: a 2.5-day outage alerts once a day, 3 times). Uses
 *  idx_sdr_reply_deadlines_state (0027) and idx_sdr_sent_replies_workspace
 *  (0029). Never throws. */
export async function checkSendStall(env: Env, now = new Date()): Promise<StallResult[]> {
  try {
    const ws = [...SEND_WORKSPACES];
    const open = await env.DB.prepare(
      `SELECT workspace, COUNT(*) AS n, MIN(received_at) AS oldest FROM sdr_reply_deadlines
        WHERE workspace IN (${inList(ws.length)}) AND state IN ('open', 'overdue')
        GROUP BY workspace`,
    ).bind(...ws).all<{ workspace: string; n: number; oldest: string }>();
    const byGroup = new Map<string, { n: number; oldest: string }>();
    for (const r of open.results ?? []) {
      const g = byGroup.get(groupOf(r.workspace));
      byGroup.set(groupOf(r.workspace), {
        n: (g?.n ?? 0) + r.n,
        oldest: g && g.oldest < r.oldest ? g.oldest : r.oldest,
      });
    }
    const since = new Date(now.getTime() - MH_STALL_HOURS * 3_600_000).toISOString();
    const out: StallResult[] = [];
    for (const [workspace, g] of byGroup) {
      if (g.n < MH_STALL_MIN_OPEN) continue;
      const members = membersOf(workspace);
      const sentRow = await env.DB.prepare(
        `SELECT 1 AS x FROM sdr_sent_replies
          WHERE workspace IN (${inList(members.length)}) AND created_at > ? AND sent = 1 LIMIT 1`,
      ).bind(...members, since).first<{ x: number }>();
      const stall = !sentRow;
      let queued = false;
      if (stall) {
        const age = Math.floor((now.getTime() - Date.parse(g.oldest)) / 60_000);
        const payload: SendStallPayload = {
          workspace, open: g.n, hours: MH_STALL_HOURS, oldest_min: Number.isFinite(age) ? Math.max(0, age) : null,
        };
        queued = await queueAlert(env, "send_stall", alertKeys.stall(workspace, now), payload, now);
      }
      out.push({ workspace, open: g.n, stall, queued });
    }
    return out;
  } catch (err) {
    console.warn(`${TAG} ${JSON.stringify({ stall_check_failed: true, error: String(err).slice(0, 160) })}`);
    return [];
  }
}
