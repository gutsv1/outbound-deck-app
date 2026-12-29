// helpers/steadywait.ts (Vitest setup): a stray Atomics.notify must not break
// Miniflare's blocking env.DB.prepare(). A thread sends stray notifies to the
// very flag Miniflare waits on, far more often than a busy machine would.
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { createHarness } from "./helpers/harness";

it("TEST-INFRA-001: stray wake-ups do not break blocking D1 calls", async () => {
  const h = await createHarness();
  let flag: Int32Array | null = null;
  const steady = Atomics.wait;
  Atomics.wait = ((ta: Int32Array, ...rest: [number, number, number?]) => {
    flag = ta;
    return steady(ta, ...rest);
  }) as typeof Atomics.wait;
  try {
    h.env.DB.prepare("SELECT 0 AS n");
  } finally {
    Atomics.wait = steady;
  }
  expect(flag).not.toBeNull();
  const noise = new Worker(
    `const { workerData: f, parentPort } = require("node:worker_threads");
     parentPort.postMessage("up");
     const end = Date.now() + 20000;
     while (Date.now() < end) Atomics.notify(f.flag, 0);`,
    { eval: true, workerData: { flag } },
  );
  try {
    await new Promise((r) => noise.once("message", r));
    for (let n = 1; n <= 100; n++) {
      expect(await h.env.DB.prepare("SELECT ? AS n").bind(n).first()).toEqual({ n });
    }
  } finally {
    await noise.terminate();
    await h.dispose();
  }
});
