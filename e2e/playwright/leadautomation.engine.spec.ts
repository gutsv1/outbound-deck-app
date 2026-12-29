// Lead Automation Phase 2 ENGINE E2E: ENG-E2E-SMOKE-001 and
// the engine error paths. Run through run.sh (it starts the BuiltWith/ELV
// stub on 8796 and sets LA_ENGINE_AVAILABLE=1; the engine starts OFF):
//   npm run test:e2e:ui -- -g "ENG-E2E"
// Real minute ticks drive the engine; no test waits for wall time (GAP-7):
// laeng.mjs makeDue / expireLeases / ageBounce move D1 timestamps back
// and the page's 30 s poll runs on page.clock. Every test starts and ends
// with no engine rows, a reset Instantly stub and a reset BuiltWith/ELV stub,
// and afterEach checks the BuiltWith stub never saw a tool other than
// list-api and the ELV stub never saw a key in a URL. E2E_SHOTS=<dir> saves
// screenshots.

import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { signIn } from "./session.mjs";
import { addLeadsPosted, calls, resetStub, knob } from "./stub.mjs";
import { laSlack } from "./la.mjs";
import * as E from "./laeng.mjs";

const shots = process.env.E2E_SHOTS;
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/eng-${name}.png`, fullPage: true }); };

// A run is 5-10 real ticks on a loaded host; one tick settles in 10-40 s.
test.describe.configure({ timeout: 20 * 60_000 });

async function clean() { E.cleanEngine(); await resetStub(); await E.bwReset(); }
// page.request shares the context's cookies: the admin drives the API too.
test.beforeEach(async ({ context }) => { await clean(); await signIn(context, "admin"); });
test.afterEach(async () => {
  // ENG-INT-046 at E2E level + the ELV key rule (handoff task 14/15).
  const bw = await E.bwPosted();
  const instantly = await calls();
  await clean();
  expect(bw.refused, "BuiltWith stub saw a non-list-api tool / method").toEqual([]);
  expect(bw.elv_refused, "ELV stub saw a key in a URL").toEqual([]);
  expect(instantly.filter((c: { path: string }) => /e2e-(elv|bw)-key/.test(c.path))).toEqual([]);
});

const ruleRow = (page: Page, id: number) => page.locator(`tr.la-rule[data-rule-id="${id}"]`);
const runRowUi = (page: Page, id: number) => page.locator(`#la-list tr.la-run[data-run-id="${id}"]`);
const refresh = (page: Page) => page.locator("#la-refresh").click();

async function openPage(page: Page, context: BrowserContext) {
  await signIn(context, "admin");
  await page.clock.install();
  await page.goto("/lead-automation");
  await expect(page.locator("#la-list h1.page-title")).toHaveText("Lead Automation");
  await expect(page.locator("#la-list .la-loading")).toHaveCount(0);
}

/** Answer the open confirm dialog of `kind` with OK. */
async function confirm(page: Page, kind: string) {
  const dlg = page.locator(`#la-c-dialog[data-kind="${kind}"]`);
  await expect(dlg).toBeVisible();
  await dlg.locator("#la-c-ok").click();
}

test("ENG-E2E-SMOKE-001 engine on, new rule, enable, Run now: the stepper walks to Done and the leads are in Instantly", async ({ page, context }) => {
  const campaign = E.seedEngineCampaign(901, { leads_left: 120 });
  await openPage(page, context);

  // Engine switch: available but OFF (run.sh), confirmed ON.
  const sw = page.locator("#la-engine");
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await sw.click();
  await confirm(page, "engine_on");
  await expect(sw).toHaveAttribute("aria-checked", "true");

  // + New rule (mockup B), saved Disabled.
  await page.locator("#la-new-rule").click();
  const dlg = page.locator("#la-r-dialog");
  await expect(dlg).toBeVisible();
  await dlg.locator("#la-r-campaign").selectOption(campaign);
  await dlg.locator("#la-r-name").fill("E2E smoke top-up");
  await dlg.locator("#la-r-tech").fill("Shopify");
  await dlg.locator("#la-r-tech").press("Enter");
  await dlg.locator("#la-r-min_unsent").fill("500");
  await dlg.locator("#la-r-daily_cap").fill("5");
  await shot(page, "smoke-1-new-rule");
  await dlg.locator("#la-r-save").click();
  await expect(dlg).toHaveCount(0);
  const rule = (await (await page.request.get("/api/lead-automation")).json()).rules[0];
  expect(rule).toMatchObject({ name: "E2E smoke top-up", campaign_id: campaign, technologies: ["Shopify"], state: "disabled" });
  const row = ruleRow(page, rule.id);
  await expect(row).toHaveClass(/la-rule-disabled/);

  // Enable (confirm), then Run now (confirm).
  await row.locator("button.la-switch[data-lar=toggle]").click();
  await confirm(page, "enable");
  await expect(row.locator("button.la-switch")).toHaveAttribute("aria-checked", "true");
  await row.locator("button.la-run-now[data-lar=run]").click();
  await confirm(page, "run");
  await expect(row.locator("button.la-run-now")).toBeDisabled();
  const live = page.locator("#la-live");
  await expect(live).toBeVisible();
  const runId = Number(await live.getAttribute("data-run-id"));
  await shot(page, "smoke-2-queued");

  // Minute ticks; the page's 30 s poll runs on page.clock. The stepper must
  // show each stage the run is in (Preflight -> Pull -> Filter -> Verify -> Load).
  const ORDER = ["preflight", "pulling", "filtering", "verifying", "loading"];
  const labels = await live.locator(".la-steps5 li").allInnerTexts();
  expect(labels).toHaveLength(5);
  const seen: string[] = [];
  const done = await E.runUntil(runId, { request: page.request, max: 30, onTick: async (r: { status: string; stage: string }) => {
    await page.clock.runFor(31_000);
    if (E.TERMINAL.includes(r.status) || r.status !== "running") return;
    const label = labels[ORDER.indexOf(r.stage)];
    await expect(live.locator(".la-steps5 li.is-now")).toHaveText(label);
    if (seen.at(-1) !== r.stage) { seen.push(r.stage); await shot(page, `smoke-3-${seen.length}-${r.stage}`); }
  } });
  expect(done.status).toBe("done");
  expect(seen).toEqual(["pulling", "filtering", "verifying", "loading"].filter((s) => seen.includes(s)));
  expect(seen).toEqual(expect.arrayContaining(["pulling", "verifying"]));

  // Done: the live panel is gone, the run row says Done, Loaded = what the stub created.
  await page.clock.runFor(31_000);
  await expect(live).toHaveCount(0);
  const adds = await addLeadsPosted();
  const created = adds.flatMap((a: { created: string[] }) => a.created ?? []);
  expect(done.loaded).toBeGreaterThan(0);
  expect(created).toHaveLength(done.loaded);
  for (const a of adds) expect(a.skip_if_in_workspace).toBe(true);
  // Every lead sent was a strict "ok" at the ELV stub (owner@ = ok; info@
  // catch-all, bad*, unknown* never are) and BuiltWith saw list-api only.
  for (const l of adds.flatMap((a: { leads: { email: string }[] }) => a.leads)) expect(l.email).toMatch(/^owner@/);
  const bw = await E.bwPosted();
  expect(bw.calls.length).toBeGreaterThan(0);
  expect(bw.elv.filter((c: { call: string }) => c.call === "upload")).toHaveLength(1);
  const r = runRowUi(page, runId);
  await expect(r.locator(".la-pill")).toHaveText("Done");
  await expect(r.locator("td.num").nth(3)).toHaveText(String(done.loaded));
  await shot(page, "smoke-4-done");

  // Run detail: funnel + load breakdown.
  await r.locator("a.la-run-id").click();
  const det = page.locator("#la-detail .la-detail");
  await expect(det.locator("#la-d-title")).toContainText(`Run #${runId}`);
  await expect(det).toContainText("Done");
  await shot(page, "smoke-5-detail");

  // Reload: state persists, nothing open, so no polling.
  await page.goto("/lead-automation");
  await expect(runRowUi(page, runId).locator(".la-pill")).toHaveText("Done");
  await expect(page.locator("#la-live")).toHaveCount(0);
  let polls = 0;
  page.on("request", (q) => { if (q.url().includes("/api/lead-automation")) polls += 1; });
  await page.clock.runFor(95_000);
  expect(polls).toBe(0);
});

/** The failed/partial/skipped run row in the page, with its server sentence. */
async function expectRunRow(page: Page, id: number, pill: string, sentence: string | RegExp) {
  await refresh(page);
  const r = runRowUi(page, id);
  await expect(r.locator(".la-pill")).toHaveText(pill);
  await r.locator("a.la-run-id").click();
  await expect(page.locator("#la-detail .la-detail")).toContainText(sentence);
  await page.goBack();
}

test("ENG-E2E-004 ELV out of credits fails the run at Verifying, one Slack alert, nothing loaded; the next run recovers", async ({ page, context }) => {
  await E.bwKnob({ rows: "30", page_size: "10", elv_fail: "credits" });
  const { rule } = await E.readyRule(page.request, 904);
  const first = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(first).toMatchObject({ status: "failed", stage: "verifying", failure_code: "elv_out_of_credits" });
  expect(await addLeadsPosted()).toEqual([]);
  await expect.poll(async () => (await laSlack()).length, { timeout: 60_000 }).toBe(1);
  await openPage(page, context);
  await expectRunRow(page, first.id, "Failed", "out of credits");
  await shot(page, "004-failed");

  // TASK-004-027: the failed run let go of its candidates (excluded
  // run_ended, out of the live-domain index) and gave its BuiltWith pages back.
  const firstLeads = E.runLeads(first.id);
  expect(firstLeads.length).toBeGreaterThan(0);
  expect(firstLeads.filter((l: { state: string }) => ["candidate", "verified", "queued", "uploaded"].includes(l.state))).toEqual([]);
  const released = firstLeads.filter((l: { exclude_reason: string | null }) => l.exclude_reason === "run_ended")
    .map((l: { domain: string }) => l.domain);
  expect(released.length).toBeGreaterThan(0);

  // Recovery: credits back, Run now -> Done, and it re-pulls those domains.
  await E.bwKnob({ elv_fail: "ok" });
  const second = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(second.status).toBe("done");
  const again = new Set(E.runLeads(second.id).map((l: { domain: string }) => l.domain));
  expect(released.filter((d: string) => !again.has(d))).toEqual([]);
  expect(second.loaded).toBeGreaterThan(0);
  expect((await addLeadsPosted()).flatMap((a: { created: unknown[] }) => a.created)).toHaveLength(second.loaded);
  expect(await laSlack()).toHaveLength(1);
});

test("ENG-E2E-005 a 24h bounce of 8.6% auto-disables the rule (banner, Slack) and re-enable is refused while it holds", async ({ page, context }) => {
  const { campaign_id, rule } = await E.readyRule(page.request, 905);
  await knob({ la_bounce: `${campaign_id}:500:43` });
  await E.laTick({ request: page.request });
  const off = await E.ruleView(page.request, rule.id);
  expect(off).toMatchObject({ state: "auto_disabled", disabled_reason: "bounce_rate" });
  expect(off.disabled_text).toContain("8.6%");
  await expect.poll(async () => (await laSlack()).length, { timeout: 60_000 }).toBe(1);

  await openPage(page, context);
  const banner = page.locator(`.la-auto-banner[data-rule-id="${rule.id}"]`);
  await expect(banner).toContainText("8.6%");
  await ruleRow(page, rule.id).locator("button.la-switch[data-lar=toggle]").click();
  await confirm(page, "enable");
  await expect(page.locator("#la-c-error")).toBeVisible();
  await expect(page.locator("#la-c-error")).not.toBeEmpty();
  await shot(page, "005-refused");
  await page.locator("#la-c-cancel").click();
  expect((await E.ruleView(page.request, rule.id)).state).toBe("auto_disabled");
});

test("ENG-E2E-005 recovery: bounce back to 2%, the next check lets the rule be re-enabled", async ({ page }) => {
  // TASK-004-027: the minute check re-reads the 24h figure of campaigns of
  // rules auto-disabled for bounce (same 30-min cadence); enable re-reads a
  // figure older than 30 min itself (covered below without a tick).
  const { campaign_id, rule } = await E.readyRule(page.request, 906);
  await knob({ la_bounce: `${campaign_id}:500:43` });
  await E.laTick({ request: page.request });
  expect((await E.ruleView(page.request, rule.id)).state).toBe("auto_disabled");
  // 2% now; the stored 24h figure is due for its refresh (LA_BOUNCE_REFRESH_MIN).
  await knob({ la_bounce: `${campaign_id}:500:10` });
  E.ageBounce(campaign_id, 31);
  await E.laTick({ request: page.request });
  expect(E.bounceRow(campaign_id)).toMatchObject({ sent_24h: 500, bounced_24h: 10 });
  const en = await E.ruleAct(page.request, rule.id, "enable");
  expect(en.status, JSON.stringify(en.body)).toBe(200);
  expect(en.body.rule.state).toBe("enabled");

  // Enable's own re-read: back up to 8.6%, switched off again; the bounce
  // falls, the stored figure is old, NO tick: enable reads it and passes.
  await knob({ la_bounce: `${campaign_id}:500:43` });
  E.ageBounce(campaign_id, 31);
  await E.laTick({ request: page.request });
  expect((await E.ruleView(page.request, rule.id)).state).toBe("auto_disabled");
  await knob({ la_bounce: `${campaign_id}:500:10` });
  expect((await E.ruleAct(page.request, rule.id, "enable")).status).toBe(409); // stored figure fresh: still 8.6%
  E.ageBounce(campaign_id, 31);
  const again = await E.ruleAct(page.request, rule.id, "enable");
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  expect(E.bounceRow(campaign_id)).toMatchObject({ bounced_24h: 10 });
});

test("ENG-E2E-011 an Instantly auto-paused campaign switches the rule off until healthy; a manual pause does not", async ({ page, context }) => {
  const { rule } = await E.readyRule(page.request, 911);
  E.setCampaignStatus(911, -2);
  await E.laTick({ request: page.request });
  expect(await E.ruleView(page.request, rule.id)).toMatchObject({ state: "auto_disabled", disabled_reason: "campaign_auto_paused" });
  await expect.poll(async () => (await laSlack()).length, { timeout: 60_000 }).toBe(1);
  await openPage(page, context);
  await expect(page.locator(`.la-auto-banner[data-rule-id="${rule.id}"]`)).toBeVisible();
  await ruleRow(page, rule.id).locator("button.la-switch[data-lar=toggle]").click();
  await confirm(page, "enable");
  await expect(page.locator("#la-c-error")).not.toBeEmpty();
  await page.locator("#la-c-cancel").click();
  await shot(page, "011-auto-paused");

  // Healthy again -> enable works; a manual pause (2) leaves it Enabled.
  E.setCampaignStatus(911, 1);
  const en = await E.ruleAct(page.request, rule.id, "enable");
  expect(en.status, JSON.stringify(en.body)).toBe(200);
  E.setCampaignStatus(911, 2);
  await E.laTick({ request: page.request });
  const after = await E.ruleView(page.request, rule.id);
  expect(after.state).toBe("enabled");
  expect(after.last_check?.result).toBe("campaign_not_active");
  expect(await laSlack()).toHaveLength(1);
});

test("ENG-E2E-012 three failed runs in a row switch the rule off; fixed + re-enabled, Run now is Done", async ({ page }) => {
  await E.bwKnob({ fail: "401", times: "0" });
  const { rule } = await E.readyRule(page.request, 912);
  for (let i = 1; i <= 3; i++) {
    const r = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
    expect(r).toMatchObject({ status: "failed", failure_code: "builtwith_auth" });
    expect((await E.ruleView(page.request, rule.id)).state).toBe(i < 3 ? "enabled" : "auto_disabled");
  }
  const off = await E.ruleView(page.request, rule.id);
  expect(off).toMatchObject({ disabled_reason: "consecutive_failures", consecutive_failures: 3 });
  const refused = await E.ruleAct(page.request, rule.id, "run");
  expect(refused).toMatchObject({ status: 409, body: { error: "rule_disabled" } });

  await E.bwKnob({ fail: "ok" });
  const en = await E.ruleAct(page.request, rule.id, "enable");
  expect(en.status).toBe(200);
  expect(en.body.rule.consecutive_failures).toBe(0);
  const ok = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(ok.status).toBe("done");
});

/** One leads/add the stub recorded; `created` = the emails it created. */
type Add = { status: number; idempotency_key: string; created: string[]; leads: { email: string }[] };

test("ENG-E2E-010 Instantly refuses chunk 2: the run is Partial with one alert; the next run sends the leftovers without a new ELV upload", async ({ page, context }) => {
  const { rule } = await E.readyRule(page.request, 910, { daily_cap: 600 });
  E.seedLeftovers(rule, 700, "p10");
  await knob({ leads_fail: "ok,400" });
  const run = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(run).toMatchObject({ status: "partial", stage: "loading", failure_code: "instantly_rejected", loaded: 500, load_failed: 100 });
  const adds: Add[] = await addLeadsPosted();
  expect(adds.map((a) => a.status)).toEqual([200, 400]);
  await expect.poll(async () => (await laSlack()).length, { timeout: 60_000 }).toBe(1);
  await openPage(page, context);
  await expectRunRow(page, run.id, "Partial", "Instantly refused");
  await shot(page, "010-partial");

  // Recovery: no knob left; the cap has 100 left, covered by leftover verified leads.
  const next = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(next).toMatchObject({ status: "done", loaded: 100 });
  const bw = await E.bwPosted();
  expect(bw.elv).toEqual([]);
  expect(bw.calls).toEqual([]);
  const all: Add[] = await addLeadsPosted();
  const created = all.flatMap((a) => a.created ?? []);
  expect(created).toHaveLength(600);
  expect(new Set(created).size).toBe(600);
  expect(await laSlack()).toHaveLength(1);
});

test("ENG-E2E-024 restarting the worker mid-load neither loses nor duplicates leads", async ({ page }) => {
  const { rule } = await E.readyRule(page.request, 924, { daily_cap: 600 });
  E.seedLeftovers(rule, 600, "r24");
  // Chunk 1 lands; chunk 2 hangs at the stub while the worker is killed.
  await knob({ leads_fail: "ok,timeout" });
  const id = await E.runNow(page.request, rule.id);
  await E.runUntil(id, { request: page.request, done: (r: { stage: string }) => r.stage === "loading" });
  E.makeDue();
  await E.fireTickNoWait();
  await expect.poll(async () => (await calls()).filter((c: { path: string; status: unknown }) =>
    c.path === "/api/v2/leads/add" && c.status === "timeout").length, { timeout: 120_000, intervals: [200] }).toBe(1);
  await E.restartWorker();
  const mid = E.runRow(id);
  expect(mid.status).toBe("running");
  expect(mid.lease_until).not.toBeNull();

  // After the lease would have expired the run is reclaimed and finishes.
  E.expireLeases();
  const done = await E.runUntil(id, { request: page.request });
  expect(done).toMatchObject({ status: "done", loaded: 600 });
  const adds: Add[] = await addLeadsPosted();
  const created = adds.flatMap((a) => a.created ?? []);
  expect(created).toHaveLength(600);
  expect(new Set(created).size).toBe(600);
  // Each idempotency key always carried the same lead set; no 422 reuse.
  const byKey = new Map<string, string>();
  for (const a of adds.filter((x) => x.idempotency_key)) {
    const set = JSON.stringify(a.leads.map((l) => l.email));
    expect(byKey.get(a.idempotency_key) ?? set).toBe(set);
    byKey.set(a.idempotency_key, set);
  }
  expect(adds.some((a) => a.status === 422)).toBe(false);
  expect(E.leadStates(id)).toEqual({ uploaded: 600 });
});

test("ENG-E2E-018 tech limit: BuiltWith refuses one technology, the run skips it, loads from the other and says so", async ({ page, context }) => {
  // The first list-api call answers "Over technology limit" inside an HTTP 200.
  await E.bwKnob({ fail: "techlimit", times: "1" });
  const { rule } = await E.readyRule(page.request, 918, { technologies: ["Shopify", "WooCommerce"], countries: ["US"] });
  const run = await E.runUntil(await E.runNow(page.request, rule.id), { request: page.request });
  expect(run.status).toBe("done");
  expect(run.loaded).toBeGreaterThan(0);
  const bw = await E.bwPosted();
  const refused = bw.calls[0].tech;
  const other = refused === "Shopify" ? "WooCommerce" : "Shopify";
  expect(bw.calls.filter((c: { tech: string }) => c.tech === refused)).toHaveLength(1);
  expect(bw.calls.some((c: { tech: string }) => c.tech === other)).toBe(true);
  const view = await E.ruleView(page.request, rule.id);
  const notice = view.notices.find((n: { code: string }) => n.code === "builtwith_tech_limit");
  expect(notice, JSON.stringify(view.notices)).toBeTruthy();
  const leadTechs = new Set((await addLeadsPosted()).flatMap((a: Add) => a.leads).map((l: { email: string }) => l.email.split("@")[1].split("-")[0]));
  expect([...leadTechs]).toEqual([other.toLowerCase()]);
  await openPage(page, context);
  await expect(ruleRow(page, rule.id).locator(".la-notices li").first()).toBeVisible();
  await expect(ruleRow(page, rule.id).locator(".la-notices")).toContainText(refused);
  await shot(page, "018-tech-limit");
});

test("ENG-E2E-ENGINE-OFF switching the engine off mid-run skips the run at its next step; nothing more is called", async ({ page, context }) => {
  await E.bwKnob({ elv_polls: "3" });
  const { rule } = await E.readyRule(page.request, 930);
  const id = await E.runNow(page.request, rule.id);
  await E.runUntil(id, { request: page.request, done: (r: { stage: string }) => r.stage === "verifying" });
  await openPage(page, context);
  await page.locator("#la-engine").click();
  await confirm(page, "engine_off");
  await expect(page.locator("#la-engine")).toHaveAttribute("aria-checked", "false");
  const before = await E.bwPosted();

  const run = await E.runUntil(id, { request: page.request });
  expect(run).toMatchObject({ status: "skipped", failure_code: "engine_off" });
  const after = await E.bwPosted();
  expect(after.calls).toHaveLength(before.calls.length);
  expect(after.elv).toHaveLength(before.elv.length);
  expect(await addLeadsPosted()).toEqual([]);
  await expectRunRow(page, id, "Skipped", "engine switch is off");
  await shot(page, "engine-off-skipped");
});
