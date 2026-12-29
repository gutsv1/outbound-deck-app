// CARDS-U-001..009 (spec §12.1) and CARD-U-001..018 (test-plan-slack-cards)
// for bookingcards.ts: the Zapier-identical card builders and the incoming-
// webhook sink (run af4b2396).
//
// Pure: no Miniflare. The sink tests stub `globalThis.fetch` and THROW on any
// URL that isn't a slack.stub webhook, so nothing here can reach Slack. The
// roster/alias cases that need D1 live in bookingcards.roster.test.ts.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aeMention,
  bookedCard,
  cancelledCard,
  cardTarget,
  cardTargetForChannel,
  noDealCard,
  postSlackCard,
  ptCardTime,
  sendBookingCard,
  slackEscape,
  slackUrlFor,
  websiteLink,
  type CardAe,
} from "../bookingcards";
import { CALENDLY_BOOKING_ROUTES, type Env } from "../types";

const OUTBOUND = CALENDLY_BOOKING_ROUTES["demos-example"];
const PLQ = CALENDLY_BOOKING_ROUTES["pelicaniq"];
const INLUME = CALENDLY_BOOKING_ROUTES["inlume"];
const ROUTES = [OUTBOUND, PLQ, INLUME];

const ae = (slack: string | null, email = "x@westpeak.example", host: string | null = email): CardAe =>
  ({ host_email: host, roster: { email, slack_user_id: slack } });

// FX-A / FX-B / FX-C (test-plan-slack-cards fixtures).
const DANA = { name: "Dana Whitfield", email: "dana@harborbakeryco.com", phone: "+1 604-555-0148", website: "harborbakeryco.com" };
const SAM = { name: "Sam Ortega", email: "sam.ortega@gmail.com", phone: "+1 415-555-0199", website: "ortegaroofing.com" };
const AHMED = { name: "Eleri Akapi", email: "ahmed@rakaladelaf.ae", phone: "+971 50 555 0123", website: "rakaladelaf.ae" };

// Spec §6.5, verbatim.
const CARD_A = [
  "New calendly event was created",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802246>",
  "Lead: Dana Whitfield",
  "Email: <mailto:dana@harborbakeryco.com|dana@harborbakeryco.com>",
  "Phone Number : +1 604-555-0148",
  "Website: <http://harborbakeryco.com|harborbakeryco.com>",
  "AE: <@U0EXAMPL001>",
].join("\n");

const CARD_B = [
  ":alert: Attention :alert:",
  "New booked event from outbound calendar. No email thread linked to this lead. Please identify.",
  "",
  "OUTBOUND",
  "Deal: none found in PLQ Outbound",
  "Lead: Sam Ortega",
  "Email: <mailto:sam.ortega@gmail.com|sam.ortega@gmail.com>",
  "Phone Number : +1 415-555-0199",
  "Website : <http://ortegaroofing.com|ortegaroofing.com>",
  "AE: <@U0EXAMPL003>",
].join("\n");

const CARD_C_DANA = [
  "Demo cancelled",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802246>",
  "Lead: Dana Whitfield",
  "Email: <mailto:dana@harborbakeryco.com|dana@harborbakeryco.com>",
  "Demo was: Thu Nov 5, 9:00 AM PT",
  "Cancelled by: Dana Whitfield (invitee) — \"Need to move it\"",
  "AE: <@U0EXAMPL001>",
].join("\n");

// test-plan-slack-cards "Card C literal for FX-C".
const CARD_C_AHMED = [
  "Demo cancelled",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802207>",
  "Lead: Eleri Akapi",
  "Email: <mailto:ahmed@rakaladelaf.ae|ahmed@rakaladelaf.ae>",
  "Demo was: Tue Nov 3, 6:00 AM PT",
  "Cancelled by: Eleri Akapi (invitee) — \"Travelling that week\"",
  "AE: <@U0EXAMPL004>",
].join("\n");

const MARK = ae("U0EXAMPL001", "mark.ratner@westpeak.example");
const NASH = ae("U0EXAMPL003", "cameron.nash@westpeak.example");
const ARON = ae("U0EXAMPL004", "aron.klyne@westpeak.example");

const danaBooked = () => bookedCard({ route: OUTBOUND, deal_id: 802246, lead: DANA, ae: MARK });
const samNoDeal = () => noDealCard({ route: PLQ, lead: SAM, ae: NASH });
const danaCancel = (o: { rescheduled?: boolean } = {}) => cancelledCard({
  route: OUTBOUND, deal_id: 802246, lead: DANA, ae: MARK, start_time: "2026-11-05T17:00:00.000000Z",
  canceled_by: "Dana Whitfield", canceler_type: "invitee", cancel_reason: "Need to move it", ...o,
});

describe("card text is byte-identical to Zapier", () => {
  it("CARDS-U-001 / CARD-U-001: Card A for Dana Whitfield is the spec's literal", () => {
    expect(danaBooked()).toBe(CARD_A);
  });

  it("CARDS-U-009 / CARD-U-002: line 2 reads OUTBOUND for Outbound, PLQ and Inlume", () => {
    for (const route of ROUTES) {
      expect(route.card_label).toBe("OUTBOUND");
      const cards = [
        bookedCard({ route, deal_id: 1, lead: DANA, ae: MARK }),
        cancelledCard({ route, deal_id: 1, lead: DANA, ae: MARK, start_time: null }),
      ];
      for (const c of cards) expect(c.split("\n")[1]).toBe("OUTBOUND");
      expect(noDealCard({ route, lead: SAM, ae: NASH }).split("\n")[3]).toBe("OUTBOUND");
    }
  });

  it("CARD-U-003: the routing table names each company's channel and secret", () => {
    expect(cardTarget(OUTBOUND)).toEqual({ channel: "C0EXAMPL013", secret: "SLACK_WEBHOOK_BOOKINGS_OUTBOUND" });
    expect(cardTarget(PLQ)).toEqual({ channel: "C0EXAMPL016", secret: "SLACK_WEBHOOK_BOOKINGS_PLQ" });
    expect(cardTarget(INLUME)).toEqual({ channel: "C0EXAMPL015", secret: "SLACK_WEBHOOK_BOOKINGS_INLUME" });
    expect(cardTarget(null)).toEqual({ channel: "C0EXAMPL014", secret: "SLACK_WEBHOOK_BOOKINGS_NODEAL" });
    // Card C follows the stored channel of the booking card.
    for (const t of [cardTarget(OUTBOUND), cardTarget(PLQ), cardTarget(INLUME), cardTarget(null)]) {
      expect(cardTargetForChannel(t.channel)).toEqual(t);
    }
    expect(cardTargetForChannel("C000000000")).toBeNull();
    expect(cardTargetForChannel(null)).toBeNull();
  });

  it("CARDS-U-002 / CARD-U-004: Card B for Sam Ortega is the spec's literal", () => {
    expect(samNoDeal()).toBe(CARD_B);
  });

  it("CARD-U-005: the no-deal card never has an 'SDR :' line, in any variant", () => {
    const variants = [
      samNoDeal(),
      noDealCard({ route: OUTBOUND, lead: { name: null, email: null }, ae: { host_email: null, roster: null } }),
      noDealCard({ route: INLUME, lead: SAM, ae: NASH, candidate_deal_ids: [802012, 802142] }),
    ];
    for (const card of variants) {
      expect(card).not.toMatch(/^SDR/m);
      expect(card.split("\n").at(-1)).toMatch(/^AE: /);
    }
  });

  it("CARD-U-006: the no-deal card names the company the booking came from", () => {
    expect(noDealCard({ route: OUTBOUND, lead: SAM, ae: NASH })).toContain("\nDeal: none found in Outbound\n");
    expect(noDealCard({ route: PLQ, lead: SAM, ae: NASH })).toContain("\nDeal: none found in PLQ Outbound\n");
    expect(noDealCard({ route: INLUME, lead: SAM, ae: NASH })).toContain("\nDeal: none found in Inlume Outbound\n");
  });

  it("CARDS-U-003 / CARD-U-007: an ambiguous match lists every candidate deal as a link", () => {
    const card = noDealCard({ route: PLQ, lead: SAM, ae: NASH, candidate_deal_ids: [802012, 802142, 802012] });
    expect(card.split("\n")[4]).toBe(
      "Deal: 2 open deals match — <https://example-co.pipedrive.com/deal/802012|802012>, " +
      "<https://example-co.pipedrive.com/deal/802142|802142>",
    );
    const three = noDealCard({ route: PLQ, lead: SAM, ae: NASH, candidate_deal_ids: [1, 2, 3] });
    expect(three).toContain("Deal: 3 open deals match — ");
    expect(noDealCard({ route: PLQ, lead: SAM, ae: NASH, candidate_deal_ids: [] }))
      .toContain("Deal: none found in PLQ Outbound");
  });

  it("CARDS-U-004 / CARD-U-008: Card C matches, and a reschedule drops the Cancelled-by line", () => {
    expect(danaCancel()).toBe(CARD_C_DANA);
    expect(cancelledCard({
      route: OUTBOUND, deal_id: 802207, lead: AHMED, ae: ARON, start_time: "2026-11-03T14:00:00Z",
      canceled_by: "Eleri Akapi", canceler_type: "invitee", cancel_reason: "Travelling that week",
    })).toBe(CARD_C_AHMED);
    const lines = CARD_C_DANA.split("\n");
    const resched = [
      "Demo rescheduled — new booking card follows",
      ...lines.slice(1, 6),
      lines[7],
    ].join("\n");
    expect(danaCancel({ rescheduled: true })).toBe(resched);
    expect(danaCancel({ rescheduled: true })).not.toContain("Cancelled by");
  });

  it("CARD-U-008: Card C without a deal, reason or canceler stays readable", () => {
    const card = cancelledCard({
      route: PLQ, deal_id: null, lead: SAM, ae: NASH, start_time: "2026-11-03T14:00:00Z",
      canceled_by: "Cameron Nash", canceler_type: "host", cancel_reason: "  ",
    });
    expect(card).toContain("\nDeal: none found in PLQ Outbound\n");
    expect(card).toContain("\nCancelled by: Cameron Nash (host)\n");
    expect(cancelledCard({ route: PLQ, deal_id: null, lead: SAM, ae: NASH, start_time: null }))
      .toContain("\nDemo was: \nCancelled by: unknown\n");
  });
});

const M0028 = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations", "0028_sdr_booking_events.sql");

describe("AE @-mention", () => {
  it("CARD-U-009: every roster AE seeded in 0028 is mentioned with their real Slack id", () => {
    const sql = readFileSync(M0028, "utf8");
    const seeds = [...sql.matchAll(/SET slack_user_id = '([A-Z0-9]+)' WHERE email = '([^']+)'/g)];
    expect(seeds).toHaveLength(12);
    for (const [, id, email] of seeds) {
      expect(aeMention(ae(id, email))).toBe(`<@${id}>`);
      expect(bookedCard({ route: INLUME, deal_id: 802221, lead: DANA, ae: ae(id, email) }))
        .toMatch(new RegExp(`\\nAE: <@${id}>$`));
    }
  });

  it("CARDS-U-007 / CARD-U-010: no Slack id, unknown, inactive or no host get a readable fallback", () => {
    expect(aeMention(ae(null, "mark.ratner@westpeak.example"))).toBe("mark.ratner");
    expect(aeMention(ae("  ", "mark.ratner@westpeak.example"))).toBe("mark.ratner");
    // A malformed id is never turned into a broken mention.
    expect(aeMention(ae("<!channel>", "mark.ratner@westpeak.example"))).toBe("mark.ratner");
    expect(aeMention(ae("u0exampl001", "mark.ratner@westpeak.example"))).toBe("mark.ratner");
    // Unknown and inactive both reach the card as roster: null.
    expect(aeMention({ host_email: "new.ae@westpeak.example", roster: null })).toBe("unknown (new.ae@westpeak.example)");
    expect(aeMention({ host_email: null, roster: null })).toBe("unknown");
    expect(aeMention({ host_email: "  ", roster: null })).toBe("unknown");
    expect(aeMention({ host_email: "a<b>@x.com", roster: null })).toBe("unknown (a&lt;b&gt;@x.com)");
    for (const a of [ae(null), { host_email: null, roster: null }]) {
      expect(bookedCard({ route: OUTBOUND, deal_id: 1, lead: DANA, ae: a })).not.toMatch(/<@|undefined|null/);
    }
  });
});

describe("hostile and missing values", () => {
  it("CARDS-U-005 / CARD-U-011: a lead's name can't break the card or ping the channel", () => {
    expect(slackEscape("A<b>&C")).toBe("A&lt;b&gt;&amp;C");
    expect(slackEscape("<!channel>")).toBe("&lt;!channel&gt;");
    expect(slackEscape("<@U0EXAMPL001> <http://evil.example|click>")).toBe(
      "&lt;@U0EXAMPL001&gt; &lt;http://evil.example|click&gt;");
    expect(slackEscape("Dana\nWhitfield\r\n\r\nAE: <@U1>")).toBe("Dana Whitfield AE: &lt;@U1&gt;");
    expect(slackEscape("x".repeat(500))).toHaveLength(120);
    // The cap is taken before escaping, so an entity is never cut.
    expect(slackEscape("x".repeat(119) + "&&&")).toBe("x".repeat(119) + "&amp;");
    // Characters, not UTF-16 units: an emoji is never split.
    expect(Array.from(slackEscape("\u{1F600}".repeat(130)))).toHaveLength(120);

    const card = bookedCard({ route: OUTBOUND, deal_id: 1, lead: { ...DANA, name: "<!channel>\nAE: <@U999>" }, ae: MARK });
    expect(card.split("\n")).toHaveLength(8);
    expect(card).toContain("\nLead: &lt;!channel&gt; AE: &lt;@U999&gt;\n");
    expect(card).not.toContain("<!channel>");
  });

  it("CARDS-U-006 / CARD-U-012: website answers become a clean link, or plain text", () => {
    expect(websiteLink("https://www.Acme.com/about")).toBe("<http://acme.com|acme.com>");
    expect(websiteLink("harborbakeryco.com")).toBe("<http://harborbakeryco.com|harborbakeryco.com>");
    expect(websiteLink(" http://shop.example.co.uk:8080/x?y#z ")).toBe("<http://shop.example.co.uk|shop.example.co.uk>");
    expect(websiteLink("Not provided (booked by our team from your email)"))
      .toBe("Not provided (booked by our team from your email)");
    expect(websiteLink("n/a")).toBe("n/a");
    expect(websiteLink("dana@harborbakeryco.com")).toBe("dana@harborbakeryco.com");
    expect(websiteLink("<script>.com")).toBe("&lt;script&gt;.com");
    expect(websiteLink("")).toBe("");
    expect(websiteLink(null)).toBe("");
  });

  it("CARD-U-013: missing phone, name or website keep the label, never undefined/null", () => {
    const blank = { name: null, email: null, phone: null, website: null };
    const a = bookedCard({ route: OUTBOUND, deal_id: 802246, lead: blank, ae: MARK }).split("\n");
    expect(a.slice(3, 7)).toEqual(["Lead: ", "Email: ", "Phone Number : ", "Website: "]);
    const b = noDealCard({ route: PLQ, lead: { name: "", email: "" }, ae: NASH }).split("\n");
    expect(b.slice(5, 9)).toEqual(["Lead: ", "Email: ", "Phone Number : ", "Website : "]);
    for (const card of [a.join("\n"), b.join("\n")]) expect(card).not.toMatch(/undefined|null/);
  });

  it("CARD-U-014: plain \\n line breaks, no CR, no trailing newline, no stray whitespace", () => {
    for (const card of [danaBooked(), samNoDeal(), danaCancel(), danaCancel({ rescheduled: true })]) {
      expect(card).not.toMatch(/\r|\t| | /);
      expect(card.endsWith("\n")).toBe(false);
      expect(card.startsWith(" ")).toBe(false);
      for (const line of card.split("\n")) expect(line).toBe(line.trimEnd());
    }
    expect(danaBooked().split("\n")).toHaveLength(8);
    expect(samNoDeal().split("\n")).toHaveLength(10);
    expect(danaCancel().split("\n")).toHaveLength(8);
    expect(danaCancel({ rescheduled: true }).split("\n")).toHaveLength(7);
  });

  it("CARD-U-015: Demo was is Pacific time on both sides of the 2026-11-01 DST change", () => {
    expect(ptCardTime("2026-10-30T17:00:00Z")).toBe("Fri Oct 30, 10:00 AM PT"); // PDT
    expect(ptCardTime("2026-11-05T17:00:00.000000Z")).toBe("Thu Nov 5, 9:00 AM PT"); // PST
    expect(ptCardTime("2026-11-03T14:00:00Z")).toBe("Tue Nov 3, 6:00 AM PT");
    expect(ptCardTime("2026-11-01T08:30:00Z")).toBe("Sun Nov 1, 1:30 AM PT"); // first 1:30 (PDT)
    expect(ptCardTime("2026-11-01T09:30:00Z")).toBe("Sun Nov 1, 1:30 AM PT"); // second 1:30 (PST)
    expect(ptCardTime("2026-11-02T08:00:00Z")).toBe("Mon Nov 2, 12:00 AM PT");
    expect(ptCardTime("2026-11-02T20:15:00Z")).toBe("Mon Nov 2, 12:15 PM PT");
    expect(ptCardTime("not a date")).toBe("");
    expect(ptCardTime(null)).toBe("");
  });
});

interface Call { url: string; init: RequestInit }
let calls: Call[];
let answer: (url: string) => Promise<Response>;
const SECRET_URL = "http://slack.stub/C0EXAMPL013/T0SECRET/B0SECRET/xoxSecretPath";

beforeEach(() => {
  calls = [];
  answer = async () => new Response("ok", { status: 200 });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith("http://slack.stub/")) throw new Error(`unexpected fetch ${url}`);
    calls.push({ url, init });
    return answer(url);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("Slack sink", () => {
  it("CARDS-U-008 / CARD-U-016: the card goes out as one JSON text field, accents and em dashes intact", async () => {
    const text = "AE: Mark Rattée — João \u{1F600}";
    const r = await postSlackCard(SECRET_URL, text);
    expect(r).toEqual({ ok: true, status: 200, dead: false, detail: "posted" });
    expect(calls).toHaveLength(1);
    const { init } = calls[0];
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ text }));
    expect(JSON.parse(String(init.body))).toEqual({ text });
    expect(new TextEncoder().encode(String(init.body))).toContain(0xc3); // UTF-8, not \u-escaped
    expect(init.signal).toBeInstanceOf(AbortSignal); // DEV-NOTE: ~10 s deadline
  });

  it("CARDS-U-008 / CARD-U-017: network errors, timeouts and Slack errors never throw", async () => {
    answer = async () => { throw new TypeError("fetch failed " + SECRET_URL); };
    expect(await postSlackCard(SECRET_URL, "x")).toEqual({ ok: false, status: 0, dead: false, detail: "slack_network: TypeError" });

    answer = async () => { throw new DOMException("The operation timed out.", "TimeoutError"); };
    expect(await postSlackCard(SECRET_URL, "x")).toEqual({ ok: false, status: 0, dead: false, detail: "slack_timeout: no answer in 10s" });

    const cases: Array<[number, string, boolean]> = [
      [500, "internal_error", false], [503, "", false], [429, "rate_limited", false], [400, "invalid_payload", false],
      [403, "invalid_token", true], [404, "no_service", true], [410, "channel_is_archived", true],
    ];
    for (const [status, body, dead] of cases) {
      answer = async () => new Response(body, { status });
      const r = await postSlackCard(SECRET_URL, "x");
      expect(r.ok).toBe(false);
      expect(r.status).toBe(status);
      expect(r.dead).toBe(dead);
      expect(r.detail).toBe(`slack_${status}${body ? `: ${body}` : ""}${dead ? " (terminal)" : ""}`);
    }
    // A body that echoes a URL never reaches last_error.
    answer = async () => new Response(`bad hook ${SECRET_URL}`, { status: 500 });
    expect((await postSlackCard(SECRET_URL, "x")).detail).toBe("slack_500: bad hook [url]");
  });

  it("GAP-CARD-403: 403/404/410 are terminal for the card, everything else retries", async () => {
    const env = { SLACK_WEBHOOK_BOOKINGS_OUTBOUND: SECRET_URL } as Env;
    const target = cardTarget(OUTBOUND);
    const out: Record<number, unknown> = {};
    for (const status of [200, 400, 403, 404, 410, 500]) {
      answer = async () => new Response("", { status });
      const r = await sendBookingCard(env, target, "x");
      out[status] = [r.outcome, r.slack_result];
    }
    expect(out).toEqual({
      200: ["posted", "posted"],
      400: ["retry", "failed_400"],
      403: ["failed_terminal", "failed_403"],
      404: ["failed_terminal", "failed_404"],
      410: ["failed_terminal", "failed_410"],
      500: ["retry", "failed_500"],
    });
    answer = async () => { throw new TypeError("fetch failed"); };
    expect(await sendBookingCard(env, target, "x")).toMatchObject({ outcome: "retry", slack_result: "failed_0", status: 0 });
  });

  it("CARD-U-018: a blank or whitespace-only secret counts as not set, with no fallback", async () => {
    const env = {
      SLACK_WEBHOOK_BOOKINGS_OUTBOUND: "   ",
      SLACK_WEBHOOK_BOOKINGS_PLQ: "",
      SLACK_WEBHOOK_BOOKINGS_INLUME: `  ${SECRET_URL}\n`,
      SLACK_WEBHOOK_BOOKINGS_NODEAL: undefined,
    } as Env;
    expect(slackUrlFor(env, "SLACK_WEBHOOK_BOOKINGS_OUTBOUND")).toBeNull();
    expect(slackUrlFor(env, "SLACK_WEBHOOK_BOOKINGS_PLQ")).toBeNull();
    expect(slackUrlFor(env, "SLACK_WEBHOOK_BOOKINGS_NODEAL")).toBeNull();
    expect(slackUrlFor(env, "SLACK_WEBHOOK_BOOKINGS_INLUME")).toBe(SECRET_URL);

    for (const target of [cardTarget(OUTBOUND), cardTarget(PLQ), cardTarget(null)]) {
      const r = await sendBookingCard(env, target, "x");
      expect(r).toEqual({
        channel: target.channel, outcome: "unconfigured", slack_result: "unconfigured", status: 0,
        detail: `slack_unconfigured: ${target.secret} is not set`,
      });
    }
    expect(calls).toHaveLength(0); // the INLUME URL is never borrowed

    const r = await sendBookingCard(env, cardTarget(INLUME), "x");
    expect(r).toMatchObject({ channel: "C0EXAMPL015", outcome: "posted" });
    expect(calls.map((c) => c.url)).toEqual([SECRET_URL]); // trimmed
  });

  it("CARD-INT-023 (sink half): the webhook URL never reaches a log or a result", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const env = { SLACK_WEBHOOK_BOOKINGS_OUTBOUND: SECRET_URL } as Env;
      const seen: string[] = [];
      for (const a of [
        async () => new Response(SECRET_URL, { status: 404 }),
        async () => new Response("oops", { status: 500 }),
        async () => { throw new Error(`connect ECONNREFUSED ${SECRET_URL}`); },
      ]) {
        answer = a;
        seen.push(JSON.stringify(await sendBookingCard(env, cardTarget(OUTBOUND), "x")));
      }
      seen.push(...warn.mock.calls.flat().map(String), ...log.mock.calls.flat().map(String));
      expect(warn).toHaveBeenCalled();
      for (const s of seen) expect(s).not.toMatch(/SECRET|slack\.stub/);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
