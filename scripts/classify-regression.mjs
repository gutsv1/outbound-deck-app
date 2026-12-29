// Regression suite for the Lead Responses classifier.
//
// Every case below is a real message (or a close variation) from a lead the
// dashboard got wrong at least once. Run with:  npm run test:classify
//
// The suite bundles src/ldclassify.ts with esbuild and asserts the TAG, the
// Response Type and the human/automated decision, plus the properties that
// have broken repeatedly:
//   * a rejection outranks positive keywords elsewhere in the message
//   * "not looking forward to it" is not a meeting confirmation
//   * an unsubscribe footer / quoted text is not a DNC request
//   * classification is deterministic (same text -> same answer, repeatedly)
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cls-"));
const bundle = join(dir, "cls.mjs");
execFileSync("npx", ["esbuild", "src/ldclassify.ts", "--bundle", "--format=esm", "--log-level=error", `--outfile=${bundle}`], { stdio: "inherit" });
const { classifyResponse, meetingConfirmed, meetingConfirmedInThread } = await import(bundle);

const cases = [
  // ---- explicit stop-contact requests: DNC, negative -----------------------
  ["i dont want to hear from you again", "dnc", "negative", false],
  ["don't send emails anymore.", "dnc", "negative", false],
  ["We did not request and have no interest in the services you're offering. Please *remove our email from your database* and *do not contact us again*.", "dnc", "negative", false],
  ["Do not contact us again. This is our final notice.", "dnc", "negative", false],
  ["Please take me off your list please", "dnc", "negative", false],
  ["No more emails.", "dnc", "negative", false],
  ["Stop emailing me.", "dnc", "negative", false],
  ["Stop writing here I don't work on that website", "dnc", "negative", false],
  ["Please remove me from your mailing list.", "dnc", "negative", false],

  // ---- polite / plain rejections: negative, not_interested ----------------
  ["No, thank you.", "not_interested", "negative", false],
  ["Not interested.", "not_interested", "negative", false],
  ["Unfortunately, we do not wish to consider using your services.\n\nBest regards\nMarten Bellman, Director", "not_interested", "negative", false],
  ["Therefore, we will not be proceeding with your offering at this stage.", "not_interested", "negative", false],
  ["We do not want to proceed", "not_interested", "negative", false],
  ["Can we proceed with the demo next week?", "demo_request", "positive", false],
  ["It seems I was having mic issues. Rejoining.", "meeting_request", "positive", false],
  ["Rejoining now", "meeting_request", "positive", false],
  ["Get loss", "dnc", "negative", false],
  ["we have lost interest", "not_interested", "negative", false],
  ["we found another solution", "not_interested", "negative", false],
  ["we have moved on", "not_interested", "negative", false],
  ["we no longer need this", "not_interested", "negative", false],
  ["We're not interested.", "not_interested", "negative", false],
  ["We're not looking for this.", "not_interested", "negative", false],
  ["Spam spam spam. \n\nYes you are irrelevant \nJoey", "not_interested", "negative", false],
  ["Thank you for the offer but we will pass.", "not_interested", "negative", false],
  ["Hey,   No thanks, we are a small school and don't have excess budget.", "not_interested", "negative", false],
  ["Thank you at the moment I am not looking forward to it.", "not_interested", "negative", false],
  ["We are no longer interested.", "not_interested", "negative", false],
  ["This isn't something we're looking for.", "not_interested", "negative", false],
  ["Not something we are looking for at this point in time, though we might be at some point later in the future.", "not_interested", "negative", false],
  ["Unfortunately Daniel, we have tried several different people over the past year. They all say the same thing, lack a profile picture and make the same claim. We give them a chance, but it has always cost us money and we never receive new orders. Sorry we are not interested in what you have to offer.", "not_interested", "negative", false],
  ["Good day Gavin! Thank you for reaching out and for taking the time to review our store. However, we respectfully decided to decline your offer at this time. We would like to clarify that we are not interested in commission-based partnerships.", "not_interested", "negative", false],
  ["We don't need this.", "not_interested", "negative", false],
  ["I'm going to pass, isn't something were interested in.", "not_interested", "negative", false],
  ["We are all set, thanks.", "not_interested", "negative", false],
  ["We have no plan to avail marketing at the moment. Thank you for your offer\nDaniel!", "not_interested", "negative", false],
  ["Currently we are not planning for anything like it but one thing I would suggest is to improve your cold email", "not_interested", "negative", false],
  ["We have plans to expand marketing in Q1, can you share pricing?", "pricing_inquiry", "positive", false],

  // ---- genuine interest: positive, specific type ---------------------------
  ["Can we schedule a demo next week?", "demo_request", "positive", false],
  ["Yes please could you explain more about how it works?", "info_request", "positive", false],
  ["Sounds interesting. Can you send me more details?", "info_request", "positive", false],
  ["Please send me more information.", "info_request", "positive", false],
  ["How much does your service cost?", "pricing_inquiry", "positive", false],
  ["Can you send me the pricing?", "pricing_inquiry", "positive", false],
  ["Are you getting my emails? Hi, are you getting my emails?", "info_request", "positive", false],

  // ---- meeting confirmations (state Completes only with a proposal) --------
  ["See you tomorrow.", "meeting_request", "positive", false],
  ["Looking forward to it!", "meeting_request", "positive", false],
  ["Looking forward to meeting you.", "meeting_request", "positive", false],
  ["Sounds good, see you there.", "interested", "positive", false],
  ["That works for me.", "demo_request", "positive", false],
  ["Yes, let's meet.", "demo_request", "positive", false],
  ["Am in the meeting", "meeting_request", "positive", false],
  ["I can join now if he's available", "meeting_request", "positive", false],

  // ---- neutral -------------------------------------------------------------
  ["Maybe next quarter.", "follow_up", "neutral", false],
  ["Let me think about it", "needs_review", "neutral", false],
  ["Can you contact my colleague instead?", "referral", "neutral", false],

  // ---- automated / non-human: never a human sales response ----------------
  ["Rate your conversation\nHelp us understand how we are doing\nClick to give rating", "auto_reply", "neutral", true],
  ["Hello,Thank you very much for reaching out.For Marketing cooperation, please kindly contact marketing@gufular.example .Thanks again for your interest in collaborating with us. Have a nice day!Best Regards,", "auto_reply", "neutral", true],
  ["[Adobe Acrobat Sign]\n\nTD\nIntern Service Agreement\n\nThis Internship Agreement is entered into as of 06/09/2026 by The Dasem to Aren, a company organized and existing under the laws of the State of North Carolina.", "auto_reply", "neutral", true],
  ["We are CLOSED - Thanks for 7 great years! Wishing you all the best.", "ooo", "neutral", true],
  ["Thanks for 7 great years! We have closed our doors.", "ooo", "neutral", true],
  ["We are now permanently closed. This email is no longer monitored.", "ooo", "neutral", true],
  ["Dear customer,    If you'd like to explore this opportunity, please feel free to discuss your product with our affiliate manager.  He is in charge of partnerships and acquisition.     Here is his contact information:  Te", "auto_reply", "neutral", true],
  ["Dear Customer Hello, may I ask what problem you are currently facing or do you have any other related needs? Whether you want to inquire about order progress, logistics information, aftersales issues, we will do our best to provide you with assistance.", "other_non_lead", "neutral", true],
  ["Hi Monica! Sorry for the delay in our reply. Could you elaborate on what you are working on so I can pass it on to the right person?", "auto_reply", "neutral", true],
  ["Risposta Automatica - si informa la spettabile clientela che nel periodo da novembre a gennaio è aperta dal mercoledì al sabato con i seguenti Orari", "auto_reply", "neutral", true],
  ["[image: December Check-In.jpg] [image: Vision Board Workshop.png] [image: Shop Now.png]", "marketing_email", "neutral", true],
  ["Good Afternoon, Sokil of Danabav invite you to partner with us on our upcoming project. A separate Teams invitation will be sent for further discussion. Next Steps: Review the attached work order package. Prepare and submit your Letter of Intent by Friday, December 18th, 2026, at 5:00 PM", "other_non_lead", "neutral", true],
  // (22 Dec): opt-out with typos ("stop sendoing", "npot interedted")
  // AND an Italian Outlook quote header (Da: … Inviato: …). The quoted "Zoom call /
  // Book a time here" must not turn a stop request into a positive lead.
  ["Dera Marcus,\n\npls stop sendoing me thpusands of e-mails in which i m npot interedted in.\n\nMerry Xmas.\n\nTks rgs.\n\nPV 2 rid\nPaul Verona\n\nDa: Marcus Vale [mailto:marcusvale@inlumeaicentral.example] \nInviato: lunedì 21 dicembre 2026 14:08\nA: commerciale@tusada.it\nOggetto: DOPOK OTU BOBOB online sales\n\nHi,\n\nOne quick Zoom call could save you months of trial and error.\nBook a time here: https://calendly.com/demos-example/pick-a-time-for-a-demo?month=2025-09\n\nBest,\n\nMarcusvale", "dnc", "negative", false],
  ["pls stop sendoing me thpusands of e-mails in which i m npot interedted in", "dnc", "negative", false],
  // (23 Dec): polite opt-out with "discontinue"
  ["Please discontinue emailing us.\nSincerely, Okafigova ItApumik\n*Student Services Representative*\nE: info@teraviteset.example", "dnc", "negative", false],
  ["Please discontinue emailing us.", "dnc", "negative", false],
  // (23 Dec): a pricing QUESTION about performance-based models
  // is not a counter offer; a stated commission-only condition is.
  ["Hi Avery, Thanks for reaching out. I'd be interested in learning more about how you could help NukabegEN grow. Before scheduling a call, could you please share: What specific strategies you would recommend for NukabegEN. Examples of results achieved with similar B2C or e-commerce businesses. Your pricing, minimum commitment and recommended advertising budget. Whether you offer any performance-based pricing models. If there's a good fit, I'd be happy to arrange a call.", "pricing_inquiry", "positive", false],
  ["We are only interested in commission-based partnerships.", "counter_offer", "negative", false],
  ["I'm only interested in a performance-based partnership where payment is directly tied to results.", "counter_offer", "negative", false],
  ["We're open to performance-based partnerships only.", "counter_offer", "negative", false],
  // (29 Dec): hostile profanity aimed at our outreach
  ["GO STRAIGHT TO FUYCKING HGELL FUCKIG 4 month old domain cuntholes", "not_interested", "negative", false],
  ["I'D LOCK YOUR TIME-MURDER ASS UP IN JAIL SCUM SNOT", "not_interested", "negative", false],
  ["FUCK YOU UP YOUR TURDED LOADED SHIT FILLED ASS THEN POUR IT DOWN YOUR THIRSTY SPAM CUNT THROAT", "dnc", "negative", false],
  // joking / engaged profanity stays positive
  ["fucking awesome, lets book a call", "demo_request", "positive", false],
  // (29 Dec): polite contraction rejection
  ["Hi Oliver. We aren't interested.", "not_interested", "negative", false],
  ["We aren't interested in this offer.", "not_interested", "negative", false],
  ["She isn't interested, thanks.", "not_interested", "negative", false],
  // (28 Dec): holiday auto-reply (closed for the holidays, replies resume Jan 5)
  ["Seasons Greetings!\n\nStudio360 is closed for the holidays, and your email will not be responded to until January 5th, when we resume regular business hours.\n\nWe are open for our Boxing Week Sale on December 29th and 30th from 10-7.\n\nHappy Holidays and if you are celebrating, we wish you a Merry Christmas!", "ooo", "neutral", true],
  // (23 Dec): a support-case closure notice, not a lead
  ["Hi rebecca,\n\nYour support case TK-28403 has been resolved and is now closed.\n\nIf you have any further questions or if this issue persists, please don't hesitate to reach out — we're always happy to help.\n\nBest regards,\nCustomer Support\n\n----------------------------------------\n\nReference: TK-28403", "other_non_lead", "neutral", true],
  ["Stop emailing us.", "dnc", "negative", false],
  ["Please cease all contact with our team.", "dnc", "negative", false],
  ["We would appreciate it if you would discontinue sending emails to us.", "dnc", "negative", false],
  ["Kindly remove us from your mailing list.", "dnc", "negative", false],
  ["Do not contact me again.", "dnc", "negative", false],
  ["I don't want to receive any more emails.", "dnc", "negative", false],
  ["Please opt me out.", "dnc", "negative", false],
  ["Please don't contact me again.", "dnc", "negative", false],
  ["Stop writing to me.", "dnc", "negative", false],
];

// Things that must NOT be DNC / rejection even though they contain the words
const notDnc = [
  "Don't stop emailing me your great offers!",
  "Please stop by our booth at the expo next week.",
  // Italian Outlook quote header: the quoted "Zoom call / Book a time here" must
  // not be read as the lead's own words (still not a DNC either).
  "Si, va bene, possiamo sentirci giovedi prossimo alle 10.\n\nDa: Marcus Vale [mailto:marcusvale@inlumeaicentral.example]\nInviato: lunedì 21 dicembre 2026 14:08\nOggetto: RALLY\n\nOne quick Zoom call could save you months. Book a time here: https://calendly.com/x",
  "Thanks for your email. Unsubscribe here: https://example.com/u/12345 or manage preferences",
  "On 9 Dec 2026, Lily Price wrote:\n> If you'd like to unsubscribe from all emails, click here.\n\nCan you send me the pricing?",
  "Your order has shipped. Track it at https://example.com/track",
];

let pass = 0, fail = 0;
const failures = [];
for (const [text, wantType, wantTag, wantNonHuman] of cases) {
  const r = classifyResponse(text);
  const ok = r.type === wantType && r.tag === wantTag && Boolean(r.nonHuman) === wantNonHuman;
  if (ok) pass++; else { fail++; failures.push({ text: text.slice(0, 70), got: `${r.tag}/${r.type}${r.nonHuman ? " nonHuman" : ""} [${r.reason}]`, want: `${wantTag}/${wantType}${wantNonHuman ? " nonHuman" : ""}` }); }
}

// DNC must never be produced by footer/quoted unsubscribe text
for (const text of notDnc) {
  const r = classifyResponse(text);
  const ok = r.type !== "dnc";
  if (ok) pass++; else { fail++; failures.push({ text: text.slice(0, 70), got: `dnc [${r.reason}]`, want: "not dnc" }); }
}

// Determinism: the same text classified 3x must give the same answer
for (const [text] of cases) {
  const a = classifyResponse(text), b = classifyResponse(text), c = classifyResponse(text);
  const sig = (x) => `${x.tag}/${x.type}/${x.nonHuman}/${x.reason}`;
  if (sig(a) === sig(b) && sig(b) === sig(c)) pass++; else { fail++; failures.push({ text: text.slice(0, 50), got: "unstable", want: "stable" }); }
}

// Thread-level: a reschedule/deferral is not a confirmation; a real proposal
// + confirmation is.
const proposal = { direction: "out", ts: "2026-12-01T10:00:00Z", body: "Does Wednesday at 10:00am work for a demo? I'll send a Zoom link." };
const threadOk = meetingConfirmedInThread([proposal, { direction: "in", ts: "2026-12-01T11:00:00Z", body: "Sounds good, see you there." }]);
const threadNeg = meetingConfirmedInThread([proposal, { direction: "in", ts: "2026-12-01T11:00:00Z", body: "Thanks for understanding. Please reschedule it." }]);
const threadNoProposal = meetingConfirmedInThread([{ direction: "in", ts: "2026-12-01T11:00:00Z", body: "Looking forward to it!" }]);
if (threadOk) pass++; else { fail++; failures.push({ text: "(thread) proposal + confirmation", got: "false", want: "true" }); }
if (!threadNeg) pass++; else { fail++; failures.push({ text: "(thread) proposal + reschedule", got: "true", want: "false" }); }
if (!threadNoProposal) pass++; else { fail++; failures.push({ text: "(thread) confirmation without proposal", got: "true", want: "false" }); }

// Negated confirmation is never a confirmation
if (!meetingConfirmed("I am not looking forward to it")) pass++; else { fail++; failures.push({ text: "negated confirmation", got: "true", want: "false" }); }

console.log(`\nclassify-regression: ${pass} passed, ${fail} failed`);
for (const f of failures) console.log(`  FAIL  ${JSON.stringify(f.text)}\n        got ${f.got}\n        want ${f.want}`);
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
