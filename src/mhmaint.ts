// Mailbox Health tick maintenance (spec 10.1 tail, 10.3, 10.4; TASK-004-011).
//
// WHY THIS FILE EXISTS: after the sweep's read/scoring phase, every minute
// tick also has to check due DNS, resolve spam reports that arrived without
// a mailbox, look for send spikes/stalls, flush the Slack queue and prune
// once a day -- and NONE of that may stop the others, the sweep, or push
// the tick past MH_D1_STATEMENTS_PER_TICK or MH_CALLS_PER_TICK.
//
// Rules (each pinned by mhmaint*.test.ts):
// - Order (spec 10.1): dns -> spam -> spike -> stall -> flush -> prune. Each
//   step runs in its own try/catch and logs `maint_failed {step}`; a throw
//   in one never skips the next. Flush runs after everything that queues.
// - D1 statements: every statement here goes through countedDb(), which adds
//   to tick.stmts. The sweep phase stops at SWEEP_STMTS_CAP, leaving
//   ALERT_STMTS_MAX for the alert steps' worst case, so the always-run
//   steps always fit. dns, spam and prune run only if their cost still fits
//   on top of that reserve; otherwise they wait for a quieter tick.
// - DNS (MH-4, S6, H1): <= MH_DNS_PER_TICK due domains, claimed by ONE
//   UPDATE ... RETURNING that pushes dns_due_at by MH_DNS_RETRY_MINUTES (a
//   killed tick retries in 1 h; overlapping ticks never check the same
//   domain). One DoH budget per tick (MH_DOH_LOOKUPS_PER_TICK); DoH never
//   counts against the Instantly calls. dns_due_at = result.due_at (24 h,
//   or 1 h when a lookup failed: H1). A domain skipped for budget is due now.
// - Spam resolve (MH-5, L3, K4, N3): <= MH_SPAM_RESOLVE_PER_TICK unresolved
//   reports, claimed by bumping resolve_attempts in ONE UPDATE ... RETURNING.
//   spendCall() before EVERY GET /emails/{id} (tick share + daily budget);
//   a refused spend gives the attempt back. 404, no eaccount, no key or a
//   synthetic deadline:<id> => unattributed at once (no retry loop); other
//   errors retry, unattributed at MH_SPAM_RESOLVE_ATTEMPTS. A resolved
//   report fills its feed event. NO ALERT IS EVER QUEUED HERE: the hop
//   queued it, and a resolved eaccount would change the dedupe key (K4).
// - Prune (spec 7): once per UTC day, claimed by a CAS on sdr_settings
//   (mailbox_health.pruned_day) BEFORE deleting; every delete is an
//   idempotent "older than MH_HISTORY_DAYS" cutoff. Finished sweeps are
//   pruned too (P2), keeping running, newest and newest finished clean.
// - GET only: no fetch here, Instantly via instantly.ts, DoH via mhdns.ts.
//
// Log tag: sdr_mailbox_health (counts and codes only; no lead address).

import { getEmail, instantlyReadKey } from "./instantly";
import { SEND_WORKSPACES, checkSendSpike, checkSendStall, flushAlerts } from "./mhalerts";
import { checkDomainDns, dnsLookupsNeeded, newDnsBudget } from "./mhdns";
import type { MhTick } from "./mhsweep";
import { normaliseEaccount } from "./replysla";
import {
  MH_D1_STATEMENTS_PER_TICK,
  MH_DNS_PER_TICK,
  MH_DNS_RETRY_MINUTES,
  MH_EVENT_DETAIL_MAX,
  MH_HISTORY_DAYS,
  MH_SPAM_RESOLVE_ATTEMPTS,
  MH_SPAM_RESOLVE_PER_TICK,
  MH_WORKSPACES,
  type Env,
} from "./types";

/** spendCall() from mhsweep.ts, passed in (no runtime import cycle). */
export type SpendCall = (t: MhTick, ws: string) => Promise<"ok" | "tick" | "budget">;

const LOG = "sdr_mailbox_health";
const MIN_MS = 60_000;

/** Worst case of spike + stall + flush, from mhalerts.ts: spike = 1 read +
 *  (top errors + queue) per send group; stall = 1 read + (sent probe +
 *  queue) per group; flush = due + claim + settle. Groups are bounded by
 *  the send workspaces, SEND_WORKSPACES.length (ws2 folds into
 *  salescanyon, so this over-counts). */
export const ALERT_STMTS_MAX = 2 + 4 * SEND_WORKSPACES.length + 3;
/** What the read/scoring phase of mhsweep.ts may spend. */
export const SWEEP_STMTS_CAP = MH_D1_STATEMENTS_PER_TICK - ALERT_STMTS_MAX;
/** claim + provider codes + one json_each write. */
const DNS_COST = 3;
/** claim + (report update, event update) batch; plus one per spendCall. */
const SPAM_FIXED_COST = 3;
/** pruned_day CAS + the deletes. */
const PRUNE_DELETES = 7;
const PRUNE_COST = 1 + PRUNE_DELETES;
export const PRUNE_KEY = "mailbox_health.pruned_day";

/** env with a DB whose every statement adds to t.stmts (batched statements
 *  counted one by one, like the CR-8 counter), so the alert functions'
 *  own statements are counted exactly. */
export function countedEnv(t: MhTick): Env {
  const real = t.env.DB;
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind: (...v: unknown[]) => wrap(s.bind(...v)),
      first: (col?: string) => { t.stmts += 1; return col === undefined ? s.first() : s.first(col); },
      run: () => { t.stmts += 1; return s.run(); },
      all: () => { t.stmts += 1; return s.all(); },
      raw: (o?: { columnNames?: boolean }) => { t.stmts += 1; return s.raw(o as never); },
    };
    inner.set(w, s);
    return w as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (q: string) => wrap(real.prepare(q)),
    batch: (ss: D1PreparedStatement[]) => {
      t.stmts += ss.length;
      return real.batch(ss.map((s) => inner.get(s) ?? s));
    },
  };
  return { ...t.env, DB: db as unknown as D1Database };
}

/** Statements still free once `reserve` is kept back for later steps. */
const room = (t: MhTick, reserve: number) => MH_D1_STATEMENTS_PER_TICK - reserve - t.stmts;

const isoPlus = (now: Date, min: number) => new Date(now.getTime() + min * MIN_MS).toISOString();
const jx = (k: string) => `json_extract(value, '$.${k}')`;

// ── DNS (MH-4) ───────────────────────────────────────────────────────────
const DNS_CLAIM_SQL = `UPDATE sdr_mh_domains SET dns_due_at = ?1
  WHERE domain IN (SELECT domain FROM sdr_mh_domains
                    WHERE mailboxes > 0 AND (dns_due_at IS NULL OR dns_due_at <= ?2)
                    ORDER BY dns_due_at IS NOT NULL, dns_due_at, domain LIMIT ?3)
    AND (dns_due_at IS NULL OR dns_due_at <= ?2)
  RETURNING domain`;
const DNS_CODES_SQL = `SELECT domain, json_group_array(provider_code) AS codes FROM sdr_mh_mailboxes
  WHERE removed_at IS NULL AND domain IN (SELECT value FROM json_each(?1)) GROUP BY domain`;
/** c = 1: checked (write the states); c = 0: skipped for budget (due now). */
const DNS_WRITE_SQL = `UPDATE sdr_mh_domains SET
    spf = CASE WHEN j.c = 1 THEN j.spf ELSE sdr_mh_domains.spf END,
    dkim = CASE WHEN j.c = 1 THEN j.dkim ELSE sdr_mh_domains.dkim END,
    dmarc = CASE WHEN j.c = 1 THEN j.dmarc ELSE sdr_mh_domains.dmarc END,
    dns_detail = CASE WHEN j.c = 1 THEN j.detail ELSE sdr_mh_domains.dns_detail END,
    dns_checked_at = CASE WHEN j.c = 1 THEN j.at ELSE sdr_mh_domains.dns_checked_at END,
    dns_due_at = j.due
  FROM (SELECT ${jx("d")} AS d, ${jx("c")} AS c, ${jx("spf")} AS spf, ${jx("dkim")} AS dkim,
               ${jx("dmarc")} AS dmarc, ${jx("detail")} AS detail, ${jx("at")} AS at, ${jx("due")} AS due
          FROM json_each(?1)) AS j
  WHERE sdr_mh_domains.domain = j.d`;

export interface DnsStepResult { claimed: number; checked: number; skipped: number; lookups: number; failed: number }

/** Check the due domains (claim -> DoH -> one write). Throws on D1 error
 *  (the caller isolates it). */
export async function dnsStep(t: MhTick): Promise<DnsStepResult | null> {
  if (room(t, ALERT_STMTS_MAX) < DNS_COST) return null;
  const db = countedEnv(t).DB;
  const claimed = ((await db.prepare(DNS_CLAIM_SQL)
    .bind(isoPlus(t.now, MH_DNS_RETRY_MINUTES), t.nowIso, MH_DNS_PER_TICK)
    .all<{ domain: string }>()).results ?? []).map((r) => r.domain).sort();
  const out: DnsStepResult = { claimed: claimed.length, checked: 0, skipped: 0, lookups: 0, failed: 0 };
  if (claimed.length === 0) return out;
  const codeRows = (await db.prepare(DNS_CODES_SQL).bind(JSON.stringify(claimed))
    .all<{ domain: string; codes: string }>()).results ?? [];
  const codes = new Map(codeRows.map((r) => [r.domain, parseCodes(r.codes)]));
  const budget = newDnsBudget();
  const rows: Record<string, unknown>[] = [];
  for (const d of claimed) {
    const pc = codes.get(d) ?? [];
    if (budget.remaining < dnsLookupsNeeded(pc)) {
      out.skipped += 1;
      rows.push({ d, c: 0, due: t.nowIso });
      continue;
    }
    const r = await checkDomainDns(t.env, d, pc, { now: t.now, budget });
    out.checked += 1;
    out.lookups += r.lookups;
    if (r.doh_failed) out.failed += 1;
    rows.push({ d, c: 1, spf: r.spf, dkim: r.dkim, dmarc: r.dmarc, detail: r.detail, at: r.checked_at, due: r.due_at });
  }
  await db.prepare(DNS_WRITE_SQL).bind(JSON.stringify(rows)).run();
  console.log(`${LOG} dns_checked ${JSON.stringify(out)}`);
  return out;
}

function parseCodes(raw: string): (number | null)[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.map((x) => (typeof x === "number" ? x : null)) : [];
  } catch {
    return [];
  }
}

// ── Spam-report resolution (MH-5, L3, K4, N3) ────────────────────────────
const SPAM_CLAIM_SQL = `UPDATE sdr_mh_spam_reports SET resolve_attempts = resolve_attempts + 1
  WHERE id IN (SELECT id FROM sdr_mh_spam_reports
                WHERE attribution IS NULL AND eaccount IS NULL AND resolve_attempts < ?2
                ORDER BY resolve_attempts, id LIMIT ?1)
    AND attribution IS NULL AND eaccount IS NULL
  RETURNING id, workspace, email_id, created_at, resolve_attempts`;
/** o: resolved | unattributed | retry (unattributed once out of attempts)
 *  | refund (spend refused: the claim's attempt is given back). */
const SPAM_WRITE_SQL = `UPDATE sdr_mh_spam_reports SET
    eaccount = CASE WHEN j.o = 'resolved' THEN j.e ELSE eaccount END,
    domain = CASE WHEN j.o = 'resolved' THEN j.dm ELSE domain END,
    attribution = CASE j.o WHEN 'resolved' THEN 'mailbox' WHEN 'unattributed' THEN 'unattributed'
      WHEN 'retry' THEN (CASE WHEN resolve_attempts >= ?2 THEN 'unattributed' END) END,
    resolve_attempts = CASE WHEN j.o = 'refund' THEN MAX(resolve_attempts - 1, 0) ELSE resolve_attempts END
  FROM (SELECT ${jx("id")} AS id, ${jx("o")} AS o, ${jx("e")} AS e, ${jx("dm")} AS dm FROM json_each(?1)) AS j
  WHERE sdr_mh_spam_reports.id = j.id AND attribution IS NULL AND eaccount IS NULL`;
/** The hop wrote the feed event with email NULL and at = the report's
 *  created_at (TASK-004-010 handoff); fill it in. */
const SPAM_EVENT_SQL = `UPDATE sdr_mh_events SET email = j.e, domain = j.dm, detail = substr(?2 || j.e, 1, ?3)
  FROM (SELECT ${jx("e")} AS e, ${jx("dm")} AS dm, ${jx("ws")} AS ws, ${jx("at")} AS at FROM json_each(?1)) AS j
  WHERE sdr_mh_events.kind = 'spam_report' AND sdr_mh_events.email IS NULL
    AND sdr_mh_events.workspace = j.ws AND sdr_mh_events.at = j.at`;

interface SpamClaim { id: number; workspace: string; email_id: string; created_at: string; resolve_attempts: number }
type SpamOutcome = "resolved" | "unattributed" | "retry" | "refund";
export type SpamStepResult = Record<SpamOutcome, number> & { claimed: number; calls: number };

/** Resolve unattributed reports via GET /emails/{id}. Throws on D1 error. */
export async function spamResolveStep(t: MhTick, spend: SpendCall): Promise<SpamStepResult | null> {
  const n = Math.min(MH_SPAM_RESOLVE_PER_TICK, t.callsLeft, room(t, ALERT_STMTS_MAX) - SPAM_FIXED_COST);
  if (n < 1) return null;
  const db = countedEnv(t).DB;
  const claims = ((await db.prepare(SPAM_CLAIM_SQL).bind(n, MH_SPAM_RESOLVE_ATTEMPTS)
    .all<SpamClaim>()).results ?? []).sort((a, b) => a.id - b.id);
  const out: SpamStepResult = { claimed: claims.length, calls: 0, resolved: 0, unattributed: 0, retry: 0, refund: 0 };
  if (claims.length === 0) return out;
  const rows: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  let tickSpent = false;
  for (const c of claims) {
    const r = tickSpent ? { o: "refund" as const } : await resolveOne(t, spend, c);
    if (r.o === "refund" && r.tick) tickSpent = true;
    if (r.called) out.calls += 1;
    out[r.o] += 1;
    rows.push({ id: c.id, o: r.o, e: r.e ?? null, dm: r.dm ?? null });
    if (r.o === "resolved") events.push({ e: r.e, dm: r.dm, ws: c.workspace, at: c.created_at });
  }
  const writes = [db.prepare(SPAM_WRITE_SQL).bind(JSON.stringify(rows), MH_SPAM_RESOLVE_ATTEMPTS)];
  if (events.length > 0) {
    writes.push(db.prepare(SPAM_EVENT_SQL).bind(JSON.stringify(events), "Lead reports spam folder · ", MH_EVENT_DETAIL_MAX));
  }
  await db.batch(writes);
  console.log(`${LOG} spam_resolve ${JSON.stringify(out)}`);
  return out;
}

interface Resolved { o: SpamOutcome; e?: string; dm?: string; called?: boolean; tick?: boolean }

async function resolveOne(t: MhTick, spend: SpendCall, c: SpamClaim): Promise<Resolved> {
  // deadline:<id> = the hop had no email id: nothing to look up (N2).
  if (!c.email_id || c.email_id.startsWith("deadline:")) return { o: "unattributed" };
  // Not an MH workspace (salescanyon_ws2, 2026-11-02): no MH budget, no call.
  if (!(MH_WORKSPACES as readonly string[]).includes(c.workspace)) return { o: "unattributed" };
  const key = instantlyReadKey(t.env, c.workspace);
  if (!key) return { o: "unattributed" };
  const s = await spend(t, c.workspace);
  if (s !== "ok") return { o: "refund", tick: s === "tick" };
  const r = await getEmail(t.env, key, c.email_id);
  if (!r.ok) return { o: r.error === "not_found" ? "unattributed" : "retry", called: true };
  const e = normaliseEaccount(r.data.eaccount);
  if (!e) return { o: "unattributed", called: true };
  return { o: "resolved", e, dm: e.slice(e.lastIndexOf("@") + 1), called: true };
}

// ── Spike / stall / flush (MH-7, K1, K2) ─────────────────────────────────
// Each never throws (mhalerts.ts); counted through countedEnv.

// ── Prune (spec 7: history, events, guard events, alerts > 30 d) ─────────
const PRUNE_CLAIM_SQL = `INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?1, ?2, NULL, ?3)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  WHERE sdr_settings.value < excluded.value`;

export interface PruneResult {
  history: number; events: number; guard: number; alerts: number; calls: number; mailboxes: number; sweeps: number;
}

/** P2: finished sweeps older than the cutoff. Never a running sweep, never
 *  the newest sweep, and never the newest finished complete/partial one:
 *  isAlertBaseline (A2) and the fleet's last clean read look for it, so
 *  pruning it after a quiet month would make the next sweep a baseline. */
const PRUNE_SWEEPS_SQL = `DELETE FROM sdr_mh_sweeps
  WHERE status <> 'running' AND finished_at IS NOT NULL AND finished_at < ?1
    AND id < (SELECT MAX(id) FROM sdr_mh_sweeps)
    AND id IS NOT (SELECT MAX(id) FROM sdr_mh_sweeps WHERE status IN ('complete', 'partial') AND finished_at IS NOT NULL)`;

/** Once per UTC day (CAS claim first, so a second tick that day does
 *  nothing). Returns null when not due / no room. Throws on D1 error. */
export async function pruneStep(t: MhTick): Promise<PruneResult | null> {
  if (room(t, 0) < PRUNE_COST) return null;
  const db = countedEnv(t).DB;
  const claim = await db.prepare(PRUNE_CLAIM_SQL).bind(PRUNE_KEY, t.day, t.nowIso).run();
  if ((claim.meta?.changes ?? 0) !== 1) return null;
  const cut = new Date(t.now.getTime() - MH_HISTORY_DAYS * 1440 * MIN_MS).toISOString();
  const cutDay = cut.slice(0, 10);
  const res = await db.batch([
    db.prepare("DELETE FROM sdr_mh_history WHERE day < ?1").bind(cutDay),
    db.prepare("DELETE FROM sdr_mh_events WHERE at < ?1").bind(cut),
    db.prepare("DELETE FROM sdr_mh_guard_events WHERE created_at < ?1").bind(cut),
    db.prepare("DELETE FROM sdr_mh_alerts WHERE created_at < ?1 AND state <> 'pending'").bind(cut),
    db.prepare("DELETE FROM sdr_mh_calls WHERE day < ?1").bind(cutDay),
    // spec 9: a REMOVED mailbox row is kept 30 d, then goes.
    db.prepare("DELETE FROM sdr_mh_mailboxes WHERE removed_at IS NOT NULL AND removed_at < ?1").bind(cut),
    db.prepare(PRUNE_SWEEPS_SQL).bind(cut),
  ]);
  const n = (i: number) => res[i]?.meta?.changes ?? 0;
  const out: PruneResult = { history: n(0), events: n(1), guard: n(2), alerts: n(3), calls: n(4), mailboxes: n(5), sweeps: n(6) };
  console.log(`${LOG} pruned ${JSON.stringify({ day: t.day, ...out })}`);
  return out;
}

// ── Orchestration ────────────────────────────────────────────────────────

export interface MaintResult {
  dns: DnsStepResult | null;
  spam: SpamStepResult | null;
  prune: PruneResult | null;
  failed: string[];
}

/** Every step after the sweep phase, each isolated. Never throws. */
export async function runTickMaintenance(t: MhTick, spend: SpendCall): Promise<MaintResult> {
  const out: MaintResult = { dns: null, spam: null, prune: null, failed: [] };
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      out.failed.push(name);
      console.warn(`${LOG} maint_failed ${JSON.stringify({ step: name, error: String(e).slice(0, 200) })}`);
      return null;
    }
  };
  out.dns = await step("dns", () => dnsStep(t));
  out.spam = await step("spam", () => spamResolveStep(t, spend));
  const env = countedEnv(t);
  await step("spike", () => checkSendSpike(env, t.now));
  await step("stall", () => checkSendStall(env, t.now));
  await step("flush", () => flushAlerts(env, t.now));
  out.prune = await step("prune", () => pruneStep(t));
  return out;
}
