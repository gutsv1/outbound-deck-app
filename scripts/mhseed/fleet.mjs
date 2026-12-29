// Fleet rows for scripts/seed-mailboxes.mjs: mockup domains + filler.
import { NAMED } from "./named.mjs";
import { MIN_SENDS, bouncedFor, compsFor, laneOf, levelFor, rng } from "./util.mjs";

/** The Instantly workspaces mailbox health reads (MH_WORKSPACES). inlume and
 *  bryt are NOT workspaces: their domains live in westpeak (lanes inlu / bry
 *  by domain, laneOf). salescanyon_ws2 is not watched (2026-11-02). */
export const WORKSPACES = ["westpeak", "salescanyon", "pelicaniq"];
// Filler domain groups; inlume / bryt groups land in the westpeak workspace.
const GROUPS = [...WORKSPACES, "inlume", "bryt"];
const GROUP_WS = { inlume: "westpeak", bryt: "westpeak" };
const STEMS = { westpeak: ["westpeak", "trywestpeak", "getwestpeak"],
  salescanyon: ["salescanyon", "canyonai", "salescanyo", "salescanyonapp", "canyonhq"], pelicaniq: ["pelicaniq", "plq"], inlume: ["inlume", "inlumehq"],
  bryt: ["getbryt", "brytsales"] };
const SUFFIX = ["mail", "reach", "team", "hq", "now", "go", "hello", "send", "flow", "desk", "hub", "works"];
const TLDS = [".com", ".co", ".net", ".io", ".pro"];
const FIRST = ["alex", "bella", "chris", "dina", "eli", "fay", "gabe", "hana", "ivy", "jon", "kira", "liam", "maya",
  "nate", "opal", "pete", "quinn", "rosa", "seth", "tara", "uma", "vic", "wade", "xena", "yuri", "zara"];
const LAST = ["adams", "baker", "clark", "dunn", "ellis", "frost", "gray", "hayes", "irwin", "james", "knox", "lowe"];

/** Filler: `n` domains, mostly green, some yellow, a few Unrated. */
function filler(n, r) {
  const out = [], used = new Set(NAMED.map((d) => d.domain));
  for (let i = 0; used.size < NAMED.length + n; i++) {
    const g = GROUPS[i % GROUPS.length];
    const ws = GROUP_WS[g] ?? g;
    const stem = STEMS[g][i % STEMS[g].length];
    const domain = stem + SUFFIX[Math.floor(r() * SUFFIX.length)] + TLDS[Math.floor(r() * TLDS.length)];
    if (used.has(domain)) continue;
    used.add(domain);
    const roll = r();
    const base = roll < 0.07 ? null : roll < 0.3 ? 45 + Math.floor(r() * 25) : 70 + Math.floor(r() * 29);
    const k = 2 + Math.floor(r() * 4);
    const mailboxes = [];
    for (let j = 0; j < k; j++) {
      const f = FIRST[Math.floor(r() * FIRST.length)], l = LAST[Math.floor(r() * LAST.length)];
      const unrated = base === null || r() < 0.05;
      const s = unrated ? null : Math.max(20, Math.min(99, base + Math.round((r() - 0.5) * 16)));
      const sent = unrated ? Math.floor(r() * MIN_SENDS) : 60 + Math.floor(r() * 120);
      mailboxes.push([`${f}.${l}${j || ""}`, f[0].toUpperCase() + f.slice(1), l[0].toUpperCase() + l.slice(1), s, sent, {}]);
    }
    out.push({ domain, ws, score: null, from: null, mailboxes, filler: true });
  }
  return out;
}

/** {mailboxes, domains, specs} rows; `stale` = workspaces seen 66 min ago. */
export function buildFleet(clk, opts = {}) {
  const r = rng(18);
  const specs = [...NAMED, ...filler(opts.fillerDomains ?? 78, r)];
  if (opts.bulk) specs.push(bulkDomain());
  const mailboxes = [], domains = [];
  const staleWs = new Set(opts.staleWs ?? []);
  let fillerSeen = 0;
  for (const d of specs) {
    const dns = { spf: d.spf ?? "pass", dkim: d.dkim ?? "unknown", dmarc: d.dmarc ?? "pass" };
    const dnsComp = dns.spf === "fail" || dns.dmarc === "fail" ? 0.67 : 1;
    const rated = [];
    for (const [local, first, last, score, sent, x] of d.mailboxes) {
      const c = score === null ? null : x.c ?? compsFor(score, r, dnsComp);
      const level = levelFor(score);
      let seen = staleWs.has(d.ws) ? clk.ago(66) : clk.ago(8);
      let missing = 0;
      // a few filler mailboxes the latest sweep did not return: stale rows
      if (d.filler && !staleWs.has(d.ws) && fillerSeen++ % 60 === 59) { seen = clk.ago(70); missing = 1; }
      const row = {
        email: `${local}@${d.domain}`, workspace: d.ws, domain: d.domain, lane: laneOf(d.ws, d.domain), first_name: first,
        last_name: last, status: x.status ?? 1, warmup_status: x.ws_status ?? 1,
        warmup_score: x.warmup ?? (c ? Math.round(c.warmup * 100) : 90), provider_code: 2, daily_limit: 40,
        instantly_created_at: clk.ago(60 * 24 * 120), sent_7d: sent,
        bounced_7d: x.bounced ?? (c ? Math.max(0, bouncedFor(sent, c.bounces)) : 0),
        spam_14d: x.spam ?? 0, threads_gone_7d: x.gone ?? 0, score, level,
        level_since: clk.ago(level === "red" ? 30 : 60 * 24 * 6), components_json: c ? JSON.stringify(c) : null,
        bench: x.bench ?? "none", bench_since: x.bench && x.bench !== "none" ? clk.ago(40) : null,
        bench_event_at: x.bench === "would_bench" ? clk.ago(6) : null, red_streak: level === "red" ? 2 : 0,
        seen_sweep_id: missing ? 3 : 4, last_scored_sweep_id: 4, missing_sweeps: missing, removed_at: null,
        first_seen_at: clk.ago(60 * 24 * 40), last_seen_at: seen, updated_at: clk.ago(6), prev_workspace: d.ws,
        prev_level: level,
      };
      mailboxes.push(row);
      if (score !== null) rated.push(row);
    }
    const score = d.score !== undefined && d.score !== null ? d.score
      : rated.length ? Math.round(rated.reduce((a, m) => a + m.score, 0) / rated.length) : null;
    domains.push({
      domain: d.domain, workspace: d.ws, lane: laneOf(d.ws, d.domain), mailboxes: d.mailboxes.length, rated: rated.length, score,
      level: levelFor(score), prev_level: levelFor(score), level_since: clk.ago(score !== null && score < 40 ? 6 : 60 * 24 * 5),
      components_json: d.c ? JSON.stringify(d.c) : rated[0]?.components_json ?? null, spf: dns.spf, dkim: dns.dkim,
      dmarc: dns.dmarc, dns_detail: d.detail ?? null, dns_checked_at: dnsChecked(clk),
      dns_due_at: new Date(Date.parse(dnsChecked(clk)) + 86_400_000).toISOString(), updated_at: clk.ago(6),
      _from: d.from ?? (score === null ? null : Math.max(20, Math.min(99, score + Math.round((r() - 0.5) * 20)))),
    });
  }
  return { mailboxes, domains, specs };
}

/** "DNS · checked 03:10 UTC" (mockup D) when today allows, else 1 h ago. */
function dnsChecked(clk) {
  const t = `${clk.today}T03:10:00.000Z`;
  return Date.parse(t) < clk.now.getTime() ? t : clk.ago(60);
}

/** --bulk: one domain with 150 mailboxes (DRILL-E2E-024). */
function bulkDomain() {
  const mailboxes = [];
  for (let i = 0; i < 150; i++) mailboxes.push([`sender${String(i).padStart(3, "0")}`, "Sender", `No${i}`, 40 + (i % 60), 90, {}]);
  return { domain: "bulkdomain.example", ws: "salescanyon", score: null, from: null, mailboxes };
}
