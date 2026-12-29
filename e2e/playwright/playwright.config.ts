// Playwright config for the Mailboxes E2E suite (GAP-4).
//
// Run it through e2e/playwright/run.sh (`npm run test:e2e:ui`), never bare:
// run.sh starts the Instantly/DoH/Slack stub and `wrangler dev` on Node 22,
// applies migrations to a throwaway local D1, seeds it, and exports
// E2E_BASE_URL / E2E_STATE for the specs. The server lifecycle lives there
// (not in `webServer`) because seeding must happen against the same
// persisted state between "migrated" and "tests start".
//
// Browser: locally the container's Chromium (/usr/local/bin/chromium, with
// --no-sandbox because the container runs as root); in CI (CI=true)
// Playwright's own Chromium from `npx playwright install --with-deps chromium`.
// workers: 1 -- every spec shares one seeded D1 and one stub.

import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const LOCAL_CHROMIUM = process.env.E2E_CHROMIUM || "/usr/local/bin/chromium";
const useLocal = !process.env.CI && existsSync(LOCAL_CHROMIUM);

// The Worker's MH_GUARD_MODE (run.sh exports it as E2E_GUARD_MODE) picks the
// spec FILES, not a grep, so a CLI -g can never run shadow specs on an active
// server. shadow (default, CI): every spec but the guard-mode ones.
// "active": mailboxes.guard-active.spec.ts only (GUARD-E2E-007).
// Any other value ("Active", " active "...) behaves as shadow (G3):
// mailboxes.guard-case.spec.ts only (GUARD-E2E-009).
const GUARD_MODE = process.env.E2E_GUARD_MODE || "shadow";
const GUARD_SPECS = /mailboxes\.guard-(active|case)\.spec\.ts$/;
const specs = GUARD_MODE === "shadow" ? { testMatch: /.*\.spec\.ts$/, testIgnore: GUARD_SPECS }
  : { testMatch: GUARD_MODE === "active" ? /mailboxes\.guard-active\.spec\.ts$/ : /mailboxes\.guard-case\.spec\.ts$/ };

export default defineConfig({
  testDir: ".",
  ...specs,
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  // No retries, in CI either: a scenario that needs a second
  // try is flaky, and a flaky scenario gets fixed, not retried.
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://127.0.0.1:8787",
    viewport: { width: 1440, height: 900 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        launchOptions: useLocal ? { executablePath: LOCAL_CHROMIUM, args: ["--no-sandbox"] } : {},
      },
    },
  ],
});
