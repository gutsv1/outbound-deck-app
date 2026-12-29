// Damage feed, Would-have-acted decisions (mockup E), sent replies and spam
// reports for scripts/seed-mailboxes.mjs. Minutes-ago offsets reproduce the
// mockups' clock (sweep 14:45, page read at 14:51).
import { laneOf, rng } from "./util.mjs";

// inlume / bryt are not workspaces: their mailboxes sit in westpeak and the
// lane comes from the domain (laneOf mirrors src/mhlane.ts).
const ev = (min, kind, severity, hp, ws, domain, email, detail, shadow = 0) =>
  ({ min, kind, severity, hp_delta: hp, workspace: ws, lane: laneOf(ws, domain), domain, email, detail, shadow });

/** The feed of mockups A and D, mockup E's four shadow benches, older noise. */
export function eventRows(clk, mailboxes, extra = {}) {
  const W = "westpeakorder.example", G = "growthsalescanyonai.example";
  const list = [
    ev(4, "spam_report", "damage", -18, "salescanyon", G, `bettina@${G}`, `Lead reports spam folder · bettina@${G}`),
    ev(6, "level_red", "damage", -25, "westpeak", W, null, "Domain turned red (39)"),
    // same minute: grace first so landon (higher id) lists first, as in mockup E
    ev(6, "would_bench", "info", null, "westpeak", W, `grace.miller@${W}`, "Hard damage: thread gone (Instantly 404)", 1),
    ev(6, "would_bench", "info", null, "westpeak", W, `landon.rhodes@${W}`, "Red on 2 sweeps (HP 30) · 2 spam reports", 1),
    ev(21, "would_bench", "info", null, "westpeak", "inlumereach.example", "olivia.hart@inlumereach.example", "Hard damage: Instantly sending error", 1),
    ev(21, "thread_gone", "damage", -10, "westpeak", "inlumereach.example", "olivia.hart@inlumereach.example", "Thread gone: mailbox removed"),
    ev(109, "guard_would_block", "info", null, "westpeak", "westpeak.example", "igor.v@westpeak.example",
      "Guard would block: wrong mailbox igor.v@westpeak.example ≠ mark.sutton@brytservices.example", 1),
    ev(120, "spam_report", "damage", -18, "westpeak", W, `landon.rhodes@${W}`, "Lead reports spam: “found this in my junk folder”"),
    ev(180, "thread_gone", "damage", -10, "westpeak", W, `grace.miller@${W}`, "Thread gone (mailbox removed)"),
    ev(180, "dns_fail", "damage", -15, "salescanyon", "getsalescanyonhq.example", null, "DMARC record missing"),
    ev(240, "healed", "heal", 31, "pelicaniq", "plqoutreach.example", null, "Back to green (84)"),
    ev(293, "would_bench", "info", null, "salescanyon", G, `bettina@${G}`, "Hard damage: spam report", 1),
    ev(300, "warmup_drop", "damage", -9, "pelicaniq", "pelicaniqmail.example", "sam.ortiz@pelicaniqmail.example", "Warmup 92 → 61"),
    ev(23 * 60, "bounce_spike", "damage", -12, "westpeak", W, `landon.rhodes@${W}`, "Bounce rate 4.9% (7 d)"),
    ev(40 * 1440, "would_bench", "info", null, "pelicaniq", "pelicaniqmail.example", "kate.ng@pelicaniqmail.example", "Red on 2 sweeps (HP 35)", 1),
  ];
  // older feed history (2-6 days) from the filler fleet, for paging
  const r = rng(7);
  const pool = mailboxes.filter((m) => m.score !== null && !m.domain.startsWith("bulk"));
  for (let i = 0; i < 24; i++) {
    const m = pool[Math.floor(r() * pool.length)];
    const heal = r() < 0.4;
    list.push(ev(1440 * 2 + i * 190, heal ? "healed" : "warmup_drop", heal ? "heal" : "damage", heal ? 12 : -6,
      m.workspace, m.domain, m.email, heal ? `Back to green (${Math.max(70, m.score)})` : "Warmup 88 → 79"));
  }
  if (extra.bulkDecisions) {
    for (let i = 0; i < 120; i++) list.push(ev(30 + i * 7, "would_bench", "info", null, "salescanyon",
      "bulkdomain.example", `sender${String(i).padStart(3, "0")}@bulkdomain.example`, `Red on 2 sweeps (HP ${30 + (i % 9)})`, 1));
  }
  return list.sort((a, b) => b.min - a.min || 0)
    .map((e, i) => ({ ...e, at: clk.ago(e.min - i * 1e-3), sweep_id: e.min < 60 * 24 ? 4 : null, min: undefined }));
}

const SENT_BASE = 900001; // seeded sent-reply ids; DELETE ... WHERE id >= 900000 clears them

/** Mockup E guard rows + older ones + 312 passes; each blocked-in-shadow row links a real send. */
export function guardRows(clk) {
  const g = (min, guard, ws, agent, deal, eaccount, expected, observed, reason, sent) =>
    ({ min, guard, decision: "would_block", workspace: ws, agent, lane: laneOf(ws, eaccount), deal_id: deal, eaccount, expected,
      observed, reason, sent });
  const blocks = [
    g(109, "right_mailbox", "westpeak", "bry", 88123, "igor.v@westpeak.example", "mark.sutton@brytservices.example", null, "lead_wrote_other_mailbox", 1),
    g(124, "persona_name", "salescanyon", "saleout", 90211, "emily.carter@salescanyonteam.example", "emily", "benjamin", "signoff_name_mismatch", 1),
    g(216, "right_mailbox", "westpeak", "westi", 87710, "sara.n@westpeakgrowth.example", "ava.chen@trywestpeaknow.example", null, "lead_wrote_other_mailbox", 1),
    g(10 * 1440, "right_mailbox", "pelicaniq", "plqi", 85002, "kate.ng@pelicaniqmail.example", "eva.ruiz@plqoutreach.example", null, "lead_wrote_other_mailbox", 1),
    g(20 * 1440, "persona_name", "westpeak", "inlu", 83110, "paul.west@inlumehello.example", "paul", "adam", "signoff_name_mismatch", 1),
  ];
  const sent = [], guards = [];
  blocks.forEach((b, i) => {
    const at = clk.ago(b.min);
    sent.push({ id: SENT_BASE + i, deal_id: b.deal_id, agent: b.agent, workspace: b.workspace,
      reply_to_uuid: `e2e-reply-${i + 1}`, eaccount: b.eaccount, body_sha: `e2e-seed-${i + 1}`, guard_action: "send", sent: 1,
      instantly_email_id: `stub-seed-${i + 1}`, error: null, created_at: at });
    guards.push({ created_at: at, guard: b.guard, mode: "shadow", decision: b.decision, workspace: b.workspace, agent: b.agent,
      lane: b.lane, deal_id: b.deal_id, reply_to_uuid: `e2e-reply-${i + 1}`, eaccount: b.eaccount, expected: b.expected,
      observed: b.observed, reason: b.reason, lookup_ms: 0, sent_reply_id: SENT_BASE + i });
  });
  // [workspace, agent]: inlu sends from the westpeak workspace.
  const ws = [["westpeak", "westi"], ["salescanyon", "saleout"], ["pelicaniq", "plqi"], ["westpeak", "inlu"]];
  for (let i = 0; i < 312; i++) {
    const [w, agent] = ws[i % ws.length];
    guards.push({ created_at: clk.ago(10 + i * 31), guard: i % 2 ? "persona_name" : "right_mailbox", mode: "shadow",
      decision: "pass", workspace: w, agent, lane: laneOf(w), deal_id: 80000 + i, reply_to_uuid: `e2e-pass-${i}`,
      eaccount: null, expected: null, observed: null, reason: null, lookup_ms: 0, sent_reply_id: null });
  }
  return { sent, guards };
}

/** Attributed reports behind the feed + one unresolved (stub knows its email id). */
export function spamRows(clk) {
  const s = (min, ws, id, eaccount, domain, attribution, phrase) => ({ workspace: ws, lead_email: `lead.${id}@example.com`,
    email_id: id, eaccount, domain, attribution, phrase, received_at: clk.ago(min), resolve_attempts: 0, created_at: clk.ago(min) });
  return [
    s(4, "salescanyon", "e2e-spam-1", "bettina@growthsalescanyonai.example", "growthsalescanyonai.example", "mailbox", "spam folder"),
    s(120, "westpeak", "e2e-spam-2", "landon.rhodes@westpeakorder.example", "westpeakorder.example", "mailbox", "found this in my junk folder"),
    s(30 * 60, "westpeak", "e2e-spam-3", "landon.rhodes@westpeakorder.example", "westpeakorder.example", "mailbox", "in my spam"),
    s(15, "pelicaniq", "e2e-spam-unresolved", null, null, null, "went to spam"),
  ];
}

/** /emails/{id} answers the stub serves (eaccount of the lead's reply). */
export const stubEmails = { "e2e-spam-unresolved": "kate.ng@pelicaniqmail.example", "e2e-spam-1": "bettina@growthsalescanyonai.example" };
