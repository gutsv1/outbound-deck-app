import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Keeps Miniflare's blocking calls from failing when a wake-up arrives
    // late on a busy machine (the file explains it).
    setupFiles: ["src/__tests__/helpers/steadywait.ts"],
    // Every test starts its own database process (helpers/harness.ts), so
    // more workers than this only slows the run down.
    maxWorkers: 4,
    // Each test starts its own instance; the 5 s default is too tight on a
    // slow machine and fails tests that are only waiting for their turn.
    testTimeout: 60_000,
    // e2e/playwright/*.spec.ts are Playwright specs (Node 22, a real browser,
    // e2e/playwright/run.sh); vitest must never collect them (TASK-004-018).
    exclude: [...configDefaults.exclude, "e2e/**"],
  },
});
