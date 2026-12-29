// Row builders of the AI reply drafts fixture (scripts/seed-aidrafts.mjs):
// one reply row, at most one draft row and one Instantly thread per lead.
// A lead may spell out its own mailbox, campaign, subject, kb (entries sent),
// used (entry ids), text, notes and board (the --demo set does); the default
// set leaves them out and gets the values of leads.mjs / kb.mjs.

import { createHash, createHmac } from "node:crypto";
import { kbFor } from "./kb.mjs";
import { CAMPAIGN, MAILBOX, REFUSED_ACTION, REFUSED_WHY, TEXT_OK, TEXT_REFUSED } from "./leads.mjs";

export const ROW_ID0 = 900001;
const TAG = { not_interested: "negative", dnc: "negative", follow_up: "neutral" };
const USED = ["used", "used_edited"];

/** Same derivation as draftTokenFor() in src/aidraft.ts, so the callback of
 *  a seeded `drafting` row can be played with the local fake secret. */
export function draftToken(secret, deadlineId, createdAt) {
  return createHmac("sha256", secret).update(`aidraft-v1|${deadlineId}|${createdAt}`).digest("base64url");
}

/** sdr_reply_deadlines row. Open rows get a deadline in the FUTURE so the
 *  SLA tick never alerts on a fixture row. */
export function replyRow(l, i, clk) {
  const answered = USED.includes(l.draft);
  return {
    id: ROW_ID0 + i, workspace: l.ws, lead_email: l.lead, email_id: `aidseed-in-${i + 1}`,
    received_at: clk.ago(l.mins), deadline_at: answered ? clk.ago(l.mins - 240) : clk.ago(-2880),
    state: answered ? "answered" : "open", preview: l.reply, eaccount: l.mailbox ?? MAILBOX[l.ws],
    response_type: l.type, campaign_name: (l.campaign ?? CAMPAIGN[l.ws]).name, tag: TAG[l.type] ?? "positive",
    latency_min: answered ? 25 : null, answered_at: answered ? clk.ago(l.mins - 25) : null, created_at: clk.ago(l.mins),
  };
}

/** sdr_ai_drafts row for the lead's state, or null. */
export function draftRow(l, i, clk, secret) {
  if (!l.draft) return null;
  const created = clk.ago(l.mins), carded = clk.ago(l.mins - 1), done = clk.ago(l.mins - 3);
  const sent = l.kb ?? kbFor(l.ws);
  const row = {
    id: ROW_ID0 + i, deadline_id: ROW_ID0 + i, attempt: 1, trigger: "auto", status: "queued", workspace: l.ws,
    lead_email: l.lead, qualified_type: l.type,
    token_hash: createHash("sha256").update(draftToken(secret, ROW_ID0 + i, created)).digest("hex"),
    // A queued fixture row is due far in the future: the drain leaves it queued.
    next_attempt_at: clk.ago(-1440), created_at: created, updated_at: created, thread_partial: 0, create_attempts: 0,
  };
  if (l.draft === "queued") return row;
  Object.assign(row, {
    status: "drafting", board_id: l.board ?? "e2e-board", card_id: `seed-card-${i + 1}`, card_number: 500 + i,
    card_session_id: `seed-sess-${i + 1}`, kb_sent: JSON.stringify(sent), campaign_name: (l.campaign ?? CAMPAIGN[l.ws]).name,
    create_attempts: 1, next_attempt_at: null, claimed_at: carded, card_created_at: carded, updated_at: carded,
  });
  if (l.draft === "drafting") return row;
  row.updated_at = done;
  if (l.draft === "failed") return Object.assign(row, { status: "failed", error: "kb_insufficient",
    agent_notes: l.notes ?? "The knowledge base says nothing about SFTP or custom CRM integrations." });
  if (l.draft === "timed_out") return Object.assign(row, { status: "failed", error: "timed_out", updated_at: clk.ago(l.mins - 16) });
  const refused = l.draft === "refused";
  Object.assign(row, {
    status: refused ? "refused" : "ready", draft_subject: "Re: " + (l.subject ?? "A quick idea"), draft_text: l.text ?? (refused ? TEXT_REFUSED : TEXT_OK),
    kb_used: JSON.stringify(l.used ?? sent.slice(0, 2).map((e) => e.id)), guard_state: refused ? "refused" : "allowed",
    guard_action: refused ? REFUSED_ACTION : null, guard_instruction: refused ? REFUSED_WHY : null, drafted_at: done,
  });
  if (USED.includes(l.draft)) Object.assign(row, { used_at: clk.ago(l.mins - 25), used_edited: l.draft === "used" ? 0 : 1, updated_at: clk.ago(l.mins - 25) });
  return row;
}
