// The fictional leads of the DEMO set (scripts/seed-aidrafts.mjs --demo):
// twelve Lead Dashboard rows across westpeak / pelicaniq / inlume that look
// like a working day, with a draft in every state. Every business is
// invented and every address is on the reserved `.example` TLD, which is
// also how the seed finds, and deletes, only its own rows.
//
// draft: as in leads.mjs. mins = how long ago the reply came (relative to
// the seed's "now", so the table always looks current).

import { demoKbFor } from "./demo-kb.mjs";
import { REFUSED_ACTION, REFUSED_WHY } from "./leads.mjs";

export { REFUSED_ACTION, REFUSED_WHY };
// The two mailboxes of the local fleet seed (scripts/seed-mailboxes.mjs), so a
// Send goes through the Instantly stub. Inlume is a campaign group inside the
// Westpeak workspace: same mailbox.
const MAILBOX = { westpeak: "dan.price@westpeakgrowth.example", pelicaniq: "tom.byrne@plqoutreach.example",
  inlume: "dan.price@westpeakgrowth.example" };
const CAMPAIGN = {
  westpeak: { id: "a1d5eed0-0000-4000-8000-0000000000d1", name: "Westpeak - Local Shops Dec", subject: "More walk-ins from your website" },
  pelicaniq: { id: "a1d5eed0-0000-4000-8000-0000000000d2", name: "PelicanIQ - Agencies Dec", subject: "Follow-ups that send themselves" },
  inlume: { id: "a1d5eed0-0000-4000-8000-0000000000d3", name: "Inlume - Clinics Recall Dec", subject: "Bringing overdue patients back" },
};
const COLD = {
  westpeak: "Hi,\n\nI had a quick idea for getting more local customers from your website. Would a short review of your current page be useful?\n\nDan",
  pelicaniq: "Hi,\n\nMost agencies we talk to lose deals because follow-ups slip. Would it help to see how others automate them?\n\nTom",
  inlume: "Hi,\n\nMany clinics have patients who are overdue for a visit and never hear from anyone. Would a free recall check be useful?\n\nDan",
};

// Draft texts of the seeded rows (stored as they are; a live draft goes
// through the reply guard, a seeded one does not).
const T = {
  maya: "Hi Maya,\n\nThanks for the reply. The Growth plan is 99 dollars per month, billed monthly, with no setup fee. It includes landing pages, email campaigns and one onboarding call.\n\nIf it helps, we can start with a free 20-minute marketing review of your website. Would that be useful?\n\nBest,\nDan",
  daniel: "Hi Daniel,\n\nThanks for the question. The recall check is free: we estimate how many of your overdue patients could be brought back with reminders. It takes one short call.\n\nYou can pick a time here: https://book.westpeak-demo.example/20min\n\nBest,\nDan",
  omar: "Hi Omar,\n\nThanks for the reply. I will send you a calendar invite shortly.\n\nBest,\nDan",
  nora: "Hi Nora,\n\nThanks for asking. The Growth plan is 99 dollars per month, billed monthly, with no setup fee.\n\nWould a free 20-minute marketing review be a good next step?\n\nBest,\nDan",
  sven: "Hi Sven,\n\nGlad to hear it. PelicanIQ is 59 dollars per user per month on the Team plan, with a 14-day free trial and no card.\n\nWould you like to see it on a 20-minute video call?\n\nBest,\nTom",
};
const L = (draft, ws, lead, type, mins, reply, more = {}) => ({ draft, ws, lead, type, mins, reply, ...more });

const RAW = [
  L("ready", "westpeak", "maya.ortiz@harbor-bakery.example", "pricing_inquiry", 14,
    "Thanks for reaching out. What does it cost per month, and is there a contract?", { text: T.maya, used: [900001, 900002] }),
  L("drafting", "westpeak", "leo.marsh@northside-cycles.example", "demo_request", 2,
    "This looks useful. Can you show me how it works this week?"),
  L("queued", "pelicaniq", "ines.duarte@quill-agency.example", "info_request", 1,
    "Can you send a bit more detail on how the follow-ups work?"),
  L("ready", "inlume", "daniel.cho@brightsmile-dental.example", "info_request", 37,
    "How does the patient recall check work? We have about 2,000 patients on file.", { text: T.daniel, used: [900008, 900009] }),
  L("refused", "westpeak", "omar.haddad@fernhill-fitness.example", "meeting_request", 95,
    "Sure, Thursday afternoon works. Send me a calendar invite.", { text: T.omar, used: [900009] }),
  L("failed", "pelicaniq", "greta.lindqvist@lumen-studio.example", "info_request", 130,
    "Do you integrate with our in-house CRM over SFTP?",
    { notes: "The knowledge base says nothing about SFTP or custom CRM integrations." }),
  L("timed_out", "westpeak", "pablo.reyes@tidewater-surf.example", "interested", 200,
    "Interesting. Tell me more about how this would work for a surf shop."),
  L("used", "westpeak", "nora.whitfield@juniper-florist.example", "pricing_inquiry", 300,
    "How much is the plan you mentioned?", { text: T.nora, used: [900001, 900002] }),
  L("used_edited", "pelicaniq", "sven.aalto@koru-coffee.example", "interested", 420,
    "Yes, I would like to hear more.", { text: T.sven, used: [900007, 900009] }),
  L(null, "westpeak", "tess.nguyen@maple-yoga.example", "follow_up", 25,
    "Can you check back with me next month?"),
  L(null, "pelicaniq", "ravi.patel@ember-print.example", "not_interested", 55,
    "Not interested, thanks."),
  L(null, "inlume", "carla.benson@oakline-clinic.example", "dnc", 75,
    "Please remove me from your list and do not contact us again."),
];

/** The leads with what build.mjs / threads.mjs need spelled out per lead. */
export const DEMO_LEADS = RAW.map((l) => ({
  ...l, mailbox: MAILBOX[l.ws], campaign: CAMPAIGN[l.ws], subject: CAMPAIGN[l.ws].subject, cold: COLD[l.ws],
  kb: demoKbFor(l.ws), board: "demo-board",
}));
export const DEMO_CAMPAIGNS = CAMPAIGN;
export const DEMO_MAILBOX = MAILBOX;
