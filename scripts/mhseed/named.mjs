// The named domains of mockups A, D and E, top to bottom.
// Mailbox: [local, first, last, score|null, sent_7d, extras]. A null score is
// Unrated (sent_7d under 20). Extras override generated values:
//   c (components 0..1), spam (spam_14d), gone (threads_gone_7d), status,
//   ws_status (warmup_status), warmup (warmup score), bench.
// westpeakorder.example is mockup D verbatim (decision D6: DMARC missing, SPF
// pass, DKIM not verifiable; trend 84 -> 39 over 30 days).

const D = "DKIM selector unknown for this provider: shown, not penalised.";

export const NAMED = [
  { domain: "growthsalescanyonai.example", ws: "salescanyon", score: 31, from: 72, mailboxes: [
    ["bettina", "Bettina", "Stone", 24, 150, { spam: 1, bench: "would_bench" }],
    ["marco.diaz", "Marco", "Diaz", 33, 128, {}],
    ["nina.park", "Nina", "Park", 36, 131, {}],
  ] },
  { domain: "westpeakorder.example", ws: "westpeak", score: 39, from: 84, spf: "pass", dkim: "unknown", dmarc: "fail",
    detail: D, c: { bounces: 0.1, spam: 0.45, warmup: 0.37, dns: 0.67, dead_threads: 0.67 }, mailboxes: [
    ["landon.rhodes", "Landon", "Rhodes", 30, 184, { bounced: 9, spam: 2, bench: "would_bench", warmup: 45,
      c: { bounces: 0.02, spam: 0, warmup: 0.45, dns: 0.67, dead_threads: 1 } }],
    ["grace.miller", "Grace", "Miller", 42, 162, { bounced: 7, gone: 1, bench: "would_bench", warmup: 40,
      c: { bounces: 0.2, spam: 0.7, warmup: 0.4, dns: 0.67, dead_threads: 0 } }],
    ["owen.blake", "Owen", "Blake", 46, 171, { bounced: 8, warmup: 27,
      c: { bounces: 0.1, spam: 0.7, warmup: 0.27, dns: 0.67, dead_threads: 1 } }],
    ["ella.ward", "Ella", "Ward", null, 12, {}],
  ] },
  { domain: "getsalescanyonhq.example", ws: "salescanyon", score: 44, from: 61, dmarc: "fail", mailboxes: [
    ["leo.grant", "Leo", "Grant", 41, 140, {}], ["mia.lopez", "Mia", "Lopez", 44, 136, {}],
    ["ian.ross", "Ian", "Ross", 47, 139, {}],
  ] },
  { domain: "pelicaniqmail.example", ws: "pelicaniq", score: 52, from: 70, mailboxes: [
    ["sam.ortiz", "Sam", "Ortiz", 49, 118, { warmup: 61 }], ["kate.ng", "Kate", "Ng", 52, 121, {}],
    ["omar.haddad", "Omar", "Haddad", 55, 117, {}],
  ] },
  { domain: "inlumereach.example", ws: "westpeak", score: 58, from: 74, mailboxes: [
    ["olivia.hart", "Olivia", "Hart", 38, 96, { status: -3, gone: 1, bench: "would_bench" }],
    ["noah.kim", "Noah", "Kim", 78, 102, { status: 2, bench: "paused" }],
  ] },
  { domain: "trywestpeaknow.example", ws: "westpeak", score: 66, from: 71, mailboxes: [
    ["ava.chen", "Ava", "Chen", 70, 144, {}], ["jack.wu", "Jack", "Wu", 61, 139, {}],
    ["lily.evans", "Lily", "Evans", 64, 141, {}], ["max.cole", "Max", "Cole", 69, 150, {}],
  ] },
  { domain: "salescanyonteam.example", ws: "salescanyon", score: 73, from: 77, mailboxes: [
    ["emily.carter", "Emily", "Carter", 75, 133, {}], ["ben.ford", "Ben", "Ford", 70, 129, {}],
    ["zoe.hill", "Zoe", "Hill", 74, 127, {}],
  ] },
  { domain: "plqoutreach.example", ws: "pelicaniq", score: 81, from: 53, mailboxes: [
    ["eva.ruiz", "Eva", "Ruiz", 79, 110, {}], ["tom.byrne", "Tom", "Byrne", 82, 112, {}],
    ["ruth.kay", "Ruth", "Kay", 82, 109, {}],
  ] },
  { domain: "westpeakgrowth.example", ws: "westpeak", score: 88, from: 86, mailboxes: [
    ["sara.n", "Sara", "N", 86, 152, {}], ["dan.price", "Dan", "Price", 88, 148, {}],
    ["amy.zhou", "Amy", "Zhou", 89, 151, {}], ["raj.mehta", "Raj", "Mehta", 89, 146, {}],
  ] },
  { domain: "canyonai-mail.example", ws: "salescanyon", score: null, from: null, mailboxes: [
    ["hugo.lane", "Hugo", "Lane", null, 8, {}], ["iris.bell", "Iris", "Bell", null, 14, {}],
  ] },
  { domain: "inlumehello.example", ws: "westpeak", score: 92, from: 90, mailboxes: [
    ["paul.west", "Paul", "West", 90, 99, {}], ["joy.tan", "Joy", "Tan", 92, 101, {}],
    ["kai.berg", "Kai", "Berg", 94, 97, {}],
  ] },
  { domain: "salescanyonpro.example", ws: "salescanyon", score: 95, from: 93, mailboxes: [
    ["finn.moss", "Finn", "Moss", 94, 120, {}], ["gia.romano", "Gia", "Romano", 95, 118, {}],
    ["luca.hart", "Luca", "Hart", 96, 122, {}],
  ] },
];
