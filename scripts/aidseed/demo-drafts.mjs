// What the STUB agent answers on the demo instance (scripts/aidraft-demo.sh):
// written by `seed-aidrafts.mjs --demo` as seed-aidrafts-agent.json and read
// by `scripts/jethatch-dev-stub.py --drafts=<file>`. The stub is a local
// stand-in for the JetHatch drafting agent: it does not think, it picks the
// first rule whose `match` words appear in the prospect's message. The facts
// repeat the INVENTED knowledge base of demo-kb.mjs (ids in `kb`).
// {first} is the prospect's first name, taken from the address. `again` is
// used when the same lead gets another card (a Redraft), so the second
// draft visibly differs from the first.

const SIGN = "\n\nBest,\nDan";

export const DEMO_AGENT_DRAFTS = {
  // The reply guard refuses this one (an invite promise with no meeting booked).
  refused: "Hi {first},\n\nThanks for the reply. I will send you a calendar invite shortly." + SIGN,
  rules: [
    { match: ["cost", "price", "pricing", "how much"], kb: [900001, 900002, 900005],
      text: "Hi {first},\n\nThanks for the reply. The Growth plan is 99 dollars per month, billed monthly, with no setup fee. It includes landing pages, email campaigns and one onboarding call.\n\nIf it helps, we can start with a free 20-minute marketing review of your website. Would that be useful?" + SIGN,
      again: "Hi {first},\n\nGood question. The Growth plan is 99 dollars per month. It is billed monthly and there is no setup fee.\n\nWould you like a free 20-minute marketing review of your website first?" + SIGN },
    { match: ["demo", "show me", "calendar", "thursday", "meet"], kb: [900009, 900005],
      text: "Hi {first},\n\nHappy to show you. A demo is 20 minutes on video, and you can pick a time that suits you here: https://book.westpeak-demo.example/20min\n\nIs there one thing you would most like to see?" + SIGN },
    { match: ["recall", "patients", "clinic"], kb: [900008, 900009],
      text: "Hi {first},\n\nThanks for the question. The recall check is free: we estimate how many overdue patients could be brought back with reminders, and it takes one short call.\n\nYou can pick a time here: https://book.westpeak-demo.example/20min" + SIGN },
    { match: [], kb: [900002, 900005],
      text: "Hi {first},\n\nThanks for the reply. A good first step is our free 20-minute marketing review: we look at your website and your last campaign and send three written suggestions.\n\nWould that be useful?" + SIGN },
  ],
};
