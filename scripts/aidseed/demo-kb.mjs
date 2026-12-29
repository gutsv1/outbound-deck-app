// Knowledge base of the DEMO set (scripts/seed-aidrafts.mjs --demo), the one
// the narrated QA video is recorded on. Every price, offer and name here is
// INVENTED so the screen looks real: none of it is a real Westpeak, PelicanIQ
// or Inlume term, and it must never be copied into production.
// Ids are fixed (from 900001) so the seeded drafts and the stub agent's
// answers (demo-drafts.mjs) can name the entries they used.

export const DEMO_ACTOR = "jasper@example.test";

const ENTRIES = [
  ["Westpeak pricing", "pricing", "westpeak", 1,
    "The Growth plan is 99 dollars per month, billed monthly, with no setup fee. It includes landing pages, email campaigns and one onboarding call. Do not quote any other price."],
  ["The offer: free marketing review", "offer", "westpeak", 1,
    "Every prospect can have a free 20-minute marketing review. We look at their website and their last campaign and send three written suggestions. No card is needed."],
  ["Objection: we already use another tool", "objections", "all", 1,
    "Do not criticise the other tool. Say that many customers ran both for a month. Ask which part of their current setup takes the most time and offer to show that one part."],
  ["Objection: no time right now", "objections", "all", 1,
    "Agree that timing matters. Offer the written marketing review instead of a call, because it needs nothing from them. Ask when a better month would be."],
  ["Tone of voice", "tone", "all", 1,
    "Short, friendly and plain. Two or three short paragraphs. No exclamation marks, no buzzwords. Use the prospect's first name. End with one clear next step."],
  ["Do not say", "do_not_say", "all", 1,
    "Never promise results, discounts or delivery dates. Never say a meeting is booked or that an invite is on its way. Never name other customers."],
  ["PelicanIQ pricing", "pricing", "pelicaniq", 1,
    "PelicanIQ is 59 dollars per user per month on the Team plan. There is a 14-day free trial with no card. Do not quote any other price."],
  ["Inlume offer: patient recall check", "offer", "inlume", 1,
    "Inlume offers clinics a free patient recall check: we estimate how many overdue patients could be brought back with reminders. It takes one short call."],
  ["Booking a demo", "faq", "all", 1,
    "Demos are 20 minutes on video. Share the booking link https://book.westpeak-demo.example/20min and let the prospect pick a time that suits them."],
  ["Spring promotion (ended)", "offer", "westpeak", 0,
    "Two months free on annual plans. This promotion ended and is switched off. Kept for reference only."],
];

/** [{id, title, category, scope, content, active}] in list order. */
export const DEMO_KB = ENTRIES.map(([title, category, scope, active, content], i) => ({
  id: 900001 + i, title, category, scope, content, active,
}));

/** What a card for `ws` would carry: the active entries for all workspaces or this one. */
export const demoKbFor = (ws) => DEMO_KB.filter((e) => e.active && (e.scope === "all" || e.scope === ws))
  .map(({ id, title, category }) => ({ id, title, category }));
