// A NEW prospect reply on the demo instance, played the way Instantly's
// webhook listener reports one (scripts/aidraft-demo.sh reply <scenario>):
//   1. the thread (our cold email + the reply) is added to the threads file
//      the Instantly stub serves, so the conversation pane and the draft
//      card read the same messages;
//   2. a bearer POST to /api/ingest/reply-sla on 127.0.0.1 with the demo's
//      fake token. The base URL must be loopback: this script refuses any other.
//
//   node scripts/aidseed/demo-reply.mjs <scenario> --base=http://127.0.0.1:8791 --state=DIR [--token=T]
//
// Each scenario has a few fictional senders and takes the next unused one,
// so the same command can be run again during a recording.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEMO_CAMPAIGNS, DEMO_MAILBOX } from "./demo-leads.mjs";

const S = (ws, text, leads) => ({ ws, text, leads });
export const SCENARIOS = {
  pricing: S("westpeak", "Thanks for reaching out. What does it cost per month, and is there a contract?",
    ["hannah.brooks@cedar-books.example", "marco.silva@pine-street-barbers.example", "elena.fox@willow-pets.example"]),
  "demo-request": S("westpeak", "This looks useful. Can you show me how it works this week?",
    ["owen.clarke@redbrick-gym.example", "priya.nair@lakeside-optics.example"]),
  refused: S("westpeak", "Sure, Thursday afternoon works. Send me a calendar invite.",
    ["felix.wagner@summit-climbing.example", "amira.saleh@orchard-spa.example"]),
  "no-answer": S("pelicaniq", "Yes, I would like to hear more about how this works.",
    ["no-answer.demo@slowpost-agency.example"]),
  "not-interested": S("westpeak", "Not interested, thanks.",
    ["gus.turner@ironbridge-tools.example", "mina.park@bluedoor-cafe.example"]),
};

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");

async function main() {
  const name = process.argv[2], sc = SCENARIOS[name];
  const base = arg("base") || "", state = arg("state");
  if (!sc || !state) {
    console.error(`usage: demo-reply.mjs <${Object.keys(SCENARIOS).join("|")}> --base=http://127.0.0.1:<port> --state=DIR`);
    process.exit(2);
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) {
    console.error("demo-reply: --base must be http://127.0.0.1:<port> (this script never posts anywhere else)");
    process.exit(2);
  }
  const file = resolve(state, "seed-aidrafts-threads.json");
  const threads = JSON.parse(readFileSync(file, "utf8"));
  const lead = sc.leads.find((l) => !threads[l]);
  if (!lead) {
    console.error(`demo-reply: every '${name}' sender was used; run 'scripts/aidraft-demo.sh reset' for a fresh set`);
    process.exit(1);
  }
  const camp = DEMO_CAMPAIGNS[sc.ws], us = DEMO_MAILBOX[sc.ws], now = Date.now();
  const id = `demo-${name}-${now}`;
  const msg = (mid, out, at, subject, text) => ({
    id: mid, ue_type: out ? 1 : 2, lead, eaccount: us, campaign_id: camp.id,
    from_address_email: out ? us : lead, to_address_email: out ? lead : us, subject,
    timestamp_email: at, timestamp_created: at, body: { text, html: `<div>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</div>` },
  });
  threads[lead] = [
    msg(`${id}-out`, true, new Date(now - 86_400_000).toISOString(), camp.subject,
      "Hi,\n\nI had a quick idea for getting more local customers from your website. Would a short review of your current page be useful?\n\nDan"),
    msg(id, false, new Date(now).toISOString(), "Re: " + camp.subject, sc.text),
  ];
  writeFileSync(file, JSON.stringify(threads, null, 1) + "\n");
  const res = await fetch(base + "/api/ingest/reply-sla", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${arg("token") || "e2e-ingest-token"}` },
    body: JSON.stringify({ workspace: sc.ws, lead_email: lead, email_id: id, subject: "Re: " + camp.subject,
      eaccount: us, body_text: sc.text, received_at: new Date(now).toISOString() }),
  });
  const body = await res.json().catch(() => null);
  console.log(JSON.stringify({ scenario: name, lead, status: res.status, id: body?.id ?? null, warm: body?.warm ?? true }));
  if (!res.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
