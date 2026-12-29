// INTENT-U-001..017 for TASK-004-002 (cutters, tags, lanes) and TASK-004-003
// (classifier rules, bottom-posted recovery, the fixture regression) --
// src/intent.ts: the Instantly banner check, the quote and signature
// cutters, the verbatim, the SLA note tags, the Campaign: line and the lane
// rules, and the activity subjects. No harness: every function is pure.
//
// The strings below are shaped on real Adam Stone notes from the 7,000-note
// sample (deal ids in comments where one is quoted); phone numbers are 555
// numbers, addresses are example.com, people are initials or first names.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  campaignOf, classifyIntent, expectedSubject, extractReplyBody, headOf, isInitialInbound, laneForCampaign,
  type NoteTags, noteTags, REASON_ACCEPT_PHONE, REASON_BARE_NUMBER, REASON_DEFERRAL, REASON_NEGATION, stripHtml, VERBATIM_CHARS, verbatimOf,
} from "../intent";
import type { Intent } from "../types";

/** An initial inbound note the way the Instantly hop writes it. */
function inbound(body: string, campaign = "PLQ Outbound NV - Supplies - D. P. (2 Steps) WS-2"): string {
  return (
    "<b>📩 Initial inbound reply from Instantly campaign</b><br><br>" +
    '<b>From:</b> <a href="mailto:sales@example.com">sales@example.com</a><br>' +
    "<b>Subject:</b> RE: about power generators clients<br>" +
    `<b>Campaign:</b> ${campaign}<br>` +
    "<b>Received:</b> 2026-09-18T00:15:05.953Z<br><br>" +
    `<b>Reply body:</b><br><br>${body}`
  );
}

/** The six rules migration 0015 seeds (no BigShelf). */
const RULES = [
  { prefix: "Westpeak ", lane: "westi" },
  { prefix: "Wayback ", lane: "westi" },
  { prefix: "SC v17 ", lane: "saleout" },
  { prefix: "PLQ ", lane: "plqi" },
  { prefix: "Inlume", lane: "inlu" },
  { prefix: "Bryt ", lane: "bry" },
];

describe("isInitialInbound()", () => {
  it("INTENT-U-001: the Instantly banner after a leading emoji, case-insensitive; the R23 detector note is not initial", () => {
    expect(isInitialInbound(inbound("Please call me 555-0100"))).toBe(true);
    expect(isInitialInbound("<b>INITIAL INBOUND REPLY FROM INSTANTLY CAMPAIGN</b><br>x")).toBe(true);
    expect(isInitialInbound("Initial inbound reply from Instantly campaign")).toBe(true);
    expect(isInitialInbound("<b>R23 RP5 - Prospect reply detected in Instantly (SDR cycle R23)</b><br>Prospect: a@example.com")).toBe(false);
    expect(isInitialInbound("<b>📩 Inbound reply from Paul (2026-09-18 09:35Z) — Wayback</b>")).toBe(false);
    expect(isInitialInbound("<b>✉️ Our reply sent via Instantly API (Follow up #4 — Scenario D)</b>")).toBe(false);
    expect(isInitialInbound("")).toBe(false);
  });
});

describe("extractReplyBody()", () => {
  it("INTENT-U-002: the HTML quote cut keeps only the prospect's line", () => {
    // gmail (deal 800699 shape)
    const gmail = inbound(
      '<div dir="ltr">Sure, call me Monday.</div><div><br></div>' +
      '<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Fri, Sep 18, 2026 at 8:21 AM R. B. &lt;r@example.com&gt; wrote:<br></div>' +
      '<blockquote class="gmail_quote">Hi, I came across your website.</blockquote></div>',
    );
    expect(extractReplyBody(gmail).full).toBe("Sure, call me Monday.");
    // thunderbird (deal 800608 shape)
    const moz = inbound(
      '<p>Sure. Do it. Thank you.</p><p><br></p><div class="moz-cite-prefix">Il 18/09/2026 13:07, C. R. ha scritto:<br></div>' +
      '<blockquote type="cite">Hey, I came across your website</blockquote>',
    );
    expect(extractReplyBody(moz).full).toBe("Sure. Do it. Thank you.");
    expect(extractReplyBody(inbound("Yes please.<blockquote>quoted</blockquote>")).full).toBe("Yes please.");
    for (const marker of [
      "<hr>", '<hr style="x">', '<div id="divRplyFwdMsg" dir="ltr">', '<div id="appendonsend">',
      '<div class="yahoo_quoted">', '<div class="protonmail_quote">', "<DIV CLASS='gmail_quote'>",
    ]) {
      expect(extractReplyBody(inbound(`Yes please.${marker}From: X<br>quoted`)).full, marker).toBe("Yes please.");
    }
  });

  it("INTENT-U-003: the text quote cut truncates at each of the 8 header styles, and at the rest of the family", () => {
    const headers = [
      "On Fri, Sep 18, 2026 at 8:21 AM R. B. &lt;r@example.com&gt; wrote:",
      "> On Sep 18, 2026, at 5:48 AM, E. A. &lt;e@example.com&gt; wrote:",
      "-----Original Message-----<br>From: R. B.<br>Sent: Saturday, 19 September 2026 8:36 PM",
      "Il 18/09/2026 13:07, C. R. ha scritto:",
      "发件人：L. T.&lt;liam@example.com&gt;<br>日　期：2026年09月18日 08:23:26",
      "De : O. C. &lt;olivia@example.com&gt;<br>Envoyé : jeudi 17 septembre 2026 07:05",
      "18. sep. 2026 kl. 13:27 skrev L. S. &lt;leah@example.com&gt;:",
      "Sent from my iPhone",
      // the rest of the family, each seen in the sample
      "Le 18/09/2026 13:26, D. A. a écrit :",
      "El 18 sept 2026, a las 14:24, I. V. &lt;ian@example.com&gt; escribió:",
      "Am 18.09.26 um 22:10 schrieb J. G.:",
      "On 2026-09-17 19:06, K. M. wrote:",
      "On Sat, Sept 19, 2026, 04:53 pm K. C. &lt;k@example.com&gt; wrote:",
      "On 18 Sep 2026, at 01:24, A. Q. wrote:",
      "On Wed, August 12, 2026 11:07 AM, L. S. &lt;leah@example.com&gt;<br>[leah@example.com]&gt; wrote:",
      "---------- Původní e-mail ----------<br>Od: Z. R. &lt;zoe@example.com&gt;<br>Datum: 16. 9. 2026 19:41:13",
      "---- Replied Message ----<br>From L. M.&lt;layla@example.com&gt;",
      "---------- 回复的原邮件 ---------- 发件人：J. J. 日期：2026年9月18日 08:36",
      "-------- Original message --------<br>From: D. A. &lt;dianne@example.com&gt;",
      "From: O. T. &lt;oliver@example.com&gt;<br>Sent: Saturday, September 19, 2026 11:11 AM",
      "Date: Fri, 18 Sep 2026 05:30:13 -0700<br>Subject: Re: online sales",
      "Enviado desde Outlook para iOS<br>De: E. D. &lt;e@example.com&gt;",
      "Obtener Outlook para Android<br>From: 'J. H.' via commercial &lt;c@example.com&gt;",
      "Get Outlook for iOS",
      "Wysłane z iPhone'a > Wiadomość napisana przez F. B. w dniu 18 wrz 2026, o godz. 02:15:",
      "> quoted line one<br>> quoted line two",
    ];
    for (const header of headers) {
      const html = inbound(`Sure, that works.<br><br>${header}<br><br>Hi, I came across your website and wanted to chat.`);
      expect(extractReplyBody(html).full, header).toBe("Sure, that works.");
    }
    // Bodies the bot flattened to one line (deals 800478, 800933): the header is inline.
    expect(extractReplyBody(inbound("Yes. A. P. +44 7555 010203 > On 18 Sep 2026, at 01:24, A. Q. wrote: > > Hi")).full).toBe("Yes. A. P. +44 7555 010203");
    expect(extractReplyBody(inbound("Sure, please share your phone number. Sam ===== -----Original Message----- From: R. G. Sent: Saturday")).full)
      .toBe("Sure, please share your phone number. Sam =====");
    // Prose is not a header: no "wrote:" follows the weekday.
    expect(extractReplyBody(inbound("On Monday I am free after 10am. Call me then.")).full).toBe("On Monday I am free after 10am. Call me then.");
    // A body without the label (plain text) is taken whole.
    expect(extractReplyBody("Call me Monday.\nOn Fri, Sep 18, 2026 at 8:21 AM X wrote:\n> hi").full).toBe("Call me Monday.");
  });

  it("INTENT-U-004: the signature cut gives core; 'Thanks for reaching out' is not a sign-off", () => {
    // deal 801167
    const vin = inbound(
      "Hi Dianne,<br><br><br>I'm interested.&nbsp; Thanks,<br><br><br>Gaf Figok 555-0104<br>ugekanaborevomul.example<br><br>" +
      "-------- Original message --------<br>From: D. A. &lt;dianne@example.com&gt;",
    );
    expect(extractReplyBody(vin)).toEqual({
      full: "Hi Dianne, I'm interested. Thanks, Gaf Figok 555-0104 ugekanaborevomul.example",
      core: "Hi Dianne, I'm interested.",
    });
    // The sign-off-plus-name rule (deal 800894 shape).
    const taylor = inbound("Sure and need more containers.<br>Thank you Epolug Ufanoguta 555-0105<br>> On Sep 19, 2026, at 12:54 PM, E. A. wrote:");
    expect(extractReplyBody(taylor).core).toBe("Sure and need more containers.");
    expect(extractReplyBody(inbound("Yes. Thanks Epolug Ufanoguta 555-0105")).core).toBe("Yes.");
    // Every sign-off line.
    for (const signoff of [
      "Best regards,", "Kind regards", "Regards,", "Thanks,", "Thanks!", "Thank you,", "Cheers,", "Best,",
      "Sincerely", "Cordialement", "Saludos", "Mit freundlichen Grüßen", "Mvh,", "--",
    ]) {
      const html = inbound(`Yes, Monday works.<br><br>${signoff}<br>J. M.<br>Founder, Example Co<br>555-0106`);
      expect(extractReplyBody(html).core, signoff).toBe("Yes, Monday works.");
    }
    // Not cut: greetings and prose that merely contain the words.
    const reaching = inbound("Hi Anthony,<br>Thanks for reaching out. I appreciate you checking in, but this is not something I can assist with.<br>Best regards,<br>Support");
    expect(extractReplyBody(reaching).core).toBe("Hi Anthony, Thanks for reaching out. I appreciate you checking in, but this is not something I can assist with.");
    for (const text of ["Thanks so much, call me at 555-0107", "Thanks Monday works for me", "Thanks again. Call me on Friday.", "with regards to pricing, call me"]) {
      expect(extractReplyBody(inbound(text)).core, text).toBe(text);
    }
    // A sign-off that is the whole body leaves core empty; full keeps it (the classifier falls back to full).
    expect(extractReplyBody(inbound("Thanks, Christian, for reaching out. Thanks,"))).toEqual({
      full: "Thanks, Christian, for reaching out. Thanks,",
      core: "",
    });
  });
});

describe("classifyIntent() empties and the verbatim", () => {
  it("INTENT-U-011: empty and HTML-only bodies are OTHER with an empty verbatim", () => {
    for (const body of ["", "<div></div>", "<div><br></div>", inbound(""), inbound('<div><img src="x.png"></div>')]) {
      expect(classifyIntent(body), JSON.stringify(body)).toEqual({ intent: "OTHER", reason: null, verbatim: "" });
    }
  });

  it("INTENT-U-012: verbatim is the first 300 chars of full, HTML-free, NBSP-normalised", () => {
    const long = "Sure,&nbsp;happy to&nbsp;chat. ".repeat(30) + "<b>bold</b> end here";
    const { full } = extractReplyBody(inbound(long));
    const v = verbatimOf(full);
    expect(v.length).toBe(VERBATIM_CHARS);
    expect(v).toBe(full.slice(0, 300));
    expect(v).not.toMatch(/[<>  ]/);
    expect(full).not.toMatch(/[<>  ]/);
    expect(classifyIntent(inbound(long)).verbatim).toBe(v);
    expect(verbatimOf("short")).toBe("short");
    expect(headOf("  a   b\n\nc ", 3)).toBe("a b");
    expect(headOf("x".repeat(500)).length).toBe(160);
    // AUD-INTENT-U-012: "characters" are code points. A surrogate pair at the
    // boundary is kept whole, never split into a lone surrogate (which D1 and
    // the task note would re-encode as U+FFFD): 299 + the whole emoji.
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const straddle = "a".repeat(299) + "\u{1F600}" + "b".repeat(500);
    const sv = verbatimOf(straddle);
    expect(sv).toBe("a".repeat(299) + "\u{1F600}");
    expect(Array.from(sv).length).toBe(VERBATIM_CHARS);
    expect(sv.length).toBe(VERBATIM_CHARS + 1);
    expect(sv).not.toMatch(LONE);
    expect(classifyIntent(inbound(straddle)).verbatim).toBe(sv);
    expect(verbatimOf("x" + "\u{1F600}".repeat(400))).toBe("x" + "\u{1F600}".repeat(299));
    expect(headOf("\u{1F600}".repeat(200), 3)).toBe("\u{1F600}".repeat(3));
    expect(headOf("\u{1F600}  x\n\u{1F600}", 3)).toBe("\u{1F600} x");
    expect(campaignOf(inbound("hi", "\u{1F600}".repeat(130)))).toBe("\u{1F600}".repeat(120));
    expect(stripHtml("a&amp;b &#39;c&#x27; &quot;d&quot;<br>e</p>f g<style>p{}</style>")).toBe("a&b 'c' \"d\"\ne\nf g");
  });
});

describe("noteTags()", () => {
  it("INTENT-U-013: inbound beats the From/To thread it carries; reply markers; cap markers case-insensitive", () => {
    const initial = inbound("Please call me 555-0100<br><br>-----Original Message-----<br>From: H. M.<br>Sent: Thursday, September 17, 2026 8:14 PM<br>To: sales@example.com");
    expect(noteTags(initial)).toEqual({ inbound: 1, reply: 0, cap: 0 });
    expect(noteTags("<b>R23 RP5 - Prospect reply detected in Instantly (SDR cycle R23)</b><br>Prospect: a@example.com")).toEqual({ inbound: 1, reply: 0, cap: 0 });
    expect(noteTags("<b>📩 Inbound reply from Paul (2026-09-18 09:35Z) — Wayback</b><br><b>From:</b> paul@example.com <b>To:</b> a@example.com")).toEqual({ inbound: 1, reply: 0, cap: 0 });
    expect(noteTags("<b>📥 New prospect reply received (2026-09-18T05:12:52Z) + AI reply sent</b>")).toEqual({ inbound: 1, reply: 0, cap: 0 });
    // The AI's own notes mention the prospect's reply but are replies, not inbounds.
    expect(noteTags("<b>⏳ Scenario E — recent contact cool-off.</b> Prospect replied Sep 15 and we responded same day.")).toEqual({ inbound: 0, reply: 1, cap: 0 });
    expect(noteTags("Follow up #3 held: no prospect reply since June. <b>From:</b> a@example.com <b>To:</b> b@example.com")).toEqual({ inbound: 0, reply: 1, cap: 0 });
    expect(noteTags("<b>✉️ Our reply sent via Instantly API (Follow up #4 — Scenario E)</b><br><b>From:</b> t@example.com<br><b>To:</b> m@example.com")).toEqual({ inbound: 0, reply: 1, cap: 0 });
    expect(noteTags("GATE EVAL: reopen and handle per Scenario B.")).toEqual({ inbound: 0, reply: 1, cap: 0 });
    expect(noteTags("Reply handled by Ken.")).toEqual({ inbound: 0, reply: 1, cap: 0 });
    expect(noteTags("<b>[r322-B2 P1] FU#5 cap-final sent — census-verified</b><br><br><b>Instantly send ID:</b> 01a0b231-c612 (200 + response row verified)")).toEqual({ inbound: 0, reply: 1, cap: 1 });
    expect(noteTags("Thread moved to gate-hold pending manager review.")).toEqual({ inbound: 0, reply: 0, cap: 1 });
    // The sample spells it "gate hold" (note 1047574 in the fixture): the separator is optional.
    expect(noteTags("R22 Phase-1 hold refresh: Manager-gate hold STANDS, NO send.")).toEqual({ inbound: 0, reply: 0, cap: 1 });
    expect(noteTags("GATEHOLD confirmed")).toEqual({ inbound: 0, reply: 0, cap: 1 });
    expect(noteTags("[2026-09-18] re-check: whole-lane fog UNRESOLVED -&gt; Zero-Send, needs_unibox continues")).toEqual({ inbound: 0, reply: 0, cap: 1 });
    expect(noteTags("Call booked for Monday.")).toEqual({ inbound: 0, reply: 0, cap: 0 });
    expect(noteTags("")).toEqual({ inbound: 0, reply: 0, cap: 0 });
  });
});

describe("campaignOf() / laneForCampaign()", () => {
  it("INTENT-U-014: longest case-insensitive prefix wins, null when none", () => {
    expect(laneForCampaign(RULES, "PLQ Outbound NV - Supplies - D. P. (2 Steps) WS-2")).toBe("plqi");
    expect(laneForCampaign(RULES, "Westpeak Ecomm Builtwith - New leads")).toBe("westi");
    expect(laneForCampaign(RULES, "Wayback eComm - New Leads")).toBe("westi");
    expect(laneForCampaign(RULES, "Inlume - Discover Ways")).toBe("inlu");
    expect(laneForCampaign(RULES, "Inlume Outbound - New Leads")).toBe("inlu");
    expect(laneForCampaign(RULES, "SC v17 Campaign - GLM - WS 2")).toBe("saleout");
    expect(laneForCampaign(RULES, "Bryt eComm - New Leads")).toBe("bry");
    expect(laneForCampaign(RULES, "BigShelf - Discover Ways")).toBeNull();
    expect(laneForCampaign(RULES, "SC Zapmail Batch 2 - New WS-2")).toBeNull();
    expect(laneForCampaign(RULES, "PLQOutbound")).toBeNull();
    expect(laneForCampaign(RULES, "")).toBeNull();
    expect(laneForCampaign(RULES, null)).toBeNull();
    expect(laneForCampaign([], "PLQ Outbound")).toBeNull();
    const nested = [{ prefix: "SC ", lane: "generic" }, { prefix: "SC v17 ", lane: "saleout" }];
    expect(laneForCampaign(nested, "SC v17 Campaign")).toBe("saleout");
    expect(laneForCampaign([...nested].reverse(), "SC v17 Campaign")).toBe("saleout");
    expect(laneForCampaign(nested, "SC Zapmail")).toBe("generic");
    expect(laneForCampaign(RULES, "plq outbound nv")).toBe("plqi");
    expect(laneForCampaign([{ prefix: "plq ", lane: "plqi" }], "PLQ Outbound")).toBe("plqi");
  });

  it("INTENT-U-014: campaignOf() reads the Campaign: line, trimmed to 120 chars", () => {
    expect(campaignOf(inbound("x", "Westpeak Ecomm Builtwith - New leads"))).toBe("Westpeak Ecomm Builtwith - New leads");
    const long = "SC Zapmail Batch 2 - New WS-2 | Thread: " + "a".repeat(200);
    expect(campaignOf(inbound("x", long))).toBe(long.slice(0, 120));
    expect(campaignOf(inbound("x", "  PLQ Outbound  "))).toBe("PLQ Outbound");
    expect(campaignOf("<b>✉️ Our reply sent</b><br>no campaign line")).toBeNull();
    expect(campaignOf(inbound("x", ""))).toBeNull();
    expect(campaignOf("")).toBeNull();
  });
});

describe("expectedSubject()", () => {
  it("INTENT-U-015: byte-exact subjects; OTHER has none", () => {
    expect(expectedSubject("PHONE_REQUEST")).toBe("Call to Book");
    expect(expectedSubject("AVAILABILITY")).toBe("Lead Gave Availability - Book ASAP");
    expect(expectedSubject("OTHER")).toBeNull();
  });
});

describe("classifyIntent() rules (spec 9.3)", () => {
  it("INTENT-U-005: every call-intent phrase is PHONE_REQUEST with the phrase as reason", () => {
    const cases: Array<[string, string]> = [
      ["Please call me +1 (555) 555-0100", "call me"], // 800790
      ["Hi R., Feel free to give me a call on +1 (555) 555-0101 to discuss further.", "give me a call"], // 800985
      ["Sure, you can reach me at +1 (555) 555-0102 direct Monday anytime after 10am.", "you can reach me"], // 800881
      ["Feel free to call whenever suits.", "Feel free to call"],
      ["Yes, please call the office on +1 (555) 555-0103, and we'll be happy to help.", "call the office"], // 800569
      ["You can also reach me directly on WhatsApp.", "reach me directly"], // 800751
      ["My mobile number is +1 (555) 555-0104.", "My mobile number is"],
      ["Leo yes, this is my number +1 (555) 555-0105", "this is my number"], // 800972
      ["+1 (555) 555-0106 text me on whatsapp", "text me"], // 800517
      ["Would you like to have a Teams meeting or phone call?", "phone call"], // 800543
      ["Happy to a quick call tomorrow.", "Happy to a quick call"],
      ["Do you want to chat on the phone or show detail information by email?", "chat on the phone"], // 800998
      ["Kindly advise back when I can call you.", "I can call you"], // 800738
      ["Sure, please share your phone number so we can connect. I can call you.", "please share your phone number"], // 800933
      ["That number is +1 (555) 555-0107.", "number is"], // 800660
      ["Yes contact me on whatsapp +1 (555) 555-0108", "contact me on whatsapp"], // 801180
      ["--whatsapp me +1 (555) 555-0109", "whatsapp me"], // 800621
      ["Hi dianne Please message us on WhatsApp thank you", "message us"], // 800855
      ["You can find us at +1 (555) 555-0110 on WhatsApp.", "find us at +1 (555) 555-0110 on WhatsApp"], // 801245
      ["What is a good contact number to reach you at?", "good contact number to reach you"], // 800803
      ["What's your best number?", "What's your best number"],
      ["Please give your phone number thank you", "give your phone number"], // 800556
      ["Pls share your whatsapp number to us, we will contact you asap.", "share your whatsapp number"], // 800452
      ["May I have your whatsapp or other contact information", "your whatsapp"], // 800335
      ["Give me a ring, details below. C.", "Give me a ring"], // 801063
      ["Give us a call when you're available", "Give us a call"], // 800595
      ["If you Might Ring me On WhatsApp Call", "Ring me"], // 800673
      ["Please contact me by WhatsApp https://wa.me/x", "contact me by WhatsApp"], // 800530
      ["Sure thing, send me your contact info and I'll reach out.", "send me your contact info"],
      ["Call me", "Call me"],
    ];
    for (const [text, reason] of cases) {
      expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "PHONE_REQUEST", reason });
    }
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  it("INTENT-U-006: a bare number in a short reply is a phone request; signature context or a long reply is not", () => {
    expect(classifyIntent(inbound("Yes. A. P. +44 7555 010203"))).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_BARE_NUMBER }); // 800478
    for (const text of [
      "Puxa +1 (555) 555-0100", // 800907
      "Please contact K. Medical Centre contact number (08) 9342 8680 Thanks", // 800374
      "Hi Mateo, Good morning please you can call for a chat on mob: 07700 900842. Many thanks.", // 800504
      "My whatsapp +86 555 0155 0155", // 800348
    ]) expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_BARE_NUMBER });
    // Signature context in the 80 chars before: a title, a site, an address,
    // a labelled line, a pipe -- rule 3 never fires on a signature number.
    // Since rule 6 (2026-10-07) a positive acceptance carrying one is still a
    // call request, by the acceptance rule, not the bare-number rule.
    for (const text of [
      "ok K. Managing Director OM Mufavu +1 (555) 555-0101 u@example.com www.lakonego.example", // 800322
      "Hey K. We are operating out of New Delhi. P. R. CMO, Avabaf Business +1 (555) 555-0106",
    ]) expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "OTHER", reason: null });
    for (const text of [
      "Sure. J. M. | Founder | +1 (555) 555-0102",
      "Yes. u@example.com +1 (555) 555-0103",
      "Yes. Tel: +1 (555) 555-0104",
      "Yes. M: +1 (555) 555-0105",
      "Yes. +1 (555) 555-0107 www.example.com",
      "Yes. +1 (555) 555-0107 Office hours 9-5",
    ]) expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_ACCEPT_PHONE });
    // The reply must be short (core <= 120 chars) for rule 3; past rule 6's
    // 200 chars a trailing number is no request either.
    const long = "Yes. " + "we would like to hear more about this proposal and the pricing. ".repeat(4) + "+1 (555) 555-0108";
    expect(long.length).toBeGreaterThan(200);
    expect(classifyIntent(inbound(long)).intent).toBe("OTHER");
    // A date, a timestamp or a short id is not a number to dial.
    expect(classifyIntent(inbound("Booked for 2026-09-18 08:36.")).intent).toBe("OTHER");
    expect(classifyIntent(inbound("Order 1234 ref 56")).intent).toBe("OTHER");
    // Spec 9.4 deal 800283: a title and a company suffix block the number even when the reply is short.
    expect(classifyIntent(inbound("No contract services. M. J. President Gimen Lologibid Equipment Inc. +1 (555) 555-0109")).intent).toBe("OTHER");
  });

  it("INTENT-U-007: the negation guard suppresses phone intent, not availability", () => {
    // 800439
    expect(classifyIntent(inbound("Hi S., Thanks for the follow-up. I'm not available for a call at the moment, but please send over the strategy details by email.")))
      .toMatchObject({ intent: "OTHER", reason: REASON_NEGATION });
    for (const text of [
      "Before scheduling a call, could you share your pricing?",
      "Please don't call me again.",
      "No need to call, email is fine.",
      "I'd rather not jump on a phone call.",
      "Rather send details instead of a call. My number is +1 (555) 555-0100",
      "We never take sales calls; email only.",
    ]) expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "OTHER", reason: REASON_NEGATION });
    // Availability still wins after a negated phone phrase.
    expect(classifyIntent(inbound("I can't do a call today, but Tuesday at 3pm works."))).toMatchObject({ intent: "AVAILABILITY", reason: "Tuesday at" });
    // A negation in an earlier sentence does not reach the call word.
    expect(classifyIntent(inbound("Not a problem at all, and thanks for the detailed explanation of your services. Call me +1 (555) 555-0101")).intent).toBe("PHONE_REQUEST");
    // Curly apostrophes are normalised before the rules run.
    expect(classifyIntent(inbound("I don’t want a call, thanks.")).reason).toBe(REASON_NEGATION);
  });

  it("INTENT-U-009: the deferral guard turns postponements into OTHER", () => {
    for (const text of [
      "Hi A., Not considering outsourcing lead generation right now. I will contact you if we need such a service later.", // 800387
      "I'll get back to you next week.",
      "Let me circle back after Q3.",
      "This week hasn't been good sorry, too many meetings. Will check for possibly next some time", // 800465
      "This week hasn’t been good, try me again in a month.",
      "We'll follow up in January once budgets are set.",
      "Please ping me in 2 weeks.",
      "I will let you know after the holidays.",
    ]) expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "OTHER", reason: REASON_DEFERRAL });
    // The guard sits after the phone rules: a postponement with a number to call is still a phone request.
    expect(classifyIntent(inbound("I'll get back to you next week, or call me on +1 (555) 555-0100.")).intent).toBe("PHONE_REQUEST");
    // Availability without a postponement verb is not a deferral.
    expect(classifyIntent(inbound("Next week works, Tuesday at 2pm?")).intent).toBe("AVAILABILITY");
    expect(classifyIntent(inbound("Yes reach out to me on Monday")).intent).toBe("AVAILABILITY"); // 800829
  });

  it("INTENT-U-008: every availability pattern is AVAILABILITY with the earliest phrase as reason", () => {
    const cases: Array<[string, string]> = [
      ["I can give you 15 minutes on Monday at 4:00pm CST.", "on Monday"], // 800699
      ["after 5pm weekdays please.", "after 5pm"], // 800634
      ["Yeah that would be great! I can do Monday at 12pm PT if that works for you?", "Monday at"], // 800725
      ["Lets schedule meeting on Tuesday next week, ideal between 1100 to 1200", "schedule meeting on Tuesday"], // 800946
      ["A 15-minute call works—feel free to share a few time slots that suit your schedule", "slots that suit"], // 801050
      ["When can we discuss Rachel?", "When can we discuss"], // 800296
      ["Sure. Monday?", "Monday?"], // 800647
      ["Hi Caroline, Happy to chat. How does Thursday afternoon next week sound?", "Thursday afternoon"], // 800777
      ["Would have to be Wednesday or Friday.", "Wednesday or"], // 801232
      ["Let's set a date and time to have a quick introduction call next Wednesday Sept. 30th at 11am EST.", "next Wednesday"], // 801258
      ["Hello Are you free tomorrow or later tonight?", "Are you free tomorrow"], // 800842
      ["Can we plan a demo next week ?", "demo next week"], // 800920
      ["we can talk next week!", "talk next week"], // 801011
      ["Yes definitely. I'm away in a training next week, but the following week would be good", "next week"], // 800868
      ["Let's set up a call for next week. Available Tuesday or Wednesday afternoon.", "set up a call for next"], // 800816
      ["I'll be free to connect and learn more about this next week.", "I'll be free"], // 801193
      ["Hi I am available after 1pm today.", "I am available"], // 800491
      ["Absolutely, happy to connect. I'm available for 15 minutes this week.", "I'm available"], // 801219
      ["Please let us know your availability so we can set a time.", "your availability"], // 800413
      ["Please let me know what times work best for you.", "what times work"], // 801037
      ["Okay just let me know a time that works for you.", "time that work"], // 801089
      ["Hi Rachel, when would be good to have a chat?", "when would be good"], // 801102
      ["What time suits you to meet this Monday", "What time suits"], // 800712
      ["Send me a couple of times that work best for you.", "Send me a couple of times"], // 801219
      ["Good evening Sir, you can reach out to me anytime from 4pm UK time", "anytime from"], // 800686
      ["lets have a meeting around 5:15 pm IST time on monday ?", "around 5:15 pm"], // 801128
      ["Good Day, Yes We can arrange a meeting a day after tomorrow.", "tomorrow"], // 801076
      ["Please book a time with me below for next week", "book a time with me below for next"], // 801024
      ["Afternoons work for me.", "Afternoons work"],
      ["Sure, that works for me.", "works for me"],
      ["Let's do Friday.", "Let's do Friday"],
      ["Are you available tomorrow at 10am?", "Are you available tomorrow"],
      ["We could do 11-12 pm on the 3rd.", "11-12 pm"],
      ["Meeting at 1100 hrs works.", "at 1100 hrs"],
      ["End of next week is best.", "End of next week"],
      ["Any day after the 20th works.", "Any day after"],
    ];
    for (const [text, reason] of cases) {
      expect(classifyIntent(inbound(text)), text).toMatchObject({ intent: "AVAILABILITY", reason });
    }
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  it("INTENT-U-010: phone beats availability when both match", () => {
    // 800881
    expect(classifyIntent(inbound("Sure, you can reach me at +1 (555) 555-0100 direct Monday anytime after 10am.")))
      .toMatchObject({ intent: "PHONE_REQUEST", reason: "you can reach me" });
    expect(classifyIntent(inbound("Monday at 3pm works, call me on +1 (555) 555-0101."))).toMatchObject({ intent: "PHONE_REQUEST", reason: "call me" });
    expect(classifyIntent(inbound("Tomorrow 9am. +1 (555) 555-0102"))).toMatchObject({ intent: "PHONE_REQUEST", reason: REASON_BARE_NUMBER });
    expect(expectedSubject(classifyIntent(inbound("Monday at 3pm works, call me.")).intent)).toBe("Call to Book");
    // Spec 9.4's known miss stays a miss (deal 800309).
    expect(classifyIntent(inbound("show me whatsapp 阿里邮箱"))).toMatchObject({ intent: "OTHER", reason: null });
  });
});

describe("bottom-posted replies", () => {
  it("INTENT-U-003 (bottom-posted): the text after the last quote mark is used only when the cut leaves nothing", () => {
    // Bot-flattened (deal 800400): the last quoted fragment, the SDR's sign-off name, leaks into the verbatim.
    const flat = inbound("On 2026-09-10 11:12, D. W. wrote: &gt; Hi &gt; &gt; Can we chat about how we can do the same for you? &gt; &gt; Thanks, &gt; Daniel What is the cost for your services");
    expect(extractReplyBody(flat)).toEqual({ full: "Daniel What is the cost for your services", core: "Daniel What is the cost for your services" });
    // ... and the phone request in deal 800972 is classified.
    expect(classifyIntent(inbound("On 2026-09-03 07:15, L. M. wrote: &gt; Hi &gt; &gt; Thanks, &gt; Leo yes, this is my number +1 (555) 555-0100")))
      .toMatchObject({ intent: "PHONE_REQUEST", reason: "this is my number" });
    // Multi-line: the prospect's lines under the quoted block; the quoted lines never leak.
    expect(extractReplyBody("On Fri, Sep 18, 2026 at 8:21 AM X wrote:\n> hi\n> call me\n\nCall me Monday.\nSent from my iPhone").full).toBe("Call me Monday.");
    expect(extractReplyBody("On Fri, Sep 18, 2026 at 8:21 AM X wrote:\n> hi\n> > call me\n").full).toBe("");
    // Top-posted text is never mixed with the tail.
    expect(extractReplyBody(inbound("Sure. &gt; On Sep 18, 2026, X wrote: &gt; hi &gt; Thanks, &gt; call me")).full).toBe("Sure.");
    // Quoted text without ">" marks is not recovered (Outlook, forwarded mail): the bot's own words must not classify.
    const outlook = inbound("-----Original Message-----<br>From: A. W.<br>Sent: 19 September 2026 01:19<br>To: u@example.com<br>Subject: Re: growth<br>Hi, do you have 10 minutes for a quick chat this week?");
    expect(classifyIntent(outlook)).toEqual({ intent: "OTHER", reason: null, verbatim: "" });
  });
});

// ── The redacted fixture ──────────────────────────────────────────────────────
//
// src/__tests__/fixtures/ac-notes.json: 71 real Adam Stone notes from the
// 7,000-note sample in the Pipedrive /notes row shape, sorted by add_time.
// Redacted: phones -> +1 (555) 555-01NN, addresses -> uN@example.com,
// people -> initials (bot persona first names such as "Rachel" are kept).
// Two rows are shaped, not real: note 1045556 ("Sure. Monday?") is
// transplanted onto deal 800166 at 09:20 so the deal carries the only
// cap -> inbound -> reply chain (the sample has none), and note 1042637
// carries active_flag:false (the sample has none). ac-notes.expected.json
// is {note_id: {intent, reason, tags, campaign_lane}} frozen from this
// implementation after review against spec 9.4; any drift fails here.

interface FixtureNote { id: number; deal_id: number; content: string; active_flag: boolean }
interface Expected { intent: Intent; reason: string | null; tags: NoteTags; campaign_lane: string | null }

const notes: FixtureNote[] = JSON.parse(readFileSync(new URL("./fixtures/ac-notes.json", import.meta.url), "utf8"));
const expected: Record<string, Expected> = JSON.parse(readFileSync(new URL("./fixtures/ac-notes.expected.json", import.meta.url), "utf8"));

/** The bot persona first names the documented redaction keeps (handoff
 *  TASK-004-003: personas, company names and URLs stay; prospect and sign-off
 *  names become initials), plus the human SDR. Adding a name here is a
 *  review decision, not a test fix. */
const PERSONA_FIRST_NAMES = new Set([
  "Alexa", "Amelia", "Anderson", "Andrea", "Anthony", "Caroline", "Carson", "Dianne", "Dylan", "Easton", "Ella", "Emily",
  "Grace", "Jackie", "Jacob", "John", "Ken", "Kenneth", "Mark", "Mateo", "Pete", "Rachel", "Riley", "Roselyn", "Samuel",
  "Scarlett", "Skylar", "Thomas",
]);
/** Capitalised words the greeting / sign-off patterns catch that are not
 *  people: sign-off words, pronouns, a company name (note 1047735). */
const GREETING_NOISE = new Set(["Are", "Best", "Dear", "Kind", "On", "Regards", "Steel", "We"]);
const GREETING_RE = /\b(?:Hi|Hello|Hey|Dear)\s+([A-Z][a-z]+)\b/g;
const SIGNOFF_RE =
  /\b(?:Best|Regards|Thanks|Thank you|Cheers|Sincerely|Best regards|Kind regards|Warm regards|Best in Health|Many thanks)[,.!]?\s+([A-Z][a-z]+)\b/g;

/** Every capitalised greeting or sign-off name in `html` that is neither a
 *  persona nor noise -- a surviving prospect name (AUD-INTENT-U-017). */
function nameLeaks(html: string): string[] {
  const text = html.replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, " ");
  const out: string[] = [];
  for (const re of [GREETING_RE, SIGNOFF_RE]) {
    for (const m of text.matchAll(re)) if (!PERSONA_FIRST_NAMES.has(m[1]) && !GREETING_NOISE.has(m[1])) out.push(m[1]);
  }
  return out;
}

describe("the redacted fixture", () => {
  it("INTENT-U-016: every note classifies and tags exactly as frozen in ac-notes.expected.json", () => {
    const actual: Record<string, Expected> = {};
    for (const n of notes) {
      const { intent, reason } = classifyIntent(n.content);
      actual[String(n.id)] = { intent, reason, tags: noteTags(n.content), campaign_lane: laneForCampaign(RULES, campaignOf(n.content)) };
    }
    expect(actual).toEqual(expected);
    expect(Object.keys(expected).length).toBe(notes.length);
  });

  it("INTENT-U-016: the fixture covers every rule, every tag, every seeded prefix and the cap chain", () => {
    const initial = notes.filter((n) => isInitialInbound(n.content));
    const count = (i: Intent) => initial.filter((n) => expected[n.id].intent === i).length;
    expect(count("PHONE_REQUEST")).toBeGreaterThanOrEqual(25);
    expect(count("AVAILABILITY")).toBeGreaterThanOrEqual(25);
    const reasons = new Set(Object.values(expected).map((e) => e.reason));
    for (const r of [REASON_NEGATION, REASON_DEFERRAL, REASON_BARE_NUMBER, "call me", "you can reach me", "on Monday", "after 5pm", "slots that suit", "When can we discuss"]) expect(reasons.has(r), r).toBe(true);
    expect(new Set(Object.values(expected).map((e) => e.campaign_lane))).toEqual(new Set(["westi", "saleout", "plqi", "inlu", "bry", null]));
    const tags = Object.values(expected).map((e) => e.tags);
    expect(tags.some((t) => t.cap === 1 && t.reply === 1)).toBe(true);
    expect(tags.some((t) => t.cap === 1 && t.reply === 0)).toBe(true);
    expect(tags.some((t) => t.inbound === 0 && t.reply === 1 && t.cap === 0)).toBe(true);
    expect(notes.filter((n) => n.active_flag === false).map((n) => n.id)).toEqual([1042637]);
    const chain = notes.filter((n) => n.deal_id === 800166).map((n) => expected[n.id].tags);
    expect(chain.map((t) => (t.inbound ? "I" : t.cap ? "C" : t.reply ? "R" : "O")).join("")).toBe("CCIR");
    // One Spanish and one Chinese quote header, both cut (EC-020).
    expect(extractReplyBody(notes.find((n) => n.id === 1048078)!.content).full).not.toMatch(/escribi/);
    expect(extractReplyBody(notes.find((n) => n.id === 1043339)!.content).full).not.toMatch(/回复/);
  });

  it("INTENT-U-017 / AUD-INTENT-U-017: the committed fixture is redacted -- addresses, numbers, greeting and sign-off names", () => {
    // Names: a capitalised word after a greeting or a sign-off is a persona or
    // noise; a prospect's name is an initial. The guard bites on a made-up one.
    for (const n of notes) expect(nameLeaks(n.content), `note ${n.id}`).toEqual([]);
    expect(nameLeaks("<p>Hi Zebulon,</p><p>Sure, call me.</p><p>Best in Health,<br>Zebulon</p><p>Hi Carson, Hi M.,</p>")).toEqual(["Zebulon", "Zebulon"]);
    const text = notes.map((n) => n.content).join("\n");
    const emails = text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? [];
    expect(emails.filter((e) => !e.endsWith("@example.com"))).toEqual([]);
    const numbers = (text.match(/(?<![\w-])(?:\+|00)?\(?\d[\d\s().-]{6,22}\d(?![\w-])/g) ?? []).filter((s) => {
      const digits = s.replace(/\D/g, "").length;
      return digits >= 9 && digits <= 15 && !/^(?:20\d\d[-./]|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})/.test(s);
    });
    expect(numbers.filter((s) => !s.includes("555-01"))).toEqual([]);
  });
});

describe("classifyIntent(): lead wants to call us (Rue, deal 801752)", () => {
  it("INT-U-801752: 'let me call you' / 'email me your number' are phone requests", () => {
    for (const t of [
      "Let me call you in the morning. Email me your number. Sent from my iPhone",
      "Email me your number and I'll ring you",
      "What's your number?",
      "I'll call you tomorrow afternoon",
      "text me your cell #",
    ]) expect(classifyIntent(t).intent, t).toBe("PHONE_REQUEST");
  });
  it("INT-U-801752b: ordinary replies stay OTHER", () => {
    for (const t of ["Sounds interesting, send more info", "What's your price?", "I'll check with my partner"])
      expect(classifyIntent(t).intent, t).toBe("OTHER");
  });
});
