// Lead Automation pure rules (run a629f256, Phase 1 task 2): LA-U-014..016,
// LA-U-022, LA-U-023 and MON-UNIT-001..011. Every id is in the it() title so
// `vitest -t "<id>"` selects it.
import { describe, expect, it } from "vitest";
import {
  ageText, alertWanted, autoDisableSlackText, bounce24hView, bounceLifetimeView, breakdownRows, canMove,
  countsConsistent, countriesText, displayStatus, durationText, FAILURE_CODES, failSlackText, failureText,
  filterReasonLabel, originLabel, parseIso, partialSlackText, ptClockText, ptDateTimeText, stageLabel,
  statusLabel, statusLevel, stockView, techSlotLimit, techSlotView, triggerLabel, validateIngest,
  type LaSlackRun,
} from "../lacore";
import { countsSentence, daysLeftText, loadRows, loadText, originText, verifyResultLabel, eventText, laBrandOf, periodText, stalledNote, stalledTileText, techPeriod, verifyRows, windowOptions, windowText } from "../lacore";
import {
  bounceJudgement, bwRecord, categoryVars, copyCoverage, demoCountry, elvVerified, filterRecord, filterRecords,
  fromBuiltWithCountry, isFreeMail, isLowFit, laBrandFromCampaign, laDayKey, LA_FILTER_ORDER, LA_FREE_MAIL_RE,
  laLeadBody, languageVerdict, leadCountry, mxClass, mxVerdict, needsLanguageCheck, needsMx, normDomain,
  onOwnDomain, runGoal, selectContact, toBuiltWithCountry, validateRule,
  type LaBwRecord, type LaCategoryRows, type LaContact, type LaFilterCtx,
} from "../lacore";
import { PERSONAL_DOMAIN } from "../czcore";
import { CHECK_RESULT_TEXTS, ruleCheckText, ruleDisabledText, ruleStateLabel } from "../lacore";
import * as types from "../types";
import { LA_TECH_SLOT_LIMIT } from "../types";

const NOW = new Date("2026-12-04T03:00:00Z");
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
const SPEC = { pulled: 4200, filtered_out: 2910, eligible: 1290, verified: 1012, loaded: 968, skipped_existing: 44, load_failed: 0 };

describe("lacore counts", () => {
  it("LA-U-014 MON-UNIT-001 count invariants flag contradictions and skip null counters", () => {
    expect(countsConsistent(SPEC)).toBe(true);
    expect(countsConsistent({ ...SPEC, filtered_out: 2900 })).toBe(false);
    expect(countsConsistent({ ...SPEC, verified: 1291 })).toBe(false);
    expect(countsConsistent({ ...SPEC, loaded: 1013, skipped_existing: null, load_failed: null })).toBe(false);
    expect(countsConsistent({ ...SPEC, loaded: 969 })).toBe(false);
    expect(countsConsistent({ ...SPEC, verified: null })).toBe(true);
    expect(countsConsistent({ ...SPEC, eligible: null })).toBe(true);
    expect(countsConsistent({})).toBe(true);
    const nulls = { pulled: null, filtered_out: null, eligible: null, verified: null, loaded: null, skipped_existing: null, load_failed: null };
    expect(countsConsistent(nulls)).toBe(true);
    // null is never 0: pulled 10 with filtered_out null is not checked
    expect(countsConsistent({ pulled: 10, filtered_out: null, eligible: 3 })).toBe(true);
  });
});

describe("lacore status", () => {
  it("LA-U-015 MON-UNIT-002 status only moves forward; terminal never changes", () => {
    const all = ["running", "done", "partial", "failed", "skipped"];
    const allowed = all.flatMap((a) => all.filter((b) => canMove(a, b)).map((b) => `${a}->${b}`));
    expect(allowed.sort()).toEqual(all.map((b) => `running->${b}`).sort());
    expect(canMove("queued", "running")).toBe(true);
    expect(canMove("running", "queued")).toBe(false);
    expect(canMove("bogus", "done")).toBe(false);
  });
  it("LA-U-015 MON-UNIT-003 stalled at exactly LA_STALL_MINUTES without a heartbeat", () => {
    expect(displayStatus({ status: "running", heartbeat_at: ago(1799) }, NOW)).toBe("running");
    expect(displayStatus({ status: "running", heartbeat_at: ago(1800) }, NOW)).toBe("stalled");
    expect(displayStatus({ status: "failed", heartbeat_at: ago(2 * 86400) }, NOW)).toBe("failed");
    expect(displayStatus({ status: "running", heartbeat_at: null, started_at: ago(31 * 60) }, NOW)).toBe("stalled");
    expect(displayStatus({ status: "running", heartbeat_at: "garbage", started_at: ago(60) }, NOW)).toBe("running");
    expect(displayStatus({ status: "running" }, NOW)).toBe("running");
  });
});

describe("lacore stock, slots, bounce", () => {
  it("LA-U-016 MON-UNIT-004 stock level, stale flag and unsent text", () => {
    const fresh = ago(60);
    expect(stockView({ leads_left: 0, synced_at: fresh, threshold: 500 }, NOW).stock_level).toBe("empty");
    expect(stockView({ leads_left: 499, synced_at: fresh, threshold: 500 }, NOW).stock_level).toBe("low");
    expect(stockView({ leads_left: 500, synced_at: fresh, threshold: 500 }, NOW).stock_level).toBe("ok");
    expect(stockView({ leads_left: null, synced_at: fresh, threshold: 500 }, NOW)).toEqual(
      { stock_level: "unknown", stale: false, unsent_text: "—", unsent_capped: false });
    expect(stockView({ leads_left: 312, synced_at: ago(121 * 60), threshold: 500 }, NOW)).toMatchObject(
      { stock_level: "unknown", stale: true, unsent_text: "312" });
    expect(stockView({ leads_left: 312, synced_at: ago(120 * 60) }, NOW)).toMatchObject({ stock_level: "ok", stale: false });
    expect(stockView({ leads_left: 1500, leads_left_capped: 1, synced_at: fresh, threshold: 1500 }, NOW)).toEqual(
      { stock_level: "ok", stale: false, unsent_text: "1,500+", unsent_capped: true });
    // GAP-MON-1: no rule in Phase 1 -> never low
    expect(stockView({ leads_left: 3, synced_at: fresh, threshold: null }, NOW).stock_level).toBe("ok");
  });
  it("LA-U-016 MON-UNIT-005 tech-slot level is a share of the limit", () => {
    expect(LA_TECH_SLOT_LIMIT).toBe(190);
    expect(techSlotView(151).level).toBe("ok");
    expect(techSlotView(152).level).toBe("warn");
    expect(techSlotView(189).level).toBe("warn");
    expect(techSlotView(190).level).toBe("full");
    expect(techSlotView(191).level).toBe("full");
    expect(techSlotView(7).used_text).toBe("7 / 190");
    const lim = techSlotLimit("50");
    expect([techSlotView(39, lim).level, techSlotView(40, lim).level, techSlotView(50, lim).level]).toEqual(["ok", "warn", "full"]);
    expect(techSlotView(12, lim).used_text).toBe("12 / 50");
    for (const v of [null, "", "abc", "0", "-3", "2.5", undefined]) expect(techSlotLimit(v)).toBe(190);
  });
  it("MON-UNIT-006 bounce shows the lifetime rate labelled lifetime", () => {
    expect(bounceLifetimeView(21, 1000)).toEqual(
      { bounce_window: "lifetime", bounce_pct: null, bounce_text: "2.1% lifetime", bounce_level: "ok" });
    expect(bounceLifetimeView(0, 0)).toMatchObject({ bounce_text: "—", bounce_level: "unknown", bounce_pct: null });
    expect(bounceLifetimeView(null, null)).toMatchObject({ bounce_text: "—", bounce_level: "unknown" });
    expect(bounceLifetimeView(80, 1000).bounce_level).toBe("warn");
  });
  it("bounce 24h is judged from 300 sends on the exact ratio", () => {
    expect(bounce24hView(14, 1000)).toEqual({ bounce_window: "24h", bounce_pct: 1.4, bounce_text: "1.4% 24h", bounce_level: "ok" });
    expect(bounce24hView(7996, 100000).bounce_level).toBe("ok");
    expect(bounce24hView(24, 300).bounce_level).toBe("dead");
    expect(bounce24hView(150, 299).bounce_level).toBe("unknown");
    expect(bounce24hView(null, 300).bounce_level).toBe("unknown");
  });
});

describe("lacore labels and texts", () => {
  it("LA-U-022 MON-UNIT-007 every failure code has an English sentence", () => {
    const spec63 = ["engine_off", "stock_ok", "daily_cap_reached", "rule_disabled", "campaign_not_found",
      "campaign_not_active", "copy_variable_uncovered", "instantly_unconfigured", "stock_unavailable",
      "builtwith_unconfigured", "builtwith_auth", "builtwith_rate_limited", "builtwith_unavailable",
      "builtwith_bad_response", "tech_slots_exhausted", "source_exhausted", "no_eligible_leads", "dns_unavailable",
      "elv_unconfigured", "elv_auth", "elv_out_of_credits", "elv_timeout", "elv_unavailable", "elv_bad_response",
      "none_verified", "instantly_scope_missing", "instantly_rejected", "instantly_unavailable", "internal_error",
      "reporter_silent", "reported"];
    for (const code of [...spec63, ...FAILURE_CODES]) {
      const t = failureText(code);
      expect(t, code).toMatch(/^[A-Z].*\.$/);
      expect(t).not.toBe(code);
    }
    expect(failureText("elv_out_of_credits")).toBe("EmailListVerify refused the list: the account is out of credits.");
    expect(failureText("reporter_silent")).toContain("the loader stopped reporting");
    expect(failureText("reported", "disk full on host")).toBe("disk full on host");
    expect(failureText("my_custom_err", "disk full")).toBe("my_custom_err: disk full");
    expect(failureText("my_custom_err")).toBe("my_custom_err");
    expect(failureText("copy_variable_uncovered", "city")).toContain("does not fill: city");
    expect(failureText(null)).toBeNull();
  });
  it("labels MON-UNIT-011 origin, status, level, stage and filter reasons", () => {
    expect(["script", "agent", "engine"].map(originLabel)).toEqual(["Script", "Agent", "Outbound Deck"]);
    const st = ["done", "partial", "failed", "skipped", "running", "stalled"];
    expect(st.map(statusLabel)).toEqual(["Done", "Partial", "Failed", "Skipped", "Running", "Stalled"]);
    expect(st.map(statusLevel)).toEqual(["ok", "warn", "dead", "muted", "live", "warn"]);
    expect(["pulling", "filtering", "verifying", "loading", "preflight"].map(stageLabel))
      .toEqual(["Pulling", "Filtering", "Verifying", "Loading", "Preflight"]);
    expect(filterReasonLabel("duplicate_domain")).toBe("Already loaded before (same domain)");
    expect(filterReasonLabel("country")).toBe("Outside the demo countries");
    expect(filterReasonLabel("my_reason")).toBe("my_reason");
    expect(filterReasonLabel("constructor")).toBe("constructor");
    expect(stageLabel(null)).toBeNull();
    expect(stageLabel("warp")).toBe("warp");
    expect(statusLevel("nope")).toBe("muted");
    expect(triggerLabel("stock_low")).toBe("Stock low");
    expect(breakdownRows({ country: 610, duplicate_domain: 1492, a_tie: 610 })).toEqual([
      { reason: "duplicate_domain", label: "Already loaded before (same domain)", count: 1492 },
      { reason: "a_tie", label: "a_tie", count: 610 },
      { reason: "country", label: "Outside the demo countries", count: 610 },
    ]);
  });
  it("duration MON-UNIT-010 duration, age and Pacific-time texts", () => {
    const t0 = "2026-12-04T02:05:00Z";
    const plus = (s: number) => new Date(Date.parse(t0) + s * 1000).toISOString();
    expect([252, 1484, 9660, 8].map((s) => durationText(t0, plus(s)))).toEqual(["4 min 12 s", "24 min 44 s", "2 h 41 min", "8 s"]);
    expect(durationText(t0, plus(-5))).toBe("—");
    expect(durationText(t0, null)).toBe("—");
    expect(ptDateTimeText(t0)).toBe("Dec 3, 6:05 PM PT");
    expect(ptDateTimeText("2026-07-04T19:30:00Z")).toBe("Jul 4, 12:30 PM PT");
    expect(ptClockText("2026-12-04T02:05:07Z")).toBe("6:05:07 PM");
    expect(ptDateTimeText("bad")).toBeNull();
    expect(ageText(ago(12 * 60), NOW)).toBe("12 min ago");
    expect(ageText(ago(3 * 3600), NOW)).toBe("3 h ago");
    expect(ageText(null, NOW)).toBeNull();
    expect(countriesText(["US", "CA", "GB"])).toBe("US, CA, GB");
    expect(countriesText(Array(18).fill("US"))).toBe("18 countries");
  });
});

describe("lacore ingest validation", () => {
  const base = { run_key: "bw-topup-2026-12-03T21:00:07Z", status: "done" };
  const field = (extra: Record<string, unknown>) => {
    const r = validateIngest({ ...base, ...extra });
    return r.ok ? null : r.field;
  };
  it("ingest validation MON-UNIT-009 defaults on a minimal body", () => {
    const r = validateIngest(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.run).toMatchObject({ origin: "script", source: "other", stage: null, reporter: null, brand: null,
      technologies: [], countries: [], filter_breakdown: null, verify_breakdown: null, load_breakdown: null,
      failure_code: null, started_at: null, finished_at: null });
    expect(Object.values(r.run.counts).every((v) => v === null)).toBe(true);
    const f = validateIngest({ ...base, status: "failed" });
    expect(f.ok && f.run.failure_code).toBe("reported");
  });
  it("ingest validation MON-UNIT-009 names the first bad field at each boundary", () => {
    expect(validateIngest(null)).toEqual({ ok: false, field: "body" });
    expect(validateIngest([])).toEqual({ ok: false, field: "body" });
    expect(field({ run_key: "a".repeat(128) })).toBeNull();
    expect(field({ run_key: "a".repeat(129) })).toBe("run_key");
    expect(field({ run_key: "" })).toBe("run_key");
    expect(field({ run_key: "has space" })).toBe("run_key");
    expect(field({ run_key: "la_01JE8Q" })).toBe("run_key");
    expect(field({ run_key: undefined })).toBe("run_key");
    expect(field({ status: "queued" })).toBe("status");
    expect(field({ status: "stalled" })).toBe("status");
    expect(field({ origin: "engine" })).toBe("origin");
    expect(field({ origin: "agent" })).toBeNull();
    expect(field({ reporter: "r".repeat(120) })).toBeNull();
    expect(field({ reporter: "r".repeat(121) })).toBe("reporter");
    expect(field({ campaign_id: "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424" })).toBeNull();
    expect(field({ campaign_id: "3f6c" })).toBe("campaign_id");
    expect(field({ brand: "bryt" })).toBe("brand");
    expect(field({ source: "apollo" })).toBe("source");
    expect(field({ technologies: Array.from({ length: 20 }, (_, i) => `T${i}`) })).toBeNull();
    expect(field({ technologies: Array.from({ length: 21 }, (_, i) => `T${i}`) })).toBe("technologies");
    expect(field({ technologies: ["x".repeat(81)] })).toBe("technologies");
    expect(field({ countries: Array(40).fill("US") })).toBeNull();
    expect(field({ countries: Array(41).fill("US") })).toBe("countries");
    expect(field({ countries: ["USA"] })).toBe("countries");
    expect(field({ counts: { pulled: 10_000_000 } })).toBeNull();
    expect(field({ counts: { pulled: 10_000_001 } })).toBe("counts.pulled");
    expect(field({ counts: { loaded: -1 } })).toBe("counts.loaded");
    expect(field({ counts: { verified: 1.5 } })).toBe("counts.verified");
    expect(field({ counts: { eligible: "12" } })).toBe("counts.eligible");
    const fb = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`r${i}`, i]));
    expect(field({ filter_breakdown: fb(30) })).toBeNull();
    expect(field({ filter_breakdown: fb(31) })).toBe("filter_breakdown");
    expect(field({ filter_breakdown: { "Bad-Key": 1 } })).toBe("filter_breakdown");
    expect(field({ filter_breakdown: { ["a".repeat(41)]: 1 } })).toBe("filter_breakdown");
    // Task 8 (additive): verify / Instantly-skip breakdowns, same shape rules.
    for (const k of ["verify_breakdown", "load_breakdown"]) {
      expect(field({ [k]: fb(30) })).toBeNull();
      expect(field({ [k]: fb(31) })).toBe(k);
      expect(field({ [k]: [1] })).toBe(k);
      expect(field({ [k]: { ok: -1 } })).toBe(k);
    }
    const vb = validateIngest({ ...base, verify_breakdown: { ok: 3 }, load_breakdown: { in_blocklist: 2 } });
    expect(vb.ok && [vb.run.verify_breakdown, vb.run.load_breakdown]).toEqual([{ ok: 3 }, { in_blocklist: 2 }]);
    expect(field({ failure_code: "a".repeat(60) })).toBeNull();
    expect(field({ failure_code: "a".repeat(61) })).toBe("failure_code");
    expect(field({ failure_code: "Bad Code" })).toBe("failure_code");
    // first bad field in table order wins
    expect(field({ status: "nope", counts: { pulled: -1 } })).toBe("status");
  });
  it("ingest validation normalises values and ignores unknown keys", () => {
    const r = validateIngest({ ...base, stage: "preflight", countries: ["gb", "GB", "us"], extra: { x: 1 },
      technologies: [" Shopify ", "Shopify"], failure_reason: "x".repeat(900) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.run.stage).toBeNull();
    expect(r.run.countries).toEqual(["GB", "US"]);
    expect(r.run.technologies).toEqual(["Shopify"]);
    expect(r.run.failure_reason).toHaveLength(500);
    expect(validateIngest({ ...base, stage: "warp" }).ok).toBe(true);
  });
  it("ingest validation GAP-MON-7 malformed timestamps become null, never a refusal", () => {
    const r = validateIngest({ ...base, started_at: "yesterday", finished_at: "2026-13-40" });
    expect(r.ok && [r.run.started_at, r.run.finished_at]).toEqual([null, null]);
    expect(parseIso("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseIso("2026-12-03T21:00:07Z")).toBe("2026-12-03T21:00:07.000Z");
    expect(parseIso("2026-12-03T13:00:07-08:00")).toBe("2026-12-03T21:00:07.000Z");
    expect(parseIso(12345)).toBeNull();
  });
});

describe("lacore Slack texts", () => {
  const BASE = "https://outbound-deck.example/";
  const r4809: LaSlackRun = { id: 4809, origin: "engine", rule_name: "CloudPeak · Shopify + Woo",
    campaign_name: "LEGACY · CloudPeak · BuiltWith", stage: "verifying", failure_code: "elv_out_of_credits",
    counts: { pulled: 3900, filtered_out: 2688, verified: null, loaded: 0 } };
  const r4806: LaSlackRun = { id: 4806, origin: "agent", reporter: "jethatch/lead-loader",
    campaign_name: "LEGACY · Inlume · BuiltWith", stage: "loading", failure_code: "instantly_rejected",
    counts: { pulled: 1800, filtered_out: 1150, verified: 512, loaded: 300 } };
  const r4807: LaSlackRun = { id: 4807, origin: "script", reporter: "leadgen-host/sl_load.py",
    campaign_name: "LEGACY · CloudPeak · Store Leads", stage: null, failure_code: "reporter_silent",
    counts: { pulled: 6000 } };
  it("LA-U-023 MON-UNIT-008 failed / partial / silent texts match the five-line format", () => {
    expect(failSlackText(r4809, BASE)).toBe([
      ":x: *Lead load failed* — LEGACY · CloudPeak · BuiltWith",
      "Run #4809 · Outbound Deck rule “CloudPeak · Shopify + Woo” · stage: Verifying",
      "Reason: EmailListVerify refused the list: the account is out of credits. (elv_out_of_credits)",
      "Pulled 3,900 · Filtered out 2,688 · Verified — · Loaded 0",
      "https://outbound-deck.example/lead-automation?run=4809",
    ].join("\n"));
    expect(partialSlackText(r4806, BASE)).toBe([
      ":warning: *Lead load partly failed* — LEGACY · Inlume · BuiltWith",
      "Run #4806 · Agent jethatch/lead-loader · stage: Loading",
      "Reason: Instantly refused a chunk of leads. (instantly_rejected)",
      "Pulled 1,800 · Filtered out 1,150 · Verified 512 · Loaded 300",
      "https://outbound-deck.example/lead-automation?run=4806",
    ].join("\n"));
    expect(failSlackText(r4807, BASE)).toBe([
      ":x: *Lead load failed* — LEGACY · CloudPeak · Store Leads",
      "Run #4807 · Script leadgen-host/sl_load.py",
      "Reason: No report for 6 hours: the loader stopped reporting. (reporter_silent)",
      "Pulled 6,000 · Filtered out — · Verified — · Loaded —",
      "https://outbound-deck.example/lead-automation?run=4807",
    ].join("\n"));
  });
  it("LA-U-023 AD-12 link line omitted when APP_BASE_URL is unset", () => {
    for (const b of [undefined, null, "", "  "]) {
      const t = failSlackText(r4809, b);
      expect(t.split("\n")).toHaveLength(4);
      expect(t).not.toContain("lead-automation?run");
    }
  });
  it("LA-U-023 user data is slackEscape()d", () => {
    const t = failSlackText({ ...r4807, campaign_name: "A <b> & C\nX", reporter: "<!channel>",
      failure_code: "my_err", failure_reason: "x > y\nz" }, BASE);
    expect(t.split("\n")[0]).toBe(":x: *Lead load failed* — A &lt;b&gt; &amp; C X");
    expect(t.split("\n")[1]).toBe("Run #4807 · Script &lt;!channel&gt;");
    expect(t.split("\n")[2]).toBe("Reason: my_err: x &gt; y z (my_err)");
    expect(t.split("\n")).toHaveLength(5);
  });
  it("ENG-UNIT-020 auto-disable text and alert rule", () => {
    expect(autoDisableSlackText({ rule_name: "CloudPeak · Shopify + Woo", campaign_name: "LEGACY · CloudPeak · BuiltWith",
      cause: { kind: "bounce", pct: 8.6 } }, BASE)).toBe([
      ":octagonal_sign: *Lead rule auto-disabled* — CloudPeak · Shopify + Woo",
      "Campaign LEGACY · CloudPeak · BuiltWith: bounce rate 8.6% (limit 8%).",
      "The rule will not run again until an admin re-enables it.",
      "https://outbound-deck.example/lead-automation",
    ].join("\n"));
    expect(autoDisableSlackText({ rule_name: "A <b>", campaign_name: null, cause: { kind: "failures", count: 3, code: "elv_auth" } }))
      .toBe(":octagonal_sign: *Lead rule auto-disabled* — A &lt;b&gt;\nCampaign Unknown campaign: 3 failed runs in a row (last: elv_auth).\nThe rule will not run again until an admin re-enables it.");
    expect([alertWanted("failed", null), alertWanted("partial", "x"), alertWanted("partial", null),
      alertWanted("done", "x"), alertWanted("skipped", "stock_ok")]).toEqual([true, true, false, false, false]);
  });
});

describe("lacore task 3 helpers", () => {
  it("LA-ING-017 techPeriod renews on bw_period_day (default 1, out of range -> 1)", () => {
    const d = new Date("2026-12-04T12:00:00Z");
    expect(techPeriod(d, null)).toEqual({ period_start: "2026-12-01", period_end: "2026-12-31" });
    expect(techPeriod(d, "5")).toEqual({ period_start: "2026-11-05", period_end: "2026-12-04" });
    expect(techPeriod(new Date("2026-12-05T00:00:00Z"), 5)).toEqual({ period_start: "2026-12-05", period_end: "2027-01-04" });
    expect(techPeriod(new Date("2027-01-02T00:00:00Z"), 10).period_start).toBe("2026-12-10");
    expect(techPeriod(d, "31").period_start).toBe("2026-12-01");
    expect(techPeriod(d, "x").period_start).toBe("2026-12-01");
  });

  it("LA-ING-011 laBrandOf maps sdr_cold_campaigns.brand to the run vocabulary", () => {
    expect(laBrandOf("CloudPeak")).toBe("cloudpeak");
    expect(laBrandOf("Inlume")).toBe("inlume");
    expect(laBrandOf("Pelican")).toBe("pelicaniq");
    expect(laBrandOf("Other")).toBeNull();
    expect(laBrandOf(null)).toBeNull();
  });
});

describe("read API helpers (task 5)", () => {
  it("daysLeftText: runway from the 7-day pace; unknown stock or no pace -> em dash", () => {
    expect(daysLeftText(312, 100)).toBe("3 days");
    expect(daysLeftText(150, 100)).toBe("1 day");
    expect(daysLeftText(50, 100)).toBe("<1 day");
    expect(daysLeftText(0, 100)).toBe("<1 day");
    expect(daysLeftText(15000, 1)).toBe("15,000 days");
    expect(daysLeftText(null, 100)).toBe("—");
    expect(daysLeftText(312, 0)).toBe("—");
    expect(daysLeftText(312, null)).toBe("—");
  });

  it("verifyRows: largest first, ties by result", () => {
    expect(verifyRows({ unknown: 40, ok: 1012, ok_for_all: 141, email_disabled: 40 })).toEqual([
      { result: "ok", count: 1012 }, { result: "ok_for_all", count: 141 },
      { result: "email_disabled", count: 40 }, { result: "unknown", count: 40 },
    ]);
    expect(verifyRows(null)).toEqual([]);
  });

  it("countsSentence / eventText: one timeline line per event kind; unknown shapes never throw", () => {
    expect(countsSentence({ pulled: 4200, eligible: 1290, verified: null })).toBe("4,200 pulled, 1,290 eligible.");
    expect(countsSentence({})).toBe("");
    expect(eventText("created", { reporter: "lg_refill.py", counts: {} })).toBe("Run reported by lg_refill.py.");
    expect(eventText("created", { counts: { pulled: 5 } })).toBe("Run reported. 5 pulled.");
    expect(eventText("reported", { counts: { pulled: 4200 } })).toBe("4,200 pulled.");
    expect(eventText("reported", { counts: {} })).toBe("Progress reported.");
    expect(eventText("finished", { status: "done", counts: { loaded: 968, skipped_existing: 44 } }))
      .toBe("Done. 968 loaded, 44 already in the workspace.");
    expect(eventText("finished", { status: "failed", failure_code: "reporter_silent" })).toContain("stopped reporting");
    expect(eventText("alert", { result: "sent", http: 200, attempts: 1 })).toBe("Slack alert sent.");
    expect(eventText("alert", { result: "retry", http: 503, attempts: 1 })).toBe("Slack alert failed (HTTP 503): will retry.");
    expect(eventText("alert", { result: "dead", http: 404 })).toBe("Slack alert gave up (HTTP 404).");
    expect(eventText("alert", { result: "unconfigured" })).toBe("No Slack webhook is set: the alert was not sent.");
    expect(eventText("stage", { stage: "pulling" })).toBe("Pulling started.");
    expect(eventText("stage", { text: "Pulling Shopify · US" })).toBe("Pulling Shopify · US");
    expect(eventText("whatever", null)).toBe("whatever");
  });
});

describe("lacore page texts (task 6)", () => {
  const now = new Date("2026-12-03T21:00:00.000Z");
  it("LA-U-030 stalled sentence by origin, stalled tile text, period text, window labels", () => {
    expect(stalledNote("script", "2026-12-03T18:19:00.000Z", now)).toBe("No report from the loader for 2 h 41 min. It will be marked failed after 6 h.");
    expect(stalledNote("agent", "2026-12-03T20:29:00.000Z", now)).toBe("No report from the loader for 31 min. It will be marked failed after 6 h.");
    expect(stalledNote("engine", "2026-12-03T20:20:00.000Z", now)).toBe("No progress for 40 min.");
    expect(stalledTileText("2026-12-03T18:19:00.000Z", now)).toBe("no report for 2 h 41 min");
    expect(stalledTileText(null, now)).toBeNull();
    expect(periodText("2026-12-01", "2026-12-31")).toBe("Dec 1 – Dec 31");
    expect(periodText("2026-11-15", "2026-12-14")).toBe("Nov 15 – Dec 14");
    expect([windowText(1), windowText(7), windowText(30)]).toEqual(["24 h", "7 days", "30 days"]);
    expect(windowOptions().map((o) => o.label)).toEqual(["Last 24 hours", "Last 7 days", "Last 30 days"]);
  });
});

describe("lacore run detail labels (task 7)", () => {
  it("LA-U-031 (MON-UX-E-004/005): verify labels, Instantly skip rows and text, origin text", () => {
    expect(verifyResultLabel("ok")).toBe("ok — loaded or ready");
    expect(verifyResultLabel("ok_for_all")).toBe("ok_for_all (catch-all) — not loaded");
    expect(verifyResultLabel("weird_code")).toBe("weird_code");
    const load = { in_blocklist: 9, duplicated_leads: 31, invalid_email_count: 4, duplicate_email_count: 0 };
    expect(loadRows(load).map((r) => [r.key, r.count])).toEqual([["duplicated_leads", 31], ["in_blocklist", 9], ["invalid_email_count", 4]]);
    expect(loadText(load)).toBe("31 duplicates · 9 on block list · 4 invalid");
    expect(loadText({ duplicated_leads: 0 })).toBeNull();
    expect(loadText(null)).toBeNull();
    expect(loadRows({ new_counter: 2 })).toEqual([{ key: "new_counter", label: "new_counter", count: 2 }]);
    expect(originText("engine", null)).toBe("Outbound Deck (automation engine)");
    expect(originText("script", "leadgen-host/sl_load.py")).toBe("Script · leadgen-host/sl_load.py");
    expect(originText("agent", null)).toBe("Agent");
  });
});

describe("TASK-004-024 follow-ups (LA-FU-U-*)", () => {
  const BASE = "https://outbound-deck.example/";
  const r4807: LaSlackRun = { id: 4807, origin: "script", reporter: null, campaign_name: "C", stage: null,
    failure_code: null, counts: {} };
  it("LA-FU-U-001 redactSecrets strips URLs and credential values, keeps plain text", async () => {
    const { redactSecrets } = await import("../lacore");
    expect(redactSecrets("GET https://x.test/a?KEY=abc failed")).toBe("GET <url> failed");
    expect(redactSecrets("/lists?api_key=k1&TECH=x")).toBe("/lists?api_key=<redacted>&TECH=x");
    expect(redactSecrets("token=t1 secret: s2 password='p3' passwd=p4")).toBe(
      "token=<redacted> secret=<redacted> password=<redacted>' passwd=<redacted>"); // closing quote kept, as in la_report.py
    expect(redactSecrets("Authorization: Bearer abc.def")).not.toMatch(/abc\.def/);
    expect(redactSecrets("bearer xyz")).toMatch(/^Bearer[ =]<redacted>$/);
    expect(redactSecrets("ELV said no: 12 invalid")).toBe("ELV said no: 12 invalid");
  });
  it("LA-FU-U-002 validateIngest redacts failure_reason before the 500-char cap", () => {
    const long = "x".repeat(495) + " token=abcdefghij";
    const v = validateIngest({ run_key: "k", status: "failed", failure_reason: long });
    expect(v.ok && v.run.failure_reason).toBe("x".repeat(495) + " toke");
    const u = validateIngest({ run_key: "k", status: "failed", failure_reason: "see http://h.test/?key=1" });
    expect(u.ok && u.run.failure_reason).toBe("see <url>");
  });
  it("LA-FU-U-003 clampStartedAt keeps [now-24h, now+5min], else now", async () => {
    const { clampStartedAt } = await import("../lacore");
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    expect(clampStartedAt(at(-24 * 3_600_000), NOW)).toBe(at(-24 * 3_600_000));
    expect(clampStartedAt(at(-24 * 3_600_000 - 1), NOW)).toBe(NOW.toISOString());
    expect(clampStartedAt(at(5 * 60_000), NOW)).toBe(at(5 * 60_000));
    expect(clampStartedAt(at(5 * 60_000 + 1), NOW)).toBe(NOW.toISOString());
    expect(clampStartedAt(null, NOW)).toBe(NOW.toISOString());
  });
  it("LA-FU-U-004 lead411 and recycled are valid sources with labels", async () => {
    const { sourceLabel } = await import("../lacore");
    for (const [s, l] of [["lead411", "Lead411"], ["recycled", "Recycled"]]) {
      const v = validateIngest({ run_key: "k", status: "done", source: s });
      expect(v.ok && v.run.source).toBe(s);
      expect(sourceLabel(s)).toBe(l);
    }
    expect(validateIngest({ run_key: "k", status: "done", source: "apollo" })).toEqual({ ok: false, field: "source" });
  });
  it("LA-FU-U-005 Slack free text cannot render mrkdwn; snake_case codes stay readable", () => {
    const t = failSlackText({ ...r4807, campaign_name: "*Big* _sale_ ~x~ `y`", reporter: "bw_topup.py",
      failure_code: "loader_exception", failure_reason: "*boom*" }, BASE).split("\n");
    expect(t[0]).toBe(":x: *Lead load failed* — ∗Big∗ ˍsaleˍ ∼x∼ ˋyˋ");
    expect(t[1]).toBe("Run #4807 · Script bw_topup.py");
    expect(t[2]).toBe("Reason: loader_exception: ∗boom∗ (loader_exception)");
  });
});

// -- Phase 2 lead rules (task 12): ENG-UNIT-001..020, 022 ---------------------

const ROWS: LaCategoryRows = {
  Retail: { explanation: "shops like yours", services: "store security", examples: "checkout, admin" },
  "Home & Garden": { explanation: "garden stores", services: "site checks", examples: "plugins" },
  Gambling: { explanation: "x", services: "y", examples: "z" },
};
const CTX: LaFilterCtx = {
  brand: "cloudpeak", rule: { countries: ["US", "CA", "GB", "IE"] }, categories: ROWS, low_fit: ["gambling"],
};
const ct = (email: string, name = "", title = "", first_name = ""): LaContact =>
  ({ email, name, title, first_name: first_name || (name ? name.split(" ")[0] : "") });
const rec = (o: Partial<LaBwRecord> = {}): LaBwRecord => ({
  domain: "acme.example", country_raw: "US", company: "Acme", vertical: "Retail", city: "",
  contacts: [ct("jane@acme.example", "Jane Doe", "Owner")], ...o,
});

describe("lacore lead rules (task 12)", () => {
  it("ENG-UNIT-001 LA-U-001 brand and profile come from a LEGACY campaign name", () => {
    expect(laBrandFromCampaign("LEGACY · CloudPeak · X")).toEqual({ brand: "cloudpeak", profile: "westpeak" });
    expect(laBrandFromCampaign("LEGACY · Inlume · BuiltWith")).toEqual({ brand: "inlume", profile: "inlume" });
    expect(laBrandFromCampaign("LEGACY · Pelican · Store Leads")).toEqual({ brand: "pelicaniq", profile: "plq" });
    for (const n of ["LEGACY · Bryt · X", "LEGACY · SalesCanyon · X", "NEW · CloudPeak · X", "CloudPeak", "", null]) {
      expect(laBrandFromCampaign(n), String(n)).toBeNull();
    }
    expect(JSON.stringify(laBrandFromCampaign("LEGACY · Pelican · X"))).not.toContain("workspace");
  });

  it("ENG-UNIT-002 LA-U-002 18 demo countries, GB <-> UK, lower case, XX refused", () => {
    expect([...types.LA_DEMO_COUNTRIES].sort()).toEqual(
      ["AT", "BE", "CA", "CH", "DE", "DK", "ES", "FI", "FR", "GB", "IE", "IT", "LU", "NL", "NO", "PT", "SE", "US"]);
    expect([...types.LA_ENGLISH_COUNTRIES]).toEqual(["US", "CA", "GB", "IE"]);
    expect([toBuiltWithCountry("GB"), toBuiltWithCountry("gb"), toBuiltWithCountry("de"), toBuiltWithCountry("XX")])
      .toEqual(["UK", "UK", "DE", null]);
    expect([fromBuiltWithCountry("UK"), fromBuiltWithCountry("us"), fromBuiltWithCountry(""), fromBuiltWithCountry("USA")])
      .toEqual(["GB", "US", null, null]);
    expect([demoCountry("gb"), demoCountry("UK"), demoCountry("XX"), demoCountry(1)]).toEqual(["GB", "GB", null, null]);
  });

  it("ENG-UNIT-003 LA-U-003 lead country: top-level Country, then ccTLD, else unknown", () => {
    expect(leadCountry({ domain: "acme.example", country_raw: "UK" })).toBe("GB");
    expect(leadCountry({ domain: "shop.co.uk", country_raw: "" })).toBe("GB");
    expect(leadCountry({ domain: "x.de", country_raw: "" })).toBe("DE");
    expect(leadCountry({ domain: "x.com", country_raw: "" })).toBeNull();
    expect(leadCountry({ domain: "x.io", country_raw: " " })).toBeNull();
    // META.Country is ignored: the mapper reads only the top-level field.
    const r = bwRecord({ D: "acme.de", Country: "FR", META: { Country: "DE", Emails: [] } });
    expect(leadCountry(r)).toBe("FR");
    expect(leadCountry(bwRecord({ D: "acme.com", META: { Country: "DE" } }))).toBeNull();
    expect(filterRecord(rec({ domain: "x.com", country_raw: "" }), CTX)).toEqual({ ok: false, reason: "country_unknown" });
  });

  it("ENG-UNIT-004 LA-U-004 free-mail uses czcore's PERSONAL_DOMAIN object", () => {
    expect(LA_FREE_MAIL_RE === PERSONAL_DOMAIN).toBe(true);
    for (const e of ["a@gmail.com", "b@outlook.com", "c@gmx.de"]) {
      expect(isFreeMail(e), e).toBe(true);
      expect(filterRecord(rec({ contacts: [ct(e, "Jane")] }), CTX)).toEqual({ ok: false, reason: "free_mail" });
    }
    expect(isFreeMail("jane@acme.example")).toBe(false);
    expect(isFreeMail("jane@mail.acme.example", "acme.example")).toBe(false);
  });

  it("ENG-UNIT-005 LA-U-005 only addresses on the site's own domain or a sub-domain", () => {
    expect(normDomain("https://www.acme.com/")).toBe("acme.com");
    expect(normDomain("WWW.Acme.com.:8080/x?y")).toBe("acme.com");
    expect(normDomain("not a domain")).toBe("");
    expect(onOwnDomain("jane@acme.com", "acme.com")).toBe(true);
    expect(onOwnDomain("jane@mail.acme.com", "acme.com")).toBe(true);
    expect(onOwnDomain("jane@agency.io", "acme.com")).toBe(false);
    expect(onOwnDomain("jane@notacme.com", "acme.com")).toBe(false);
    const on = (email: string) => filterRecord(rec({ domain: "https://www.acme.com/", contacts: [ct(email, "Jane")] }), CTX);
    expect(on("jane@acme.com").ok).toBe(true);
    expect(on("jane@mail.acme.com").ok).toBe(true);
    expect(on("jane@agency.io")).toEqual({ ok: false, reason: "off_domain_email" });
    expect(on("jane@notacme.com")).toEqual({ ok: false, reason: "off_domain_email" });
  });

  it("ENG-UNIT-006 LA-U-006 contact pick: owner > named > personal > role, ties alphabetical", () => {
    const owner = ct("zed@acme.example", "Zed Ray", "Founder & CEO");
    const named = ct("amy@acme.example", "Amy Lee", "Marketing");
    const personal = ct("bob.k@acme.example");
    const role = ct("info@acme.example");
    const free = ct("boss@gmail.com", "Boss Man", "Owner");
    const all = [role, personal, named, owner, free];
    expect(selectContact(all, "acme.example")?.email).toBe("zed@acme.example");
    expect(selectContact([...all].reverse(), "acme.example")?.email).toBe("zed@acme.example");
    expect(selectContact([role, personal, named], "acme.example")?.email).toBe("amy@acme.example");
    expect(selectContact([role, personal], "acme.example")?.email).toBe("bob.k@acme.example");
    expect(selectContact([role, ct("hello@acme.example")], "acme.example")?.email).toBe("hello@acme.example");
    expect(selectContact([ct("b@acme.example", "Bo X"), ct("a@acme.example", "Al Y")], "acme.example")?.email).toBe("a@acme.example");
    expect(selectContact([free], "acme.example")).toBeNull();
    // Emails[] as strings or objects, plus Names[]; same address merged.
    const r = bwRecord({ D: "acme.example", Country: "US", META: {
      CompanyName: " Acme  Ltd ", Vertical: "Retail", Extra: { x: 1 },
      Emails: ["info@acme.example", { Email: "Zed@Acme.example" }, 7, null, "not-an-email"],
      Names: [{ Name: "Zed Ray", Type: "Owner", Email: "zed@acme.example" }],
    } });
    expect(r.company).toBe("Acme Ltd");
    expect(r.contacts).toEqual([
      { email: "info@acme.example", name: "", first_name: "", title: "" },
      { email: "zed@acme.example", name: "Zed Ray", first_name: "Zed", title: "Owner" },
    ]);
    const a = filterRecord(r, CTX);
    const b = filterRecord({ ...r, contacts: [...r.contacts].reverse() }, CTX);
    expect(a.ok && a.lead.email).toBe("zed@acme.example");
    expect(b).toEqual(a);
    expect(bwRecord({ D: "acme-shop.example" }).company).toBe("Acme Shop");
    expect(bwRecord(null)).toEqual({ domain: "", country_raw: "", company: "", vertical: "", city: "", contacts: [] });
  });

  it("ENG-UNIT-007 LA-U-007 nameless leads load unless the rule requires a first name", () => {
    const nameless = rec({ contacts: [ct("jane.doe@acme.example")] });
    const off = filterRecord(nameless, CTX);
    expect(off.ok).toBe(true);
    expect(off.ok && off.lead.first_name).toBe("");
    expect(filterRecord(nameless, { ...CTX, rule: { ...CTX.rule, require_first_name: false } }).ok).toBe(true);
    expect(filterRecord(nameless, { ...CTX, rule: { ...CTX.rule, require_first_name: true } }))
      .toEqual({ ok: false, reason: "no_first_name" });
    expect(bwRecord({ D: "acme.example", META: { Emails: ["jane.doe@acme.example"] } }).contacts[0].first_name).toBe("");
    expect(validateRule({ name: "R", campaign_id: "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424", technologies: ["Shopify"],
      countries: ["US"], min_unsent: 1, daily_cap: 1 })).toMatchObject({ ok: true, rule: { require_first_name: false } });
  });

  it("ENG-UNIT-008 LA-U-008 category table fills variables; blank / unknown vertical excluded", () => {
    expect(categoryVars(ROWS, "Retail")).toEqual(ROWS.Retail);
    expect(categoryVars(ROWS, "  retail ")).toEqual(ROWS.Retail);
    expect(categoryVars(ROWS, "home  &  GARDEN")).toEqual(ROWS["Home & Garden"]);
    expect(categoryVars(ROWS, "")).toBeNull();
    expect(categoryVars(ROWS, "Aerospace")).toBeNull();
    expect(categoryVars(undefined, "Retail")).toBeNull();
    const v = categoryVars(ROWS, "Retail")!;
    v.services = "changed";
    expect(ROWS.Retail.services).toBe("store security");
    expect(filterRecord(rec({ vertical: "" }), CTX)).toEqual({ ok: false, reason: "unmapped_category" });
    expect(filterRecord(rec({ vertical: "Aerospace" }), CTX)).toEqual({ ok: false, reason: "unmapped_category" });
    const ok = filterRecord(rec({ vertical: " RETAIL" }), CTX);
    expect(ok.ok && ok.lead.vars).toEqual(ROWS.Retail);
  });

  it("ENG-UNIT-009 LA-U-009 low-fit verticals are excluded for CloudPeak only", () => {
    expect(isLowFit("cloudpeak", " Gambling ", ["gambling"])).toBe(true);
    expect(isLowFit("inlume", "Gambling", ["gambling"])).toBe(false);
    expect(isLowFit("pelicaniq", "Gambling", ["gambling"])).toBe(false);
    const g = rec({ vertical: "Gambling" });
    expect(filterRecord(g, CTX)).toEqual({ ok: false, reason: "low_fit" });
    expect(filterRecord(g, { ...CTX, brand: "inlume" }).ok).toBe(true);
    expect(filterRecord(g, { ...CTX, brand: "pelicaniq" }).ok).toBe(true);
  });

  it("ENG-UNIT-010 LA-U-010 Microsoft-hosted MX from all three host patterns", () => {
    expect(mxClass(["acme-com.mail.protection.outlook.com"])).toBe("microsoft");
    expect(mxClass(["x.olc.protection.outlook.com"])).toBe("microsoft");
    expect(mxClass(["x.mx.microsoft"])).toBe("microsoft");
    expect(mxClass(["aspmx.l.google.com"])).toBe("other");
    expect(mxClass([])).toBe("unknown");
    expect(mxClass(null)).toBe("unknown");
    expect(mxClass(["aspmx.l.google.com", "ACME-COM.MAIL.PROTECTION.OUTLOOK.COM."])).toBe("microsoft");
    expect(mxClass(["outlook.com.evil.example", "mx.microsoft.example"])).toBe("other");
  });

  it("ENG-UNIT-011 LA-U-011 MX rules exclude for CloudPeak and PelicanIQ, never Inlume", () => {
    const out: (string | null)[] = [];
    for (const b of ["cloudpeak", "pelicaniq", "inlume"] as const) {
      for (const c of ["microsoft", "unknown", "other"] as const) out.push(mxVerdict(b, c));
    }
    expect(out).toEqual(["microsoft_mx", "mx_unknown", null, "microsoft_mx", "mx_unknown", null, null, null, null]);
    expect(mxVerdict("cloudpeak", null)).toBe("mx_unknown");
    expect([needsMx("cloudpeak"), needsMx("pelicaniq"), needsMx("inlume")]).toEqual([true, true, false]);
  });

  it("ENG-UNIT-012 LA-U-012 a record is counted once, under the first rule it fails", () => {
    expect(LA_FILTER_ORDER).toEqual(["no_domain", "country", "no_email", "free_mail", "off_domain_email",
      "no_first_name", "unmapped_category", "low_fit", "blocklisted", "duplicate_domain"]);
    const ctx: LaFilterCtx = { ...CTX, rule: { countries: ["US"], require_first_name: true },
      isBlocklisted: (d) => d === "blocked.example", isDuplicate: (d) => d === "old.example" };
    const pairs: [LaBwRecord, string][] = [
      [rec({ domain: "", country_raw: "FR" }), "no_domain"],
      [rec({ country_raw: "FR", contacts: [] }), "country"],
      [rec({ contacts: [] }), "no_email"],
      [rec({ contacts: [ct("x@gmail.com")] }), "free_mail"],
      [rec({ contacts: [ct("x@agency.example")], vertical: "" }), "off_domain_email"],
      [rec({ contacts: [ct("x@acme.example")], vertical: "" }), "no_first_name"],
      [rec({ vertical: "Gambling-ish" }), "unmapped_category"],
      [rec({ domain: "blocked.example", contacts: [ct("a@blocked.example", "Al")], vertical: "Gambling" }), "low_fit"],
      [rec({ domain: "blocked.example", contacts: [ct("a@blocked.example", "Al")] }), "blocklisted"],
      [rec({ domain: "old.example", contacts: [ct("a@old.example", "Al")] }), "duplicate_domain"],
      [rec({ country_raw: "FR", contacts: [ct("x@gmail.com")], vertical: "Gambling" }), "country"],
    ];
    for (const [r, want] of pairs) expect(filterRecord(r, ctx), want).toEqual({ ok: false, reason: want });
    const keep = rec();
    const batch = filterRecords([...pairs.map(([r]) => r), keep, rec({ contacts: [ct("b@acme.example", "Bo")] })], ctx);
    expect(batch.candidates.map((c) => c.email)).toEqual(["jane@acme.example"]);
    expect(batch.breakdown).toEqual({ no_domain: 1, country: 2, no_email: 1, free_mail: 1, off_domain_email: 1,
      no_first_name: 1, unmapped_category: 1, low_fit: 1, blocklisted: 1, duplicate_domain: 2 });
    const sum = Object.values(batch.breakdown).reduce((a, b) => a + (b ?? 0), 0);
    expect(sum).toBe(batch.filtered_out);
    expect(batch.filtered_out + batch.candidates.length).toBe(pairs.length + 2);
  });

  it("ENG-UNIT-013 LA-U-013 only the exact ELV result 'ok' verifies", () => {
    expect(elvVerified("ok")).toBe(true);
    for (const v of ["ok_for_all", "unknown", "error", "", "OK", "ok ", null, undefined, 1, true]) {
      expect(elvVerified(v), String(v)).toBe(false);
    }
  });

  it("ENG-UNIT-014 LA-U-017 24h bounce: >= 8% with >= 300 sends disables", () => {
    expect(types.LA_BOUNCE_MIN_SENT_24H).toBe(300);
    expect("LA_BOUNCE_MIN_CONTACTED" in types).toBe(false);
    expect(bounceJudgement(23.97, 300)).toBe("no");
    expect(bounceJudgement(24, 300)).toBe("disable");
    expect(bounceJudgement(150, 299)).toBe("not_judged");
    expect(bounceJudgement(0, 0)).toBe("not_judged");
    expect(bounceJudgement(null, null)).toBe("unknown");
    expect(bounceJudgement(24, undefined)).toBe("unknown");
    expect(bounceJudgement(799, 10000)).toBe("no");
    expect(bounceJudgement(800, 10000)).toBe("disable");
  });

  it("ENG-UNIT-015 LA-U-018 rule validation bounds, first bad field named", () => {
    const good = { name: " CloudPeak · Shopify ", campaign_id: "3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424",
      technologies: ["Shopify Plus", "WooCommerce"], countries: ["us", "GB", "UK", "us"], min_unsent: 500, daily_cap: 2000 };
    expect(validateRule(good)).toEqual({ ok: true, rule: { name: "CloudPeak · Shopify", campaign_id: good.campaign_id,
      technologies: ["Shopify-Plus", "WooCommerce"], countries: ["US", "GB"], min_unsent: 500, daily_cap: 2000,
      require_first_name: false } });
    const bad = (patch: Record<string, unknown>) => validateRule({ ...good, ...patch });
    expect(bad({ name: "" })).toEqual({ ok: false, field: "name" });
    expect(bad({ name: "x".repeat(81) })).toEqual({ ok: false, field: "name" });
    expect(bad({ name: "x".repeat(80) }).ok).toBe(true);
    expect(bad({ name: "a\u0007b" })).toEqual({ ok: false, field: "name" });
    expect(bad({ campaign_id: "nope" })).toEqual({ ok: false, field: "campaign_id" });
    expect(bad({ technologies: [] })).toEqual({ ok: false, field: "technologies" });
    expect(bad({ technologies: ["a", "b", "c", "d", "e", "f"] })).toEqual({ ok: false, field: "technologies" });
    expect(bad({ technologies: ["Shopify Plus", "shopify-plus"] })).toEqual({ ok: false, field: "technologies" });
    expect(bad({ technologies: ["x".repeat(81)] })).toEqual({ ok: false, field: "technologies" });
    expect(bad({ countries: ["XX"] })).toEqual({ ok: false, field: "countries" });
    expect(bad({ countries: [] })).toEqual({ ok: false, field: "countries" });
    for (const [v, ok] of [[0, false], [1, true], [1500, true], [1501, false], [2.5, false], ["500", false]] as const) {
      expect(bad({ min_unsent: v }), `min_unsent ${v}`).toEqual(ok ? expect.objectContaining({ ok: true }) : { ok: false, field: "min_unsent" });
    }
    for (const [v, ok] of [[0, false], [1, true], [20000, true], [20001, false]] as const) {
      expect(bad({ daily_cap: v }), `daily_cap ${v}`).toEqual(ok ? expect.objectContaining({ ok: true }) : { ok: false, field: "daily_cap" });
    }
    expect(bad({ require_first_name: "yes" })).toEqual({ ok: false, field: "require_first_name" });
    expect(bad({ require_first_name: true })).toMatchObject({ ok: true, rule: { require_first_name: true } });
    expect(bad({ name: "", daily_cap: 0 })).toEqual({ ok: false, field: "name" });
    expect(bad({ countries: ["XX"], min_unsent: 0 })).toEqual({ ok: false, field: "countries" });
    expect(validateRule([])).toEqual({ ok: false, field: "body" });
    // PUT: any subset, campaign_id refused, no default for require_first_name.
    expect(validateRule({ daily_cap: 10 }, { partial: true })).toEqual({ ok: true, rule: { daily_cap: 10 } });
    expect(validateRule({ campaign_id: good.campaign_id }, { partial: true })).toEqual({ ok: false, field: "campaign_id" });
    expect(validateRule({ min_unsent: 0 }, { partial: true })).toEqual({ ok: false, field: "min_unsent" });
  });

  it("ENG-UNIT-016 LA-U-019 goal = cap left today, at most 2,000; the day is Pacific", () => {
    expect(runGoal(2000, 1500)).toBe(500);
    expect(runGoal(5000, 0)).toBe(2000);
    expect(runGoal(1000, 1000)).toBe(0);
    expect(runGoal(1000, 1200)).toBe(0);
    expect(laDayKey(new Date("2026-12-04T07:59:00Z"))).toBe("2026-12-03");
    expect(laDayKey(new Date("2026-12-04T08:00:00Z"))).toBe("2026-12-04");
    expect(laDayKey("2026-07-04T06:59:00Z")).toBe("2026-07-03");
    expect(laDayKey("2026-07-04T07:00:00Z")).toBe("2026-07-04");
  });

  it("ENG-UNIT-017 LA-U-020 copy coverage names unfilled variables and flags a bare {{firstName}}", () => {
    const filled = ["explanation", "services", "examples"];
    expect(copyCoverage(["Hi {{firstName|there}}, {{explanation}}", "{{ services }} for {{companyName}} ({{website}})",
      "{{sendingAccountFirstName}} {{RANDOM | Hi | Hello}} {{examples}}"], filled)).toEqual({ uncovered: [], notices: [] });
    expect(copyCoverage(["{{ai_subject}} {{explanation}}", "{{city}} {{ai_subject}}", null], filled).uncovered)
      .toEqual(["ai_subject", "city"]);
    const bare = copyCoverage(["Hi {{firstName}},", "{{explanation}}"], filled);
    expect(bare.uncovered).toEqual([]);
    expect(bare.notices.map((n) => n.code)).toEqual(["first_name_fallback_missing"]);
    expect(bare.notices[0].text).toMatch(/^The campaign copy uses \{\{firstName\}\} without a fallback/);
    expect(copyCoverage(["Hi {{ firstName | }}"], filled).notices).toHaveLength(1);
    expect(copyCoverage(["Hi {{firstName|there}}"], filled).notices).toEqual([]);
  });

  it("ENG-UNIT-018 LA-U-021 lead body: table variables, ev_* tags, la_source, la_run only", () => {
    const vars = { explanation: "e", services: "s", examples: "x", la_run: "spoof" };
    for (const first_name of ["Jane", ""]) {
      const body = laLeadBody({ email: "jane@acme.example", first_name, company: "Acme", website: "acme.example", vars },
        { ev_date: "2026-12-04", tech: "Shopify-Plus", country: "UK", run_id: 4812 });
      expect(Object.keys(body).sort()).toEqual(["company_name", "custom_variables", "email", "first_name", "website"]);
      expect(body.first_name).toBe(first_name);
      expect(body.custom_variables).toEqual({ explanation: "e", services: "s", examples: "x",
        ev_status: "ok", ev_date: "2026-12-04", ev_ok: 1, ev_catchall: 0, ev_block: 0,
        la_source: "builtwith:Shopify-Plus:GB", la_run: 4812 });
    }
  });

  it("ENG-UNIT-019 LA-U-022 engine and AD-5 codes have sentences; unknown code is itself", () => {
    for (const c of ["site_language_unavailable", "non_english_site", "language_unknown", "first_name_fallback_missing",
      "copy_variable_uncovered", "tech_slots_exhausted", "none_verified"]) {
      expect(failureText(c), c).toMatch(/^[A-Z].*\.$/);
    }
    expect(failureText("elv_out_of_credits")).toBe("EmailListVerify refused the list: the account is out of credits.");
    expect(failureText("made_up_code")).toBe("made_up_code");
  });

  it("ENG-UNIT-020 engine fail text escapes rule and campaign names", () => {
    const t = failSlackText({ id: 9, origin: "engine", rule_name: "A <b> & \n B", campaign_name: "C <i> & \n D",
      stage: "verifying", failure_code: "none_verified", counts: {} });
    expect(t.split("\n")).toHaveLength(4);
    expect(t).toContain("Run #9 · Outbound Deck rule “A &lt;b&gt; &amp;");
    expect(t).not.toMatch(/<b>|<i>/);
  });

  it("ENG-UNIT-022 site-language verdicts (AD-5)", () => {
    for (const tag of ["en", "en-GB", "EN-us", "en-US, fr"]) expect(languageVerdict("FR", tag), tag).toBe("english");
    for (const tag of ["fr", "de-CH", "nl_BE"]) expect(languageVerdict("DE", tag), tag).toBe("non_english_site");
    expect(languageVerdict("FR", null, true)).toBe("english");
    expect(languageVerdict("FR", "", false)).toBe("non_english_site");
    expect(languageVerdict("FR", null, null)).toBe("language_unknown");
    expect(languageVerdict("FR", "unknown")).toBe("language_unknown");
    expect(languageVerdict("FR", "und")).toBe("language_unknown");
    for (const c of ["GB", "us", "CA", "IE"]) {
      expect(needsLanguageCheck(c)).toBe(false);
      expect(languageVerdict(c, "fr", false)).toBe("not_applicable");
    }
    expect(needsLanguageCheck("FR")).toBe(true);
  });
});

// Task 14 fix (task 13 open issue): Instantly spintax in the live LEGACY copy.
// Active variants of "LEGACY · Inlume · BuiltWith" and "LEGACY · CloudPeak ·
// BuiltWith" as read 2026-12-04 (HTML stripped, signature lines kept).
const LEGACY_INLUME_COPY = [
  "about {{services}}",
  "{{Hi|Hey|Hello}}, {{RANDOM | I’m building a pipeline of new {{services}} clients and want to connect with " +
    "whoever leads {{ai_subject}} growth at {{companyName}}. | I'm bringing in new {{services}} clients for " +
    "{{companyName}} and need to reach your {{ai_subject}} growth lead. | I’m working on a new client project for " +
    "{{services}} and would love to connect with {{companyName}}’s {{ai_subject}} growth owner.}} Could you point me " +
    "in the right direction? Best, -{{sendingAccountFirstName}} {{sendingAccountName}} Inlume Irrelevant, let me know",
  "quick question {{firstName}}",
  "{{Hi|Hey|Hello}}, I’m {{sendingAccountFirstName}} and I'm looking for the right point of contact for new " +
    "{{customers}} inquires. I asked because {{explanation}}. Is it you or should I reach out to someone else?",
  "{{thoughts?|quick thoughts?|were you able to look in to my previous note?|bumping my previous email}} Best, " +
    "-{{sendingAccountFirstName}} {{sendingAccountName}} Inlume",
  "{{Hi|Hey|Hello}}, I’m looking for the right point of contact for new {{ai_subject}} inquiries because " +
    "{{explanation}}. Are you the best person to speak with, or should I reach out to someone else? Best, {{sendingAccountFirstName}}",
];
const LEGACY_CLOUDPEAK_COPY = [
  "{{Hi|Hey|Hello}}, I came across {{companyName}} and read about your {{services}}. {{explanation}} {{examples}} " +
    "{{RANDOM | quick | short}} call? {{accountSignature}}",
  "{{Hi|Hey|Hello}}, {{explanation2}} {{thoughts?|quick thoughts?}} {{RANDOM | a | b}}",
];

describe("copyCoverage spintax (task 14 fix)", () => {
  it("LA-U-020 ENG-UNIT-017 live LEGACY Inlume copy: spintax is not a variable, real variables still count", () => {
    const filled = ["services", "ai_subject", "customers", "explanation"];
    const r = copyCoverage(LEGACY_INLUME_COPY, filled);
    expect(r.uncovered).toEqual([]);
    // The live subject "quick question {{firstName}}" has no fallback.
    expect(r.notices.map((n) => n.code)).toEqual(["first_name_fallback_missing"]);
    // Variables nested inside {{RANDOM | ...}} are still scanned.
    expect(copyCoverage(LEGACY_INLUME_COPY, ["services", "customers", "explanation"]).uncovered).toEqual(["ai_subject"]);
    expect(copyCoverage([LEGACY_INLUME_COPY[1]], ["ai_subject"]).uncovered).toEqual(["services"]);
  });

  it("LA-U-020 ENG-UNIT-017 live LEGACY CloudPeak copy: never flags Hi or thoughts?", () => {
    const r = copyCoverage(LEGACY_CLOUDPEAK_COPY, ["services", "explanation", "explanation2", "examples"]);
    expect(r).toEqual({ uncovered: [], notices: [] });
    expect(copyCoverage(LEGACY_CLOUDPEAK_COPY, ["services", "explanation", "examples"]).uncovered)
      .toEqual(["explanation2"]);
  });

  it("LA-U-020 spintax forms: {{a|b}}, {{RANDOM|...}} any case, free-text options; blank options still flag", () => {
    for (const s of ["{{Hi|Hey}}", "{{Hi | Hey | Hello}}", "{{random | x | y}}", "{{RANDOM|Hi|Hello}}",
      "{{thoughts?}}", "{{quick thoughts?|bump}}", "{{city|your area}}", "{{ RANDOM }}"]) {
      expect(copyCoverage([s], []).uncovered, s).toEqual([]);
    }
    expect(copyCoverage(["{{city}}", "{{region|}}", "{{zip | | }}"], []).uncovered).toEqual(["city", "region", "zip"]);
    expect(copyCoverage(["{{Hi|Hey}} {{firstName|there}}"], []).notices).toEqual([]);
    expect(copyCoverage(["{{firstName| | }}"], []).notices).toHaveLength(1);
  });
});

describe("rule view texts (task 17)", () => {
  it("LA-RL-U-001 rule state labels, auto-disable reasons and last-check results are English sentences", () => {
    expect(["disabled", "enabled", "auto_disabled"].map(ruleStateLabel)).toEqual(["Disabled", "Enabled", "Auto-disabled"]);
    expect(ruleDisabledText("bounce_rate", "8.6% of 500")).toBe("Bounce rate reached 8% over the last 24 hours (8.6% of 500).");
    expect(ruleDisabledText("campaign_auto_paused", null)).toBe("Instantly auto-paused the campaign.");
    expect(ruleDisabledText("consecutive_failures", " ")).toBe("3 failed runs in a row.");
    expect(ruleDisabledText(null)).toBeNull();
    for (const r of ["triggered", "stock_ok", "stock_unknown", "campaign_not_active", "cap_reached", "run_active", "cooldown", "engine_off"]) {
      expect(ruleCheckText(r), r).toBe(CHECK_RESULT_TEXTS[r]);
      expect(ruleCheckText(r)).toMatch(/\.$/);
    }
    expect([ruleCheckText("nope"), ruleCheckText(null)]).toEqual(["nope", null]);
  });
});
