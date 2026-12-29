// Lead Dashboard (2026-11-26): one screen over every inbound prospect reply
// Outbound Deck has recorded, with the team's answer next to it.
//
// ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
//
// Reply SLA (/sla) answers one question: how fast does the FIRST AI reply go
// out, per lane, over a rolling 7/14-day window. It cannot answer "show me
// the replies" — there is no screen that lists individual inbound replies
// with their state, the mailbox they landed on, and what the team sent back.
// This module is that screen's API: a pure read over sdr_reply_deadlines
// (one row per inbound reply, written by the reply-SLA ingest hop) joined to
// sdr_sent_replies (the team's outgoing replies) — no Instantly calls, no
// writes, no new tables.
//
// ── WHAT IT RETURNS ──────────────────────────────────────────────────────────
//
// GET /api/leaddashboard?workspace=&state=&from=&to=&q=&limit=
//   kpis   — totals over the FILTERED set: replies, warm (open+answered+
//            overdue), answered, overdue, skipped, avg latency minutes over
//            answered rows, and the share of answered replies inside the
//            workspace's SLA.
//   rows   — newest first: lead email, workspace, mailbox, received_at,
//            state, latency_min, answered_at, preview, and the team reply
//            (agent + sent_at) matched on the replied-to email id.
//   states — the distinct state values present, so the filter dropdown never
//            offers a state the data cannot show.
//
// Skipped rows carry their classifier verdict in `preview` as
// `skipped:<reason>` (replysla.ts writes it that way); the screen splits it
// into a state pill and a reason. The team reply comes from
// sdr_sent_replies.reply_to_uuid = the inbound email_id — the same thread
// key the send guard already dedupes on.
//
// Admin-gated like /sla: the rows hold lead emails and message previews,
// which is internal operations data (§4.8).

import type { Env, SdrUser } from "./types";
import { instantlyKey } from "./instantly";
import { findPersonsByEmailDetailed, findDealsForPersonDetailed, findLeadsForPerson, scrub } from "./pipedrive";
import { classifyResponse, isInternalSender, TAG_BY_TYPE, meetingConfirmed, meetingConfirmedInThread, RESCHEDULE_TEST } from "./ldclassify";
import { processSendReply } from "./sendreply";
import { AIDRAFT_MAX_ATTEMPTS } from "./types";
import { can, effectiveRole } from "./users";
import { awaitingReply, draftView, errorText, qualifiesForDraft, type DraftView } from "./aidraftcore";
import {
  insertRedraft, isDraftable, markDraftUsed, readAiSettings, readDraftSummaries, readNewestDraft,
  redraftBlock, resolveKbUsed, type AiDraftSource, type RedraftBlock,
} from "./aidraft";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
function forbidden(): Response { return json({ ok: false, error: "admin_required" }, 403); }

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 200;

interface DeadlineRow {
  id: number;
  workspace: string;
  lead_email: string;
  email_id: string | null;
  received_at: string;
  deadline_at: string;
  state: string;
  preview: string | null;
  eaccount: string | null;
  latency_min: number | null;
  answered_at: string | null;
  response_type: string | null;
  tag: string | null;
  reply_count?: number | null;
}

interface SentReplyRow {
  reply_to_uuid: string;
  agent: string | null;
  created_at: string;
  sent: number;
}

export interface LeadDashboardRow {
  id: number;
  workspace: string;
  lead_email: string;
  mailbox: string | null;
  received_at: string;
  state: string;
  /** State the dashboard shows/filters on (dnc / closed / completed / ...). */
  state_eff?: string;
  /** For skipped rows: the classifier verdict after the `skipped:` prefix. */
  skip_reason: string | null;
  response_type: string | null;
  /** Positive / neutral / negative — manual value wins, else derived. */
  tag: string | null;
  latency_min: number | null;
  answered_at: string | null;
  preview: string | null;
  /** How many replies this thread (workspace+lead) has in the current filter. */
  reply_count?: number | null;
  team_agent: string | null;
  team_sent_at: string | null;
  /** Newest AI draft attempt (summary, never the text), or null. */
  ai_draft?: DraftView | null;
  /** Only on rows without a draft: why no automatic draft was made. */
  ai_draft_skip?: "negative" | "type_not_enabled" | "workspace_not_enabled" | "off" | null;
}

export interface LeadDashboardResult {
  kpis: {
    replies: number;
    actionable: number;
    awaiting: number;
    responded: number;
    overdue: number;
    skipped: number;
    completed: number;
    hot: number;
    avg_latency_min: number | null;
    positive: number;
    neutral: number;
    negative: number;
  };
  total: number;
  offset: number;
  limit: number;
  rows: LeadDashboardRow[];
  types: Array<[string, string]>;
  states: string[];
  workspaces: string[];
}

/** `skipped:auto_or_no_or_bulk` -> `auto_or_no_or_bulk`. Anything else -> null. */
function skipReason(preview: string | null): string | null {
  if (!preview) return null;
  return preview.startsWith("skipped:") ? preview.slice("skipped:".length) : null;
}

/** The human-facing preview: skipped rows carry their verdict in preview, so
 *  the screen would show "skipped:auto_or_no_or_bulk" as the message text.
 *  Strip the prefix there; real previews pass through untouched. */
function displayPreview(preview: string | null): string | null {
  if (!preview) return null;
  return preview.startsWith("skipped:") ? preview.slice("skipped:".length) : preview;
}

const LD_TYPES: Array<[string, string]> = [
    ["demo_request", "Demo Request"],
    ["meeting_request", "Meeting Request"],
    ["interested", "Interested"],
    ["info_request", "Request for Information"],
    ["pricing_inquiry", "Pricing Inquiry"],
    ["counter_offer", "Counter Offer"],
    ["follow_up", "Follow-up Requested"],
    ["referral", "Referral"],
    ["future_interest", "Future Interest"],
    ["not_interested", "Not Interested"],
    ["dnc", "Do Not Contact"],
    ["other_relevant", "Other Relevant Response"],
    ["needs_review", "Needs Review"],
    ["marketing_email", "Marketing Email"],
    ["ooo", "Out of Office"],
    ["auto_reply", "Auto Reply"],
    ["automated_response", "Automated Response"],
    ["other_non_lead", "Other Non-Lead"],
  ];


/** Mirrors the CASE in the WHERE clause above — one definition of "what State
 *  this row is in" for both the filter and the badge. */
function effectiveState(r: { state: string; tag: string | null; response_type: string | null }): string {
  if (r.response_type === "counter_offer") return "counter_offer";
  if (r.state === "completed") return "completed";
  if (r.response_type === "dnc") return "dnc";
  if ((r.tag || "") === "negative" || r.response_type === "not_interested") return "closed";
  return r.state;
}

export async function handleLeadDashboard(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();

  const workspace = (url.searchParams.get("workspace") || "").trim();
  const state = (url.searchParams.get("state") || "").trim();
  const from = (url.searchParams.get("from") || "").trim();
  const to = (url.searchParams.get("to") || "").trim();
  const q = (url.searchParams.get("q") || "").trim();
  const typeFilter = (url.searchParams.get("type") || "").trim();
  const tagFilter = (url.searchParams.get("tag") || "").trim().toLowerCase();
  const rawLimit = Number(url.searchParams.get("limit") || DEFAULT_LIMIT);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), MAX_LIMIT) : DEFAULT_LIMIT;
  const rawOffset = Number(url.searchParams.get("offset") || 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

  // The WHERE is assembled from whitelisted fragments only — every value goes
  // through a bound parameter, every optional filter through `AND (cond)`.
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (workspace) { where.push("workspace = ?"); binds.push(workspace); }
  // Effective State = what the table actually prints. Stored `state` alone is
  // not enough: a rejection keeps state='overdue'/'answered' but displays
  // "Closed - Not Interested", and Counter Offer / Do Not Contact override it
  // too. Filtering on the raw column put those rows under Overdue.
  const EFF = `(CASE
      WHEN response_type = 'counter_offer' THEN 'counter_offer'
      WHEN state = 'completed' THEN 'completed'
      WHEN response_type = 'dnc' THEN 'dnc'
      WHEN COALESCE(tag,'') = 'negative' OR response_type = 'not_interested' THEN 'closed'
      ELSE state END)`;
  if (state === "negative" || state === "closed") {
    where.push(`${EFF} = 'closed'`);
  } else if (state === "dnc") {
    where.push(`${EFF} = 'dnc'`);
  } else if (state === "counter_offer") {
    where.push(`${EFF} = 'counter_offer'`);
  } else if (state) { where.push(`${EFF} = ?`); binds.push(state); }
  if (from) { where.push("received_at >= ?"); binds.push(from); }
  if (to) { where.push("received_at <= ?"); binds.push(to + (to.length === 10 ? "T23:59:59.999Z" : "")); }
  if (q) { where.push("(lead_email LIKE ? OR preview LIKE ? OR eaccount LIKE ?)"); binds.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  // Response Type filter: matches the stored value OR the verdict default,
  // so filtering by "Auto Reply" also catches unclassified auto/bulk rows.
  if (typeFilter === "hot") {
    // KPI-tile shortcut: every hot classification at once.
    where.push(`(CASE WHEN response_type IS NOT NULL THEN response_type
                     WHEN state = 'skipped' AND preview LIKE 'skipped:denylist%' THEN 'dnc'
                     WHEN state = 'skipped' AND preview LIKE 'skipped:auto_or_no_or_bulk%' THEN 'auto_reply'
                   WHEN state = 'skipped' AND preview LIKE 'skipped:blank_or_signature%' THEN 'other_non_lead'
                     ELSE 'needs_review' END) IN ('demo_request','meeting_request')`);
  } else if (typeFilter) {
    where.push(`(CASE WHEN response_type IS NOT NULL THEN response_type
                     WHEN state = 'skipped' AND preview LIKE 'skipped:denylist%' THEN 'dnc'
                     WHEN state = 'skipped' AND preview LIKE 'skipped:auto_or_no_or_bulk%' THEN 'auto_reply'
                   WHEN state = 'skipped' AND preview LIKE 'skipped:blank_or_signature%' THEN 'other_non_lead'
                     ELSE 'needs_review' END) = ?`);
    binds.push(typeFilter);
  }
  // TAG filter (positive / neutral / negative): stored tag when the team (or
  // the ingest classifier) set one, else derived from the effective type.
  if (tagFilter === "positive" || tagFilter === "neutral" || tagFilter === "negative") {
    where.push(`COALESCE(tag, CASE (CASE WHEN response_type IS NOT NULL THEN response_type
                     WHEN state = 'skipped' AND preview LIKE 'skipped:denylist%' THEN 'dnc'
                     WHEN state = 'skipped' AND preview LIKE 'skipped:auto_or_no_or_bulk%' THEN 'auto_reply'
                     WHEN state = 'skipped' AND preview LIKE 'skipped:blank_or_signature%' THEN 'other_non_lead'
                     ELSE 'needs_review' END)
                   WHEN 'demo_request' THEN 'positive' WHEN 'meeting_request' THEN 'positive'
                   WHEN 'info_request' THEN 'positive' WHEN 'pricing_inquiry' THEN 'positive'
                   WHEN 'interested' THEN 'positive'
                   WHEN 'not_interested' THEN 'negative' WHEN 'dnc' THEN 'negative'
                   ELSE 'neutral' END) = ?`);
    binds.push(tagFilter);
  }
  // Non-actionable response types (auto replies, marketing blasts, negatives,
  // counter offers, other non-lead) are never displayed or counted — the page
  // shows only genuine, actionable lead responses.
  where.push(`(CASE WHEN response_type IS NOT NULL THEN response_type
                   WHEN state = 'skipped' AND preview LIKE 'skipped:denylist%' THEN 'dnc'
                   WHEN state = 'skipped' AND preview LIKE 'skipped:auto_or_no_or_bulk%' THEN 'auto_reply'
                   WHEN state = 'skipped' AND preview LIKE 'skipped:blank_or_signature%' THEN 'other_non_lead'
                   ELSE 'needs_review' END) NOT IN ('auto_reply','marketing_email','ooo','automated_response','other_non_lead')`);
  // SalesCanyon is out of scope for this page — never displayed, never counted.
  where.push("LOWER(COALESCE(workspace,'')) <> 'salescanyon'");
  where.push("LOWER(COALESCE(workspace,'')) <> 'bryt'");
  // AI draft filter (ready | working | problem | none): anything else is ignored.
  const draftFilter = (url.searchParams.get("draft") || "").trim();
  if (Object.prototype.hasOwnProperty.call(DRAFT_FILTERS, draftFilter)) where.push(DRAFT_FILTERS[draftFilter]);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const TYPE_CASE = `CASE WHEN response_type IS NOT NULL THEN response_type
                    WHEN state = 'skipped' AND preview LIKE 'skipped:denylist%' THEN 'dnc'
                    WHEN state = 'skipped' AND preview LIKE 'skipped:auto_or_no_or_bulk%' THEN 'auto_reply'
                    WHEN state = 'skipped' AND preview LIKE 'skipped:blank_or_signature%' THEN 'other_non_lead'
                    ELSE 'needs_review' END`;
  // KPIs and the total come from an aggregate over the FULL filtered set —
  // the table is paginated, but the tiles must describe everything. The
  // WHERE already excludes the non-actionable types, so every row counted
  // here is actionable; "hot" and the latency average use the same effective
  // type CASE the rows use.
  // Start the KPI aggregate now: it is independent of the page slice, and each
  // D1 call costs a ~130 ms round trip, so running them in sequence was most of
  // the page's latency.
  // The dashboard lists THREADS: one row per lead conversation, represented by
  // its latest matching reply. A lead who replies 8 times is one thread, not
  // 8 rows (maitreyacounselling, 21 Dec) — the reply history stays in the
  // ledger and in the conversation pane. Ranking happens AFTER the WHERE, so
  // a state/type/tag filter shows the latest reply that matches it.
  const THREAD_RANK = `SELECT *, ROW_NUMBER() OVER (PARTITION BY workspace, lead_email ORDER BY received_at DESC, id DESC) AS ld_rn,
              COUNT(*) OVER (PARTITION BY workspace, lead_email) AS reply_count
         FROM (`;
  const aggPromise = env.DB.prepare(
    `WITH f AS (SELECT * FROM sdr_reply_deadlines ${whereSql}),
          t AS (${THREAD_RANK}SELECT * FROM f))
     SELECT COUNT(*) AS total,
            SUM(${EFF} = 'open') AS open_n,
            SUM(${EFF} = 'answered') AS answered_n,
            SUM(CASE WHEN ${EFF} = 'overdue' THEN 1 ELSE 0 END) AS overdue_n,
            SUM(state = 'skipped') AS skipped_n,
            SUM(${EFF} = 'completed') AS completed_n,
            SUM((${TYPE_CASE}) IN ('demo_request','meeting_request')) AS hot,
            SUM(CASE WHEN COALESCE(tag, CASE (${TYPE_CASE})
                   WHEN 'demo_request' THEN 'positive' WHEN 'meeting_request' THEN 'positive'
                   WHEN 'info_request' THEN 'positive' WHEN 'pricing_inquiry' THEN 'positive'
                   WHEN 'interested' THEN 'positive'
                   WHEN 'not_interested' THEN 'negative' WHEN 'dnc' THEN 'negative'
                   ELSE 'neutral' END) = 'positive' THEN 1 ELSE 0 END) AS tag_pos,
            SUM(CASE WHEN COALESCE(tag, CASE (${TYPE_CASE})
                   WHEN 'demo_request' THEN 'positive' WHEN 'meeting_request' THEN 'positive'
                   WHEN 'info_request' THEN 'positive' WHEN 'pricing_inquiry' THEN 'positive'
                   WHEN 'interested' THEN 'positive'
                   WHEN 'not_interested' THEN 'negative' WHEN 'dnc' THEN 'negative'
                   ELSE 'neutral' END) = 'neutral' THEN 1 ELSE 0 END) AS tag_neu,
            SUM(CASE WHEN COALESCE(tag, CASE (${TYPE_CASE})
                   WHEN 'demo_request' THEN 'positive' WHEN 'meeting_request' THEN 'positive'
                   WHEN 'info_request' THEN 'positive' WHEN 'pricing_inquiry' THEN 'positive'
                   WHEN 'interested' THEN 'positive'
                   WHEN 'not_interested' THEN 'negative' WHEN 'dnc' THEN 'negative'
                   ELSE 'neutral' END) = 'negative' THEN 1 ELSE 0 END) AS tag_neg,
            AVG(CASE WHEN state = 'answered' AND latency_min IS NOT NULL THEN latency_min END) AS avg_lat
       FROM t WHERE ld_rn = 1`,
  ).bind(...binds).first<{ total: number; open_n: number; answered_n: number; overdue_n: number; skipped_n: number; completed_n: number; hot: number; avg_lat: number | null; tag_pos: number; tag_neu: number; tag_neg: number }>()
    .catch(() => null);
  let deadlineRows: DeadlineRow[];
  try {
    const res = await env.DB.prepare(
      `WITH f AS (SELECT * FROM sdr_reply_deadlines ${whereSql}),
            t AS (${THREAD_RANK}SELECT * FROM f))
       SELECT id, workspace, lead_email, email_id, received_at, deadline_at, state,
              preview, eaccount, latency_min, answered_at, response_type, tag, state_manual, reply_count
         FROM t WHERE ld_rn = 1
        ORDER BY received_at DESC
        LIMIT ? OFFSET ?`,
    ).bind(...binds, limit, offset).all<DeadlineRow>();
    deadlineRows = (res.results ?? []) as DeadlineRow[];
  } catch (err) {
    return json({ ok: false, error: "query_failed", detail: String(err).slice(0, 200) }, 500);
  }

  let agg = { total: 0, open_n: 0, answered_n: 0, overdue_n: 0, skipped_n: 0, completed_n: 0, hot: 0, avg_lat: null as number | null, tag_pos: 0, tag_neu: 0, tag_neg: 0 };
  try {
    const res = await aggPromise;
    if (res) agg = {
      total: res.total || 0, open_n: res.open_n || 0, answered_n: res.answered_n || 0,
      overdue_n: res.overdue_n || 0, skipped_n: res.skipped_n || 0, completed_n: res.completed_n || 0, hot: res.hot || 0,
      avg_lat: res.avg_lat !== null && res.avg_lat !== undefined ? Math.round(res.avg_lat * 10) / 10 : null,
      tag_pos: res.tag_pos || 0, tag_neu: res.tag_neu || 0, tag_neg: res.tag_neg || 0,
    };
  } catch {
    // aggregate failed: fall back to page-level KPIs below rather than failing the read
  }

  // The team's outgoing replies, matched on the inbound email id. One IN
  // query over the page's ids — never per-row.
  const emailIds = deadlineRows.map((r) => r.email_id).filter((v): v is string => !!v);
  const sentByEmailId = new Map<string, SentReplyRow>();
  if (emailIds.length) {
    const marks = emailIds.map(() => "?").join(",");
    try {
      const res = await env.DB.prepare(
        `SELECT reply_to_uuid, agent, created_at, sent
           FROM sdr_sent_replies
          WHERE reply_to_uuid IN (${marks}) AND sent = 1
          ORDER BY created_at ASC`,
      ).bind(...emailIds).all<SentReplyRow>();
      for (const row of (res.results ?? []) as SentReplyRow[]) {
        // First successful send per thread wins (the SLA measurement).
        if (!sentByEmailId.has(row.reply_to_uuid)) sentByEmailId.set(row.reply_to_uuid, row);
      }
    } catch {
      // sdr_sent_replies missing or empty: the screen shows no team reply
      // rather than failing the whole read.
    }
  }

  const rows: LeadDashboardRow[] = deadlineRows.map((r) => {
    const team = r.email_id ? sentByEmailId.get(r.email_id) : undefined;
    return {
      id: r.id,
      workspace: r.workspace?.toLowerCase() === "inlume" ? "westpeak" : r.workspace,
      lead_email: r.lead_email,
      mailbox: r.eaccount,
      received_at: r.received_at,
      state: r.state,
      state_eff: effectiveState(r),
    state_manual: (r as unknown as { state_manual?: number }).state_manual ?? 0,
      skip_reason: skipReason(r.preview),
      response_type: r.response_type,
      tag: r.tag,
      latency_min: r.latency_min,
      answered_at: r.answered_at,
      preview: displayPreview(r.preview),
      reply_count: r.reply_count ?? 1,
      team_agent: team ? team.agent : null,
      team_sent_at: team ? team.created_at : null,
    };
  });

  // KPIs over the FILTERED page (the screen's tiles must agree with its
  // table; a page-capped total is labelled by the limit on the screen).
  const warm = rows.filter((r) => r.state === "open" || r.state === "answered" || r.state === "overdue").length;
  const answered = rows.filter((r) => r.state === "answered").length;
  const overdue = rows.filter((r) => r.state === "overdue").length;
  const open = rows.filter((r) => r.state === "open").length;
  const skipped = rows.filter((r) => r.state === "skipped").length;
  // Response Type vocabulary — the same categories the team uses on the
  // Lead Responses dashboard. Stored per reply; NULL falls back to the
  // ledger verdict's default until someone classifies it.
  const typeDefault = (r: { state: string; skip_reason: string | null; response_type: string | null }): string => {
    if (r.response_type) return r.response_type;
    if (r.state === "skipped") {
      if (r.skip_reason === "denylist") return "dnc";
      if (r.skip_reason === "auto_or_no_or_bulk") return "auto_reply";
      return "other_non_lead";
    }
    return "needs_review";
  };
  // Response Type + TAG: a stored value (manual classification or the ingest
  // classifier) always wins; otherwise the reply content is classified here
  // with the same classifier the reference dashboard runs — a genuine reply
  // never lands on "Needs Review" just because nobody touched it.
  const classifiedRows: LeadDashboardRow[] = [];
  const pendingWrites: Array<{ id: number; type: string; tag: string | null; nonHuman?: boolean }> = [];
  for (const r of rows) {
    if (!r.response_type) {
      const c = classifyResponse(r.preview || "");
      // A reply the content classifier recognises as automated / non-human is
      // never displayed — same rule the stored types follow. PERSIST it too
      // (2026-12-17): hiding it in the render loop left the stored row at
      // state='overdue' with a NULL type, so the SQL KPI aggregate kept
      // counting it while the table did not show it.
      if (c.nonHuman) {
        pendingWrites.push({ id: r.id, type: c.type, tag: "neutral", nonHuman: true });
        continue;
      }
      r.response_type = c.type;
      // The content decision owns the TAG for unclassified rows (a stored
      // Positive from an older mapping must not sit on a Needs Review row) —
      // EXCEPT an explicit Negative, which is a deliberate classification and
      // outranks the classifier's "can not tell".
      r.tag = r.tag === "negative" ? "negative" : c.tag;
      // state_eff was computed before this classification: a row that was
      // unclassified when the payload was built would report e.g. 'overdue'
      // for one load even though the classifier (and the write-through) call
      // it DNC. Recompute once the type/tag are known.
      r.state_eff = effectiveState(r);
      // WRITE THROUGH (2026-11-30): the KPI aggregate and the TAG filter are
      // SQL and cannot run this classifier, so a derived classification must
      // be stored or the row shows Positive while counting as Neutral.
      pendingWrites.push({ id: r.id, type: r.response_type, tag: r.tag });
      // "Completed": the prospect's own words confirm the meeting/demo. Only
      // for replies that are not negative and that the team has answered.
      if (r.state === "answered" && c.type !== "not_interested" && meetingConfirmed(r.preview || "")) {
        r.state = "completed";
      }
    } else if (!r.tag) {
      r.tag = TAG_BY_TYPE[r.response_type] ?? "neutral";
      r.state_eff = effectiveState(r);
    }
    classifiedRows.push(r);
  }
  rows.length = 0;
  rows.push(...classifiedRows);
  if (pendingWrites.length) {
    const stmts = pendingWrites.map((w) =>
      w.nonHuman
        ? env.DB.prepare(
            "UPDATE sdr_reply_deadlines SET response_type = ?, tag = ?, state = CASE WHEN state IN ('open','overdue','answered','completed','rescheduled') THEN 'skipped' ELSE state END WHERE id = ? AND response_type IS NULL",
          ).bind(w.type, w.tag, w.id)
        : env.DB.prepare("UPDATE sdr_reply_deadlines SET response_type = ?, tag = ? WHERE id = ? AND response_type IS NULL")
            .bind(w.type, w.tag, w.id));
    try { await env.DB.batch(stmts); } catch { /* display already correct */ }
  }

  // KPIs come from a grouped aggregate over the FULL filtered set — the page
  // is capped at 500 rows, but the tiles must describe everything. The
  // effective type falls back to the ledger verdict when unset, and the
  // non-actionable types (auto replies, marketing, negatives, counter offers,
  // bounces/OOO) are excluded from the actionable counts, like the reference.
  const kpiRows = deadlineRows.map((r) => ({
    state: r.state,
    latency_min: r.latency_min,
    eff_type: r.response_type || typeDefault({ state: r.state, skip_reason: skipReason(r.preview), response_type: r.response_type }),
  }));
  const NON_ACTIONABLE = new Set([
    "auto_reply", "marketing_email", "ooo", "automated_response", "other_non_lead",
  ]);
  const actionable = kpiRows.filter((r) => !NON_ACTIONABLE.has(r.eff_type));
  const actionableAnswered = actionable.filter((r) => r.state === "answered");
  const actionableLatencies = actionableAnswered
    .map((r) => r.latency_min)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgLatency = actionableLatencies.length
    ? Math.round((actionableLatencies.reduce((a, b) => a + b, 0) / actionableLatencies.length) * 10) / 10
    : null;
  const hotCount = kpiRows.filter((r) => r.eff_type === "demo_available" || r.eff_type === "call_requested").length;

  const states = [...new Set([...rows.map((r) => r.state), "negative", "dnc", "counter_offer"])].sort();
  const workspaces = [...new Set(rows.map((r) => r.workspace))].sort();

  await attachDrafts(env, rows, deadlineRows);

  const useAgg = agg.total > 0 || offset > 0;
  const result: LeadDashboardResult = {
    kpis: useAgg ? {
      replies: agg.total,
      actionable: agg.total,
      awaiting: agg.open_n,
      responded: agg.answered_n,
      overdue: agg.overdue_n,
      skipped: agg.skipped_n,
      completed: agg.completed_n,
      hot: agg.hot,
      avg_latency_min: agg.avg_lat,
      positive: agg.tag_pos,
      neutral: agg.tag_neu,
      negative: agg.tag_neg,
    } : {
      replies: kpiRows.length,
      actionable: actionable.length,
      awaiting: actionable.filter((r) => r.state === "open").length,
      responded: actionableAnswered.length,
      overdue: actionable.filter((r) => r.state === "overdue").length,
      skipped: kpiRows.filter((r) => r.state === "skipped").length,
      completed: kpiRows.filter((r) => r.state === "completed").length,
      hot: hotCount,
      avg_latency_min: avgLatency,
      positive: rows.filter((r) => (r.tag || "neutral") === "positive").length,
      neutral: rows.filter((r) => (r.tag || "neutral") === "neutral").length,
      negative: rows.filter((r) => (r.tag || "neutral") === "negative").length,
    },
    total: useAgg ? agg.total : kpiRows.length,
    offset,
    limit,
    rows,
    states,
    workspaces,
    types: LD_TYPES,
  };
  return json(result);
}

/** POST /api/leaddashboard/type — set one reply's Response Type.
 *  Admin-gated like the read; validates against the fixed vocabulary so a
 *  stray value can never poison the filters. */
export async function handleLeadDashboardType(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "edit"))) return forbidden();
  let body: { id?: number; response_type?: string };
  try {
    body = (await request.json()) as { id?: number; response_type?: string };
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const id = Number(body.id);
  const type = String(body.response_type || "");
  const allowed = LD_TYPES.map((t) => t[0]);
  if (!Number.isInteger(id) || id <= 0 || !allowed.includes(type)) {
    return json({ ok: false, error: "bad_input" }, 400);
  }
  try {
    const before = await env.DB.prepare("SELECT response_type FROM sdr_reply_deadlines WHERE id = ?").bind(id)
      .first<{ response_type: string | null }>();
    const res = await env.DB.prepare(
      "UPDATE sdr_reply_deadlines SET response_type = ?1 WHERE id = ?2",
    ).bind(type, id).run();
    if (!res.meta.changes) return json({ ok: false, error: "not_found" }, 404);
    await auditClass(env, id, "response_type", before?.response_type ?? null, type, user.email);
    return json({ ok: true, id, response_type: type });
  } catch (err) {
    return json({ ok: false, error: "update_failed", detail: String(err).slice(0, 200) }, 500);
  }
}

// ---------------------------------------------------------------------------
// Full conversation context (2026-11-27): the original outbound email, the
// prospect's reply and every message after it — fetched on demand from
// Instantly (GET only, read-only) and cached for 5 minutes per lead.
// ---------------------------------------------------------------------------

const threadCache = new Map<string, { at: number; data: Record<string, unknown> }>();
const rateLimitedUntil = new Map<string, number>();
/** Messages sent per thread paint. */
const THREAD_PAGE = 40;
const THREAD_TTL_MS = 5 * 60 * 1000;

/**
 * The truth pass (2026-12-11): a Resync must APPLY the thread it just read, not
 * only repaint it. Before this, "⟳ Resync" refreshed the conversation pane and
 * left the row exactly as it was, so a lead the team had already answered kept
 * reading Overdue until the background sweep happened to reach it — which is
 * exactly what "Resync does nothing" looked like from the page.
 *
 * Pure so it can be tested without Instantly: given the stored row and the
 * thread's messages, say what the row should now be, or null to leave it alone.
 * Manual states, negative tags, DNC and completed rows are never touched — a
 * human decision outranks a resync.
 */
export function deriveStateFromThread(
  row: { state: string; received_at: string; deadline_at: string | null; state_manual: number; tag: string | null; response_type: string | null },
  messages: Array<{ direction: string; ts: string }>,
  nowMs: number,
): { state: "answered" | "overdue" | null; answered_at: string | null; latency_min: number | null } {
  const noop = { state: null as null, answered_at: null, latency_min: null };
  if (Number(row.state_manual) === 1) return noop;
  if ((row.tag || "").toLowerCase() === "negative") return noop;
  if ((row.response_type || "") === "dnc") return noop;
  if (row.state === "completed" || row.state === "closed") return noop;
  const since = row.received_at;
  let lastOut: string | null = null;
  for (const m of messages) {
    if (m.direction === "in") continue;
    if (!m.ts || m.ts <= since) continue;
    if (!lastOut || m.ts > lastOut) lastOut = m.ts;
  }
  if (lastOut) {
    if (row.state === "answered") return noop;
    const mins = Math.max(0, (Date.parse(lastOut) - Date.parse(since)) / 60000);
    return { state: "answered", answered_at: lastOut, latency_min: Number.isFinite(mins) ? Math.round(mins * 100) / 100 : null };
  }
  // No team reply after this inbound. Only a still-open row can age to overdue,
  // and an answered row is never demoted by a resync.
  if (row.state === "open" && row.deadline_at && Date.parse(row.deadline_at) <= nowMs) {
    return { state: "overdue", answered_at: null, latency_min: null };
  }
  return noop;
}


function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(/<br\s*\/?>/gi, "\n")
    // paragraphs / headings / quotes keep a blank line between them
    .replace(/<\/(p|h\d|blockquote)>/gi, "\n\n")
    .replace(/<\/(div|tr|li|ul|ol|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function handleLeadThread(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const id = Number(url.searchParams.get("id") || 0);
  if (!id) return json({ ok: false, error: "missing_id" }, 400);
  const row = await env.DB.prepare(
    "SELECT id, workspace, lead_email, email_id, received_at, deadline_at, state, state_manual, tag, response_type, preview, eaccount FROM sdr_reply_deadlines WHERE id = ?",
  ).bind(id).first<{ id: number; workspace: string; lead_email: string; email_id: string | null; received_at: string; deadline_at: string | null; state: string; state_manual: number; tag: string | null; response_type: string | null; preview: string | null; eaccount: string | null }>();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  const ws = (row.workspace || "").toLowerCase();
  // Inlume is a campaign group inside the Westpeak workspace — there is no
  // separate Instantly account, so its threads read with the Westpeak key.
  const readWs = ws === "inlume" ? "westpeak" : ws;
  const key = instantlyKey(env, readWs);
  if (!key) {
    return json({ ok: false, error: "instantly_not_configured", workspace: ws, fallback: row.preview });
  }
  const ck = `${ws}:${row.lead_email.toLowerCase()}`;
  // A Resync (refresh=1) must never be served from a cache (2026-12-11). This
  // short-circuit used to run before wantFresh was read, so the SECOND Resync
  // of the same lead inside five minutes replayed the first answer and changed
  // nothing — the "Resync does nothing" report, exactly.
  const wantFresh = url.searchParams.get("refresh") === "1";
  const hit = threadCache.get(ck) as { at: number; data: Record<string, unknown> } | undefined;
  if (!wantFresh && hit && Date.now() - hit.at < THREAD_TTL_MS) return json({ ok: true, cached: true, ...hit.data });
  // D1-backed cache: the Map above is per isolate, which in practice meant no
  // cache at all. A stored copy paints the conversation immediately; when it is
  // older than THREAD_TTL_MS it is still served and refreshed in the
  // background, so the reader never waits on Instantly again.
  const stored = await env.DB.prepare(
    "SELECT payload, fetched_at FROM sdr_thread_cache WHERE workspace = ? AND lead_email = ?",
  ).bind(ws, row.lead_email.toLowerCase()).first<{ payload: string; fetched_at: string }>();
  if (stored && !wantFresh) {
    const age = Date.now() - Date.parse(stored.fetched_at);
    try {
      const data = JSON.parse(stored.payload) as Record<string, unknown>;
      if (age < THREAD_TTL_MS) return json({ ok: true, cached: true, ...data });
      // Stale copy: paint it now (stale: true) and let the client ask for the
      // refresh in the background. Waiting on Instantly here is exactly the
      // delay this page was reported for.
      if (age < 7 * 86_400_000) return json({ ok: true, cached: true, stale: true, fetched_at: stored.fetched_at, ...data });
    } catch { /* corrupt row: fall through and refetch */ }
  }
  // A recent 429 is remembered briefly: hammering Instantly again within
  // seconds is what turns one rate-limit hit into a wall of failures.
  const cooled = rateLimitedUntil.get(readWs) || 0;
  if (Date.now() < cooled) {
    return json({ ok: false, error: "instantly_429", retry_in_ms: cooled - Date.now(), fallback: row.preview });
  }

  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  let items: Array<Record<string, unknown>> = [];
  let fetchError: string | null = null;
  // One bounded retry: the shared Instantly keys rate-limit (429) under load,
  // and a 3s pause absorbs most transient rejections without hurting UX.
  const BACKOFF = [0, 2000, 5000];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, BACKOFF[attempt]));
    try {
      const res = await fetch(
        `${base}/api/v2/emails?lead=${encodeURIComponent(row.lead_email)}&limit=100`,
        { headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" } },
      );
      if (res.status === 429 && attempt < 2) { fetchError = "instantly_429"; continue; }
      if (!res.ok) {
        fetchError = `instantly_${res.status}`;
      } else {
        const d = await res.json() as { items?: Array<Record<string, unknown>> };
        items = d.items || [];
        fetchError = null;
      }
    } catch (err) {
      fetchError = `instantly_network: ${String(err).slice(0, 120)}`;
    }
    break;
  }

  // An empty lead query is NOT proof the conversation is gone. Instantly
  // answers 200 with `items: []` under soft throttling, and the campaign's
  // lead field can differ from the address that replied. 209 of 397
  // "unverifiable" overdue rows in the 2026-12-04 audit were this artefact --
  // every one of them returned a full thread moments later. So: retry the lead
  // query once after a pause, then fall back to the single message the ledger
  // row itself is built on, which always exists if the row is real.
  if (!fetchError && items.length === 0) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      const r2 = await fetch(
        `${base}/api/v2/emails?lead=${encodeURIComponent(row.lead_email)}&limit=100`,
        { headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" } },
      );
      if (r2.ok) items = ((await r2.json()) as { items?: Array<Record<string, unknown>> }).items || [];
    } catch { /* keep going to the by-id fallback */ }
    if (items.length === 0 && row.email_id) {
      try {
        const r3 = await fetch(`${base}/api/v2/emails/${row.email_id}`, {
          headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" },
        });
        if (r3.ok) {
          const one = (await r3.json()) as Record<string, unknown>;
          if (one && one.id) items = [one];
        }
      } catch { /* leave it empty */ }
    }
    if (items.length === 0) fetchError = "no_messages";
  }

  // Campaign names for the thread's campaign ids (the cold-sync cache).
  const campIds = [...new Set(items.map((x) => String(x.campaign_id || "")).filter(Boolean))];
  const names = new Map<string, string>();
  if (campIds.length) {
    const qs = campIds.map(() => "?").join(",");
    const cr = await env.DB.prepare(`SELECT campaign_id, name FROM sdr_cold_campaigns WHERE campaign_id IN (${qs})`)
      .bind(...campIds).all<{ campaign_id: string; name: string }>();
    for (const c of cr.results || []) names.set(c.campaign_id, c.name);
  }

  const messages = items
    .map((x) => {
      const b = (x.body || {}) as { text?: string; html?: string };
      const body = (b.text || stripHtml(b.html || "") || "").slice(0, 8000);
      const cid = String(x.campaign_id || "");
      return {
        id: String(x.id || ""),
        direction: x.ue_type === 2 && !isInternalSender(String(x.from_address_email || "")) ? "in" : "out",
        from: String(x.from_address_email || ""),
        from_name: (() => {
          // The prospect's own From display name as Instantly stored it. The
          // field arrives as a parsed array (sometimes a JSON string), so both
          // shapes are handled; an absent name stays absent — never derived
          // from the address.
          try {
            const raw = x.from_address_json as unknown;
            const arr = Array.isArray(raw) ? raw as Array<{ name?: string }>
              : typeof raw === "string" ? JSON.parse(raw) as Array<{ name?: string }>
              : [];
            const n = (arr[0] && arr[0].name ? String(arr[0].name) : "").trim();
            return n && !n.includes("@") ? n.slice(0, 80) : "";
          } catch { return ""; }
        })(),
        to: String(x.to_address_email || ""),
        subject: String(x.subject || ""),
        ts: String(x.timestamp_email || x.timestamp_created || ""),
        campaign_id: cid,
        campaign_name: names.get(cid) || null,
        body,
      };
    })
    .sort((a, b) => (a.ts || "").localeCompare(b.ts || ""));

  // A Resync APPLIES what it read (2026-12-11). Only on a refresh, only with a
  // real thread, and only when the row is not a human decision.
  let liveState = row.state;
  let liveAnsweredAt: string | null = null;
  if (wantFresh && !fetchError && messages.length > 0) {
    const tp = deriveStateFromThread(
      { state: row.state, received_at: row.received_at, deadline_at: row.deadline_at,
        state_manual: row.state_manual, tag: row.tag, response_type: row.response_type },
      messages,
      Date.now(),
    );
    if (tp.state && tp.state !== row.state) {
      try {
        if (tp.state === "answered") {
          await env.DB.prepare(
            "UPDATE sdr_reply_deadlines SET state='answered', answered_at = ?, latency_min = ? WHERE id = ? AND state_manual = 0 AND state IN ('open','overdue')",
          ).bind(tp.answered_at, tp.latency_min, row.id).run();
          liveAnsweredAt = tp.answered_at;
        } else {
          await env.DB.prepare(
            "UPDATE sdr_reply_deadlines SET state='overdue' WHERE id = ? AND state_manual = 0 AND state = 'open'",
          ).bind(row.id).run();
        }
        liveState = tp.state;
      } catch { /* a failed write must not break the paint */ }
    }
  }

  if (fetchError === "instantly_429") rateLimitedUntil.set(readWs, Date.now() + 20_000);
  // The ledger row may not carry the mailbox (older rows, webhook ingest).
  // The thread itself does: an inbound message's `to` is the address that
  // received it, which is the sending mailbox for our reply.
  // An inbound message's `to` is the address that received it; an outbound
  // message's `from` is the mailbox that sent it. Either identifies the
  // sending mailbox when the ledger row does not carry one.
  const fallbackMailbox = messages.find((m) => m.direction === "in" && m.to)?.to
    || messages.find((m) => m.direction === "out" && m.from)?.from
    || "";
  const mailbox = await mailboxDisplayName(env, readWs, (row.eaccount || fallbackMailbox).trim());
  // Progressive: the reader sees the newest messages at once; older ones are
  // one click away. The full history still exists (and is what the cache
  // stores) — this only trims what crosses the wire per paint.
  const msgLimit = (() => {
    const raw = Number(url.searchParams.get("limit") || THREAD_PAGE);
    return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 500) : THREAD_PAGE;
  })();
  const totalMessages = messages.length;
  const shown = messages.slice(0, msgLimit);   // messages arrive newest-first
  const data = {
    row_id: row.id,
    lead: row.lead_email,
    workspace: ws,
    trigger_email_id: row.email_id,
    campaign_id: (() => {
      // Outbound messages carry the campaign most reliably; fall back to any.
      const withCamp = messages.find((m) => m.campaign_id);
      return (withCamp && withCamp.campaign_id) || null;
    })(),
    meeting_confirmed: meetingConfirmedInThread(messages),
    meeting_rescheduled: (() => {
      const asc = [...messages].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      const ins = asc.filter((m) => m.direction === "in");
      const lastIn = ins[ins.length - 1];
      if (!lastIn) return false;
      if (meetingConfirmedInThread(messages)) return false;   // confirmed wins
      const proposal = asc.some(
        (m) => m.direction !== "in" && String(m.ts) < String(lastIn.ts) &&
          /\b(monday|tuesday|wednesday|thursday|friday|tomorrow|today|\d{1,2}\s?(am|pm)|calendly|zoom|meet\.google|invite|schedule|call|demo)\b/i.test(String(m.body || "")),
      );
      return proposal && RESCHEDULE_TEST(String(lastIn.body || ""));
    })(),
    prospect_name: (() => {
      const inbound = [...messages].filter((m) => m.direction === "in").sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      const last = inbound[inbound.length - 1];
      return last && last.from_name ? last.from_name : "";
    })(),
    mailbox_email: mailbox.email,
    mailbox_name: mailbox.name,
    state: liveState,
    answered_at: liveAnsweredAt,
    response_type: row.response_type,
    messages: shown,
    total_messages: totalMessages,
    has_more: totalMessages > shown.length,
  };
  // Only a real conversation is worth remembering. Caching an empty or
  // throttled read for five minutes is how a transient 429 became a "this
  // thread has no messages" verdict in the 2026-12-04 audit.
  if (!fetchError && messages.length > 0) {
    threadCache.set(ck, { at: Date.now(), data });
    try {
      await env.DB.prepare(
        "INSERT INTO sdr_thread_cache (workspace, lead_email, payload, fetched_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(workspace, lead_email) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at",
      ).bind(ws, row.lead_email.toLowerCase(), JSON.stringify(data), new Date().toISOString()).run();
    } catch { /* cache is an optimisation, never a failure */ }
  }
  return json({ ok: true, cached: Boolean(hit), fetch_error: fetchError, fallback: fetchError ? row.preview : undefined, ...data });
}

// ---------------------------------------------------------------------------
// Reply (2026-11-28): send a reply to the lead's email from the Lead
// Responses page. Delegates to the SAME send pipeline the ingest route uses
// (sendreply.processSendReply) — recipient guards, duplicate dedupe, send
// pause, Instantly send, sdr_sent_replies record, markAnswered. Nothing is
// written to the conversation unless Instantly accepts the send.
// ---------------------------------------------------------------------------

/** The From list for a reply. Strictly the sending accounts assigned to the
 *  lead's own campaign (`email_list` on the campaign), never the workspace's
 *  wider pool, and never another campaign's. Read-only against Instantly. */
/** The campaign a lead actually belongs to, resolved from Instantly itself so
 *  the From list can never be widened by a caller-supplied id. */
async function leadCampaignId(env: Env, ws: string, lead: string, emailId: string | null): Promise<string | null> {
  const key = instantlyKey(env, ws === "inlume" ? "westpeak" : ws);
  if (!key) return null;
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  const hdr = { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" };
  try {
    const r = await fetch(`${base}/api/v2/emails?lead=${encodeURIComponent(lead)}&limit=20`, { headers: hdr });
    if (r.ok) {
      const d = await r.json() as { items?: Array<{ campaign_id?: string }> };
      const withCamp = (d.items || []).find((x) => x.campaign_id);
      if (withCamp && withCamp.campaign_id) return withCamp.campaign_id;
    }
  } catch { /* fall through to the id lookup */ }
  if (emailId) {
    try {
      const r2 = await fetch(`${base}/api/v2/emails/${encodeURIComponent(emailId)}`, { headers: hdr });
      if (r2.ok) {
        const m = await r2.json() as { campaign_id?: string };
        if (m.campaign_id) return m.campaign_id;
      }
    } catch { /* no campaign */ }
  }
  return null;
}

/** Every sending account in one workspace (Westpeak or PelicanIQ only — never
 *  SalesCanyon, never mixed). Paged by the API's own cursor. */
async function workspaceAccounts(env: Env, ws: string): Promise<Array<{ email: string; name: string | null; active: boolean }>> {
  const readWs = ws === "inlume" ? "westpeak" : ws;
  if (readWs !== "westpeak" && readWs !== "pelicaniq") return [];
  const key = instantlyKey(env, readWs);
  if (!key) return [];
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  const hdr = { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" };
  const out: Array<{ email: string; name: string | null; active: boolean }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const qs = new URLSearchParams({ limit: "100" });
    if (cursor) qs.set("starting_after", cursor);
    let d: { items?: Array<Record<string, unknown>>; next_starting_after?: string } | null = null;
    try {
      const r = await fetch(`${base}/api/v2/accounts?${qs}`, { headers: hdr });
      if (!r.ok) break;
      d = await r.json() as { items?: Array<Record<string, unknown>>; next_starting_after?: string };
    } catch { break; }
    const items = d.items || [];
    for (const a of items) {
      const email = String(a.email || "").toLowerCase();
      if (!email) continue;
      const name = [a.first_name, a.last_name].filter(Boolean).join(" ") || null;
      const active = Number(a.status) === 1 && !a.setup_pending;
      out.push({ email, name, active });
    }
    cursor = d.next_starting_after || undefined;
    if (!cursor || items.length === 0) break;
  }
  return out;
}

export async function handleLeadSenders(env: Env, user: SdrUser, url: URL): Promise<Response> {
  // Same level as sending: whoever may reply from the page may pick the sender.
  if (!(await can(env, user, "leaddashboard", "edit"))) return forbidden();
  const rowId = Number(url.searchParams.get("row_id") || 0);
  if (!rowId) return json({ ok: false, error: "bad_input" }, 400);
  let row: { workspace: string | null; lead_email: string; email_id: string | null; eaccount: string | null } | null = null;
  try {
    row = await env.DB.prepare("SELECT workspace, lead_email, email_id, eaccount FROM sdr_reply_deadlines WHERE id = ?")
      .bind(rowId).first<{ workspace: string | null; lead_email: string; email_id: string | null; eaccount: string | null }>();
  } catch { row = null; }
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  const ws = String(row.workspace || "").toLowerCase();
  // Never trust a caller-supplied campaign: resolve the lead's own.
  const campaignId = await leadCampaignId(env, ws, row.lead_email, row.email_id);
  const readWs = ws === "inlume" ? "westpeak" : ws;
  const key = instantlyKey(env, readWs);
  if (!key) return json({ ok: false, error: "instantly_not_configured", senders: [] }, 200);
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  const getJson = async (p: string) => {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" } });
        if (r.status === 429) { await new Promise((res) => setTimeout(res, 800)); continue; }
        if (!r.ok) return null;
        return await r.json() as Record<string, unknown>;
      } catch { /* retry once */ }
    }
    return null;
  };
  // A deleted or unreadable campaign must not block the reply: the workspace
  // fallback below still offers the mailbox the lead wrote to.
  const camp = campaignId ? await getJson(`/api/v2/campaigns/${encodeURIComponent(campaignId)}`) : null;
  const list = Array.isArray(camp?.email_list) ? (camp.email_list as string[]).filter(Boolean) : [];
  const campaign = campaignId ? { id: campaignId, name: camp?.name || null } : null;
  if (list.length) {
    const out: Array<{ email: string; name: string | null; active: boolean }> = [];
    for (const email of list.slice(0, 30)) {
      let name: string | null = null;
      let active = true;
      const acc = await getJson(`/api/v2/accounts/${encodeURIComponent(email)}`);
      if (acc) {
        name = [acc.first_name, acc.last_name].filter(Boolean).join(" ") || null;
        active = Number(acc.status) === 1 && !acc.setup_pending;
      }
      out.push({ email: String(email).toLowerCase(), name, active });
    }
    const originalEmail = String(row.eaccount || "").toLowerCase();
    const original = originalEmail
      ? (out.find((a) => a.email === originalEmail) ||
         { email: originalEmail, name: null, active: false })
      : null;
    return json({ ok: true, campaign, senders: out, original, source: "campaign" });
  }
  // No campaign, or no mailboxes assigned to it: fall back to the lead's own
  // workspace (Westpeak or PelicanIQ), never SalesCanyon and never a mix.
  const wsSenders = await workspaceAccounts(env, ws);
  if (!wsSenders.length) {
    return json({ ok: true, campaign, senders: [], reason: ws === "salescanyon" ? "workspace_not_supported" : "no_workspace_mailboxes", source: "workspace" });
  }
  const originalEmail = String(row.eaccount || "").toLowerCase();
  let original: { email: string; name: string | null; active: boolean } | null = null;
  if (originalEmail) {
    const inList = wsSenders.find((a) => a.email === originalEmail);
    if (inList) original = inList;
    else {
      const acc = await getJson(`/api/v2/accounts/${encodeURIComponent(originalEmail)}`);
      original = acc
        ? { email: originalEmail, name: [acc.first_name, acc.last_name].filter(Boolean).join(" ") || null, active: Number(acc.status) === 1 && !acc.setup_pending }
        : { email: originalEmail, name: null, active: false };
    }
  }
  return json({ ok: true, campaign, senders: wsSenders, original, source: "workspace" });
}

export async function handleLeadDashboardReply(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const id = Number(b.id || 0);
  const text = typeof b.body_text === "string" ? b.body_text.trim() : "";
  const subjectIn = typeof b.subject === "string" ? b.subject.trim() : "";
  if (!id || !text) return json({ ok: false, error: "required: id, body_text" }, 400);
  if (text.length > 20000) return json({ ok: false, error: "body_too_long" }, 400);
  const row = await env.DB.prepare(
    "SELECT workspace, lead_email, email_id, eaccount, preview, received_at FROM sdr_reply_deadlines WHERE id = ?",
  ).bind(id).first<{ workspace: string; lead_email: string; email_id: string | null; eaccount: string | null; preview: string | null; received_at: string }>();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  if (!row.email_id) return json({ ok: false, error: "no_inbound_email_id" }, 422);
  const ws = (row.workspace || "").toLowerCase();
  // Inlume rides the Westpeak workspace (no separate Instantly account).
  const sendWs = ws === "inlume" ? "westpeak" : ws;
  // The sending mailbox: the ledger row's eaccount; when the row has none
  // (some webhook-ingested rows), resolve it read-only from Instantly — the
  // inbound email's own eaccount is the mailbox that received it — then from
  // the lead's other recorded rows. Never guess a mailbox that isn't real.
  let eaccount = (row.eaccount || "").trim();
  // An explicit From chosen in the composer wins — but only if it is one of the
  // mailboxes assigned to this lead's campaign. Anything else is refused rather
  // than silently swapped back to the default.
  const chosenFrom = String(b.from || "").trim().toLowerCase();
  if (chosenFrom) {
    const campId = await leadCampaignId(env, sendWs, row.lead_email, row.email_id);
    if (!campId) return json({ ok: false, error: "from_needs_campaign", detail: "Pick a sender again — the campaign for this lead is unknown." }, 400);
    const key0 = instantlyKey(env, sendWs);
    if (!key0) return json({ ok: false, error: "instantly_not_configured" }, 503);
    const base0 = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
    let allowed: string[] = [];
    try {
      const cr = await fetch(`${base0}/api/v2/campaigns/${encodeURIComponent(campId)}`,
        { headers: { Authorization: `Bearer ${key0}`, "User-Agent": "OutboundDeck/1.0" } });
      if (cr.ok) {
        const cd = await cr.json() as { email_list?: string[] };
        allowed = (cd.email_list || []).map((x) => String(x).toLowerCase());
      }
    } catch { /* fall through to the refusal below */ }
    if (!allowed.includes(chosenFrom)) {
      // No campaign mailboxes: the sender may come from the lead's own workspace,
      // but the connection status is re-checked here, not trusted from the UI.
      const wsOk = allowed.length === 0 ? (await workspaceAccounts(env, sendWs)).find((a) => a.email === chosenFrom) : undefined;
      if (!wsOk) {
        return json({
          ok: false,
          error: "from_not_in_campaign",
          detail: "That sender is not eligible for this lead. Choose another mailbox.",
        }, 400);
      }
      if (!wsOk.active) {
        return json({
          ok: false, sent: false,
          error: "mailbox_auth_failed",
          mailbox: chosenFrom, selected: chosenFrom,
          detail: `Mailbox authentication failed for ${chosenFrom}. Please reconnect this account before sending.`,
        }, 422);
      }
    }
    eaccount = chosenFrom;
  }
  if (!eaccount && row.email_id) {
    const key = instantlyKey(env, sendWs);
    const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
    if (key) {
      try {
        const res = await fetch(`${base}/api/v2/emails/${encodeURIComponent(row.email_id)}`,
          { headers: { Authorization: `Bearer ${key}`, "User-Agent": "OutboundDeck/1.0" } });
        if (res.ok) {
          const d = await res.json() as { eaccount?: string; to_address_email?: string };
          eaccount = (d.eaccount || String(d.to_address_email || "").split(",")[0].trim() || "").toLowerCase();
        }
      } catch { /* fall through to the ledger fallback */ }
    }
    if (!eaccount) {
      const alt = await env.DB.prepare(
        "SELECT eaccount FROM sdr_reply_deadlines WHERE lead_email = ? AND eaccount IS NOT NULL AND eaccount <> '' ORDER BY received_at DESC LIMIT 1",
      ).bind(row.lead_email).first<{ eaccount: string }>();
      eaccount = (alt && alt.eaccount) || "";
    }
    if (!eaccount) {
      return json({ ok: false, error: "no_mailbox", detail: "Could not determine which mailbox received this email — no reply sent." }, 422);
    }
  }
  // Whatever mailbox we ended up with — the row's own or the one the user
  // picked — its live connection status decides whether Instantly may be asked
  // to send. This runs for every path (2026-12-09: it was nested inside the
  // ledger-fallback branch, so a *chosen* mailbox was never checked and
  // Instantly answered ACC_AUTH_ERROR).
  if (!eaccount) {
    return json({ ok: false, error: "no_mailbox", detail: "Could not determine which mailbox received this email — no reply sent." }, 422);
  }
  {
    const keyS = instantlyKey(env, sendWs);
    const baseS = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
    if (keyS) {
      try {
        const ar = await fetch(`${baseS}/api/v2/accounts/${encodeURIComponent(eaccount)}`,
          { headers: { Authorization: `Bearer ${keyS}`, "User-Agent": "OutboundDeck/1.0" } });
        if (ar.ok) {
          const acc = await ar.json() as { status?: number; setup_pending?: boolean };
          if (Number(acc.status) !== 1 || acc.setup_pending) {
            return json({ ok: false, sent: false, error: "mailbox_auth_failed", mailbox: eaccount,
              selected: chosenFrom || null,
              detail: `Mailbox authentication failed for ${eaccount}. Please reconnect this account before sending.` }, 422);
          }
        }
      } catch { /* if the check itself fails, let the send report the real error */ }
    }
  }
  // Subject: the client sends the thread subject it is replying to; fall back
  // to the stored preview's first line. Always a Re: of something.
  const previewFirst = (row.preview || "").split("\n")[0].replace(/^skipped:[a-z_]+\s*/, "").trim();
  const base = subjectIn || previewFirst || row.lead_email;
  const subject = /^re:/i.test(base) ? base.slice(0, 500) : ("Re: " + base).slice(0, 500);
  // CC/BCC: comma-separated, each address validated before anything is sent.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const addrList = (v: unknown): string | undefined => {
    if (typeof v !== "string" || !v.trim()) return undefined;
    const addrs = v.split(/[,;\s]+/).map((a) => a.trim()).filter(Boolean);
    if (!addrs.length) return undefined;
    const bad = addrs.filter((a) => !EMAIL_RE.test(a));
    if (bad.length) throw new Error(`invalid_email:${bad.join(",")}`);
    return addrs.join(",");
  };
  let cc: string | undefined;
  let bcc: string | undefined;
  try {
    cc = addrList(b.cc);
    bcc = addrList(b.bcc);
  } catch (err) {
    return json({ ok: false, error: String((err as Error).message) }, 400);
  }
  const html = plainToHtml(text);
  const payload: Record<string, unknown> = {
    agent: user.email,
    // Session-authenticated admin composing manually: the AI send pause does
    // not apply (it stops automated lanes, not humans).
    human_send: true,
    workspace: sendWs,
    reply_to_uuid: row.email_id,
    eaccount: eaccount || undefined,
    subject,
    ...(cc ? { cc } : {}),
    ...(bcc ? { bcc } : {}),
    body_text: text,
    // echoed back to the composer so the UI can state the real sender
    // Forward the probe flag: the pipeline returns right before the Instantly
    // call, so a timing run can never send mail.
    ...(b.validate_only === true ? { validate_only: true } : {}),
    // Set only after the person has seen the draft-guard warning and chosen to
    // send anyway: turns a guard refusal into an explicit confirmation step.
    ...(b.ack_warning === true ? { ack_warning: true } : {}),
    body_html: html,
    inbound: (row.preview || "").slice(0, 20000),
    lead_email: row.lead_email,
  };
  const res = await processSendReply(env, payload);
  const body = await res.json() as Record<string, unknown>;
  // Always tell the composer which mailbox Instantly was asked to send from,
  // and which one the user had selected (they can differ only on error).
  body.mailbox_used = eaccount;
  body.selected_sender = chosenFrom || eaccount;
  // Surface who sent it and when so the client can update the row in place.
  if (body.sent === true) {
    body.agent = user.email;
    body.sent_at = new Date().toISOString();
    // The composer held an AI draft: record that it was used. Never throws,
    // and the answer below is already decided.
    const draftId = Number(b.draft_id || 0);
    if (Number.isInteger(draftId) && draftId > 0) {
      try { await markDraftUsed(env, draftId, id, text, new Date()); } catch { /* the send stands */ }
    }
  }
  return json(body, res.status);
}

// ---------------------------------------------------------------------------
// AI reply drafts (2026-12-01): what the Lead Dashboard reads and asks for.
// D1 ONLY: no handler here calls JetHatch or Instantly. Redraft writes one
// queued row and the minute cron makes the card. Every handler opens with the
// SAME legacy check the reply route uses, so "can send" and "can redraft"
// never differ. The SQL and the rules live in aidraft.ts / aidraftcore.ts.
// ---------------------------------------------------------------------------

// The row's NEWEST attempt decides. Fixed fragments, no bound value: they join
// the whitelisted where[] of handleLeadDashboard, so the page, the total and
// the KPI aggregate all follow the filter.
const DRAFT_NEWEST = "d.id = (SELECT MAX(id) FROM sdr_ai_drafts WHERE deadline_id = sdr_reply_deadlines.id)";
/** `awaitingReply()` in SQL: the row is still waiting for an answer, is not
 *  negative, and is not in an excluded workspace. A draft on a row that fails
 *  this is stale — it has no reader left — so it must not appear under ready,
 *  working or problem. Change together with awaitingReply() in aidraftcore.ts. */
const DRAFT_AWAITING = `(sdr_reply_deadlines.state = 'open' AND sdr_reply_deadlines.answered_at IS NULL
  AND COALESCE(sdr_reply_deadlines.tag, '') <> 'negative'
  AND COALESCE(sdr_reply_deadlines.response_type, '') NOT IN
    ('not_interested','dnc','ooo','auto_reply','automated_response','marketing_email','other_non_lead')
  AND COALESCE(sdr_reply_deadlines.workspace, '') NOT IN ('','salescanyon','salescanyon_ws2','bryt'))`;

const DRAFT_FILTERS: Record<string, string> = {
  ready: `(${DRAFT_AWAITING} AND EXISTS (SELECT 1 FROM sdr_ai_drafts d WHERE ${DRAFT_NEWEST} AND d.status = 'ready' AND d.used_at IS NULL))`,
  working: `(${DRAFT_AWAITING} AND EXISTS (SELECT 1 FROM sdr_ai_drafts d WHERE ${DRAFT_NEWEST} AND d.status IN ('queued','drafting')))`,
  problem: `(${DRAFT_AWAITING} AND EXISTS (SELECT 1 FROM sdr_ai_drafts d WHERE ${DRAFT_NEWEST} AND d.status IN ('failed','refused')))`,
  none: `NOT EXISTS (SELECT 1 FROM sdr_ai_drafts d WHERE ${DRAFT_NEWEST} AND d.status <> 'cancelled')`,
};

type DraftSkip = "negative" | "type_not_enabled" | "workspace_not_enabled" | "off";
const DRAFT_SKIP: Record<string, DraftSkip> = {
  off: "off",
  negative_or_non_human: "negative",
  workspace_excluded: "negative",
  type_not_enabled: "type_not_enabled",
  workspace_not_enabled: "workspace_not_enabled",
};

/** `ai_draft` on every row, and for a row without one the reason there is no
 *  automatic draft (for the tooltip). One statement for the whole page. A
 *  failed lookup (migration 0061 not applied, D1 error) leaves every row with
 *  `ai_draft: null`: the list must still load. */
async function attachDrafts(env: Env, rows: LeadDashboardRow[], raw: DeadlineRow[]): Promise<void> {
  let drafts = new Map<number, DraftView | null>();
  try {
    drafts = await readDraftSummaries(env, rows.map((r) => r.id));
  } catch {
    // every row falls through to ai_draft: null
  }
  const settings = await readAiSettings(env);
  const rawById = new Map(raw.map((r) => [r.id, r]));
  for (const r of rows) {
    r.ai_draft = drafts.get(r.id) ?? null;
    if (r.ai_draft) continue;
    const q = qualifiesForDraft(rawById.get(r.id), settings, "auto");
    r.ai_draft_skip = q.ok ? null : DRAFT_SKIP[q.reason] ?? null;
  }
}

function draftsUnavailable(): Response { return json({ ok: false, error: "aidraft_unavailable" }, 503); }

function draftRowFor(env: Env, id: number): Promise<AiDraftSource | null> {
  return env.DB.prepare(
    "SELECT id, workspace, lead_email, state, response_type, tag, preview, answered_at FROM sdr_reply_deadlines WHERE id = ?",
  ).bind(id).first<AiDraftSource>();
}

/** GET /api/leaddashboard/draft?id= — the full newest draft for one row. */
export async function handleLeadDraftGet(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const id = Number(url.searchParams.get("id") || 0);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "missing_id" }, 400);
  try {
    const row = await draftRowFor(env, id);
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    const block = await redraftBlock(env, row, new Date());
    const d = isDraftable(row) ? await readNewestDraft(env, id) : null;
    const view = draftView(d, awaitingReply(row));
    if (!d || !view) {
      return json({ ok: true, row_id: id, draft: null, can_draft: !block, draft_blocked: block ? block.code : null });
    }
    // A failed attempt has no usable text; a queued one can carry the drain's
    // own retry mark in `error`, which is not a failure to show.
    const failed = d.status === "failed";
    return json({
      ok: true,
      row_id: id,
      draft: {
        id: d.id, status: d.status, attempt: d.attempt, max_attempts: AIDRAFT_MAX_ATTEMPTS, trigger: d.trigger,
        subject: d.draft_subject,
        text: failed ? null : d.draft_text,
        kb_used: await resolveKbUsed(env, d),
        guard_state: d.guard_state, guard_action: d.guard_action, guard_instruction: d.guard_instruction,
        error: failed ? d.error ?? null : null,
        error_text: failed ? errorText(d.error, d.agent_notes) : null,
        created_at: d.created_at, updated_at: d.updated_at,
        used_at: view.used_at, used_edited: view.used_edited, stale: view.stale === true,
        can_redraft: !block, redraft_blocked: block ? block.code : null, redraft_retry_in_s: block ? block.retry_in_s : 0,
      },
    });
  } catch {
    return draftsUnavailable();
  }
}

/** GET /api/leaddashboard/drafts?ids= — light status poll for the visible
 *  rows. A row with no attempt (or an unknown id) is omitted; a row whose
 *  newest attempt was cancelled or is hidden answers null, so the page can
 *  clear a badge it was showing. */
export async function handleLeadDraftsPoll(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const ids = [...new Set((url.searchParams.get("ids") || "").split(",")
    .map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_LIMIT);
  try {
    const drafts: Record<string, DraftView | null> = {};
    for (const [rowId, view] of await readDraftSummaries(env, ids)) drafts[String(rowId)] = view;
    return json({ ok: true, drafts });
  } catch {
    return draftsUnavailable();
  }
}

/** POST /api/leaddashboard/draft/redraft { id } — queue the next attempt.
 *  The checks answer in the order of spec 4.5; the INSERT then carries its
 *  own guards, so a click that lost a race is refused by the statement and
 *  re-read for its code. */
export async function handleLeadDraftRedraft(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const id = Number(b.id || 0);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "missing_id" }, 400);
  const refuse = (r: RedraftBlock): Response =>
    json({ ok: false, error: r.code, ...(r.code === "redraft_cooldown" ? { retry_in_s: r.retry_in_s } : {}) }, r.status);
  try {
    const row = await draftRowFor(env, id);
    if (!row) return json({ ok: false, error: "not_found" }, 404);
    const now = new Date();
    const before = await redraftBlock(env, row, now);
    if (before) return refuse(before);
    const made = await insertRedraft(env, row, user.email, now);
    if (made) return json({ ok: true, draft: made }, 202);
    return refuse((await redraftBlock(env, row, now)) ?? { code: "draft_in_progress", status: 409, retry_in_s: 0 });
  } catch {
    return draftsUnavailable();
  }
}

/** POST /api/leaddashboard/tag — the team's TAG for one reply. */

export async function handleLeadDashboardTag(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "edit"))) return forbidden();
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const id = Number(b.id || 0);
  const tag = typeof b.tag === "string" ? b.tag.trim().toLowerCase() : "";
  if (!id) return json({ ok: false, error: "missing_id" }, 400);
  if (!["positive", "neutral", "negative"].includes(tag)) {
    return json({ ok: false, error: "invalid_tag", allowed: ["positive", "neutral", "negative"] }, 400);
  }
  const before = await env.DB.prepare(
    "SELECT tag, state, response_type FROM sdr_reply_deadlines WHERE id = ?",
  ).bind(id).first<{ tag: string | null; state: string; response_type: string | null }>();
  const res = await env.DB.prepare("UPDATE sdr_reply_deadlines SET tag = ? WHERE id = ?").bind(tag, id).run();
  if (!res.meta?.changes) return json({ ok: false, error: "not_found" }, 404);
  await auditClass(env, id, "tag", before?.tag ?? null, tag, user.email);

  // A manual Negative TAG closes the reply queue: nobody owes an answer to a
  // rejection, so the row must stop reading Overdue / Replied-Waiting. The
  // state becomes the terminal 'closed' (the page labels it from the tag).
  // Specific outcomes are preserved: Do Not Contact and Counter Offer keep
  // their own derived labels, and a Completed conversation is never reopened.
  let state = before?.state ?? null;
  const specific = before?.response_type === "dnc" || before?.response_type === "counter_offer";
  if (tag === "negative" && !specific && state && ["open", "overdue", "answered", "stale"].includes(state)) {
    const upd = await env.DB.prepare(
      "UPDATE sdr_reply_deadlines SET state = 'closed', answered_at = NULL, latency_min = NULL WHERE id = ?",
    ).bind(id).run();
    if (upd.meta?.changes) {
      await auditClass(env, id, "state", state, "closed", user.email);
      state = "closed";
    }
  }
  return json({ ok: true, id, tag, state });
}

// ---------------------------------------------------------------------------
// Pipedrive status (2026-11-28) — READ-ONLY. One cached status per lead
// email: the exact-email person(s), their latest deal, and the Pipedrive lead
// status. Nothing is ever created, edited or deleted upstream.
// ---------------------------------------------------------------------------

export interface PdStatus {
  lead_email: string;
  state: "synced" | "not_found" | "no_deal" | "error" | "pending";
  person_ids: number[];
  person_id: number | null;
  person_name: string | null;
  lead_status: string | null;
  deal_id: number | null;
  deal_title: string | null;
  deal_status: string | null;
  deal_value: number | null;
  deal_count: number;
  synced_at: string | null;
  error: string | null;
}

const PD_TTL_MS = 24 * 60 * 60 * 1000;
const PD_SYNC_MAX_PER_CALL = 25;
const PD_ERROR_RETRY_MS = 5 * 60 * 1000;

function pdRowToStatus(r: Record<string, unknown>): PdStatus {
  let ids: number[] = [];
  try { ids = JSON.parse(String(r.person_ids || "[]")) as number[]; } catch { ids = []; }
  return {
    lead_email: String(r.lead_email),
    state: (String(r.state) as PdStatus["state"]) || "error",
    person_ids: Array.isArray(ids) ? ids : [],
    person_id: typeof r.person_id === "number" ? r.person_id : null,
    person_name: r.person_name ? String(r.person_name) : null,
    lead_status: r.lead_status ? String(r.lead_status) : null,
    deal_id: typeof r.deal_id === "number" ? r.deal_id : null,
    deal_title: r.deal_title ? String(r.deal_title) : null,
    deal_status: r.deal_status ? String(r.deal_status) : null,
    deal_value: typeof r.deal_value === "number" ? r.deal_value : null,
    deal_count: typeof r.deal_count === "number" ? r.deal_count : 0,
    synced_at: r.synced_at ? String(r.synced_at) : null,
    error: r.error ? String(r.error) : null,
  };
}

/** Resolve the lead's Pipedrive status from the (read-only) API and cache it. */
async function pdLookup(env: Env, email: string): Promise<PdStatus> {
  const nowIso = new Date().toISOString();
  const base: PdStatus = {
    lead_email: email, state: "error", person_ids: [], person_id: null, person_name: null,
    lead_status: null, deal_id: null, deal_title: null, deal_status: null, deal_value: null,
    deal_count: 0, synced_at: null, error: null,
  };
  if (!env.PIPEDRIVE_API_TOKEN) return { ...base, error: "pipedrive_unconfigured" };
  const persons = await findPersonsByEmailDetailed(env, email);
  if (!persons.ok) {
    const detail = scrub(persons.detail).slice(0, 200);
    // A rate limit is not a data problem — name it so the UI can say so.
    const error = /429|over limit|rate/i.test(detail) ? "rate_limited" : detail;
    return { ...base, error };
  }
  if (!persons.data.length) {
    return { ...base, state: "not_found", synced_at: nowIso };
  }
  const ids = persons.data.map((p) => p.id);
  const primary = persons.data[0];
  // Deals across EVERY exact-email person (Pipedrive holds duplicates), then
  // the latest-updated one — an OPEN deal wins ties so a live opportunity
  // never hides behind a closed one.
  const all: Array<{ deal: import("./pipedrive").PdDealBrief }> = [];
  for (const pid of ids) {
    const d = await findDealsForPersonDetailed(env, pid);
    if (!d.ok) {
      const detail = scrub(d.detail).slice(0, 200);
      const error = /429|over limit|rate/i.test(detail) ? "rate_limited" : detail;
      return { ...base, person_ids: ids, person_id: primary.id, person_name: primary.name, error };
    }
    for (const deal of d.data) all.push({ deal });
  }
  const oneTime = (v: string | null): number => (v ? new Date(v).getTime() || 0 : 0);
  all.sort((a, b) => {
    const openA = a.deal.status === "open" ? 1 : 0;
    const openB = b.deal.status === "open" ? 1 : 0;
    if (openA !== openB) return openB - openA;
    return oneTime(b.deal.update_time) - oneTime(a.deal.update_time);
  });
  const chosen = all[0]?.deal ?? null;
  // Pipedrive lead status (v1 /leads) — best effort, never fatal.
  let leadStatus: string | null = null;
  const leads = await findLeadsForPerson(env, primary.id);
  if (leads.ok && leads.data.length) leadStatus = leads.data[0].status;
  const state: PdStatus["state"] = chosen ? "synced" : (leadStatus ? "synced" : "no_deal");
  return {
    ...base,
    state,
    person_ids: ids,
    person_id: primary.id,
    person_name: primary.name,
    lead_status: leadStatus,
    deal_id: chosen?.id ?? null,
    deal_title: chosen?.title ?? null,
    deal_status: chosen?.status ?? null,
    deal_value: chosen?.value ?? null,
    deal_count: all.length,
    synced_at: nowIso,
  };
}

async function pdStore(env: Env, st: PdStatus): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sdr_pd_lead_status (lead_email, person_ids, person_id, person_name, lead_status,
       deal_id, deal_title, deal_status, deal_value, deal_count, state, error, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(lead_email) DO UPDATE SET
       person_ids = excluded.person_ids, person_id = excluded.person_id, person_name = excluded.person_name,
       lead_status = excluded.lead_status, deal_id = excluded.deal_id, deal_title = excluded.deal_title,
       deal_status = excluded.deal_status, deal_value = excluded.deal_value, deal_count = excluded.deal_count,
       state = excluded.state, error = excluded.error, synced_at = excluded.synced_at`,
  ).bind(
    st.lead_email, JSON.stringify(st.person_ids), st.person_id, st.person_name, st.lead_status,
    st.deal_id, st.deal_title, st.deal_status, st.deal_value, st.deal_count, st.state, st.error,
    st.synced_at ?? new Date().toISOString(),
  ).run().catch(() => {});
}

// D1 rejects very large bound-parameter lists — chunk every IN query.
const PD_CHUNK = 50;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Emails for the requested ledger ids (page-bounded). */
async function pdEmailsForIds(env: Env, ids: number[]): Promise<string[]> {
  if (!ids.length) return [];
  const emails = new Set<string>();
  for (const part of chunk(ids, PD_CHUNK)) {
    const marks = part.map(() => "?").join(",");
    try {
      const res = await env.DB.prepare(
        `SELECT DISTINCT LOWER(lead_email) AS e FROM sdr_reply_deadlines WHERE id IN (${marks}) AND lead_email IS NOT NULL AND lead_email <> ''`,
      ).bind(...part).all<{ e: string }>();
      for (const r of res.results ?? []) emails.add(r.e);
    } catch { /* a bad chunk must not fail the page */ }
  }
  return [...emails];
}

/** Cached status rows for a set of emails (chunked). */
async function pdCachedForEmails(env: Env, emails: string[]): Promise<Map<string, PdStatus>> {
  const out = new Map<string, PdStatus>();
  for (const part of chunk(emails, PD_CHUNK)) {
    const marks = part.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT * FROM sdr_pd_lead_status WHERE LOWER(lead_email) IN (${marks})`,
    ).bind(...part).all<Record<string, unknown>>();
    for (const r of res.results ?? []) out.set(String(r.lead_email).toLowerCase(), pdRowToStatus(r));
  }
  return out;
}

/** GET /api/leaddashboard/pd?ids=1,2,3 — cached statuses only (fast path). */
export async function handleLeadDashboardPd(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const ids = (url.searchParams.get("ids") || "").split(",").map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0).slice(0, 500);
  const emails = await pdEmailsForIds(env, ids);
  const statuses: Record<string, PdStatus> = {};
  if (emails.length) {
    const have = await pdCachedForEmails(env, emails);
    for (const [e, st] of have) statuses[e] = st;
  }
  return json({ ok: true, statuses });
}

/** POST /api/leaddashboard/pd/sync {ids} — refresh up to PD_SYNC_MAX_PER_CALL
 *  leads that are missing or older than the TTL; returns the fresh map. */
export async function handleLeadDashboardPdSync(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try {
    const raw: unknown = await request.json();
    b = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const ids = Array.isArray(b.ids) ? b.ids.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0).slice(0, 500) : [];
  const emails = await pdEmailsForIds(env, ids);
  if (!emails.length) return json({ ok: true, statuses: {}, refreshed: 0 });
  const have = await pdCachedForEmails(env, emails);
  const cutoff = Date.now() - PD_TTL_MS;
  // Errors (rate limits, transient API failures) are retried after 5 minutes,
  // not after the 24-hour success TTL — a blip must not stick for a day.
  const errorCutoff = Date.now() - PD_ERROR_RETRY_MS;
  const force = b.force === true;
  const stale = emails.filter((e) => {
    if (force) return true;
    const st = have.get(e);
    if (!st || !st.synced_at) return true;
    if (st.state === "error") return new Date(st.synced_at).getTime() < errorCutoff;
    return new Date(st.synced_at).getTime() < cutoff;
  }).slice(0, PD_SYNC_MAX_PER_CALL);
  let refreshed = 0;
  let rateLimited = false;
  // Two at a time with a pause between leads: Pipedrive's window limit is
  // per-2-seconds, and a burst of lookups is what produced the 429s.
  for (const e of stale) {
    if (rateLimited) break;
    const st = await pdLookup(env, e).catch((err) => ({
      lead_email: e, state: "error" as const, person_ids: [], person_id: null, person_name: null,
      lead_status: null, deal_id: null, deal_title: null, deal_status: null, deal_value: null,
      deal_count: 0, synced_at: null, error: String(err).slice(0, 160),
    }));
    await pdStore(env, st);
    have.set(st.lead_email, st);
    refreshed++;
    if (st.error === "rate_limited") rateLimited = true; // stop; the rest retry later
    else await new Promise((r) => setTimeout(r, 180));
  }
  const statuses: Record<string, PdStatus> = {};
  for (const e of emails) { const st = have.get(e); if (st) statuses[e] = st; }
  return json({ ok: true, statuses, refreshed, rate_limited: rateLimited, remaining: Math.max(0, stale.length - refreshed) });
}

// ---------------------------------------------------------------------------
// Email formatting (2026-11-28): compose text -> HTML that keeps paragraphs,
// blank lines, bullets and numbered lists on EVERY client, not only the ones
// that honour white-space:pre-wrap. The text part is unchanged.
// ---------------------------------------------------------------------------

function escapeHtml(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** URLs -> anchors, **bold** -> <strong>, on already-escaped text. */
function inlineFormat(escaped: string): string {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(https?:\/\/[^\s]+)/g, (m) => {
      const clean = m.replace(/[.,;:!?)]+$/, "");
      const tail = m.slice(clean.length);
      return '<a href="' + clean + '" style="color:#1d5fd6">' + clean + "</a>" + tail;
    });
}/** Plain text to email HTML: a blank line starts a new paragraph, a single
 *  newline becomes <br>, dash or bullet runs become <ul>, "1." runs become
 *  <ol>. Inline bold and links are honoured. */
export function plainToHtml(text: string): string {
  const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { kind: "ul" | "ol"; items: string[] } | null = null;

  const flushPara = () => {
    if (!para.length) return;
    out.push('<p style="margin:0 0 10px 0">' + para.map((l) => inlineFormat(escapeHtml(l))).join("<br>") + "</p>");
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const tag = list.kind;
    out.push(
      '<' + tag + ' style="margin:0 0 10px 0;padding-left:22px">' +
      list.items.map((it) => '<li style="margin:0 0 4px 0">' + inlineFormat(escapeHtml(it)) + "</li>").join("") +
      "</" + tag + ">",
    );
    list = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      if (!list || list.kind !== "ul") { flushList(); list = { kind: "ul", items: [] }; }
      list.items.push(bullet[1]);
      continue;
    }
    if (numbered) {
      flushPara();
      if (!list || list.kind !== "ol") { flushList(); list = { kind: "ol", items: [] }; }
      list.items.push(numbered[1]);
      continue;
    }
    flushList();
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara();
  flushList();
  const body = out.join("") || '<p style="margin:0"></p>';
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1f2430">' + body + "</div>";
}

// ---------------------------------------------------------------------------
// Composer attachments (2026-11-30): Instantly's reply API cannot attach
// files, so files are stored in R2 and shared as unguessable capability
// links that the composer STATES are links, never presented as attachments.
// ---------------------------------------------------------------------------

const ATT_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per file (R2 multipart; Instantly carries only the link)
const ATT_SINGLE_MAX = 5 * 1024 * 1024;        // one-shot Worker upload ceiling
const ATT_CHUNK = 20 * 1024 * 1024;            // multipart part size (Worker request limit safe)
const ATT_TTL_DAYS = 30;
const ATT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  csv: "text/csv",
  zip: "application/zip",
  // video: too large for email at any provider, perfectly fine as a link
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

function attExt(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

/** POST /api/leaddashboard/attach — multipart upload (single `file` field). */
export async function handleLeadAttachUpload(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: "bad_form" }, 400);
  }
  const file = form.get("file");
  if (!file || typeof file === "string") return json({ ok: false, error: "no_file" }, 400);
  const upload = file as File;
  const name = (upload.name || "file").replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  const ext = attExt(name);
  if (!ATT_TYPES[ext]) {
    return json({ ok: false, error: "type_not_allowed", detail: "Allowed: " + Object.keys(ATT_TYPES).join(", ") }, 415);
  }
  if (upload.size > ATT_SINGLE_MAX) {
    return json({ ok: false, error: "use_multipart", detail: `Files over ${ATT_SINGLE_MAX / 1024 / 1024} MB upload in chunks`, size: upload.size }, 413);
  }
  if (upload.size === 0) return json({ ok: false, error: "empty_file" }, 400);
  const buf = await upload.arrayBuffer();
  const token = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = `ldattach/${token}/${name}`;
  try {
    await env.MEDIA.put(key, buf, { httpMetadata: { contentType: ATT_TYPES[ext] } });
  } catch (err) {
    return json({ ok: false, error: "storage_failed", detail: String(err).slice(0, 120) }, 500);
  }
  const now = new Date();
  const expires = new Date(now.getTime() + ATT_TTL_DAYS * 24 * 60 * 60 * 1000);
  const leadEmail = typeof form.get("lead_email") === "string" ? String(form.get("lead_email")).slice(0, 200) : null;
  const rowId = Number(form.get("row_id") || 0) || null;
  await env.DB.prepare(
    `INSERT INTO sdr_lead_attachments (token, filename, size, content_type, lead_email, row_id, uploaded_by, r2_key, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(token, name, upload.size, ATT_TYPES[ext], leadEmail, rowId, user.email, key, now.toISOString(), expires.toISOString()).run();
  return json({
    ok: true, token, name, size: upload.size, type: ATT_TYPES[ext],
    // No filename in the path: Cloudflare's asset handler claims extension
    // paths like /f/xxx/file.pdf and never forwards them to the Worker.
    url: new URL(`/f/${token}`, env.APP_BASE_URL).toString(),
    expires_at: expires.toISOString(),
  });
}

/** Store metadata for a file already in R2 and return its capability link. */
async function registerAttachment(
  env: Env, user: SdrUser,
  meta: { name: string; size: number; contentType: string; key: string; leadEmail: string | null; rowId: number | null },
): Promise<Response> {
  const token = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = new Date();
  const expires = new Date(now.getTime() + ATT_TTL_DAYS * 24 * 60 * 60 * 1000);
  await env.DB.prepare(
    `INSERT INTO sdr_lead_attachments (token, filename, size, content_type, lead_email, row_id, uploaded_by, r2_key, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(token, meta.name, meta.size, meta.contentType, meta.leadEmail, meta.rowId, user.email, meta.key, now.toISOString(), expires.toISOString()).run();
  return json({
    ok: true, token, name: meta.name, size: meta.size, type: meta.contentType,
    url: new URL(`/f/${token}`, env.APP_BASE_URL).toString(),
    expires_at: expires.toISOString(),
  });
}

/** POST /api/leaddashboard/attach/multipart/init — start a chunked upload.
 *  Large files (video) cannot cross the Worker in one request, so they go up
 *  in parts through R2's native multipart API — no S3 credentials needed. */
export async function handleLeadAttachInit(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try { b = await request.json() as Record<string, unknown>; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const name = String(b.name || "file").replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  const size = Number(b.size || 0);
  const ext = attExt(name);
  if (!ATT_TYPES[ext]) return json({ ok: false, error: "type_not_allowed", detail: "Allowed: " + Object.keys(ATT_TYPES).join(", ") }, 415);
  if (!size || size > ATT_MAX_BYTES) {
    return json({ ok: false, error: "too_large", detail: `Max ${ATT_MAX_BYTES / 1024 / 1024 / 1024} GB per file` }, 413);
  }
  const key = `ldattach/${Date.now()}-${Math.random().toString(36).slice(2, 10)}/${name}`;
  try {
    const mp = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: ATT_TYPES[ext] } });
    return json({ ok: true, key, uploadId: mp.uploadId, chunk: ATT_CHUNK });
  } catch (err) {
    return json({ ok: false, error: "storage_failed", detail: String(err).slice(0, 140) }, 500);
  }
}

/** PUT /api/leaddashboard/attach/multipart/part?key=&uploadId=&part= — one chunk. */
export async function handleLeadAttachPart(request: Request, env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const key = url.searchParams.get("key") || "";
  const uploadId = url.searchParams.get("uploadId") || "";
  const part = Number(url.searchParams.get("part") || 0);
  if (!key || !uploadId || !(part >= 1 && part <= 10000)) return json({ ok: false, error: "bad_part" }, 400);
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return json({ ok: false, error: "empty_part" }, 400);
  if (buf.byteLength > ATT_CHUNK + 1024) return json({ ok: false, error: "part_too_large" }, 413);
  try {
    const mp = env.MEDIA.resumeMultipartUpload(key, uploadId);
    const uploaded = await mp.uploadPart(part, buf);
    return json({ ok: true, partNumber: uploaded.partNumber, etag: uploaded.etag });
  } catch (err) {
    return json({ ok: false, error: "part_failed", detail: String(err).slice(0, 140) }, 500);
  }
}

/** POST /api/leaddashboard/attach/multipart/complete — finish + register. */
export async function handleLeadAttachComplete(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try { b = await request.json() as Record<string, unknown>; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const key = String(b.key || "");
  const uploadId = String(b.uploadId || "");
  const name = String(b.name || "file").replace(/[^\w.\-() ]+/g, "_").slice(0, 120);
  const size = Number(b.size || 0);
  const parts = Array.isArray(b.parts) ? (b.parts as Array<{ partNumber: number; etag: string }>) : [];
  const ext = attExt(name);
  if (!key || !uploadId || !parts.length || !ATT_TYPES[ext]) return json({ ok: false, error: "bad_input" }, 400);
  try {
    await env.MEDIA.resumeMultipartUpload(key, uploadId).complete(parts);
  } catch (err) {
    return json({ ok: false, error: "complete_failed", detail: String(err).slice(0, 140) }, 500);
  }
  const head = await env.MEDIA.head(key);
  return registerAttachment(env, user, {
    name, size: size || (head?.size ?? 0), contentType: ATT_TYPES[ext], key,
    leadEmail: typeof b.lead_email === "string" ? b.lead_email.slice(0, 200) : null,
    rowId: Number(b.row_id || 0) || null,
  });
}

/** POST /api/leaddashboard/attach/multipart/abort — cancel a chunked upload. */
export async function handleLeadAttachAbort(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  let b: Record<string, unknown>;
  try { b = await request.json() as Record<string, unknown>; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  try {
    await env.MEDIA.resumeMultipartUpload(String(b.key || ""), String(b.uploadId || "")).abort();
  } catch { /* already gone is fine */ }
  return json({ ok: true });
}

/** GET /f/:token/:name — public capability link (no session: the recipient
 *  opens it from their inbox). Unguessable token, expires, forces download. */
export async function handleLeadAttachDownload(env: Env, token: string, name: string): Promise<Response> {
  if (!/^[a-f0-9]{36}$/.test(token)) return new Response("Not found", { status: 404 });
  const row = await env.DB.prepare(
    "SELECT r2_key, filename, content_type, size, expires_at FROM sdr_lead_attachments WHERE token = ?",
  ).bind(token).first<{ r2_key: string; filename: string; content_type: string | null; size: number; expires_at: string }>();
  if (!row) return new Response("Not found", { status: 404 });
  if (new Date(row.expires_at).getTime() < Date.now()) {
    return new Response("This link has expired.", { status: 410 });
  }
  const obj = await env.MEDIA.get(row.r2_key);
  if (!obj) return new Response("Not found", { status: 404 });
  // best-effort download counter
  env.DB.prepare("UPDATE sdr_lead_attachments SET downloads = downloads + 1 WHERE token = ?").bind(token).run().catch(() => {});
  const safe = (name || row.filename).replace(/[^\w.\-() ]+/g, "_");
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.content_type || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${safe}"`,
      "Content-Length": String(row.size),
      "Cache-Control": "private, max-age=0, must-revalidate",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/** Every manual classification change lands here: who changed what, from
 *  which value, when. Best-effort — a logging failure must never fail a save. */
/** Sending-mailbox display names (2026-12-01): the conversation header names
 *  the person behind the mailbox ("Mailbox: John Smith"), never the address.
 *  Instantly's /accounts is the only place that name lives, so it is cached per
 *  workspace; a missing name is reported, not guessed from the address. */
const mailboxNameCache = new Map<string, { at: number; name: string }>();
const MAILBOX_TTL_MS = 30 * 60 * 1000;

/** The Instantly account's display name for a sending address. The list
 *  endpoint is capped at 100 accounts with no working cursor, so this asks for
 *  the one account directly and caches it; no name means "unavailable",
 *  never the address standing in for it. */
async function mailboxDisplayName(env: Env, ws: string, email: string): Promise<{ email: string; name: string }> {
  const key = instantlyKey(env, ws);
  const addr = (email || "").trim();
  if (!key || !addr) return { email: addr, name: "" };
  const ck = ws + "|" + addr.toLowerCase();
  const hit = mailboxNameCache.get(ck);
  if (hit && Date.now() - hit.at < MAILBOX_TTL_MS) return { email: addr, name: hit.name };
  const base = env.INSTANTLY_API_BASE || "https://api.instantly.ai";
  // A mailbox can live in a different Instantly workspace than the campaign's
  // (Inlume rides Westpeak; some PelicanIQ rows are sent from Westpeak
  // mailboxes), so try this workspace first, then the others once.
  const keys = [key, instantlyKey(env, "westpeak"), instantlyKey(env, "pelicaniq")]
    .filter((k, i, all): k is string => Boolean(k) && all.indexOf(k) === i);
  for (const k of keys) {
    try {
      const res = await fetch(`${base}/api/v2/accounts/${encodeURIComponent(addr)}`, {
        headers: { Authorization: `Bearer ${k}`, "User-Agent": "OutboundDeck/1.0" },
      });
      if (!res.ok) continue;
      const a = await res.json() as { email?: string; first_name?: string; last_name?: string };
      const name = [a.first_name, a.last_name].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
      if (name) { mailboxNameCache.set(ck, { at: Date.now(), name }); return { email: addr, name }; }
    } catch { /* try the next key */ }
  }
  // A miss is cached only briefly: a mailbox that is added (or renamed) in
  // Instantly must show up within a minute, not half an hour.
  mailboxNameCache.set(ck, { at: Date.now() - MAILBOX_TTL_MS + 60_000, name: "" });
  return { email: addr, name: "" };
}

async function auditClass(env: Env, id: number, field: string, from: string | null, to: string, actor: string): Promise<void> {
  try {
    const row = await env.DB.prepare("SELECT lead_email, workspace FROM sdr_reply_deadlines WHERE id = ?").bind(id)
      .first<{ lead_email: string; workspace: string }>();
    await env.DB.prepare(
      "INSERT INTO sdr_class_audit (row_id, lead_email, workspace, field, from_value, to_value, actor, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).bind(id, row?.lead_email ?? null, row?.workspace ?? null, field, from ?? null, to, actor, new Date().toISOString()).run();
  } catch { /* audit is best-effort */ }
}

/** POST /api/leaddashboard/state { id, state, answered_at }
 *  Persist a status correction derived from the real conversation timestamps
 *  (the thread viewer knows the latest inbound and outbound times; the stored
 *  row may be stale). Same authority as the type/tag editors. */
export async function handleLeadDashboardState(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "edit"))) return json({ ok: false, error: "admin_required" }, 403);
  let b: { id?: number; state?: string; answered_at?: string; auto?: boolean };
  try { b = await request.json() as typeof b; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const id = Number(b.id || 0);
  const state = String(b.state || "");
  if (!id || !["answered", "overdue", "open", "completed", "rescheduled", "closed"].includes(state)) return json({ ok: false, error: "bad_input" }, 400);
  const at = typeof b.answered_at === "string" && b.answered_at.length > 10 ? b.answered_at : null;
  const prevState = await env.DB.prepare("SELECT state FROM sdr_reply_deadlines WHERE id = ?").bind(id)
    .first<{ state: string }>();
  if (state === "answered") {
    if (!at) return json({ ok: false, error: "bad_input", detail: "answered_at required" }, 400);
    await env.DB.prepare(
      `UPDATE sdr_reply_deadlines SET state='answered', answered_at = ?,
         latency_min = MAX(0, (julianday(?) - julianday(received_at)) * 1440)
       WHERE id = ? AND state IN ('open','overdue')`,
    ).bind(at, at, id).run();
  } else {
    await env.DB.prepare("UPDATE sdr_reply_deadlines SET state = ? WHERE id = ? AND state IN ('open','overdue','answered')").bind(state, id).run();
  }
  // A human decided this: automation must not flip it back later. A state the
  // thread viewer derived from the real timestamps (auto:true) is NOT a manual
  // decision — flagging it would freeze the row out of the background sync.
  if (b.auto !== true) {
    await env.DB.prepare("UPDATE sdr_reply_deadlines SET state_manual = 1 WHERE id = ?").bind(id).run();
  }
  await auditClass(env, id, "state", prevState?.state ?? null, state, user.email);
  const row = await env.DB.prepare("SELECT id, state, answered_at, state_manual FROM sdr_reply_deadlines WHERE id = ?").bind(id).first();
  return json({ ok: true, row });
}

// ---------------------------------------------------------------------------
// Schedule Send (2026-12-01). Gmail-style: the composer can queue a reply for
// a chosen local time instead of sending now. A queued row is dispatched by
// the Worker cron through processSendReply — the exact path the Send button
// uses — so the mailbox, thread, CC/BCC and the duplicate guards are shared.
// ---------------------------------------------------------------------------

const SCHED_MAX_AHEAD_DAYS = 60;

function schedRowView(r: Record<string, unknown>) {
  return {
    id: r.id, row_id: r.row_id, lead_email: r.lead_email, subject: r.subject,
    scheduled_at: r.scheduled_at, status: r.status, sent_at: r.sent_at ?? null,
    error: r.error ?? null, agent: r.agent, created_at: r.created_at,
    preview: String(r.body_text || "").slice(0, 160),
  };
}

/** POST /api/leaddashboard/schedule — queue, never send. */
export async function handleScheduleCreate(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "edit"))) return forbidden();
  let b: Record<string, unknown>;
  try { const raw: unknown = await request.json(); b = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {}; }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const rowId = Number(b.id || 0);
  const body = String(b.body_text || "").trim();
  const when = String(b.scheduled_at || "");
  if (!rowId || !body || !when) return json({ ok: false, error: "required: id, body_text, scheduled_at" }, 400);
  const at = new Date(when);
  if (Number.isNaN(at.getTime())) return json({ ok: false, error: "scheduled_at_invalid" }, 400);
  const now = Date.now();
  if (at.getTime() < now - 60_000) return json({ ok: false, error: "scheduled_at_in_past" }, 400);
  if (at.getTime() > now + SCHED_MAX_AHEAD_DAYS * 86_400_000) {
    return json({ ok: false, error: "scheduled_too_far", detail: `At most ${SCHED_MAX_AHEAD_DAYS} days ahead.` }, 400);
  }
  const row = await env.DB.prepare("SELECT id, workspace, lead_email, email_id FROM sdr_reply_deadlines WHERE id = ?")
    .bind(rowId).first<{ id: number; workspace: string; lead_email: string; email_id: string | null }>();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  // One pending schedule per conversation keeps "reschedule" unambiguous.
  const pending = await env.DB.prepare(
    "SELECT id FROM sdr_scheduled_replies WHERE row_id = ? AND status = 'pending' LIMIT 1",
  ).bind(rowId).first<{ id: number }>();
  if (pending) return json({ ok: false, error: "already_scheduled", id: pending.id }, 409);
  const res = await env.DB.prepare(
    `INSERT INTO sdr_scheduled_replies (row_id, lead_email, workspace, subject, body_text, cc, bcc, agent, scheduled_at, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`,
  ).bind(rowId, row.lead_email, row.workspace || null,
         typeof b.subject === "string" ? b.subject.slice(0, 500) : "",
         body.slice(0, 20000),
         typeof b.cc === "string" ? b.cc.slice(0, 2000) : null,
         typeof b.bcc === "string" ? b.bcc.slice(0, 2000) : null,
         user.email, at.toISOString(), new Date().toISOString()).run();
  const id = Number(res.meta.last_row_id || 0);
  await auditClass(env, rowId, "schedule_created", null, at.toISOString(), user.email);
  const saved = await env.DB.prepare("SELECT * FROM sdr_scheduled_replies WHERE id = ?").bind(id).first<Record<string, unknown>>();
  return json({ ok: true, scheduled: saved ? schedRowView(saved) : { id } });
}

/** GET /api/leaddashboard/schedule?row_id=… | ?status=pending */
export async function handleScheduleList(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return forbidden();
  const rowId = Number(url.searchParams.get("row_id") || 0);
  const status = (url.searchParams.get("status") || "pending").slice(0, 20);
  const rows = rowId
    ? await env.DB.prepare("SELECT * FROM sdr_scheduled_replies WHERE row_id = ? AND status = ? ORDER BY scheduled_at LIMIT 20").bind(rowId, status).all<Record<string, unknown>>()
    : await env.DB.prepare("SELECT * FROM sdr_scheduled_replies WHERE status = ? ORDER BY scheduled_at LIMIT 100").bind(status).all<Record<string, unknown>>();
  return json({ ok: true, items: (rows.results ?? []).map(schedRowView) });
}

/** POST /api/leaddashboard/schedule/update — reschedule or cancel. */
export async function handleScheduleUpdate(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "edit"))) return forbidden();
  let b: Record<string, unknown>;
  try { const raw: unknown = await request.json(); b = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {}; }
  catch { return json({ ok: false, error: "bad_json" }, 400); }
  const id = Number(b.schedule_id || 0);
  const action = String(b.action || "");
  if (!id || !["reschedule", "cancel"].includes(action)) return json({ ok: false, error: "required: schedule_id, action" }, 400);
  const cur = await env.DB.prepare("SELECT * FROM sdr_scheduled_replies WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!cur) return json({ ok: false, error: "not_found" }, 404);
  if (cur.status !== "pending") return json({ ok: false, error: "not_pending", status: cur.status }, 409);
  if (action === "cancel") {
    await env.DB.prepare("UPDATE sdr_scheduled_replies SET status='cancelled' WHERE id = ? AND status='pending'").bind(id).run();
    await auditClass(env, Number(cur.row_id), "schedule_cancelled", String(cur.scheduled_at), "", user.email);
    return json({ ok: true, id, cancelled: true });
  }
  const when = String(b.scheduled_at || "");
  const at = new Date(when);
  if (Number.isNaN(at.getTime())) return json({ ok: false, error: "scheduled_at_invalid" }, 400);
  if (at.getTime() < Date.now() - 60_000) return json({ ok: false, error: "scheduled_at_in_past" }, 400);
  await env.DB.prepare("UPDATE sdr_scheduled_replies SET scheduled_at = ? WHERE id = ? AND status='pending'").bind(at.toISOString(), id).run();
  await auditClass(env, Number(cur.row_id), "schedule_rescheduled", String(cur.scheduled_at), at.toISOString(), user.email);
  return json({ ok: true, id, scheduled_at: at.toISOString() });
}

/** Cron dispatcher: send everything that is due. Bounded, and each send goes
 *  through the same pipeline as a manual send (dedupe + guards included). */
export async function dispatchScheduledReplies(env: Env, now = new Date()): Promise<void> {
  try {
    const due = await env.DB.prepare(
      "SELECT id, row_id, agent FROM sdr_scheduled_replies WHERE status='pending' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 10",
    ).bind(now.toISOString()).all<{ id: number; row_id: number; agent: string }>();
    for (const d of due.results ?? []) {
      // Claim it first: two overlapping cron runs must never double-send.
      const claim = await env.DB.prepare(
        "UPDATE sdr_scheduled_replies SET status='sending' WHERE id = ? AND status='pending'",
      ).bind(d.id).run();
      if (!claim.meta?.changes) continue;
      const s = await env.DB.prepare("SELECT * FROM sdr_scheduled_replies WHERE id = ?").bind(d.id).first<Record<string, unknown>>();
      if (!s) continue;
      try {
        const row = await env.DB.prepare(
          "SELECT id, workspace, lead_email, email_id, preview, eaccount FROM sdr_reply_deadlines WHERE id = ?",
        ).bind(Number(s.row_id)).first<{ id: number; workspace: string; lead_email: string; email_id: string | null; preview: string | null; eaccount: string | null }>();
        if (!row || !row.email_id) throw new Error("conversation_missing");
        const ws = String(row.workspace || "");
        const sendWs = ws === "inlume" ? "westpeak" : ws;
        const eaccount = (row.eaccount || "").trim();
        const text = String(s.body_text || "");
        const html = plainToHtml(text);
        const res = await processSendReply(env, {
          agent: String(s.agent || "scheduler"),
          human_send: true,
          workspace: sendWs,
          reply_to_uuid: row.email_id,
          eaccount: eaccount || undefined,
          subject: String(s.subject || ""),
          ...(s.cc ? { cc: String(s.cc) } : {}),
          ...(s.bcc ? { bcc: String(s.bcc) } : {}),
          body_text: text,
          body_html: html,
          inbound: (row.preview || "").slice(0, 20000),
          lead_email: row.lead_email,
        });
        const body = await res.clone().json() as { sent?: boolean; instantly_email_id?: string; detail?: string; error?: string; duplicate?: boolean };
        if (body.sent) {
          await env.DB.prepare("UPDATE sdr_scheduled_replies SET status='sent', sent_at=?, instantly_email_id=? WHERE id = ?")
            .bind(new Date().toISOString(), body.instantly_email_id ?? null, d.id).run();
        } else {
          await env.DB.prepare("UPDATE sdr_scheduled_replies SET status='failed', error=? WHERE id = ?")
            .bind(String(body.detail || body.error || (body.duplicate ? "duplicate_blocked" : "not_sent")).slice(0, 300), d.id).run();
        }
      } catch (err) {
        await env.DB.prepare("UPDATE sdr_scheduled_replies SET status='failed', error=? WHERE id = ?")
          .bind(String(err).slice(0, 300), d.id).run();
      }
    }
  } catch (err) {
    console.warn(`sdr_schedule_dispatch_failed ${String(err).slice(0, 160)}`);
  }
}

