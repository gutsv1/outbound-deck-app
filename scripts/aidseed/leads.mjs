// The fictional leads of the AI reply drafts fixture, one per draft state
// (scripts/seed-aidrafts.mjs). Every address is on the reserved `.example`
// TLD: that suffix is also how the seed finds, and deletes, only its own rows.
//
// draft: ready | drafting | queued | refused | failed | timed_out | used |
//        used_edited | null (no draft row). mins = how long ago the reply came.

export const MAILBOX = { westpeak: "dan.price@westpeakgrowth.example", pelicaniq: "tom.byrne@plqoutreach.example" };
export const CAMPAIGN = {
  westpeak: { id: "a1d5eed0-0000-4000-8000-000000000001", name: "CloudPeak - Local Shops Nov" },
  pelicaniq: { id: "a1d5eed0-0000-4000-8000-000000000002", name: "Pelican - Agencies Nov" },
};

// The guard-proven texts (handoff, TASK-004-007 / 008).
export const TEXT_OK = "Hi,\n\nThanks for the reply. Happy to answer any questions here.\n\nBest,\nSam";
export const TEXT_REFUSED = "Hi Maya,\n\nThanks for the reply. I will send you a calendar invite shortly.\n\nBest,\nSam";
export const REFUSED_ACTION = "no_invite_promise";
export const REFUSED_WHY = "Do NOT send this draft. Do not promise an invite: no meeting is booked for this lead. Offer the booking link or ask for a time instead.";

const L = (draft, ws, lead, type, mins, reply) => ({ draft, ws, lead, type, mins, reply });

export const LEADS = [
  L("ready", "westpeak", "maya@harbor-bakery.example", "pricing_inquiry", 42,
    "Thanks for reaching out. What does it cost per month, and is there a contract?"),
  L("drafting", "westpeak", "leo@northside-cycles.example", "demo_request", 6,
    "This looks useful. Can you show me how it works this week?"),
  L("queued", "pelicaniq", "ines@quill-agency.example", "info_request", 3,
    "Can you send a bit more detail on how sequences work?"),
  L("refused", "westpeak", "omar@fernhill-dental.example", "meeting_request", 95,
    "Sure, Thursday afternoon works. Send me a calendar invite."),
  L("failed", "pelicaniq", "greta@lumen-studio.example", "info_request", 130,
    "Do you integrate with our in-house CRM over SFTP?"),
  L("timed_out", "westpeak", "pablo@tidewater-surf.example", "interested", 200,
    "Interesting. Tell me more about how this would work for a surf shop."),
  L("used", "westpeak", "nora@juniper-florist.example", "pricing_inquiry", 300,
    "How much is the starter plan?"),
  L("used_edited", "pelicaniq", "sven@koru-coffee.example", "interested", 420,
    "Yes, I would like to hear more."),
  L(null, "westpeak", "tess@maple-yoga.example", "follow_up", 15,
    "Can you check back with me next month?"),
  L(null, "pelicaniq", "ravi@ember-print.example", "not_interested", 55,
    "Not interested, thanks."),
];
