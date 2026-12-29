// Sweeps, call counters and history for scripts/seed-mailboxes.mjs.
import { WORKSPACES } from "./fleet.mjs";
import { laneOf, levelFor, rng } from "./util.mjs";

// Mockup A: "Instantly calls today 4,812".
// inlume / bryt mailboxes are read through the westpeak key (one workspace).
const CALLS_TODAY = { westpeak: 2162, salescanyon: 1839, pelicaniq: 811 };
// [started, finished] minutes ago; the latest finished 6 min ago (mockup A).
const SWEEP_TIMES = [[68, 66], [38, 36], [23, 21], [8, 6]];

/** Four finished sweeps; `staleWs` workspaces were rate-limited in the last three. */
export function sweepRows(clk, mailboxes, staleWs = []) {
  const per = {};
  for (const m of mailboxes) per[m.workspace] = (per[m.workspace] ?? 0) + 1;
  return SWEEP_TIMES.map(([s, f], i) => {
    const workspaces = {};
    let partial = false;
    for (const ws of WORKSPACES) {
      const limited = i > 0 && staleWs.includes(ws);
      partial ||= limited;
      workspaces[ws] = {
        phase: limited ? "stopped" : "done", state: limited ? "rate_limited" : "ok", lane: laneOf(ws),
        starting_after: null, analytics_after: null, batch: 200, calls: limited ? 1 : 3, pages: limited ? 0 : 1,
        accounts: limited ? 0 : per[ws] ?? 0, error: limited ? "rate_limited" : null, http_status: limited ? 429 : null,
      };
    }
    const cursor = { window_end: clk.day(1), workspaces, scoring: { stage: "done" } };
    return { id: i + 1, started_at: clk.ago(s), finished_at: clk.ago(f), status: partial ? "partial" : "complete",
      cursor_json: JSON.stringify(cursor), calls: Object.values(workspaces).reduce((a, w) => a + w.calls, 0), notes: null };
  });
}

export const callRows = (clk) =>
  Object.entries(CALLS_TODAY).map(([workspace, calls]) => ({ workspace, day: clk.today, calls }));

/** 30 daily points per domain (from `_from` to today's score), the named
 *  domains' mailboxes, and the fleet line. Unrated = score NULL. */
export function historyRows(clk, domains, mailboxes, namedDomains) {
  const r = rng(30);
  const rows = [];
  const line = (scope, key, from, to) => {
    for (let d = 29; d >= 0; d--) {
      if (to === null) {
        if (d < 7) rows.push({ scope, key, day: clk.day(d), score: null, level: "unrated" });
        continue;
      }
      const t = (29 - d) / 29;
      const noise = d === 0 ? 0 : Math.round((r() - 0.5) * 4);
      const s = Math.max(0, Math.min(100, Math.round(from + (to - from) * t) + noise));
      rows.push({ scope, key, day: clk.day(d), score: s, level: levelFor(s) });
    }
  };
  for (const d of domains) line("domain", d.domain, d._from ?? d.score, d.score);
  const fromOf = new Map(domains.map((d) => [d.domain, (d._from ?? d.score ?? 0) - (d.score ?? 0)]));
  for (const m of mailboxes) {
    if (!namedDomains.has(m.domain)) continue;
    line("mailbox", m.email, m.score === null ? null : Math.min(99, m.score + fromOf.get(m.domain)), m.score);
  }
  const rated = mailboxes.filter((m) => m.score !== null);
  const hp = Math.round(rated.reduce((a, m) => a + m.score, 0) / Math.max(1, rated.length));
  line("fleet", "fleet", Math.min(99, hp + 4), hp);
  return rows;
}
