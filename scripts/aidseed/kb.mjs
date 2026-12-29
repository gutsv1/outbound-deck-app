// Knowledge base of the AI reply drafts fixture (scripts/seed-aidrafts.mjs).
// Every price, offer and name here is INVENTED for local testing: none of it
// is a real Westpeak term, and it must never be copied into production.
// Ids are fixed (from KB_ID0) so the seeded drafts can name the entries they
// were sent and used.

export const KB_ID0 = 900001;
export const SEED_ACTOR = "seed-aidrafts@example.test";

const ENTRIES = [
  ["Starter plan pricing", "pricing", "westpeak", 1,
    "The Starter plan is 49 dollars per month, billed monthly. There is no setup fee. Annual billing is not offered in this fixture."],
  ["What the free trial includes", "offer", "all", 1,
    "Every new account starts with a 14-day free trial with all features. No card is needed to start. A person from the team helps with the first campaign."],
  ["Already using another tool", "objections", "all", 1,
    "If the prospect already uses another tool, do not criticise it. Offer to show the one thing we do differently and ask which part of their current setup takes the most time."],
  ["How we write", "tone", "all", 1,
    "Short, friendly and plain. Two or three short paragraphs. No exclamation marks, no buzzwords, one clear next step at the end."],
  ["Never say", "do_not_say", "all", 1,
    "Never promise results, discounts or dates. Never say a meeting is booked. Never mention other customers by name."],
  ["How sequences work", "faq", "pelicaniq", 1,
    "A sequence is a series of emails sent a few days apart. It stops for a prospect as soon as that prospect replies."],
  ["Old holiday offer", "offer", "westpeak", 0,
    "The holiday offer ended. Kept for reference only, switched off."],
];

/** [{id, title, category, scope, content, active}] in list order. */
export const KB = ENTRIES.map(([title, category, scope, active, content], i) => ({
  id: KB_ID0 + i, title, category, scope, content, active,
}));

/** What a card for `ws` would carry: the active entries for all workspaces or this one. */
export const kbFor = (ws) => KB.filter((e) => e.active && (e.scope === "all" || e.scope === ws))
  .map(({ id, title, category }) => ({ id, title, category }));
