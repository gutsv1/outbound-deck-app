// Auto-booking matcher + 24h call rule (2026-10-15, Jasper/Toby/Rue).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseWant, matchOfferedSlot, ownWords } from "../autobook";
import { runCallRule } from "../callrule";
import { createHarness, type Harness } from "./helpers/harness";

const TZ = "America/New_York";
// Tue Oct 20 2026 14:00 ET, Wed Oct 21 11:00 ET, Thu Oct 22 15:30 ET
const S = ["2026-10-20T18:00:00Z", "2026-10-21T15:00:00Z", "2026-10-22T19:30:00Z"].map(Date.parse);

describe("matchOfferedSlot", () => {
  it("AB-U-010: weekday, hour, ordinal and date picks resolve to the offered slot", () => {
    expect(matchOfferedSlot("Tuesday works for me", S, TZ)).toBe(S[0]);
    expect(matchOfferedSlot("11am is good", S, TZ)).toBe(S[1]);
    expect(matchOfferedSlot("Let's do thu 3:30 pm", S, TZ)).toBe(S[2]);
    expect(matchOfferedSlot("The second option please", S, TZ)).toBe(S[1]);
  });
  it("AB-U-011: ambiguous or negative replies don't book", () => {
    expect(matchOfferedSlot("Sounds good, tell me more", S, TZ)).toBeNull();
    expect(matchOfferedSlot("None of those work, maybe next week", S, TZ)).toBeNull();
    expect(matchOfferedSlot("Tuesday can't, sorry", S, TZ)).toBeNull();
  });
});

describe("runCallRule", () => {
  let h: Harness; let acts: { subject: string }[] = []; let dealActs: unknown[] = [];
  beforeEach(async () => {
    h = await createHarness(true, true); acts = []; dealActs = [];
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const ok = (d: unknown, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({ success: true, data: d, ...extra }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.hostname.endsWith("pipedrive.com")) {
        if (/\/deals\/\d+$/.test(url.pathname)) return ok({ id: 1, user_id: { id: 1000107 }, pipeline_id: 59, status: "open" });
        if (/\/deals\/\d+\/activities$/.test(url.pathname)) return ok(dealActs, { additional_data: { pagination: { more_items_in_collection: false } } });
        if (url.pathname.endsWith("/activities") && init?.method === "POST") { acts.push(JSON.parse(String(init.body))); return ok({ id: 9001 }); }
      }
      return previous(input as RequestInfo, init);
    });
    const ins = (deal: number, hoursAgo: number) => h.env.DB.prepare("INSERT INTO sdr_slot_offers (deal_id, pipeline_id, lead_tz, slots_json, link_sent, sent_at) VALUES (?, 59, ?, '[]', 0, ?)")
      .bind(deal, TZ, new Date(Date.now() - hoursAgo * 3600_000).toISOString()).run();
    await ins(1, 30); await ins(2, 5); await ins(3, 30);
    await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (3, 't', 'p', 'ET', 'EV', ?, ?)")
      .bind(new Date().toISOString(), new Date().toISOString()).run();
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  it("AB-U-020: only the >24h unbooked offer gets a call; booked and fresh ones don't", async () => {
    expect(await runCallRule(h.env)).toMatchObject({ created: 1 });
    expect(acts).toHaveLength(1);
    expect(acts[0].subject).toMatch(/^Call/);
    expect(await runCallRule(h.env)).toMatchObject({ created: 0 }); // idempotent
  });
});

describe("chooseWant (2026-10-16, 801713)", () => {
  // Fri Oct 16 2026 23:00 UTC; offered Mon Oct 19 3:00 PM and 4:00 PM ET.
  const NOW = new Date("2026-10-16T23:00:00Z");
  const OFFERED = ["2026-10-19T19:00:00Z", "2026-10-19T20:00:00Z"].map(Date.parse);
  it("AB-U-030: \"4 PM ET works for me\" picks the offered Monday 4 PM, not Saturday", () => {
    expect(chooseWant("4 PM ET works for me", NOW, OFFERED, TZ)).toBe(OFFERED[1]);
    expect(chooseWant("3pm works", NOW, OFFERED, TZ)).toBe(OFFERED[0]);
  });
  it("AB-U-031: a lead who names a different day keeps their own time", () => {
    expect(new Date(chooseWant("Can we do Wednesday at 4 PM ET instead?", NOW, OFFERED, TZ) ?? 0).toISOString()).toBe("2026-10-21T20:00:00.000Z");
  });
});

describe("matchOfferedSlot duplicates (2026-10-17, 801869)", () => {
  it("AB-U-040: duplicated offer slots don't make a day-only pick ambiguous", () => {
    const D = ["2026-10-19T21:00:00Z", "2026-10-20T16:00:00Z", "2026-10-19T21:00:00Z", "2026-10-20T16:00:00Z"].map(Date.parse);
    expect(matchOfferedSlot("Tuesday would be better", D, TZ)).toBe(D[1]);
  });
});

describe("EXPLICIT_DAY_RE typos", () => {
  it("AB-U-050: 'tommorow' pins a day like 'tomorrow'", async () => {
    const { EXPLICIT_DAY_RE } = await import("../autobook");
    expect(EXPLICIT_DAY_RE.test("Tommorow noon works")).toBe(true);
    expect(EXPLICIT_DAY_RE.test("tomorrow at 3")).toBe(true);
  });
});

describe("matchOfferedSlot: yes to a single offered time (2026-10-17, 801908)", () => {
  it("AB-U-060: \"Yes, it works for me\" picks the one slot; a no or two slots don't", () => {
    const ONE = [Date.parse("2026-10-21T15:00:00Z")];
    expect(matchOfferedSlot("Yes, it works for me", ONE, "Asia/Kolkata")).toBe(ONE[0]);
    expect(matchOfferedSlot("Sounds good, see you then", ONE, "Asia/Kolkata")).toBe(ONE[0]);
    expect(matchOfferedSlot("Sorry, that doesn't work for me", ONE, "Asia/Kolkata")).toBeNull();
    expect(matchOfferedSlot("Yes, works for me", [ONE[0], ONE[0] + 86400_000], "Asia/Kolkata")).toBeNull();
  });
});

describe("phoneFromText (2026-10-17, 801895)", () => {
  it("AB-U-070: picks a real number, skips dates and times", async () => {
    const { phoneFromText } = await import("../autobook");
    expect(phoneFromText("Tuesday 11am PT works. Amit, +1 (415) 555-0199")).toBe("+1 (415) 555-0199");
    expect(phoneFromText("Call me on 07585 808266 please")).toBe("07585 808266");
    expect(phoneFromText("See you 2026-10-20 at 11:00")).toBeNull();
    expect(phoneFromText("Sounds good, thanks")).toBeNull();
  });
});

describe("isPlainYes (2026-10-17, 801973)", () => {
  it("AB-U-061: short acceptances count; info requests and questions don't", async () => {
    const { isPlainYes } = await import("../autobook");
    expect(isPlainYes("Yes, it works for me")).toBe(true);
    expect(isPlainYes("That works, see you then.")).toBe(true);
    expect(isPlainYes("Ok, please send a video or PDF presentation and all information and costs. If interested we can set up a chat.")).toBe(false);
    expect(isPlainYes("Sure, but what does it cost?")).toBe(false);
  });
});

describe("ownWords (2026-10-17, 801973)", () => {
  it("AB-U-080: quoted history is cut, inline markers included", async () => {
    const { ownWords } = await import("../autobook");
    expect(ownWords("Please send info. Sent from my iPhone On Oct 17, 2026, at 10:00, Ann <a@x> wrote: Would Monday 4:00 PM ET work?")).toBe("Please send info.");
    expect(ownWords("Tuesday works\n\nOn Fri, Oct 16 Bob wrote:\n> Monday 4 PM ET or Tuesday 12 PM ET?")).toBe("Tuesday works");
    expect(ownWords("Yes please")).toBe("Yes please");
  });
});

describe("times written with a dot (2026-10-17, 801921)", () => {
  it("AB-U-090: \"7.00 pm is fine for me\" picks the offered 7 PM CEST slot", () => {
    const S2 = ["2026-10-20T16:00:00Z", "2026-10-20T17:00:00Z"].map(Date.parse);
    expect(matchOfferedSlot("7.00 pm is fine for me", S2, "Europe/Paris")).toBe(S2[1]);
  });
});

describe("matchOfferedSlot: deferrals and the word \"first\" (2026-10-18, Westi 802012)", () => {
  const slot = Date.parse("2026-10-20T16:00:00Z");
  const two = [slot, Date.parse("2026-10-21T16:00:00Z")];
  it("AB-U-090: \"no demo unless you first send a price\" is not a pick", async () => {
    const { matchOfferedSlot } = await import("../autobook");
    const t = "I don't think a demo would be useful unless you can first provide at least an indicative price range. If you can send that by email, I would be happy to take a look.";
    expect(matchOfferedSlot(t, [slot], "Europe/Brussels")).toBeNull();
    expect(matchOfferedSlot("Can you first tell me the cost?", two, "Europe/Brussels")).toBeNull();
  });
  it("AB-U-091: real ordinal picks still work", async () => {
    const { matchOfferedSlot } = await import("../autobook");
    expect(matchOfferedSlot("The first one works for me", two, "Europe/Brussels")).toBe(two[0]);
    expect(matchOfferedSlot("Second option please", two, "Europe/Brussels")).toBe(two[1]);
    expect(matchOfferedSlot("second", two, "Europe/Brussels")).toBe(two[1]);
    expect(matchOfferedSlot("Option 2", two, "Europe/Brussels")).toBe(two[1]);
  });
});

describe("ownWords: dash dividers (2026-10-19, Westi 802103)", () => {
  it("AB-U-100: text under a ------ divider is quoted history", async () => {
    const { ownWords } = await import("../autobook");
    expect(ownWords("How much does it cost?\n\n------\nWould Tuesday 12:00 PM ET work?")).toBe("How much does it cost?");
    expect(ownWords("Sure - Tuesday works")).toBe("Sure - Tuesday works");
  });
});

describe("decline + CJK quote (2026-10-20, 802168)", () => {
  it("AB-U-081: 'we don't need it' above a QQ-mail quote of our offer picks nothing", () => {
    const D = ["2026-10-21T23:00:00Z", "2026-10-22T22:00:00Z"].map(Date.parse);
    const msg = "Sorry, we don't need it.\n\n------------------ Original ------------------\n发件人: \"Sales01\"\nThu Oct 22 at 7:00 AM or Fri Oct 23 at 6:00 AM China time?";
    expect(ownWords(msg)).toBe("Sorry, we don't need it.");
    expect(matchOfferedSlot(msg, D, "Asia/Shanghai")).toBeNull();
    expect(matchOfferedSlot("Sorry, we don't need it. Thursday 7 AM", D, "Asia/Shanghai")).toBeNull();
  });
});

describe("decline never books (2026-10-20, 802168 real email)", () => {
  it("AB-U-082: Ellen's decline with a QQ quote and our zoned offer picks nothing", () => {
    const D = ["2026-10-21T23:00:00Z", "2026-10-22T22:00:00Z"].map(Date.parse);
    const msg = "Sorry, we don't need it. \n**********************************\nBest regards\nEllen Lu \nSales Manager \nMobilephone/ WhatsApp: +86-15999647219\nAdd: The 6th Floor, A1 Building, Shenzhen\n------------------------------------------------------------------\nFrom:Matthew Davis <matthew@heypelicaniq.example>\nSend Time:2026年10月20日(周二) 11:02\nThu Oct 22 at 7:00 AM China time or Fri Oct 23 at 6:00 AM China time?";
    expect(chooseWant(msg, new Date("2026-10-20T04:00:00Z"), D, "Asia/Shanghai")).toBeNull();
    expect(chooseWant("Sorry, we don't need it. Thu Oct 22 at 7:00 AM China time", new Date("2026-10-20T04:00:00Z"), D, "Asia/Shanghai")).toBeNull();
  });
});
