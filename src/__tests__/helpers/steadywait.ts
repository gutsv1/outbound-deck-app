// Vitest setup file. Miniflare turns env.DB.prepare() into a blocking call:
// a helper thread stores the result, sets a flag and then wakes us with
// Atomics.notify. When the machine is busy we can see the flag, return and
// already be waiting for the NEXT call when that late notify lands, which
// ends the new wait with no result. Miniflare 4 does not re-check the flag,
// so every later call in that test fails ("message?.id === id").
// A wait without a timeout that wakes with its value unchanged is such a
// stray wake-up: keep waiting.
const wait = Atomics.wait;
const steady = ((ta: Int32Array, index: number, value: number, timeout?: number) => {
  for (;;) {
    const r = wait(ta, index, value, timeout);
    if (r !== "ok" || timeout !== undefined || Atomics.load(ta, index) !== value) return r;
  }
}) as typeof Atomics.wait;
Atomics.wait = steady;

export {};
