// MH-E2E-010..012 (spec 14): degraded, first-scan and D1-failure states.
// These change D1 and the stub, so every test ends with reseed() +
// resetStub(): no scenario depends on file order. Time moves only by
// back-dating D1 rows (S5/C1) and real ticks; expected numbers come from
// the API after the tick (Z2), never from the seed.

import { expect, test } from "@playwright/test";
import { backdateSweeps, d1, latestSweep, reseed, sweepUntilSettled, tick } from "./d1.mjs";
import { signIn } from "./session.mjs";
import { calls, knob, resetStub } from "./stub.mjs";

type Ws = { workspace: string; state: string; stale: boolean; banner: { text: string; fix?: string } | null };
let schema: string[] = []; // MH-E2E-012's dropped table, restored even if the test fails

test.describe("Mailboxes states", () => {
  test.beforeEach(async () => { await resetStub(); });
  test.afterEach(async () => {
    if (schema.length && !d1("SELECT name FROM sqlite_master WHERE name = 'sdr_mh_domains'").length) {
      for (const sql of schema) d1(sql);
    }
    schema = [];
    reseed();
    await resetStub();
  });

  test("MH-E2E-010 pelicaniq key lacks accounts:read: error banner after a real sweep; other workspaces fresh", async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, "admin");
    await knob({ ws: "pelicaniq", status: "403" });
    const before = latestSweep();
    backdateSweeps(16);
    await sweepUntilSettled(before.id, { request: context.request });
    const api = await (await context.request.get("/api/mailboxes")).json();
    const ws: Ws[] = api.fleet.last_sweep.workspaces;
    // inlume / bryt are not workspaces (their mailboxes live in westpeak);
    // salescanyon_ws2 is not watched (2026-11-02), although run.sh keys it.
    expect(ws.map((w) => w.workspace).sort()).toEqual(["pelicaniq", "salescanyon", "westpeak"]);
    const inv = ws.find((w) => w.workspace === "pelicaniq")!;
    expect(inv.state).toBe("scope_missing");
    expect(inv.banner!.text).toBe("pelicaniq: key lacks accounts:read");
    expect(inv.banner!.fix).toMatch(/^data not refreshed since /);
    const fresh = ws.filter((w) => w.workspace !== "pelicaniq");
    expect(fresh.length).toBe(2);
    for (const w of fresh) expect(w).toMatchObject({ state: "ok", stale: false, banner: null });
    const c = await calls();
    expect(c.filter((x: { ws: string; status: number }) => x.ws === "pelicaniq" && x.status === 403).length).toBeGreaterThan(0);
    expect(c.filter((x: { method: string }) => x.method !== "GET")).toEqual([]);

    await page.goto("/mailboxes");
    const banner = page.locator(".mh-banner[data-workspace='pelicaniq']");
    await expect(banner).toHaveClass(/mh-banner-error/);
    await expect(banner).toHaveText(`${inv.banner!.text} — ${inv.banner!.fix}`);
    await expect(banner).toContainText("pelicaniq: key lacks accounts:read — data not refreshed");
    for (const w of fresh) await expect(page.locator(`.mh-banner[data-workspace='${w.workspace}']`)).toHaveCount(0);
    await expect(page.locator(".mh-banner")).toHaveCount(ws.filter((w) => w.banner).length);
    await expect(page.getByRole("meter", { name: "Fleet HP" })).toHaveAttribute("aria-valuenow", String(api.fleet.hp));
  });

  test("MH-E2E-WS2-001 planted salescanyon_ws2 rows never show; a real sweep never reads ws2 although it is keyed", async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, "admin");
    const now = new Date().toISOString();
    d1(`INSERT INTO sdr_mh_domains (domain, workspace, lane, score, level, mailboxes, rated, updated_at)
      VALUES ('ws2leftover.com', 'salescanyon_ws2', 'saleout', 12, 'red', 2, 2, '${now}');
      INSERT INTO sdr_mh_mailboxes (email, workspace, domain, lane, score, level, sent_7d, first_seen_at, last_seen_at, updated_at)
      VALUES ('a@ws2leftover.com', 'salescanyon_ws2', 'ws2leftover.com', 'saleout', 10, 'red', 100, '${now}', '${now}', '${now}'),
             ('b@ws2leftover.com', 'salescanyon_ws2', 'ws2leftover.com', 'saleout', 14, 'red', 100, '${now}', '${now}', '${now}');
      INSERT INTO sdr_mh_events (at, kind, severity, workspace, lane, domain, detail, shadow)
      VALUES ('${now}', 'dns_fail', 'damage', 'salescanyon_ws2', 'saleout', 'ws2leftover.com', 'ws2 leftover', 0);`);
    const before = latestSweep();
    backdateSweeps(16);
    await sweepUntilSettled(before.id, { request: context.request });
    const c = await calls();
    // MH reads (accounts / analytics / emails) never touch ws2. The key guard
    // (keyguard.ts, INSTANTLY_WORKSPACES = send side) still lists its keys.
    expect(c.filter((x: { ws: string; path: string }) => x.ws === "salescanyon_ws2" && !x.path.startsWith("/api/v2/api-keys"))).toEqual([]);
    const leak = /salescanyon_ws2|ws2leftover/;
    for (const path of ["/api/mailboxes", "/api/mailboxes/domains?limit=500", "/api/mailboxes/table?limit=500", "/api/mailboxes/events"]) {
      expect(JSON.stringify(await (await context.request.get(path)).json()), path).not.toMatch(leak);
    }
    expect((await context.request.get("/api/mailboxes/domains/ws2leftover.com")).status()).toBe(404);
    await page.goto("/mailboxes");
    await expect(page.locator(".mh-card").first()).toBeVisible();
    await expect(page.locator(".mh-banner[data-workspace='salescanyon_ws2']")).toHaveCount(0);
    expect(await page.content()).not.toMatch(leak);
  });

  test("MH-E2E-011 fresh DB: first scan in progress with per-workspace progress, no numbers; Refresh shows the result", async ({ page, context }) => {
    test.setTimeout(180_000);
    await signIn(context, "admin");
    const tables = d1("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sdr_mh_%'").map((r: { name: string }) => r.name);
    expect(tables).toContain("sdr_mh_sweeps");
    d1(tables.map((t: string) => `DELETE FROM ${t}`).join("; "));
    const noNumbers = async () => {
      await expect(page.locator("a.mh-card[data-domain], .mh-fleet-num, .mh-tile")).toHaveCount(0);
    };
    await page.goto("/mailboxes");
    await expect(page.locator(".mh-first-title")).toHaveText("Waiting for the first scan");
    await expect(page.locator("button.mh-refresh")).toBeVisible(); // U1
    await noNumbers();

    // QA fix batch 2 (CI 41358392893): tick() now waits for the Worker's
    // waitUntil sweep, and the default fleet is read in ONE tick, so "first
    // scan in progress" was only seen by racing that sweep. Five accounts per
    // page (~60 pages > 25 calls a tick) keep it running after a whole tick.
    await knob({ page_max: "5" });
    await tick({ request: context.request });
    const api = await (await context.request.get("/api/mailboxes")).json();
    const s = api.fleet.last_sweep;
    expect(s).toMatchObject({ status: "running", ever_completed: false });
    const keyed = s.workspaces.filter((w: Ws) => w.state !== "unconfigured").map((w: Ws) => w.workspace);
    const [painted] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/mailboxes"),
      page.locator("button.mh-refresh").click(),
    ]);
    const first = page.getByRole("region", { name: "First scan" });
    await expect(first).toContainText(/first scan in progress/i);
    await expect(page.getByRole("region", { name: "Scan progress" }).locator("li.mh-prog b")).toHaveText(keyed);
    // QA fix batch 3: each bar is that workspace's bar_pct from the response
    // the page painted.
    const prog = (await painted.json()).fleet.last_sweep.progress.workspaces as { workspace: string; bar_pct: number }[];
    const want = keyed.map((k: string) => `width:${prog.find((p) => p.workspace === k)?.bar_pct}%`);
    const got = await page.locator("li.mh-prog .mh-prog-bar i").evaluateAll((els) => els.map((e) => e.getAttribute("style")));
    expect(got).toEqual(want);
    await noNumbers();
    await expect(page.locator(".mh-grid-skel .mh-skel")).toHaveCount(6);

    await sweepUntilSettled(0, { request: context.request });
    expect(d1("SELECT COUNT(*) AS n FROM sdr_mh_alerts WHERE kind = 'domain_red'")[0].n).toBe(0); // A2 baseline
    const done = await (await context.request.get("/api/mailboxes")).json();
    await page.locator("button.mh-refresh").click();
    await expect(page.getByRole("meter", { name: "Fleet HP" })).toHaveAttribute("aria-valuenow", String(done.fleet.hp));
    await expect(page.locator("a.mh-card[data-domain]")).toHaveCount(done.domains.length);
  });

  test("MH-E2E-012 sdr_mh_domains dropped: unavailable panel with Retry, rail still works; Retry recovers", async ({ page, context }) => {
    await signIn(context, "admin");
    schema = d1(`SELECT sql FROM sqlite_master WHERE tbl_name = 'sdr_mh_domains' AND sql IS NOT NULL
      ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END`).map((r: { sql: string }) => r.sql);
    expect(schema[0]).toMatch(/^CREATE TABLE/);
    d1("DROP TABLE sdr_mh_domains");
    await page.goto("/mailboxes");
    const panel = page.locator(".mh-error");
    await expect(panel.getByRole("heading")).toHaveText("Mailbox health is unavailable right now");
    await expect(panel.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.locator(".mh-views")).toHaveCount(0);
    await page.locator("a.rail-item[data-nav='status']").click();
    await expect(page).toHaveURL(/\/status$/);
    await expect(page.locator(".mh-error")).toHaveCount(0);
    await page.locator("a.rail-item[data-nav='mailboxes']").click();
    await expect(page.locator(".mh-error h3")).toHaveText("Mailbox health is unavailable right now");

    for (const sql of schema) d1(sql);
    reseed();
    await page.locator(".mh-error button.mh-retry").click();
    await expect(page.locator(".mh-error")).toHaveCount(0);
    await expect(page.locator("a.mh-card[data-domain]").first()).toHaveAttribute("data-domain", "growthsalescanyonai.example");
  });
});
