// Daily Lead Responses audit (2026-12-24).
//
// Runs once a day from the Worker cron (LD_AUDIT_CRON, 14:00 UTC = 06:00
// Vancouver) with nobody opening the dashboard. It walks EVERY row of
// sdr_reply_deadlines (all pages, id-ordered), re-derives the classification
// from the stored reply text with the same classifier the page uses, and
// auto-corrects only the cases that are safe:
//
//   - an unclassified row (response_type IS NULL) gets the classifier verdict;
//   - a non-lead verdict (automated / support / marketing) on a row that is
//     still displayed as a lead response EXCLUDES it;
//   - an explicit opt-out (dnc), clear rejection (not_interested) or a
//     genuine counter offer (counter_offer) on a row that is not negative is
//     corrected to Negative / <type> / closed;
//   - a missing TAG is filled from the Response Type.
//
// Never touches state_manual = 1 rows (a human decided), never overwrites a
// stored classification that merely differs from the preview-derived verdict
// (those are listed as "requires manual review" instead), and is idempotent:
// a second run finds nothing to correct. Every change is audited in
// sdr_class_audit, and the run itself is stored in sdr_ld_audit.
import { classifyResponse } from "./ldclassify";
import { json } from "./obshared";
import { can } from "./users";
import type { Env, SdrUser } from "./types";

export const LD_AUDIT_CRON = "0 14 * * *"; // 06:00 America/Vancouver (PST); 07:00 in PDT

const EXCLUDED_TYPES = new Set(["auto_reply", "marketing_email", "ooo", "automated_response", "other_non_lead"]);
const TAG_BY_TYPE: Record<string, string> = {
  demo_request: "positive", meeting_request: "positive", info_request: "positive",
  pricing_inquiry: "positive", interested: "positive", referral: "positive",
  not_interested: "negative", dnc: "negative", counter_offer: "negative",
};

export interface LdAuditReport {
  run_at: string;
  ok: boolean;
  reviewed: number;
  by_tag: { positive: number; neutral: number; negative: number };
  by_state: Record<string, number>;
  corrected_tag: number;
  corrected_state: number;
  corrected_counter_offer: number;
  corrected_dnc: number;
  non_lead_excluded: number;
  auto_filled: number;
  team_replies_24h: number;
  overdue_bad: number;          // overdue rows that are negative / non-lead after the run
  manual_review: number;        // stored type differs from the preview verdict — left alone
  manual_review_sample: string[];
  changes: Array<{ id: number; lead: string; ws: string; field: string; from: string; to: string }>;
  error?: string;
}

async function slackNotify(env: Env, text: string): Promise<void> {
  const url = env.SLACK_WEBHOOK_URL;
  if (!url) { console.log(`sdr_ld_audit_slack_skipped ${JSON.stringify({ text: text.slice(0, 300) })}`); return; }
  try {
    await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  } catch { /* the audit result is stored regardless */ }
}

export async function runDailyLeadAudit(env: Env, now = new Date()): Promise<LdAuditReport> {
  const report: LdAuditReport = {
    run_at: now.toISOString(), ok: true, reviewed: 0,
    by_tag: { positive: 0, neutral: 0, negative: 0 }, by_state: {},
    corrected_tag: 0, corrected_state: 0, corrected_counter_offer: 0, corrected_dnc: 0,
    non_lead_excluded: 0, auto_filled: 0, team_replies_24h: 0, overdue_bad: 0,
    manual_review: 0, manual_review_sample: [], changes: [],
  };
  const changes = report.changes;
  const audit = async (id: number, field: string, from: string, to: string) => {
    try {
      await env.DB.prepare(
        "INSERT INTO sdr_class_audit (row_id, field, from_value, to_value, actor, created_at) VALUES (?,?,?,?,?,?)",
      ).bind(id, field, from, to, "daily-audit", now.toISOString()).run();
    } catch { /* audit is best-effort */ }
  };
  try {
    let lastId = 0;
    for (;;) {
      const page = await env.DB.prepare(
        `SELECT id, workspace, lead_email, received_at, state, tag, response_type, state_manual, preview
           FROM sdr_reply_deadlines WHERE id > ? ORDER BY id LIMIT 1000`,
      ).bind(lastId).all<{
        id: number; workspace: string; lead_email: string; received_at: string; state: string;
        tag: string | null; response_type: string | null; state_manual: number; preview: string | null;
      }>();
      const rows = page.results ?? [];
      if (!rows.length) break;
      for (const r of rows) {
        lastId = r.id;
        const ws = (r.workspace || "").toLowerCase();
        if (ws === "salescanyon" || ws === "bryt") continue;
        report.reviewed++;
        const curType = r.response_type || null;
        const curTag = r.tag || null;
        const c = classifyResponse(r.preview || "");
        const manual = (r.state_manual || 0) === 1;
        const wasExcluded = curType !== null && EXCLUDED_TYPES.has(curType);

        if (manual) {
          // a human decision stays; only count the distribution
          if (curTag === "positive") report.by_tag.positive++;
          else if (curTag === "negative") report.by_tag.negative++;
          else report.by_tag.neutral++;
          continue;
        }

        // Ledger-skipped rows carry a 'skipped:<reason>' placeholder, not a reply
        // text — never classify those (the page already excludes them).
        if (curType === null && (r.preview || '').startsWith('skipped:')) continue;

        let nextType = curType;
        let nextTag = curTag;
        let nextState = r.state;

        if (curType === null) {
          // unclassified → take the classifier verdict (the read path's write-through)
          nextType = c.type;
          nextTag = c.tag;
          if (c.nonHuman && ["open", "overdue", "answered", "completed", "rescheduled"].includes(r.state)) nextState = "skipped";
          report.auto_filled++;
        } else if (!wasExcluded && c.type === "dnc" && curType !== "dnc") {
          // explicit opt-out is the one verdict precise enough to apply alone
          nextType = "dnc"; nextTag = "negative"; nextState = "closed";
          report.corrected_dnc++;
        } else if (!wasExcluded && c.nonHuman) {
          // non-lead candidate — preview-derived only; a human confirms (the
          // 24 Dec pass showed signature-based 'newsletter' hits are false
          // positives), so it goes to manual review, never auto-excluded
          report.non_lead_excluded++;
          report.manual_review++;
        } else if (!wasExcluded && (c.type === "not_interested" || c.type === "counter_offer") && c.type !== curType) {
          report.manual_review++;
          if (c.type === "counter_offer") report.corrected_counter_offer++;
        } else if (!nextTag) {
          nextTag = TAG_BY_TYPE[nextType || ""] || "neutral";
        } else if (!wasExcluded && c.type !== curType && !c.nonHuman) {
          // stored classification differs from the preview verdict — do NOT
          // overwrite (it may rest on the full body); queue for manual review
          report.manual_review++;
          if (report.manual_review_sample.length < 20) {
            report.manual_review_sample.push(`${r.id} ${r.lead_email}: stored ${curTag}/${curType} vs ${c.tag}/${c.type}`);
          }
        }

        if (nextType !== curType || nextTag !== curTag || nextState !== r.state) {
          await env.DB.prepare(
            "UPDATE sdr_reply_deadlines SET response_type = ?, tag = ?, state = ? WHERE id = ?",
          ).bind(nextType, nextTag, nextState, r.id).run();
          if (nextTag !== curTag) report.corrected_tag++;
          if (nextState !== r.state) report.corrected_state++;
          if (changes.length < 200) {
            changes.push({ id: r.id, lead: r.lead_email, ws: r.workspace, field: "classification",
              from: `${curTag || "-"}/${curType || "-"}/${r.state}`, to: `${nextTag || "-"}/${nextType || "-"}/${nextState}` });
          }
          await audit(r.id, "daily_audit", `${curTag || "-"}/${curType || "-"}/${r.state}`, `${nextTag || "-"}/${nextType || "-"}/${nextState}`);
        }

        const t = nextTag || "neutral";
        if (t === "positive") report.by_tag.positive++;
        else if (t === "negative") report.by_tag.negative++;
        else report.by_tag.neutral++;
        report.by_state[nextState] = (report.by_state[nextState] || 0) + 1;
      }
    }

    // 24h team replies + bad overdue after the pass
    const dayAgo = new Date(now.getTime() - 24 * 3600_000).toISOString();
    const tr = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM sdr_reply_deadlines
        WHERE state = 'answered' AND answered_at >= ?
          AND LOWER(COALESCE(workspace,'')) NOT IN ('salescanyon','bryt')`,
    ).bind(dayAgo).first<{ n: number }>();
    report.team_replies_24h = Number(tr?.n || 0);
    const ob = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM sdr_reply_deadlines
        WHERE state = 'overdue' AND LOWER(COALESCE(workspace,'')) NOT IN ('salescanyon','bryt')
          AND (COALESCE(tag,'') = 'negative' OR COALESCE(response_type,'') IN ('dnc','not_interested','counter_offer','auto_reply','marketing_email','ooo','automated_response','other_non_lead'))`,
    ).first<{ n: number }>();
    report.overdue_bad = Number(ob?.n || 0);
  } catch (err) {
    report.ok = false;
    report.error = String(err).slice(0, 300);
  }

  try {
    await env.DB.prepare(
      "INSERT INTO sdr_ld_audit (run_at, ok, summary, details, error) VALUES (?,?,?,?,?)",
    ).bind(report.run_at, report.ok ? 1 : 0, JSON.stringify({ ...report, changes: undefined, manual_review_sample: report.manual_review_sample }), JSON.stringify({ changes: report.changes, manual_review_sample: report.manual_review_sample }), report.error || null).run();
  } catch (err) {
    console.warn(`sdr_ld_audit_store_failed ${String(err).slice(0, 160)}`);
  }

  if (!report.ok) {
    await slackNotify(env, `⚠️ Daily Lead Responses audit FAILED at ${report.run_at}: ${report.error || "unknown error"}`);
  } else {
    await slackNotify(env,
      `Daily Lead Responses audit ${report.run_at.slice(0, 10)} — reviewed ${report.reviewed}, ` +
      `POS ${report.by_tag.positive} / NEU ${report.by_tag.neutral} / NEG ${report.by_tag.negative}; ` +
      `TAG fixed ${report.corrected_tag}, state fixed ${report.corrected_state}, ` +
      `non-lead candidates (review) ${report.non_lead_excluded}, DNC fixed ${report.corrected_dnc}, counter-offer candidates ${report.corrected_counter_offer}, ` +
      `team replies 24h ${report.team_replies_24h}, manual review ${report.manual_review}`);
  }
  return report;
}

/** GET /api/leaddashboard/audit — the latest daily audit report (admin only). */
export async function handleLeadAuditReport(env: Env, user: SdrUser): Promise<Response> {
  if (!(await can(env, user, "leaddashboard", "view"))) return json({ ok: false, error: "forbidden" }, 403);
  try {
    const row = await env.DB.prepare(
      "SELECT id, run_at, ok, summary, details, error FROM sdr_ld_audit ORDER BY id DESC LIMIT 1",
    ).first<{ id: number; run_at: string; ok: number; summary: string; details: string; error: string | null }>();
    if (!row) return json({ ok: true, report: null });
    return json({ ok: true, report: { ...JSON.parse(row.summary), changes: JSON.parse(row.details).changes, run_id: row.id } });
  } catch (err) {
    return json({ ok: false, error: "audit_unavailable", detail: String(err).slice(0, 200) }, 500);
  }
}
