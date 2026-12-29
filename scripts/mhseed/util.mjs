// Shared helpers for scripts/seed-mailboxes.mjs. Local-only.
//
// Scores here are FIXTURE values, not a re-implementation of
// src/mailboxhealth.ts: the read routes show what scoring stored, so the
// seed stores numbers that look like a real fleet (mockups A, D, E) and keeps
// them internally consistent (score = weighted components, level from score,
// bounce counts that match the bounce component).

export const WEIGHTS = { bounces: 30, spam: 25, warmup: 20, dns: 15, dead_threads: 10 };
export const COMPONENTS = Object.keys(WEIGHTS);
export const MIN_SENDS = 20; // MH_MIN_SENDS: fewer sends -> Unrated

export const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** Deterministic PRNG (mulberry32) so every seed run is byte-identical. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const levelFor = (s) => (s === null ? "unrated" : s >= 70 ? "green" : s < 40 ? "red" : "yellow");
const clamp01 = (x) => Math.round(Math.min(1, Math.max(0, x)) * 100) / 100;

/** Weighted score of five 0..1 components. */
export const scoreOf = (c) => Math.round(COMPONENTS.reduce((a, k) => a + WEIGHTS[k] * c[k], 0));

/** Components that land on `target` (+-1) with a little per-key spread. */
export function compsFor(target, r, dns = 1) {
  const base = target / 100;
  const c = {};
  for (const k of COMPONENTS) c[k] = clamp01(base + (r() - 0.5) * 0.24);
  c.dns = dns;
  c.dead_threads = c.dead_threads >= 0.5 ? 1 : 0;
  // nudge bounces until the weighted score hits the target
  for (let i = 0; i < 60 && scoreOf(c) !== target; i++) {
    const k = i % 2 === 0 ? "bounces" : "spam";
    c[k] = clamp01(c[k] + (scoreOf(c) < target ? 0.01 : -0.01));
  }
  return c;
}

/** Bounce count that matches the bounce component (1% -> 1.0, 5% -> 0.0). */
export const bouncedFor = (sent, comp) => Math.round(sent * (0.05 - comp * 0.04));

/** INSERT ... VALUES (...),(...) in chunks of `n` rows. */
export function inserts(table, cols, rows, n = 100) {
  const out = [];
  for (let i = 0; i < rows.length; i += n) {
    const vals = rows.slice(i, i + n).map((r) => `(${cols.map((c) => q(r[c])).join(", ")})`);
    out.push(`INSERT INTO ${table} (${cols.join(", ")}) VALUES\n  ${vals.join(",\n  ")};`);
  }
  return out;
}

/** Clock for the whole run (--now=ISO pins it, else the real time). */
export function clock(nowIso) {
  const now = nowIso ? new Date(nowIso) : new Date();
  const ago = (min) => new Date(now.getTime() - min * 60_000).toISOString();
  const day = (d) => new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10);
  return { now, ago, day, today: now.toISOString().slice(0, 10) };
}

/** JS mirror of src/mhlane.ts mhLaneFor (keep identical): inlume / bryt are
 *  not workspaces; inside westpeak the domain picks inlu / bry / westi. */
export function laneOf(ws, domain = "") {
  if (ws === "westpeak") {
    const d = String(domain ?? "").toLowerCase();
    return d.includes("inlume") ? "inlu" : d.includes("bryt") ? "bry" : "westi";
  }
  return { salescanyon: "saleout", pelicaniq: "plqi" }[ws] ?? "unmapped";
}
