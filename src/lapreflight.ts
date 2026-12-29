// Lead Automation engine preflight (2026-12-04, run a629f256, Phase 2 task 18).
//
// WHY this file exists: a queued run is checked again right before any
// paid or slot-consuming call (BuiltWith, ELV, leads/add). The queue
// decision is up to an hour old: the switch may be off, the rule disabled,
// the campaign paused, the cap used, the stock already refilled, or the
// copy may name a variable the category table cannot fill. Preflight
// settles all of that with D1 reads and at most COLD_LEFT_PAGES + 1
// Instantly GETs, and spends nothing else.
//
// Order (cheap and D1-only first, spec 6.3 codes):
//   engine_off (skip) -> rule_disabled (skip) -> campaign_not_found ->
//   auto-paused campaign (rule auto-disabled, run skip rule_disabled) ->
//   stored 24h bounce >= 8% of >= 300 (same, reason bounce_rate) ->
//   campaign_not_active (skip) -> instantly_ / builtwith_ / elv_unconfigured ->
//   daily_cap_reached (skip) -> elv_ceiling_reached (skip) -> tech_slots_exhausted -> live stock recount
//   (stock_ok skip for stock_low runs; Run now ignores the threshold;
//   stock_unavailable retries) -> copy coverage (copy_variable_uncovered,
//   notices written to the rule) -> adopt leftover verified leads of the
//   rule's earlier runs (laadopt.ts, ENG-INT-039) -> running/pulling with
//   goal, or straight to loading when the adopted leads cover the goal.
//
// Rules:
//  - Instantly is READ-ONLY here (countUncontacted, campaignSteps), every
//    page claimed first in the shared budget (claimCalls). Out of budget =
//    retry later, never a guess.
//  - The lease is renewed before every Instantly page; a lost lease stops
//    the step without another write.
//  - ELV credits: EmailListVerify has no cheap balance read in the ported
//    client (only upload / progress / download), so credits are not checked
//    here; elv_out_of_credits surfaces at upload (verifying stage).

import { COLD_LEFT_PAGES } from "./coldcampaigns";
import { campaignSteps, countUncontacted, instantlyKey, instantlyReadKey } from "./instantly";
import { adoptLeftovers } from "./laadopt";
import { elvRoom } from "./laelvcap";
import { LA_CATEGORY_TABLE } from "./lacategories";
import { bounceJudgement, copyCoverage, numText, runGoal, techPeriod, techSlotLimit, type LaBrand } from "./lacore";
import { LA_ENGINE_KEY, loadedToday } from "./larules";
import { advanceStage, autoDisableRule, finishRun, retryRun, type EngineRun, type Lease } from "./lastate";
import { claimCalls } from "./obcampaigns";
import { LA_AUTO_PAUSED_STATUSES, type Env } from "./types";

/** Instantly's auto-pause statuses (spec 5.4), named for texts. */
export const AUTO_PAUSED_TEXTS: Record<string, string> = { "-1": "Unhealthy", "-2": "Bounce protect", "-99": "Suspended" };
export const autoPausedText = (status: number) => AUTO_PAUSED_TEXTS[String(status)] ?? `status ${status}`;

const isSet = (v: unknown) => typeof v === "string" && v.trim() !== "";
const strings = (raw: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
};

/** Variables every row of the brand's category table fills (a lead of any
 *  mapped vertical gets them), for copyCoverage. */
export function filledVars(brand: LaBrand): string[] {
  const rows = Object.values(LA_CATEGORY_TABLE[brand] ?? {});
  if (!rows.length) return [];
  return Object.keys(rows[0]).filter((k) => rows.every((r) => Object.prototype.hasOwnProperty.call(r, k)));
}

/** AD-7 / spec 6.3 tech_slots_exhausted: none of the rule's technologies is
 *  counted this period and the period's slots are all used. A rule with at
 *  least one usable technology passes (pulling checks each one, task 19). */
export async function slotsExhausted(env: Env, techs: readonly string[], now: Date): Promise<boolean> {
  const set = new Map(((await env.DB.prepare(
    "SELECT key, value FROM sdr_settings WHERE key IN ('lead_automation.bw_tech_limit', 'lead_automation.bw_period_day')",
  ).all<{ key: string; value: string }>()).results ?? []).map((s) => [s.key, s.value]));
  const { period_start } = techPeriod(now, set.get("lead_automation.bw_period_day"));
  const used = new Set(((await env.DB.prepare("SELECT tech FROM lg_la_tech_usage WHERE period_start = ?")
    .bind(period_start).all<{ tech: string }>()).results ?? []).map((t) => t.tech.toLowerCase()));
  if (techs.some((t) => used.has(t.toLowerCase()))) return false;
  return used.size >= techSlotLimit(set.get("lead_automation.bw_tech_limit"));
}

interface RuleLite {
  id: number; name: string; state: string; deleted_at: string | null; min_unsent: number; daily_cap: number;
  brand: LaBrand; technologies_json: string;
}
interface CampLite { name: string; status: number | null; workspace: string }

export type PreflightOutcome = "passed" | "skipped" | "failed" | "retry" | "lost";

/** One preflight step of a claimed run (stage preflight). Never leaves the
 *  run leased: it advances, settles, schedules a retry, or lost its lease. */
export async function runPreflight(env: Env, run: EngineRun, lease: Lease, now: Date): Promise<PreflightOutcome> {
  type Sets = Record<string, number | null>;
  const end = async (status: "skipped" | "failed", code: string, reason: string | null = null, sets: Sets = {}) =>
    ((await finishRun(env, lease, run, status, code, reason, now, sets)) ? status : "lost") as PreflightOutcome;
  const retry = async (code: string, reason: string | null) => {
    const r = await retryRun(env, lease, run, code, reason, now);
    return (r === "lost" ? "lost" : r) as PreflightOutcome;
  };

  const sw = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(LA_ENGINE_KEY).first<{ value: string }>();
  if (sw?.value !== "on") return end("skipped", "engine_off");
  const rule = run.rule_id == null ? null : await env.DB.prepare(`SELECT id, name, state, deleted_at, min_unsent,
    daily_cap, brand, technologies_json FROM lg_la_rules WHERE id = ?`).bind(run.rule_id).first<RuleLite>();
  if (!rule || rule.deleted_at || rule.state !== "enabled") return end("skipped", "rule_disabled");

  const camp = run.campaign_id == null ? null : await env.DB.prepare(
    "SELECT name, status, workspace FROM sdr_cold_campaigns WHERE campaign_id = ?").bind(run.campaign_id).first<CampLite>();
  if (!camp) return end("failed", "campaign_not_found");
  if (camp.status != null && LA_AUTO_PAUSED_STATUSES.includes(camp.status)) {
    const text = autoPausedText(camp.status);
    await autoDisableRule(env, { id: rule.id, name: rule.name, campaign_name: camp.name }, "campaign_auto_paused", text,
      { kind: "auto_paused", status_text: text }, now);
    return end("skipped", "rule_disabled");
  }
  // m4: the latest stored 24h bounce figure judges "disable"
  // (>= 8% with >= 300 sends): switch the rule off like the evaluation
  // does, and never start (Run now included).
  const b = await env.DB.prepare("SELECT sent_24h, bounced_24h FROM lg_la_bounce_24h WHERE campaign_id = ?")
    .bind(run.campaign_id).first<{ sent_24h: number; bounced_24h: number }>();
  if (b && bounceJudgement(b.bounced_24h, b.sent_24h) === "disable") {
    const pct = (b.bounced_24h / Math.max(1, b.sent_24h)) * 100;
    await autoDisableRule(env, { id: rule.id, name: rule.name, campaign_name: camp.name }, "bounce_rate",
      `${pct.toFixed(1)}% of ${b.sent_24h} sends`, { kind: "bounce", pct }, now);
    return end("skipped", "rule_disabled");
  }
  // m7: spec 7.3 treats an inactive campaign as a skip, so it
  // does not count toward the rule's three failures.
  if (camp.status !== 1) return end("skipped", "campaign_not_active", `Instantly status ${camp.status ?? "unknown"}`);

  const ws = camp.workspace || run.workspace || "";
  if (instantlyKey(env, ws) === null) return end("failed", "instantly_unconfigured");
  if (!isSet(env.BUILTWITH_API_KEY)) return end("failed", "builtwith_unconfigured");
  if (!isSet(env.ELV_API_KEY)) return end("failed", "elv_unconfigured");

  const goal = runGoal(rule.daily_cap, (await loadedToday(env, now, rule.id)).get(rule.id) ?? 0);
  if (goal <= 0) return end("skipped", "daily_cap_reached");
  // M1: today's EmailListVerify ceiling for this rule.
  const elv = await elvRoom(env, rule.id, rule.daily_cap, now);
  if (elv.room <= 0) {
    return end("skipped", "elv_ceiling_reached", `${numText(elv.sent)} of ${numText(elv.ceiling)} addresses already sent today`);
  }
  if (await slotsExhausted(env, strings(rule.technologies_json), now)) return end("failed", "tech_slots_exhausted");

  // Live recount (spec 1: leads_left can be ~55 min old). Budget and lease
  // are taken page by page; out of budget = the count is only a floor.
  const readKey = instantlyReadKey(env, ws) as string;
  let budgetOut = false;
  const u = await countUncontacted(env, readKey, run.campaign_id as string, COLD_LEFT_PAGES, undefined, async () => {
    if (!(await lease.renew(new Date()))) return false;
    if (!(await claimCalls(env, ws, now, 1))) { budgetOut = true; return false; }
    return true;
  });
  if (lease.lost) return "lost";
  if (!u.ok) return u.retryable ? retry("stock_unavailable", u.error) : end("failed", "stock_unavailable", u.error);
  const stock = u.data.count;
  const known = !budgetOut || stock >= rule.min_unsent;
  if (run.trigger !== "manual") {
    if (stock >= rule.min_unsent) return end("skipped", "stock_ok", null, { stock_before: stock, goal });
    if (!known) return retry("stock_unavailable", "instantly_budget");
  }
  const stockBefore = known ? stock : null;

  if (!(await claimCalls(env, ws, now, 1))) return retry("instantly_unavailable", "instantly_budget");
  const steps = await campaignSteps(env, readKey, run.campaign_id as string);
  if (!(await lease.renew(new Date()))) return "lost";
  if (!steps.ok) {
    const why = `campaign copy: ${steps.error}`;
    return steps.retryable ? retry("instantly_unavailable", why) : end("failed", "instantly_unavailable", why);
  }
  const cov = copyCoverage(steps.data.flatMap((s) => [s.subject, s.body]), filledVars(rule.brand));
  await env.DB.prepare("UPDATE lg_la_rules SET notices_json = ? WHERE id = ?").bind(JSON.stringify(cov.notices), rule.id).run();
  if (cov.uncovered.length) {
    return end("failed", "copy_variable_uncovered", cov.uncovered.join(", "), { stock_before: stockBefore, goal });
  }
  // ENG-INT-039 (task 25): leftover verified leads of earlier runs first.
  const adopted = await adoptLeftovers(env, lease, run, rule.id, ws, goal, now);
  if (adopted === null) return "lost";
  if (adopted >= goal) {
    const ok = await advanceStage(env, lease, run, "loading", { goal, stock_before: stockBefore },
      `Preflight passed: goal ${numText(goal)} leads, all covered by ${numText(adopted)} verified leads from earlier runs. `
      + "No BuiltWith pull and no EmailListVerify check.", now);
    return ok ? "passed" : "lost";
  }
  const rest = adopted > 0 ? ` ${numText(adopted)} verified leads adopted from earlier runs; pulling for the other ${numText(goal - adopted)}.` : "";
  const ok = await advanceStage(env, lease, run, "pulling", { goal, stock_before: stockBefore },
    `Preflight passed: goal ${numText(goal)} leads.${rest}`, now);
  return ok ? "passed" : "lost";
}
