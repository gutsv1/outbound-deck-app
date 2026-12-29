// Lead Responses classification (2026-11-28): the Instantly dashboard's
// production reply classifier, ported to the Worker so the page can assign a
// meaningful Response Type + TAG from the reply content instead of defaulting
// everything to "Needs Review".

// Auto-generated from the Instantly dashboard reply_classifier.py — pattern
// parity with the production classifier, compiled to ONE RegExp per list.
// Regenerate rather than hand-edit.

const AUTO_REPLY_PATTERNS: string[] = [
  "\\bthis is an automated (message|email|response)\\b",
  "\\bwe\'?ve received your (message|email)\\b",
  "\\bwe have received your (message|email)\\b",
  "\\bwe\'?ll get back to you (as soon as possible|soon)\\b",
  "\\bwe will get back to you (as soon as possible|soon)\\b",
  "\\bplease do not reply to this (email|message)\\b",
  "\\bdo not reply\\b",
  "\\bno[- ]?reply@\\b",
  "\\bauto[- ]?generated\\b",
  "\\bthank you for (contacting|emailing) us\\b",
  "\\byour (message|email) has been (received|forwarded)\\b",
  "\\bwhat services do you need\\?\\s*$",
];
export const AUTO_REPLY_RE = new RegExp(AUTO_REPLY_PATTERNS.join("|"), "i");

const BOUNCE_PATTERNS: string[] = [
  "\\bdelivery (status )?notification\\b",
  "\\bmail delivery subsystem\\b",
  "\\bundeliverable\\b",
  "\\bdelivery failure\\b",
  "\\bmailer daemon\\b",
  "\\bpostmaster\\b",
  "\\bmessage was not delivered\\b",
  "\\baddress (does not exist|not found|no longer exists)\\b",
  "\\buser unknown\\b",
  "\\bmailbox (full|unavailable|disabled)\\b",
  "\\bdelayed delivery\\b",
  "\\byou are a guest on this event\\b",
  "\\bthis event has been (updated|cancelled|changed)\\b",
  "\\binvitation (update|accepted|declined)\\b",
];
export const BOUNCE_RE = new RegExp(BOUNCE_PATTERNS.join("|"), "i");

const BUDGET_PATTERNS: string[] = [
  "\\bhow much (does it cost|is it|would it cost|do you charge)\\b",
  "\\bwhat\'?s (the|your) (price|pricing|cost|rate)\\b",
  "\\bpricing\\b",
  "\\bbudget\\b",
  "\\bcommission[- ]based\\b",
  "\\bperformance[- ]based\\b",
  "\\bpay (per|for) (lead|result|performance)\\b",
  "\\bfree (trial|plan)\\b",
  "\\bis it free\\b",
  "\\bi (don\'?t|do not) have (the )?(funds|budget|money)\\b",
  "\\bcan\'?t afford\\b",
  "\\bi won\'?t pay\\b",
  "\\bpayment (terms|plan)\\b",
  "\\bmonthly (cost|fee|price)\\b",
  "\\bupfront\\b",
  "\\binvestment\\b",
  "\\bhow much\\b",
  "\\bcost\\b",
  "\\bprice\\b",
  "\\bcharge\\b",
  "\\bfee\\b",
  "\\bpay (you|only)\\b",
  "\\bno money\\b",
  "\\bexpensive\\b",
];
export const BUDGET_RE = new RegExp(BUDGET_PATTERNS.join("|"), "i");

const CALL_PATTERNS: string[] = [
  "\\bcall me\\b",
  "\\bgive me a call\\b",
  "\\bcall me back\\b",
  "\\bhit me up\\b",
  "\\bphone (number|no)\\b",
  "\\bwhats\\s?app\\b",
  "\\bwhatsapp\\b",
  "\\bhere\'?s my (number|phone|whatsapp|cell|mobile)\\b",
  "\\bmy (number|phone|whatsapp|cell|mobile) is\\b",
  "\\bavailable for a (call|phone|quick call)\\b",
  "\\blet\'?s have a call\\b",
  "\\bwe can (talk|speak) on (the )?phone\\b",
  "\\breach me (at|on)\\b.{0,30}\\b(\\+?\\d[\\d\\s\\-()]{7,})\\b",
  "\\b(here\'?s|here is|my|our) (direct )?(number|phone|whatsapp|cell|mobile)\\b.{0,20}\\b(\\+?\\d[\\d\\s\\-()]{7,})\\b",
  "\\bring me\\b",
  "\\bcall us\\b",
  "\\bfeel free to call\\b",
  "\\b(cell|mobile|phone|whatsapp)\\s*[:\\-]?\\s*\\+?\\d[\\d\\s\\-()]{7,}\\b",
];
export const CALL_RE = new RegExp(CALL_PATTERNS.join("|"), "i");

const COUNTER_PATTERNS: string[] = [
  "\\bcommission[- ]only\\b",
  "\\brevenue (share|split)\\b",
  "\\bprofit (share|split)\\b",
  "\\bbarter\\b",
  "\\btrade services\\b",
  "\\bin exchange for\\b",
  "\\binstead of\\b.{0,50}\\b(price|fee|commission|payment|retainer|cost)\\b",
  "\\bwe\'?d (prefer|rather|only)\\b.{0,60}\\b(payment|terms|arrangement|pricing|commission|fee)\\b",
  "\\bcounter (offer|proposal)\\b",
  "\\bwilling to pay\\b.{0,40}\\b(only|up to|maximum|max)\\b",
  "\\bhow about\\b.{0,50}\\b(\\d+%|commission|revenue|profit|payment plan)\\b",
  "\\bwhat if we\\b.{0,50}\\b(pay|paid|did|do|offer)\\b",
  "\\bflat (fee|rate) of\\b",
  "\\bpay (you|per)\\b.{0,30}\\b(only|per (lead|sale|result))\\b",
  "\\bno (monthly|upfront|up-front) (fee|cost|payment)\\b",
  "\\bonly (if|when)\\b.{0,40}\\b(results|performance|sales|we sell)\\b",
  "\\bpay (after|once)\\b.{0,40}\\b(results|performance|sales)\\b",
  // rate card: the person answers our outreach with THEIR price list
  "\\bhere are our (current )?(rates|prices|pricing)\\b",
  "\\bour (current )?(rates|price list|rate card|pricing)\\b",
  "\\brate card\\b",
  "\\b\\$\\d+\\s*(per|/)\\s*(post|link|month|article|placement|mention)\\b",
  "\\b(guest post|link insertion|brand mention|banner)\\b.{0,40}\\$\\d+",
];
export const COUNTER_RE = new RegExp(COUNTER_PATTERNS.join("|"), "i");

const DEMO_PATTERNS: string[] = [
  "\\bi (am|\'m) available\\b",
  "\\bwhen are you (available|free)\\b",
  "\\bwhen (are|would) you\\b.{0,20}\\b(free|available)\\b",
  "\\bmy (only )?available (hour|time|slot)\\b",
  "\\bavailable (tomorrow|today|next week|this week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|at)\\b",
  "\\b(let\'?s|we can|we could|can we|shall we) (meet|schedule|set up|book)\\b",
  "\\b(meet|meeting|demo|call|chat) (this|next|tomorrow|today|in)\\b",
  "\\bsend me a (meeting|calendar|booking|scheduling) link\\b",
  "\\b(here\'?s|here is) my (calendar|booking|calendly|schedule) link\\b",
  "\\bcalendly\\.com\\b",
  "\\bcal\\.com\\b",
  "\\bbook a (time|slot|meeting|demo|call)\\b",
  "\\bschedule (a|the|an) (meeting|demo|call|intro|discussion|consultation)\\b",
  "\\bset up a (meeting|demo|call|time)\\b",
  "\\bcan we meet\\b",
  "\\blet\'?s meet\\b",
  "\\bwhat time (works|suits)\\b",
  "\\bwhat\'?s a good time\\b",
  "\\b(how about|what about) (tomorrow|today|monday|tuesday|wednesday|thursday|friday|next week|this week|\\d+\\s?(am|pm|h|o\'?clock))\\b",
  "\\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b.{0,24}\\b(at|@)\\s*\\d+\\b",
  "\\b(would be|should be|is) fine\\b",
  "\\bthat works (for me|for us|then|too)\\b",
  "\\bif that works\\b",
  "\\b(i|we) (have )?(just )?(scheduled|booked)\\b",
  "\\bscheduled (it|a call|a demo|a meeting|the call|the demo|the meeting)\\b",
  "\\bbooked (it|a call|a demo|a meeting|the call)\\b",
  "\\bsend (me |the |us )?(invite|invitation|calendar invite)\\b",
  "\\b(tomorrow|today|next week|this week) (at|around)?\\s*\\d+\\s?(am|pm|h|o\'?clock)?\\b",
  "\\bi am free\\b",
  "\\bany time from\\b",
  "\\bfrom \\d{1,2}:\\d{2}\\b.{0,30}\\bto\\b",
  "\\bbetween \\d{1,2}:\\d{2}\\b",
  "\\bworks for me\\b",
  "\\bthat time works\\b",
  "\\bat 2\\s?pm\\b",
  "\\bin 3 hours\\b",
  "\\bnext week\\b.{0,30}\\b(meet|call|demo|available)\\b",
];
export const DEMO_RE = new RegExp(DEMO_PATTERNS.join("|"), "i");

const DNC_PATTERNS: string[] = [
  "\\bstop writing\\b",
  "\\b(?:i\\s+)?(?:do not|don'?t|dont)\\s+(?:want|wish|need)\\s+to\\s+(?:hear|receive|get)\\b.{0,40}\\b(?:from you|again|any ?more)\\b",
  "\\b(?:do not|don'?t|dont)\\s+want\\s+(?:any ?more|further|to receive)\\b.{0,30}\\b(?:emails?|messages?|mail|contact)\\b",
  "\\b(?:do not|don'?t|dont)\\s+want (?:any ?more|further)\\b",
  "\\bnot interested in (?:hearing|receiving)\\b",
  "\\bstop sending (me )?(any more |any more of these |these )?(emails|messages|mail)\\b",
  "\\bno more (emails|messages|mail|contact)\\b",
  "\\b(do not|don'?t|never) (send|email|write to|contact|message) (me|us)\\b",
  "\\b(do not|don'?t|never) (send|email|write) (me|us) (any more|again)\\b",
  "\\bleave (me|us) alone\\b",
  "\\bdelete (me|us|my (email|address))\\b",
  "\\bremove (my|this) (email|address|name)\\b",
  "\\bunsubscribe me\\b",
  "\\bplease unsubscribe\\b",
  "\\bopt (me |us )?out\\b",
  "\\bdo not contact\\b",
  "\\bdon\'?t contact me\\b",
  "\\bstop (contacting|emailing|messaging) me\\b",
  "\\bstop (contacting|emailing|messaging)\\b",
  "\\bremove (me|us) from\\b",
  "\\btake (me|us) off\\b",
  "\\btake my (name|email) off\\b",
  "\\bno further (contact|emails|correspondence)\\b",
  "\\bunsubscribe (me|us|my)\\b",
  "\\bplease unsubscribe\\b",
  "\\bi (want to|want|\'?d like to|\'?d like) unsubscribe\\b",
  "\\bcease (all )?(contact|communication)\\b",
  "\\bi will report (you|this)\\b",
  "\\breport (you|this) (as )?(spam|abuse)\\b",
  "\\bthis is spam\\b",
  "\\bmark(ed)? as spam\\b",
  '^\\s*stop\\.?\\s*$',
  "\\bjust stop\\b",
  "\\bstop it\\b",
  "\\bplease stop\\b(?!\\s+(?:by|in|over|at|for)\\b)",
  "\\bstop now\\b",
  "\\bstop please\\b",
  "\\bnever (contact|email) me\\b",
  "\\bdo not (email|message) me\\b",
  "\\bremove my (email|address|name)\\b",
  "\\bdelete me from\\b",
  "\\bno more emails\\b",
  "\\b(?:do not|don[’']?t|dont)\\s+send\\s+(?:me\\s+|us\\s+)?(?:any\\s+)?(?:more\\s+)?(?:emails?|mail|messages?)\\b",
  "\\btake .{0,20}off (of )?(your|the) list\\b",
  "\\boff (of )?(your|the) list\\b",
  // Typos in a stop request ("pls stop sendoing me thpusands of e-mails in
  // which i m npot interedted in" — paolo@igovopika.it, 22 Dec) must still
  // be a DNC: the verb is matched loosely, the recipient pronoun is required.
  "\\bstop\\s+(?:se?n\\w*|e-?mai?l\\w*|mail\\w*|writ\\w*|contact\\w*|messag\\w*|spamm\\w*|text\\w*)\\s+(?:me|us)\\b",
  "\\bstop\\s+(?:with\\s+)?(?:the\\s+|these\\s+|all\\s+)?(?:e-?mails?|messages?|spam)\\b",
  "\\bpls\\s+stop\\b",
  "\\bplease\\s+stop\\s+(?:send|email|mail|writ|contact|messag)\\w*",
  // "Please discontinue emailing us." (info@teraviteset.example, 23 Dec) — the stop
  // verbs beyond "stop" (cease / discontinue / quit / halt) with me|us targets,
  // and the noun form ("discontinue emails").
  "\\b(?:please\\s+)?(?:stop|cease|discontinue|quit|halt)\\s+(?:all\\s+|any\\s+)*(?:contact(?:ing)?|e-?mail(?:ing)?|messag(?:ing)?|mail(?:ing)?|writ(?:ing)?|text(?:ing)?|spamm(?:ing)?|sen(?:d|ding))\\s+(?:to\\s+)?(?:me|us)\\b",
  "\\b(?:stop|cease|discontinue|quit|halt)\\s+(?:all\\s+|any\\s+|your\\s+|these\\s+|the\\s+)*(?:e-?mails?|messages?|mail|contact(?:ing)?|e-?mailing|mailing|writing|texting|sending|spamming)\\b",
  "\\b(?:do not|don'?t|dont|never)\\s+(?:ever\\s+)?(?:contact|e-?mail|write|message|text|reach out)\\s+(?:to\\s+)?(?:me|us)\\b",
  "\\b(?:discontinue|cease)\\s+(?:all\\s+)?(?:contact|communication|correspondence)\\b",
];
export const DNC_RE = new RegExp(DNC_PATTERNS.join("|"), "im");

const INFO_PATTERNS: string[] = [
  "\\btell me more\\b",
  "\\bmore information\\b",
  "\\bmore info\\b",
  "\\bmore details\\b",
  "\\bwhat (tool|tools|software|platform|service|services) (do you|are you)\\b",
  "\\bhow (do you|does it|can you)\\b",
  "\\bwhere are you (located|based)\\b",
  "\\bwho (are you|is this)\\b",
  "\\bwhat (exactly )?do you (do|offer|provide)\\b",
  "\\bhow (does|would) (this|it|your) (work|service|process)\\b",
  "\\bexplain\\b",
  "\\bwhat is (this|your|the)\\b.{0,30}\\b(about|process|approach|service)\\b",
  "\\bcan you (explain|describe|elaborate)\\b",
  "\\belaborate\\b",
  "\\bmore context\\b",
  "\\b(could you|can you) share\\b",
  "\\bshare more about\\b",
  "\\bwhat (are|is) your (process|services|team)\\b",
  "\\bsend (me )?(more )?(information|info|details)\\b",
  "\\bhow can you (do|help)\\b",
  "\\bwhat (kind|type) of (services|tools)\\b",
  "\\bwhich (tools|industries|companies)\\b",
];
export const INFO_RE = new RegExp(INFO_PATTERNS.join("|"), "i");

const MEETING_CONFIRM_PATTERNS: string[] = [
  "\\bworks for me\\b",
  "\\bthat (time|slot) works\\b",
  "\\btime works (for me|for us|out)\\b",
  "\\bslot works (for me|for us)\\b",
  "\\bconfirmed\\b",
  "\\b(i|we|you) confirm\\b",
  "\\bconfirming\\b",
  "\\bsee you (then|on|at)\\b",
  "\\bsee ya (then|on|at)\\b",
  "\\b(you\'?re|you are|we\'?re|we are|i\'?m|i am|he\'?s|she\'?s|they\'?re|you\'?ve|you have|we\'?ve) booked\\b",
  "\\bhave you (booked|scheduled)\\b",
  "\\bbooked (for|on|at) (monday|tuesday|wednesday|thursday|friday|saturday|sunday|the|next|this|\\d)",
  "\\b(meeting|call|demo|session) is booked\\b",
  "\\bbooking (is|the|a|your)\\b",
  "\\bscheduled (for|the|a)\\b",
  "\\bmeeting is (set|scheduled|booked|confirmed)\\b",
  "\\bscheduling (for|on) (monday|tuesday|wednesday|thursday|friday|saturday|sunday|next|this|\\d)",
  "\\bcalendar invite\\b",
  "\\binvite (sent|accepted)\\b",
  "\\bsent (you|me) an invite\\b",
  "\\bi'?ll be there\\b",
  "\\bi'?ll be there\\b",
  "\\bcount me in\\b",
  "\\b(?:we|i)(?:'| a)?ll see (?:you|in|at|around)\\b",
  "\\bwe will see (?:you|in|at|around)\\b",
  "\\bscheduled (?:a|the) meeting\\b",
  "\\bi(?:'| ha)?ve (?:scheduled|booked)\\b",
  "\\bwell noted\\b",
  "\\bnoted,? thanks\\b",
  "\\bmeeting is (?:confirmed|booked|scheduled)\\b",
  "\\binvite (?:is )?(?:accepted|confirmed)\\b",
  "\\bi will see (?:you|in|at|around)\\b",
  "\\bwill see (?:you|in|at)\\b",
  "\\bsee you in (?:an?|a few|a couple of|about) (?:hour|hours|minute|minutes|min|mins|bit)\\b",
  "\\b(?:talk|speak) to you (?:then|soon|shortly|in)\\b",
  "\\baccept(ed)? the (meeting|invite|invitation)\\b",
  "\\blooking forward to (our|the) (meeting|call|demo)\\b",
  "\\b(yes|yeah|yep|sure)[,.]? (that|it) works\\b",
  "\\bperfect[,.]? (see you|that works)\\b",
  "\\b(see|meet) you (on|at) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b",
  "\\bi\'?ll (be )?join(ing)?\\b",
  "\\bi will (be )?join(ing)?\\b",
  "\\bwill be join(ing)?\\b",
  "\\bi\'?ll attend\\b",
  "\\bi will attend\\b",
  "\\bi\'?m attending\\b",
  "\\bwill attend\\b",
  "\\bi\'?ll be join(ing)? the\\b",
  "\\bi will join the\\b",
  "\\bwe\'?ll (be )?join(ing)? the\\b",
  "\\bsee you there\\b",
  "\\bsee you at the (meeting|call|demo)\\b",
  "\\bi confirm our meeting\\b",
  "\\bthe scheduled time works\\b",
  "\\bscheduled time works\\b",
  "\\b(on|at) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b.{0,40}\\b(works|good|fine|confirmed)\\b",
];
/** Confirmation in the prospect's own casual words. The conversation-aware
 *  check in leaddashboard.ts still requires our team to have proposed the
 *  time first, so a bare "looking forward to it" can never complete a row. */
const MEETING_CONFIRM_EXTRA: string[] = [
  "\\b(?:let'?s|lets) (?:set (?:it|that) up|get it set up|get it scheduled)\\b",
  "\\bset it up for\\b",
  "\\b(?:that|this) (?:works|is fine|is good|is perfect) for (?:me|us)\\b",
  "\\bif that works\\b",
  "\\bworks for me\\b",
  "\\bconfirmed\\b",
  "\\bsounds good\\b",
  "\\bperfect\\b",
  "\\bcount me in\\b",
  "\\bi'?ll be there\\b",
  "\\bsee you (tomorrow|then|there|soon|at|on|monday|tuesday|wednesday|thursday|friday)\\b",
  "\\blooking forward to (it|meeting|our|the call|the chat|the demo|speaking|talking)\\b",
  "\\b(?:(?:i(?:[’']?m| am)? ?(?:in|on|joining))|(?:am|i(?:[’']?m)) (?:in|on|joining)) (?:the )?(?:meeting|call|zoom|demo|webinar)\\b",
  "\\b(?:i(?:[’']?m| am)? ?(?:joining|can join) (?:now|in a (?:sec|second|minute|min))\\b)",
  "\\bi am in\\b",
  "\\blet'?s (meet|do it|go ahead|book|schedule)\\b",
  // NOTE: "we are all set" / "we are good" are REJECTIONS in this mailbox
  // vocabulary ("we're all set, thanks" = no thanks). Only an explicit
  // "confirmed" belongs on the confirmation list.
  "\\bwe (are|re) (all )?confirmed\\b",
  "\\bworks for me\\b",
  "\\bthat (time|day|slot) (works|is fine|is good)\\b",
  // In-meeting activity: the prospect is attending (or re-joining) the call,
  // so the demo is happening/happened even though the wording is not a
  // "confirmation" sentence.
  "\\bre-?joining\\b",
  "\\b(?:mic|audio|sound) (?:issues?|problems?|trouble)\\b",
  "\\bjoining (?:the )?(?:meeting|call|zoom|demo|webinar|session)\\b",
  "\\b(?:in|on) the (?:meeting|call|zoom|demo|webinar) now\\b",
  "\\bcan you hear me\\b",
  "\\b(?:you'?re|you are) on mute\\b",
];
export const RESCHEDULE_TEST = (text: string): boolean => RESCHEDULE_RE.test(text || "");

export const MEETING_CONFIRM_RE = new RegExp(MEETING_CONFIRM_PATTERNS.concat(MEETING_CONFIRM_EXTRA).join("|"), "i");

/** Signals that the person is engaging with us. Checked BEFORE the rejection
 *  list so a stray "not" cannot outvote "sure, I'd be happy to chat". */
const ENGAGE_PATTERNS: string[] = [
  "\\b(sure|yes|yep|yeah)[,]? (i'?d|i would) (be )?(happy|glad|keen) to (chat|talk|connect)\\b",
  "\\b(happy|glad|keen) to (chat|talk|connect|discuss)\\b",
  "\\bsounds (good|great|interesting)\\b",
  "\\blet'?s (set up|schedule|book|arrange) a (call|chat|meeting|demo|time)\\b",
  "\\b(would|i'?d) love to (chat|talk|connect|learn more)\\b",
  "\\bexplain (more|further)\\b",
  "\\btell me more\\b",
  "\\bwhat are you (promoting|offering|selling)\\b",
  "\\b(let me know|tell me) (what|which) (days|times?)\\b",
  "\\byes[,!]? please\\b",
  "\\bthat would be me\\b",
  "\\bplease (send|share|provide) (me )?(more|details|info|information|pricing)\\b",
  "\\bsend (me )?(the |your )?(details|pricing|information|deck)\\b",
  "\\binterested in (learning|knowing|hearing)\\b",
  "\\bi'?m interested\\b",
  "\\bcount me in\\b",
  "\\bwell noted\\b",
  "\\bscheduled (a|the) meeting\\b",
  "\\b(meeting|call) is (booked|confirmed|scheduled)\\b",
];
const ENGAGE_RE = new RegExp(ENGAGE_PATTERNS.join("|"), "i");

const NEG_PATTERNS: string[] = [
  "\\b(?:don.?t|do not|not|no) (?:interesting|interested)\\b",
  "\\b(?:aren'?t|isn'?t|wasn'?t|weren'?t|ain'?t) (?:interesting|interested)\\b",
  '\\bno interest\\b',
  "\\bsorry[,]? (?:don'?t|not)\\b",
  "\\bnot interested\\b",
  "\\bno thanks\\b",
  "\\bno thank you\\b",
  "\\bwe\'?re (all )?set\\b",
  "\\bwe are (all )?set\\b",
  "\\bi\'?m (all )?set\\b",
  "\\bi\'?m (all )?good\\b",
  "\\bi am good for now\\b",
  "\\bwe (are|\'?re) (already )?(using|working with)\\b.{0,40}\\b(different|another|our own|a different|other)\\b",
  "\\b(actively )?working with a? ?(someone|someone else|another)\\b",
  "\\b(don\'?t|do not) require\\b",
  "\\bwe already (have|use|work with)\\b",
  "\\bdo(n\'?t| not) need\\b",
  "\\bnot (a )?(good )?fit\\b",
  "\\bno need\\b",
  "\\bpass(ing)? on this\\b",
  "\\bno longer interested\\b",
  "\\bnot looking forward to (it|this|the (call|meeting|demo))\\b",
  "\\b(?:isn[’']?t|is not) something (?:we|i)(?:[’']?re| are| am)? (?:looking for|after|interested in)\\b",
  "\\b(?:not|nothing) (?:we|i)(?:[’']?re| are| am)? looking for\\b",
  "\\bnot something (?:we|i)(?:[’']?re| are| am)? (?:looking for|interested in)\\b",
  "\\b(?:we|i) (?:don[’']?t|do not) need (?:this|that|it|any)\\b",
  "\\b(?:we|i)(?:'?ll| will| are going to| is going to| have to| has to| gonna| might) pass(?!\\s+(?:your|this|the|our|my|it|its|information|details|info|email|message|on to|over to|onto|along))\\b",
  "\\bwill (?:have to )?pass(?!\\s+(?:your|this|the|our|my|it|information|details|info|email|message|on to|over to|onto|along))\\b",
  "\\b(?:going to|have to|have decided to|decided to) pass\\b",
  "\\bdecided to decline\\b",
  "\\bdecline (?:your|the) offer\\b",
  "\\bnot interested in (?:what|your|this|the)[^.]{0,40}\\b",
  "\\bwe(?:[’']?re| are)? all set\\b",
  "\\bpass(?:ing)? (?:on )?(?:this|it|the offer|your offer)\\b(?!\\s+(?:on |over |along )?to\\b)",
  "\\bwe(?:'?re| are) (?:all )?(?:set|good)(?: for now| thanks| thank you)?\\s*$",
  "\\bno,? (?:we|i)(?:'?re| am) (?:all )?(?:set|good)\\b",
  "\\bnot (going to|going to be) (able to|moving forward)\\b",
  "\\bwe\'?ve (moved|decided) (on|with|in a different)\\b",
  '^\\s*no\\.?\\s*$',
  "\\bnot in the market\\b",
  "\\bnot looking (for|to)\\b",
  "\\bdecline\\b",
  "\\bnot (a )?priority\\b",
  "\\bstop emailing me\\b",
  "\\bi\'?m good\\b",
  "\\bwe\'?re good\\b",
  "\\bwe are good\\b",
  "\\bthanks,? but\\b",
  "\\bhow you can\'?t help\\b",
  "\\bdo not need your\\b",
  "\\bwe do not require\\b",
  "\\birrelevant\\b",
];
export const NEG_RE = new RegExp(NEG_PATTERNS.join("|"), "im");

const NEUTRAL_PATTERNS: string[] = [
  "\\bi\'?m not the right person\\b",
  "\\bnot the right (person|contact|department)\\b",
  "\\bcontact\\b.{0,40}\\b@\\b",
  "\\bi (will|\'?ll) (reach out|contact you|get in touch) when\\b",
  "\\bi may need (this|your) (in the future|later|service)\\b",
  "\\bkeep (me|us) in mind\\b",
  "\\bin the future\\b",
  "\\bfor now\\b.{0,30}\\b(we|i)\\b.{0,30}\\b(ok|fine|good)\\b",
  "\\bnot (right now|at the moment|currently)\\b.{0,40}\\b(future|later|maybe|perhaps|next)\\b",
  "\\bmaybe (later|in the future|next)\\b",
  "\\bperhaps (later|next)\\b",
  "\\bnext (quarter|year|month)\\b",
  "\\brevisit\\b",
  "\\bcircle back\\b",
  "\\bi (transferred|forwarded|passed) (this|you|it) to\\b",
  "\\bi\'?ll connect you with\\b",
  "\\bwe are (still )?(in the )?(early|planning) (stage|phase|stages)\\b",
  "\\bwill (keep|be in) (you )?(in mind|touch)\\b",
  "\\bno (need|plans) (at the moment|right now|currently)\\b.{0,40}\\b(thank|but)\\b",
  "\\bwe (might|may) (need|be interested) (in the future|later|soon)\\b",
  "\\bnot looking (for|at) (this|anything) (right now|at the moment|currently)\\b",
  "\\bcheck back\\b",
  "\\btry again (in|next)\\b",
  "\\b(running )?out of stock\\b",
  "\\binbox is managed by\\b",
  "\\bno longer with\\b",
  "\\bpass (your|this|my) email (onto|to)\\b",
  "\\bforward (this|your|the) (email|message) (onto|to)\\b",
  "\\bnot closely monitored\\b",
  "\\bi\'?m currently (a bit )?busy\\b",
  "\\bveuillez prendre note\\b",
  "\\bi shall pass\\b",
  "\\bpass(ed)? (this|it|your) (onto|to|along)\\b",
  "\\bno longer (works|is working) (here|with us|at)\\b",
  "\\bhas left the company\\b",
];
export const NEUTRAL_RE = new RegExp(NEUTRAL_PATTERNS.join("|"), "i");

const OOO_PATTERNS: string[] = [
  "\\bauto[- ]?reply\\b",
  "\\bout of (the )?office\\b",
  "\\bOOO\\b",
  "\\bautomatic (reply|response)\\b",
  "\\bvacation responder\\b",
  "\\bi am (currently )?(away|on vacation|out of office|on leave|off sick)\\b",
  "\\bi will be (out|away|off) (of (the )?office|until|from)\\b",
  "\\bi am not in the office\\b",
  "\\breply once i am back\\b",
  "\\bback in the office\\b",
  "\\bcurrently away\\b",
  "\\bautomatisch\\b",
  "\\bautoresponse\\b",
  "\\bwe are (now )?(permanently |officially )?closed\\b",
  "\\b(?:our |the )?(?:doors|business|shop|company|store) (?:are|is|has) (?:now )?(?:permanently )?closed\\b",
  "\\bno longer (?:in business|trading|operating)\\b",
  "\\bthanks for (?:the |these |all the |\\d+ )?(?:great |wonderful |amazing )?years\\b",
  "\\bthis (?:email|address|mailbox|inbox) is no longer monitored\\b",
  // Holiday / seasonal auto-replies ("Idufa360 is closed for the holidays, and
  // your email will not be responded to until January 5th", bobbi@idufa360.ca)
  "\\bclosed for the (?:holidays|holiday season|christmas|festive season)\\b",
  "\\bis (?:now )?closed (?:for|until|from)\\b",
  "\\bwill not be (?:responded to|answered|monitored|read|checked|reviewed)(?:\\s+\\w+){0,4}\\s+until\\b",
  "\\bresume (?:regular )?(?:business )?hours\\b",
  "\\b(?:on|for) (?:the )?(?:holiday|holidays|christmas|festive) (?:closure|break|shutdown)\\b",
  "\\bholiday (?:closure|shutdown|auto[- ]?reply)\\b",
];
export const OOO_RE = new RegExp(OOO_PATTERNS.join("|"), "i");

const OTHER_NONLEAD_PATTERNS: string[] = [
  "\\bthis is a test\\b",
  "\\btest email\\b",
  "\\btesting\\s*(1|2|3)?\\s*$",
  "\\bpersonal (email|address)\\b.{0,40}\\b(please|don\'?t|do not)\\b",
  "\\bi no longer (use|check|monitor|have)\\b.{0,40}\\b(this|that) (email|inbox|address)\\b",
  "\\bdo not use this (email|address|inbox)\\b",
  "\\bwrong inbox\\b",
  "\\bthis (email|address) is no longer (active|monitored|in use)\\b",
];
export const OTHER_NONLEAD_RE = new RegExp(OTHER_NONLEAD_PATTERNS.join("|"), "i");

const PITCH_PATTERNS: string[] = [
  "\\bour (services|solutions|platform|software|agency|company|products)\\b.{0,80}\\b(help|helps|can help|offer|offers|specialize|specializes|provides|deliver|delivering)\\b",
  "\\bwe (help|helped) (businesses|companies|brands|clients|business owners)\\b",
  "\\bwe (offer|provide|specialize in|deliver)\\b.{0,60}\\b(services|solutions|marketing|automation|campaigns|leads|lead generation)\\b",
  "\\babandoned cart\\b",
  "\\bwelcome series\\b",
  "\\bsms (marketing|campaigns|automation)\\b",
  "\\bgrow your business\\b",
  "\\bscale your business\\b",
  "\\bgrow (your|their) (brand|sales|revenue)\\b",
  "\\bour (demo|platform|tool|software|services)\\b.{0,40}\\b(10|15|20|30)[- ]?(min|minute)\\b",
  "\\b(10|15|20|30)[- ]?(min|minute) (demo|call|walkthrough)\\b.{0,60}\\b(our|the) (platform|services|software|solutions)\\b",
  "\\bfollowing up on (my|our) (last|previous) (email|message)\\b",
  "\\bi (came across|found|visited) your (company|website|email|profile)\\b",
  "\\bwe (work|worked) with (brands|companies|clients|businesses)\\b.{0,60}\\b(like yours|similar)\\b",
  "\\bhelping businesses\\b",
  "\\bwe (can|could) help you\\b.{0,60}\\b(grow|scale|increase|generate)\\b",
  "\\bour (clients|customers) (see|get|achieve)\\b",
  "\\bwe (are|\'?re) (a|an) .{0,40}(agency|marketing|studio|firm)\\b.{0,80}\\b(help|helps|specialize|offer)\\b",
];
export const PITCH_RE = new RegExp(PITCH_PATTERNS.join("|"), "i");

const PROMO_PATTERNS: string[] = [
  '\\[view in your browser\\]',
  "\\bview this email in your browser\\b",
  "\\bemail (preferences|not displaying)\\b",
  "\\bmanage (your )?preferences\\b",
  "\\bview as web(page)?\\b",
  "\\bthis email was sent to\\b.*\\bbecause\\b",
];
export const PROMO_RE = new RegExp(PROMO_PATTERNS.join("|"), "i");

const PROOF_PATTERNS: string[] = [
  "\\bcase stud(y|ies)\\b",
  "\\bclient (references|testimonials|reviews|results)\\b",
  "\\bhave you (ever )?worked with\\b",
  "\\bany (clients|examples|samples) (in|from|of)\\b",
  "\\bone client\\b",
  "\\bwhich clients\\b",
  "\\bportfolio\\b",
  "\\bsample (work|projects)\\b",
  "\\bprevious work\\b",
  "\\bpast (work|clients|results)\\b",
  "\\bsend me a proposal\\b",
  "\\bproposal\\b",
  "\\btestimonials\\b",
  "\\bprove\\b",
  "\\bproof\\b",
  "\\bresults you(\'ve| have) (gotten|achieved|delivered)\\b",
  "\\bexamples of (your|the) work\\b",
  "\\bwho (have you|else) (worked|worked with)\\b",
  "\\bcan you show\\b",
  "\\bany success stories\\b",
];
export const PROOF_RE = new RegExp(PROOF_PATTERNS.join("|"), "i");

const VAGUE_PATTERNS: string[] = [
  '^\\s*(yes|yeah|yep|sure|ok|okay|sounds good|let\'?s go|interested)\\s*[.!]?\\s*$',
  "\\bi\'?m interested\\b",
  "\\bi am interested\\b",
  "\\bwe\'?re interested\\b",
  "\\bsounds (good|great|interesting)\\b",
  "\\bimpressive\\b",
  "\\blooks (good|great|interesting)\\b",
  "\\btell me more\\b",
  "\\bplease (do|proceed|go ahead)\\b",
  "\\blet\'?s (talk|chat|connect)\\b",
  "\\bi would (like|love) to (know|learn|see)\\b",
  "\\bsounds like a plan\\b",
  "\\bdefinitely\\b",
  "\\babsolutely\\b",
  "\\bok perfect\\b",
  "\\bsounds perfect\\b",
  "\\blet me know\\b",
  "\\b(is|it\'?s|that\'?s) (indeed|really|very|quite) effective\\b",
  '^\\s*(yes|yeah|yep|sure|ok|okay)\\b\\s*(thank|thanks)?[^\\n]{0,20}$',
];
export const VAGUE_RE = new RegExp(VAGUE_PATTERNS.join("|"), "im");

const PROMO_MARKERS: string[] = [
  "\\b\\d{1,3}%\\s*off\\b",
  "\\bcode:?\\s*[A-Z0-9]{4,}\\b",
  "\\ball sales final\\b",
  "\\bfree (shipping|gift|trial)\\b",
  "\\bshop (now|the|our|today|online)\\b",
  "\\bsale (page|ends|starts|opens)\\b",
  "\\bblack friday\\b",
  "\\bcyber monday\\b",
  "\\bexcludes\\b",
  "\\bdoorbuster\\b",
  "\\bdoor buster\\b",
  "\\bcheckout\\b",
  "\\buse (code|coupon)\\b",
  "\\bdiscount (code|box)\\b",
  "\\blimited time\\b",
  "\\btoday only\\b",
  "\\bends (tonight|today|tomorrow|at midnight|Sunday|monday)\\b",
  // Promotional service newsletters ("ARE YOU YEAR-END READY? ... At Simply
  // Financial Management Inc., we help") have none of the retail markers
  // above; two of these together still make a blast (info@rovitipiv.example).
  "\\bare you [a-z0-9 -]{0,24}ready\\b",
  "\\bwe help\\b",
  "\\b(?:book|schedule) (?:a |your )?(?:free )?(?:consultation|assessment|discovery call)\\b",
];
export const PROMO_RE_LIST = new RegExp(PROMO_MARKERS.join("|"), "i");

// ── New Lead Responses vocabulary ──────────────────────────────────────────
// type: the specific intent. tag: the overall sentiment (positive / neutral /
// negative), assigned independently of the type.

export type LdTag = 'positive' | 'neutral' | 'negative';

export interface LdClassification {
  type: string;
  tag: LdTag;
  /** true when the message is automated / non-human — never a lead conversation */
  nonHuman: boolean;
  /** deterministic reason for logs */
  reason: string;
}

const QUOTE_SPLIT = /\n\s*>+\s|\n?\s*Da:\s[^\n]{2,160}\n\s*(?:Inviato|Sent):\s|\n?-+\s*Original Message\s*-+|\n?_{5,}.*|\n?On .{4,200}wrote:\s|\n?From:\s.*<.*@.*>\s|\n?El .{4,200}escribi[oó]:\s|\n?Le .{4,200}a écrit\s*:\s|\n?Em .{4,200}escreveu:\s|\n?Am .{4,200}schrieb\s.{0,120}:\s/i;

/** Mobile / desktop client signature footers — noise, not content. */
const SIGNATURE_TAIL = /\n\s*(Enviado desde mi iPhone|Enviado desde mi iPad|Sent from my iPhone|Sent from my iPad|Envoyé de mon iPhone|Gesendet von meinem iPhone|Obtener Outlook para iOS|Get Outlook for iOS)\s*$/i;

/** Keep only the lead's new content — drop the quoted thread below the reply. */
function stripQuoted(text: string): string {
  const parts = (text || '').split(QUOTE_SPLIT);
  let first = parts.length ? parts[0] : (text || '');
  const lines = first.split('\n').filter((ln: string) => !ln.trimStart().startsWith('>'));
  const stripped = lines.join('\n').trim();
  if (stripped.length >= 3) first = stripped;
  return first.trim().length >= 3 ? first : (text || '');
}


/** Strip what is NOT the prospect's words: quoted history in more languages,
 *  signature blocks, phone/URL/social boilerplate, "sent from" footers.
 *  Without this, a signature URL or "Support Team" sign-off was enough to
 *  classify a live human reply as automated (audit 2026-12-04: "Yeah tomo at
 *  4pm works - feel free to shoot over an invite" read as bulk_links). */
function stripBoilerplate(text: string): string {
  let t = (text || '');
  // quoted history in the languages we actually see
  t = t.split(/\n?\s*(?:-{2,}\s*(?:Original Message|Messaggio originale|Mensaje original|Message d'origine|Ursprüngliche Nachricht|-{2,})|On\s.{4,140}wrote:|Il\s.{4,140}ha scritto:|El\s.{4,140}escribi[óo]:|Le\s.{4,140}a [ée]crit\s*:|Am\s.{4,140}schrieb\s.{0,60}:|发件人[:：]|Van:\s|De:\s|Da:\s[^\n]{2,140}\n\s*(?:Inviato|Sent):\s|From:\s.{4,140}(?:Sent|Date):|-{2,}\s*(?:Il|El|Le|Am|On|Da)\s.{4,160}(?:ha scritto|escribi[óo]|a [ée]crit|schrieb|wrote))/i)[0];
  // signature block: everything after a lone "--" line or a sign-off
  t = t.split(/\n\s*(?:--|—|–)\s*\n/)[0];
  const signOff = /\n\s*(?:best regards|kind regards|warm regards|regards|thanks|thank you|cheers|sincerely|best wishes|cordialement|saludos|freundliche grüße)\s*[,!.\n]/i;
  const m = signOff.exec(t);
  if (m && m.index >= 8) t = t.slice(0, m.index);   // "Yes, it's fine\nWarm regards, Support Team" is a human reply with a signature
  // per-line: drop pure boilerplate lines (URLs, phones, handles, disclaimers)
  // The first line is the SUBJECT when the preview carries one — a subject may
  // say "unsubscribe" deliberately, so it never gets footer treatment.
  let first = true;
  t = t.split('\n').filter((ln) => {
    const l = ln.trim();
    const isFirst = first;
    first = false;
    if (!l) return true;
    if (/^(?:https?:\/\/|www\.)\S+$/i.test(l)) return false;
    if (/^(?:\+?\d[\d\s().-]{7,})$/.test(l)) return false;
    if (/^(?:sent (?:from|with|securely from|via)\b|envoy[ée] de|enviado desde|gesendet von)/i.test(l)) return false;
    if (/^(?:[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\s*)+$/u.test(l)) return false;
    if (/^[\w.+-]+@[\w-]+\.[\w.]+$/.test(l)) return false;
    if (/^(?:instagram|linkedin|facebook|twitter|x|tiktok|youtube)\s*[:@]/i.test(l)) return false;
    // newsletter / ESP footers: instructions, never the prospect's request
    // Only FOOTER-shaped unsubscribe text: a link, "here", preferences,
    // "you received this". A bare "Unsubscribe me please" is the prospect.
    if (!isFirst && /\bunsubscribe\b/i.test(l) &&
        (/(https?:|www\.|\bhere\b|\bclick\b|preferences?|received this|manage\b|notification settings)/i.test(l) || l.length > 90)) return false;
    if (/^(?:you (?:are )?receiv(?:ed|ing) this|manage (?:your )?(?:preferences|subscription)|email preferences|update your preferences)\b/i.test(l)) return false;
    return true;
  }).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

function norm(text: string): string {
  return stripQuoted((text || '').trim())
    .replace(SIGNATURE_TAIL, "")
    .replace(/\u2019|\u2018/g, "")
    .replace(/\u201c|\u201d/g, "")
    .replace(/\u202f/g, ' ').replace(/\u00a0/g, ' ')
    // Collapse line breaks to single spaces: "Do not\ncontact us again" must
    // match the same phrase written on one line (egewatchface, 17 Dec).
    .replace(/\s+/g, ' ');
}

function promoScore(t: string): number {
  let n = 0;
  for (const p of PROMO_MARKERS) if (new RegExp(p, 'i').test(t)) n++;
  return n;
}

const REFERRAL_RE = /contact\b.{0,40}@|not the right (person|contact|department)|forward(ed)? (this|your|the)|pass(ed|ing)? (this|it|your) (onto|to|along)|connect you with|reach out to (my|our|the)\b|my (colleague|boss|partner|manager|team)|speak (to|with) (my|our)\b/i;

// Lead-Responses extension layer (2026-11-28): intent phrasings the reference
// ladder misses. Deliberately narrow — a reply that still matches nothing
// stays Needs Review, because that is the honest answer.
// "Am I talking to the right person?" — a contact/qualification question:
// Request for Information, but Neutral (a general question, not buying intent).
const RIGHT_PERSON_RE = /\b(right|correct) person\b|\bam i (talking|speaking|writing) to\b|\bare you (the|a) (right|correct)\b|\bwho (am i|are you) (talking|speaking|writing) to\b/i;
const EXTRA_INFO_RE = /\b(contact|phone|whatsapp|mobile) number\b|\bwhat'?s your (contact|phone) (number|details)\b|\bguarantee(e|ing|s)?\b|\bwould (like|love) to (understand|know more)\b|\bdo you (offer|provide|support|facilitate|handle|work with|serve)\b|\bcan you (handle|support|facilitate|work with|serve|do)\b|\bhow (do|does|would) (you|it|this|your (service|team|process|platform))\b|\bwhether you\b|\bmore (about|on) (your|the) (service|offer|process|pricing|platform)\b/i;
const EXTRA_FUTURE_RE = /\btouch base\b|\bget back to you\b|\bonce (i|we) (get |am |are )?(back|return|returned)\b|\bwhen (i|we) (get|am|are) back\b|\bout of (the )?country\b|\bafter (the )?holidays\b|\bin (a few|a couple of|some) (weeks|months)\b|\bnot (ready|available) (yet|right now|at this time)\b|\bwhen (i|we) (have|get) (the )?(budget|time|bandwidth)\b/i;
const EXTRA_NONLEAD_RE = /\bwebmaster\b|\bcontact the site'?s\b|\bfor further assistance\b|\bthis (mailbox|inbox) is not (monitored|attended)\b|\bautomatic(ally)? (generated|sent) by\b/i;
const FOLLOWUP_RE = /check back|follow up|try again|reach out .{0,20}(later|next)|circle back .{0,20}(later|next)|next (quarter|month|year)|in the future|keep (me|us) in mind/i;

/** The reference classifier's priority ladder, mapped onto the page's
 *  vocabulary. Deterministic; identical order to reply_classifier.classify(). */
/** Feedback / CSAT / rating-request notifications are automated, never a
 *  lead reply. Kept here so ingest and read-time classification agree. */
const MACHINE_SENDER_RE = /^(?:do[-.]?not[-.]?reply|donotreply|no[-.]?reply|noreply|mailer[-.]?daemon|postmaster|bounce[sd]?|notifications?|alerts?|system|automated|auto[-.]?confirm|updates?)(?:[+._-].*)?$/i;
// Practice-desk auto-responders and newsletters (2026-12-15): a clinic's inbox
// says "sorry for the delay… could you elaborate so I can pass it on" and a
// newsletter is a stack of [image: …] placeholders. Both were scoring as
// human info_request / needs_review.
const PRACTICE_AUTOREPLY_RE = /\b(sorry for the delay in (our|my) reply|we('?ll| will) (get back|be in touch) (to you )?(shortly|soon)|our team will (get back|review|be in touch)|thank you for (contacting|reaching out to) (us|our (team|clinic|practice))|we have received your (message|enquiry|inquiry|request)|this is an auto[- ]?reply|auto[- ]?reply from)\b/i;
const NEWSLETTER_RE = /(\[image:[^\]]+\][\s\S]*){3,}|view (this|it) in (your )?browser|unsubscribe from (this|our) (newsletter|list|mailing)|download your free (resource|guide|ebook)|canva\.com\/design\//i;

const AUTOMATED_CONTENT_RE = /\b(this is an automated (message|notification|email|response)|please do not reply to this (email|message)|do not reply to this (email|message)|this (email|message) was sent automatically|automated system (message|notification)|you are receiving this (email|message) because|password (reset|change) (request|link)|verify your (email|account)|your (one[- ]time|verification) code|ticket\s*#?\d+|reference (number|id)\s*[:#])/i;

/** Customer-service / order-support templates. They ask questions and thank
 *  you, so the sales classifier used to read them as "info_request/positive"
 *  (service@utedenur.example, 2026-11-27: "we need to check your order
 *  information ... 1. Order number", ticket yk_TK261127000614). These are
 *  never sales replies: they are about an EXISTING order, account or ticket. */
/** Auto-responders outside English. A shop in Italy answers with "Risposta
 *  Automatica" plus opening hours (info@fakepunetabav.example, 2026-12-04) and the
 *  English-only OOO rules read it as a human reply. */
const AUTO_I18N_RE = /\b(risposta automatica|messaggio automatico|risposta automatica|sono assente|orari di apertura|fuori sede|respuesta autom[áa]tica|mensaje autom[áa]tico|fuera de la oficina|ausente|r[ée]ponse automatique|message automatique|absent[ e]? du bureau|automatische antwort|abwesenheitsnotiz|abwesend|fora do escrit[óo]rio|resposta autom[áa]tica)\b/i;
/** Rescheduling talk: the meeting existed, the date moved. */
const RESCHEDULE_RE = /\b(reschedul\w*|re-?schedul\w*|postpon\w*|move (it|our|the) (call|meeting|demo|appointment)|push (it|the (call|meeting|demo))|change (the|our) (date|time|slot)|another (date|time|day)|different (day|time)|can we (move|shift|push)|next week instead|later in (the month|november|december)|not (able|going) to make (it|that)|have to (move|postpone)|reagendar|reprogramar|reprogrammer|verschieben)\b/i;

const SERVICE_RE = /\b(dear customer|what problem you are (currently )?facing|any other related needs|after-sales (issues?|service|support)|logistics information|order progress|other questions and demands|i will do my best to (answer|help|assist)|how may i (assist|help) you|how can i (assist|help) you today|thank you for contacting (our )?(customer )?(support|service|team)|order number|order information|order status|your order (has|was|is)|ticket\s*(ref|reference|number|#)|ticket[_ ]?no|before providing you with a solution|customer service (team|department)|support (team|ticket)|we have received your (request|message|inquiry)|invoice (number|date|attached)|tracking (number|info)|returns? (policy|request)|refund (request|status)|warranty (claim|request)|case number|serial number|account number|shipping (address|details|status)|delivery (status|details)|please provide (the )?(relevant|following) information|support case|(?:ticket|case|request|incident)\s*(?:#|no\.?|number|ref(?:erence)?)?\s*[:#]?\s*(?:tk|cs|tkt|req|inc)[-_ ]?\d{3,})\b/i;

const FEEDBACK_RE = /\b(rate your (conversation|chat|experience|support|service)|click to (give|leave) (a )?rating|how did we do|how are we doing|help us understand how we are doing|leave (us )?a (review|rating)|customer satisfaction (survey|score)|tell us how we did|your feedback (matters|helps|is essential)|we(?:['\u2019]d| would) (really )?(love|like) to (hear|know) (your|how)|(just )?checking in to see if everything has been resolved|if everything is all set, we(?:['\u2019]d| would) love to hear|take (a )?(quick |short )?survey|was your experience)\b/i;

export function classifyResponse(text: string): LdClassification {
  const t = norm(stripBoilerplate(text || ''));
  // A reply whose SUBJECT is the instruction ("UNSUBSCRIBE: SVEC Co sales",
  // often with an empty body) is a deliberate request — that is how a busy
  // exec answers a cold email. What must NOT count: an unsubscribe footer, a
  // quoted newsletter, or a report that the unsubscribe link is broken.
  if (t && /^\s*(?:(?:re|fwd|fw)\s*:\s*)*(unsubscribe|remove me|remove us|opt[- ]?out|do not (contact|email))\b(?!.{0,20}\b(link|button|page|url|broken|not working|doesn'?t work)\b)/i.test(t.split('\n')[0] || '')) {
    return { type: 'dnc', tag: 'negative', nonHuman: false, reason: 'dnc_subject' };
  }
  const R = (re: RegExp) => re.test(t);
  const out = (type: string, tag: LdTag, reason: string): LdClassification => ({ type, tag, nonHuman: false, reason });
  const nonHuman = (reason: string): LdClassification => ({ type: 'other_non_lead', tag: 'neutral', nonHuman: true, reason });
  if (FEEDBACK_RE.test(t)) return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'feedback_request' };
  // A vendor answering our outreach with their own rate card is a counter
  // offer, not buyer interest (2026-12-04: azhyperloop and 7 others).
  if (/\b(here are our (current )?(rates|prices|pricing)|our (current )?(rates|price list|rate card)|rate card|per (guest )?post|per link|brand mentions?|these rates are|(usd|eur|gbp|\$)\s?\d{2,}\b[^\n]{0,60}\b(niche|placement|guest post|link))\b/i.test(t)) {
    return { type: 'counter_offer', tag: 'negative', nonHuman: false, reason: 'counter_offer_rate_card' };
  }
  // Customer service / order support: never a sales lead. Kept non-human so it
  // leaves the queue without being called a rejection.
  // A stop request whose signature happens to say "shipping address" / "order number"
  // is still a stop request (paolo@igovopika.it, 22 Dec) — DNC outranks the
  // customer-service template gate.
  if (SERVICE_RE.test(t) && !DNC_RE.test(t) && !/(demo|pricing|our (services|offering|platform)|interested in (your|learning)|partnership|book a (call|demo))/i.test(t)) {
    return { type: 'other_non_lead', tag: 'neutral', nonHuman: true, reason: 'customer_service' };
  }
  // Hostile / abusive replies. "Fucking boring" (jonathan@osarisubut.co.uk,
  // 12 Dec) scored unclear -> neutral because "boring" alone is not a rejection
  // keyword. Profanity only counts when it carries a negative descriptor or is
  // an imperative to go away; "fucking awesome, lets book a call" and
  // "shit, sorry I missed it - can we reschedule?" stay positive.
  if (/\b(?:f+u+c*k+ ?(?:off|you)|f\*+k off|get los[st]|go away|sod off|piss off|bugger off)\b/i.test(t)) {
    return { type: 'dnc', tag: 'negative', nonHuman: false, reason: 'hostile_dnc' };
  }
  if (/\b(?:f+u+c*k*(?:ing|in)?|f\*+k*(?:ing|in)?|bloody|damn|shit(?:ty)?|bullshit|crap(?:py)?|piss(?:ed)?)\b[^.!?\n]{0,25}\b(?:boring|stupid|dumb|useless|garbage|trash|rubbish|terrible|awful|waste|scam|joke|nonsense|ridiculous|pathetic|pointless|annoying)\b/i.test(t)
    || /\b(?:boring|stupid|dumb|useless|garbage|terrible|awful|waste|scam|joke|nonsense|ridiculous|pathetic|pointless)\b[^.!?\n]{0,25}\b(?:f+u+c*k*|f\*+k*|shit|bloody|crap)\b/i.test(t)
    || /\bwhat the (?:f+u+c*k*|f\*+k*|hell|heck) is (?:this|that)\b/i.test(t)
    || /\b(?:are you|you) (?:f+u+c*k*ing |f\*+king )?kidding\b/i.test(t)) {
    return { type: 'not_interested', tag: 'negative', nonHuman: false, reason: 'hostile_profanity' };
  }
  // Broad hostile profanity: a short reply that swears AT us with no positive
  // signal is a hostile rejection, not "unclear" (contact@idakenube.example,
  // 29 Dec: "GO STRAIGHT TO FUYCKING HGELL FUCKIG 4 month old domain
  // cuntholes"). Joking / rescheduling / genuine interest stay positive —
  // quoted history is already stripped by norm().
  {
    const STRONG_PROFANITY = /\b(?:f+u+c+k+\w*|motherf\w*|c+u+n+t+\w*|sh[i1]t\w*|bullshit|asshole\w*|dickhead\w*|wanker\w*|twat\w*|bitch\w*|bastard\w*|prick\w*|piss\w*|ass|arse|scum|turds?)\b/i;
    const POSITIVE_CUE = /\b(?:awesome|amazing|great|love|interested|book|call|demo|schedule|quote|pricing|reschedul\w*|sorry)\b/i;
    if (STRONG_PROFANITY.test(t) && !POSITIVE_CUE.test(t)) {
      return { type: 'not_interested', tag: 'negative', nonHuman: false, reason: 'hostile_profanity_broad' };
    }
  }
  if (AUTOMATED_CONTENT_RE.test(t)) return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'automated_content' };
  if (NEWSLETTER_RE.test(t)) return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'newsletter' };
  if (PRACTICE_AUTOREPLY_RE.test(t)) return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'practice_autoreply' };
  if (AUTO_I18N_RE.test(t)) return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'auto_reply_i18n' };
  // 1e. e-signature / document notifications (Adobe Acrobat Sign, DocuSign…):
  // the body is the contract text, so nothing else in the ladder fires and the
  // row lands needs_review / Overdue (info@imomikemabamurav.example).
  if (/\[(?:adobe acrobat sign|docusign|dropbox sign|hellosign|pandadoc|signwell)\]|\b(?:adobe acrobat sign|adobe sign|docusign|dropbox sign|hello ?sign|pandadoc|signwell)\b|\b(?:has signed|signed the document|document (?:is )?ready (?:for signature|to sign)|signature (?:is )?required|completed: .{0,60}(?:agreement|contract|nda))\b/i.test(t)) {
    return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'esign_notification' };
  }
  // 1d. support-desk canned redirects: "For Marketing cooperation, please
  // kindly contact marketing@gufular.example ... Thanks again for your interest in
  // collaborating with us. Have a nice day!" — a template, not a prospect
  // referral (support@gufular.example was landing as referral / Neutral / Overdue).
  if (/\bdear (?:customer|valued customer)\b[^.]{0,140}\b(?:affiliate manager|partnership manager|account manager|in charge of|contact information)\b|\bfor (?:marketing|business|partnership|sales|media|press) (?:cooperation|inquiries|enquiries|queries|opportunities)[^.]{0,24}\bplease (?:kindly )?contact\b|\bplease (?:kindly )?contact (?:our|the) (?:partnership|marketing|sales|business|press|media) (?:team|department)\b|\bplease (?:kindly )?contact \w[\w.+-]*@[\w.-]+\.[a-z]{2,}\b[^.]{0,30}\b(?:for|regarding) (?:marketing|business|partnership) (?:cooperation|inquiries|enquiries|opportunities)\b/i.test(t)) {
    return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'support_redirect' };
  }

  // 0. structural marketing-blast markers
  const utm = (t.match(/utm_(source|campaign|medium)=/g) || []).length;
  if (utm >= 3 || (t.match(/\]\(http/g) || []).length >= 5 || (t.match(/http/g) || []).length >= 4) {
    return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'bulk_links' };
  }
  if (promoScore(t) >= 2) return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'promo_markers' };
  if (!t) return out('needs_review', 'neutral', 'empty');

  // 1. DNC — highest priority. "don't stop emailing me" is praise, not a stop
  // request, so the negation guard keeps the stop-verb family honest.
  if (R(DNC_RE) && !/\b(?:do not|don'?t|dont|never)\s+stop\b/i.test(t)) return out('dnc', 'negative', 'dnc');
  // Polite declines ("No, thank you.", "No thanks, we're a small school and
  // don't have excess budget") were landing as unclear/pricing_inquiry because
  // the budget keyword fired first and the comma variant matched nothing.
  if (/\bno,?\s*(?:thanks|thank\s*you)\b/i.test(t)) return out('not_interested', 'negative', 'polite_decline');

  // 1b. REJECTION OUTRANKS EVERY POSITIVE KEYWORD RULE BELOW.
  // The ladder used to reach rejection only after demo/call/question/counter
  // offer/neutral, so "we are not interested in what you have to offer"
  // matched the budget rule first and came back Positive (37048), and
  // "we respectfully decided to decline your offer ... not interested"
  // matched counter_offer (36123). A rejection decision belongs at the top
  // with DNC, not at the bottom.
  {
    const REJECT_VETO = /\b(?:not interested|no thanks|no thank you|no need|remove me|unsubscribe|do not contact|don'?t contact|don'?t|do not|rather not|not looking|already have|already working|already using|we have (?:a|our own) (?:team|agency|partner|system)|not at this time|not right now|not for us|irrelevant|not relevant|go to market partners)\b/i;
    const engaged = ENGAGE_RE.test(t) && !REJECT_VETO.test(t);
    // Strong cues only at this priority level: "we already have…" or a bare
    // "don't" also appears in messages that go on to ask for a call or more
    // information ("we already have flows, but finding leads can be of
    // interest. Please tell me more") — those must reach the positive ladder.
    const REJECT_STRONG = /\b(?:(?:not|aren'?t|isn'?t|wasn'?t|weren'?t|ain'?t) interested|no longer interested|not looking (?:for|to)|not something (?:we|i)|no thanks|no thank you|we(?:'| a)?ll pass|going to pass|have to pass|not a fit|decline[sd]? (?:your|the) offer|decided to decline|irrelevant|not relevant|no interest|don'?t need|do not need|stop (?:sending|emailing|contacting|writing)|lost (?:all )?interest|losing interest|found another (?:solution|provider|vendor|agency|option)|(?:decided|chose|going|went) (?:to )?(?:go )?(?:with )?another|another (?:direction|provider|vendor|agency|option)|moved on|no longer need|no plans? (?:to|for)|(?:we|i)(?:'ve| have)? no (?:plans?|intention|intentions) (?:to|for|of)|not planning (?:to|on|for)|(?:do not|don'?t) wish to (?:consider|proceed|continue|use|engage|pursue|move forward)|(?:we|i) (?:will|shall) not be (?:proceeding|continuing|using|moving forward)|(?:we|i) (?:do not|don'?t) (?:want|wish) to (?:proceed|continue|use|engage|move forward|pursue)|not going to (?:proceed|continue|use|engage))\b/i;
    if (!engaged && REJECT_STRONG.test(t)) return out('not_interested', 'negative', 'rejection');
    if (!engaged && /\birrelevant\b|\bnot relevant\b|\bno interest\b|\bunsubscribe\b/i.test(t.replace(/([a-z])([A-Z])/g, "$1 $2"))) {
      return out('not_interested', 'negative', 'rejection_collapsed');
    }
  }
  // 2. the sender pitching to us
  if (R(PITCH_RE)) return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'pitch' };
  if (/\bwhat services do you need\?\s*$/i.test(t)) return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'reverse_pitch' };
  // 2b. procurement / RFP solicitation templates ("invite you to partner on
  // our upcoming project ... review the work order package / submit your
  // Letter of Intent"). These read as "invitation" + "further discussion" and
  // matched the demo rule (debra@lesonakadetatoren.example, 15 Dec).
  if (/\b(?:letter of intent|work order package|request for proposal|rfp\b|submit (?:your |a )?bid|bid package|vendor registration|teams invitation will be sent)\b/i.test(t)) {
    return { type: 'other_non_lead', tag: 'neutral', nonHuman: true, reason: 'procurement_template' };
  }
  // 3. counter offer — human negotiating different terms. Priority 3: a
  //    negotiation is a negative outcome and must outrank positive keyword
  //    matches such as "call me and we can talk about the price".
  //    "perform/commission/revenue-based" is only a counter offer when the
  //    prospect PROPOSES it (their condition) — asking WHETHER WE offer such
  //    a model is a pricing question, not a counter proposal (hola@nukabegen.example:
  //    "Whether you offer any performance-based pricing models", 23 Dec).
  if (R(COUNTER_RE)) return out('counter_offer', 'negative', 'counter_offer');
  {
    const terms = /\b(?:performance|commission|revenue|profit)[- ]based\b/i;
    const questionOnly = /\b(?:whether you|do you|does your|are you|is your|is it|can you|could you|would you|what(?:'s| is) your)\b[^.!?]{0,120}\b(?:performance|commission|revenue|profit)[- ]based\b/i.test(t)
      || /\b(?:performance|commission|revenue|profit)[- ]based\b[^.!?]{0,60}\?/i.test(t);
    const proposes = /\b(?:we|i)(?:'?[a-z]{1,3})?\b[^.!?]{0,70}\b(?:performance|commission|revenue|profit)[- ]based\b/i.test(t)
      || /\b(?:only|exclusively)\b[^.!?]{0,30}\b(?:performance|commission|revenue|profit)[- ]based\b/i.test(t)
      || /\bif you (?:are|'re|can|do|offer|work)[^.!?]{0,50}\b(?:performance|commission|revenue|profit)[- ]based\b/i.test(t)
      || /\b(?:performance|commission|revenue|profit)[- ]based\b[^.!?]{0,40}\b(?:partnership|model|structure|basis|pricing)\b/i.test(t);
    if (terms.test(t) && proposes && !questionOnly) return out('counter_offer', 'negative', 'counter_offer_terms');
  }
  // 4. explicit call requests
  if (/\bcall me\b|\bgive me a call\b|\bhit me up\b|\bwhats\s?app\b|\bwhatsapp\b|\bphone (number|no)\b|\bhere'?s my (number|phone|whatsapp|cell|mobile)\b|\bmy (number|phone|whatsapp|cell|mobile) is\b|\bavailable for a (call|phone|quick call)\b|\blet'?s have a call\b|\bring me\b/i.test(t)) {
    return out('meeting_request', 'positive', 'call_explicit');
  }
  // 3. demo / availability / calendar — plus the everyday "can we chat on
  //    Thursday?" phrasings the reference patterns miss.
  if (/\b(chat|talk|speak|connect|catch up|jump on a call)\b.{0,24}\b(on|at|next|this|tomorrow|today)\b|\b(on|next|this)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b.{0,24}\b(chat|call|talk|meet|demo|connect)\b/i.test(t)) {
    return out('meeting_request', 'positive', 'scheduling_chat');
  }
  if (R(DEMO_RE)) return out('demo_request', 'positive', 'demo_availability');
  // 4. call request
  if (R(CALL_RE)) return out('meeting_request', 'positive', 'call');
  // 5. specific questions
  if (R(PROOF_RE)) return out('info_request', 'positive', 'proof');
  if (/\b(too (expensive|steep|pricey|much)|a bit (steep|pricey|expensive)|bit steep|can'?t afford|cannot afford|no budget|limited (funding|budget)|out of (my|our) budget|over (my|our) budget|not in (the|our) budget)\b/i.test(t)) {
    return out('future_interest', 'neutral', 'budget_objection');
  }
  if (R(BUDGET_RE)) return out('pricing_inquiry', 'positive', 'budget');
  if (R(INFO_RE)) return out('info_request', 'positive', 'info');
  if (R(RIGHT_PERSON_RE)) return out('info_request', 'positive', 'right_person');
  if (R(EXTRA_INFO_RE)) return out('info_request', 'positive', 'info_ext');
  // 6b-6d. automated acknowledgments, bounces, promos
  if (R(AUTO_REPLY_RE)) return { type: 'auto_reply', tag: 'neutral', nonHuman: true, reason: 'auto_reply' };
  if (R(BOUNCE_RE)) return { type: 'automated_response', tag: 'neutral', nonHuman: true, reason: 'bounce' };
  if (R(PROMO_RE)) return { type: 'marketing_email', tag: 'neutral', nonHuman: true, reason: 'promo' };
  // 6e. interest phrased without a specific ask. The prospect is engaging, so
  //     this is Positive — "Neutral" is for no-clear-intent, not for interest
  //     that lacks the words "demo" or "pricing".
  // A stray "interesting" inside a rejection ("sorry, don't interesting")
  // must not become positive interest.
  // "Yes you are irrelevant", "spam spam spam" — a bare "yes" inside an insult or
  // a spam complaint is not interest. The rejection check runs before vague
  // interest for that reason (2026-12-15: joey@erelulimano.example).
  if (/\birrelevant\b|\bnot relevant\b|\bthis is spam\b|\bspam spam\b|\byou are (?:a )?spam\b/i.test(t)) {
    return out('not_interested', 'negative', 'rejection_spam');
  }
  const negInterest = /\b(?:don.?t|do not|not|no) (?:interesting|interested)\b|\bno interest\b/i.test(t);
  if (!negInterest && R(VAGUE_RE)) return out('interested', 'positive', 'vague_interest');
  if (!negInterest && /\bi'?d (like|love) to\b|\bi would (like|love) to\b|\byes,? (please|i'?d|i would)\b|\bsend (me )?(a |an )?sample\b|\b(^|\s)interesting(\s|$|[.!])/i.test(t)) {
    return out('interested', 'positive', 'interest_expressed');
  }
  // 6f. OOO tier
  if (R(OOO_RE)) return { type: 'ooo', tag: 'neutral', nonHuman: true, reason: 'ooo' };
  // 7. neutral (future / referral / timing) — split by content
  if (R(NEUTRAL_RE)) {
    if (REFERRAL_RE.test(t)) return out('referral', 'neutral', 'referral');
    if (FOLLOWUP_RE.test(t)) return out('follow_up', 'neutral', 'follow_up');
    return out('future_interest', 'neutral', 'future');
  }
  if (R(EXTRA_FUTURE_RE)) return out('future_interest', 'neutral', 'future_ext');
  // 7b. other non-lead
  if (R(OTHER_NONLEAD_RE)) return { type: 'other_non_lead', tag: 'neutral', nonHuman: true, reason: 'other_non_lead' };
  if (R(EXTRA_NONLEAD_RE)) return { type: 'other_non_lead', tag: 'neutral', nonHuman: true, reason: 'other_non_lead_ext' };
  // 7b. a confirmed meeting is positive whatever else the sentence says
  if (meetingConfirmed(t)) return out('meeting_request', 'positive', 'meeting_confirmed');
  // 8. engagement (a message that engages without rejecting is interest)
  const engage = ENGAGE_RE.test(t);
  if (engage) {
    return out('interested', 'positive', 'engagement');
  }
  // 7c. referral: "can you contact my colleague?" is Neutral / Referral
  if (/\b(contact|reach out to|speak (?:to|with)|talk to|email)\s+(?:my|our|a)\s+(?:colleague|partner|associate|manager|colleague|boss|team member)\b/i.test(t)) {
    return out('referral', 'neutral', 'referral');
  }
  // broad rejection cues (non-strong ones): evaluated after every positive
  // rule so they only decide messages that matched nothing else.
  if (R(NEG_RE)) return out('not_interested', 'negative', 'rejection');

  // a genuine question phrased in the lead's own words: a general question is
  // Neutral per the TAG rules, never Needs Review.
  if (/[?¿]/.test(t) && t.split(/\s+/).filter(Boolean).length >= 2) {
    // Addressed to us and unanswered by a stronger rule: the lead is asking
    // something, which is engagement — Request for Information, Positive.
    return out('info_request', 'positive', 'general_question');
  }
  // nothing matched
  return out('needs_review', 'neutral', 'unclear');
}

/** TAG for a stored type when no content classification is available. */
export const TAG_BY_TYPE: Record<string, LdTag> = {
  demo_request: 'positive', meeting_request: 'positive', info_request: 'positive',
  pricing_inquiry: 'positive', interested: 'positive',
  follow_up: 'neutral', referral: 'neutral', future_interest: 'neutral',
  other_relevant: 'neutral', needs_review: 'neutral',
  not_interested: 'negative', dnc: 'negative',
};

/** A message that CONFIRMS an agreed meeting/demo (the reference dashboard's
 *  detect_meeting_confirmed). Used for the "Completed" result: a conversation
 *  that ended in a booked meeting is done, not waiting. */
export function meetingConfirmed(text: string): boolean {
  const t = norm(text || "");
  if (!t) return false;
  // Negated confirmations: "I am not looking forward to it" matched the
  // "looking forward to it" pattern and completed the row (thelifeholics,
  // 16 Dec). A negation before the phrase is a decline, not a confirmation.
  if (/\b(?:not|never|n[’']?t)\s+(?:\w+\s+){0,3}(?:looking forward|meeting|attending|joining)\b/i.test(t)) return false;
  return MEETING_CONFIRM_RE.test(t);
}


/** A meeting counts as agreed only when BOTH halves exist in the thread:
 *  our team proposed a concrete time/place/link earlier, and the prospect's
 *  LATEST message accepts it. Export used by the page (on open) and by the
 *  scheduled reconcile (every sync), so the rule cannot drift between them. */
const MEETING_PROPOSAL_RE = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today)\b|\b\d{1,2}(:\d{2})?\s*(am|pm)\b|calendly|calendar\.google|zoom\.us|meet\.google|teams\.microsoft|huddle|\btime works\b|\bdoes .{0,20}\bwork\b|\binvite\b|\bdemo\b|\bmeeting\b|\bcall\b/i;

export function meetingConfirmedInThread(messages: Array<{ direction: string; ts?: string | null; body?: string | null }>): boolean {
  const asc = [...messages].sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  const inbound = asc.filter((m) => m.direction === "in");
  if (!inbound.length) return false;
  const latest = inbound[inbound.length - 1];
  const text = String(latest.body || "");
  // A request to move the meeting is the opposite of a confirmation. "Please
  // reschedule it. Thanks for understanding." matched the confirmation rule
  // through its time words and closed the lead as Completed (36566, 15 Dec).
  if (RESCHEDULE_TEST(text)) return false;
  if (!meetingConfirmed(text)) return false;
  // guard against the phrase appearing inside a negation or a deferral
  if (/\b(?:not interested|no thanks|remove me|can'?t afford|too expensive|next (?:year|quarter)|in a few months)\b/i.test(text)) return false;
  // A conditional promise ("if you come up with X, I will be ready to speak to
  // you then") is a counter-offer, not a confirmation (akugufo@direr.example,
  // 8 Dec: "pay for appointment... I will be ready to speak to you then").
  if (/\bif\b[^.!?]{0,120}\b(?:will|would|can|could) (?:be )?(?:ready|happy|able|glad|available) to\b/i.test(text)) return false;
  // Explicit time inside the confirmation ("see you in an hour", "see you
  // tomorrow") is context enough — stored outbound bodies are sometimes
  // truncated, so requiring a proposal keyword there alone missed real
  // confirmations (sales@aketedupufe.example, 2026-12-01).
  const TIME_IN_CONFIRMATION = /\b(?:in (?:an?|a few|a couple of|about) (?:hour|hours|minute|minutes|min|mins|bit)|see you (?:tomorrow|later|then|there|at|on|in)|talk to you (?:then|soon|shortly)|at \d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;
  if (TIME_IN_CONFIRMATION.test(text)) return true;
  return asc.some((m) => m.direction !== "in" && String(m.ts || "") < String(latest.ts || "") && MEETING_PROPOSAL_RE.test(String(m.body || "")));
}

/** Our own staff domains. A message from one of these arriving in the campaign
 *  mailbox ("received" per Instantly: ue_type 2) is a TEAM reply, not a
 *  prospect response — e.g. an AE answering from their own westpeak.example
 *  mailbox (aron.klyne@westpeak.example, ross@libatubalodukuvu.example, 11 Dec). */
export const INTERNAL_SENDER_DOMAINS = ["westpeak.example", "pelicaniq.example"];
export function isInternalSender(fromAddress: string | null | undefined): boolean {
  const f = String(fromAddress || "").trim().toLowerCase();
  const at = f.lastIndexOf("@");
  if (at < 0) return false;
  const dom = f.slice(at + 1);
  return INTERNAL_SENDER_DOMAINS.some((d) => dom === d || dom.endsWith("." + d));
}
