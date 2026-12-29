// Instantly threads of the AI reply drafts fixture, in the shape
// scripts/instantly-dev-stub.py serves on GET /api/v2/emails?lead= and that
// handleLeadThread (src/leaddashboard.ts) and the draft drain read:
// id, ue_type (2 = from the lead, 1 = sent by us), from/to, subject,
// timestamp_email, campaign_id, body {text, html}.

import { CAMPAIGN, MAILBOX, TEXT_OK } from "./leads.mjs";

const SUBJECT = "A quick idea";
const html = (t) => "<div>" + t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>") + "</div>";

function item(l, id, out, at, subject, text) {
  const us = l.mailbox ?? MAILBOX[l.ws];
  return {
    id, ue_type: out ? 1 : 2, lead: l.lead, eaccount: us, campaign_id: (l.campaign ?? CAMPAIGN[l.ws]).id,
    from_address_email: out ? us : l.lead, to_address_email: out ? l.lead : us,
    subject, timestamp_email: at, timestamp_created: at, body: { text, html: html(text) },
  };
}

/** Oldest first: our cold email, the lead's reply (its id is the reply
 *  row's email_id), and our answer on the rows a draft was used for. */
export function threadFor(l, i, clk) {
  const n = i + 1, subject = l.subject ?? SUBJECT, sent = l.text ?? TEXT_OK;
  const out = [
    item(l, `aidseed-out-${n}`, true, clk.ago(l.mins + 1440), subject,
      l.cold ?? "Hi,\n\nI had a quick idea for getting you more customers from your website. Worth a short chat?\n\nSam"),
    item(l, `aidseed-in-${n}`, false, clk.ago(l.mins), "Re: " + subject, l.reply),
  ];
  if (l.draft === "used" || l.draft === "used_edited") {
    out.push(item(l, `aidseed-sent-${n}`, true, clk.ago(l.mins - 25), "Re: " + subject,
      l.draft === "used" ? sent : sent.replace("Happy to answer", "Glad to answer").replace("Glad to hear it.", "Great to hear.")));
  }
  return out;
}
