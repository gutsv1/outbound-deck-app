// SLA-U-009: noteTags() reply / inbound / cap rules AS THE
// REPLY SLA USES THEM. Spec 10.1, 17-B AC-B5, 16 (strictly-after rows),
// test-coverage-reply-sla.md EC-017.
//
// The Intent Audit area already freezes noteTags() case by case
// (INTENT-U-013, INTENT-U-016) and the rollup chain (ACN-U-008/009). This
// file asserts the SLA-VISIBLE outcome of the same rules from the other
// side: which note shapes the SLA page will count as a prospect inbound,
// which as Adam Stone's reply, which as the cap note, that the two first
// tags exclude each other on every shape (a reply is never an inbound and
// vice versa), and that first_inbound_at / first_reply_at / cap_at on
// sdr_ac_deal_rollup derive from exactly those tags through the real cron
// dispatch -- so a change to noteTags that silently shifts p50 fails here.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteTags, type NoteTags } from "../intent";
import { LIVE_CURSOR, utcDay } from "../acnotes";
import { AUDIT_CRON, SDR_OWNER_ID } from "../types";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { envelope, notesCalls, paging, rawNote, stubPipedrive } from "./helpers/acstub";

const tags = (inbound: 0 | 1, reply: 0 | 1, cap: 0 | 1): NoteTags => ({ inbound, reply, cap });

/** The bot's initial inbound note as Pipedrive stores it: banner first, the
 *  labelled lines, then the prospect's mail INCLUDING its quoted thread. */
const INITIAL =
  "<b>📩 Initial inbound reply from Instantly campaign</b><br><br>" +
  "<b>From:</b> prospect@example.com<br><b>Subject:</b> Re: quick chat<br>" +
  "<b>Campaign:</b> Westpeak Wordpress - New Leads<br><b>Received:</b> 2026-10-05 09:00:00<br><br>" +
  "<b>Reply body:</b> Tell me more.<br><br>" +
  "On Fri, Oct 2, 2026 at 8:21 AM Adam Stone &lt;adam@example.com&gt; wrote:<br>" +
  "&gt; <b>From:</b> adam@example.com<br>&gt; <b>To:</b> prospect@example.com<br>&gt; Reply sent, Handled, Scenario A, Instantly send ID: 0000";

describe("SLA-U-009 pure: which note shapes the SLA counts", () => {
  it("a prospect inbound is the banner AT THE TITLE: leading emoji, whitespace or a run prefix are tolerated, a banner further in is not", () => {
    // The real shape: every reply marker sits inside the quoted thread
    // (EC-017) and none of them makes the inbound its own reply.
    expect(noteTags(INITIAL)).toEqual(tags(1, 0, 0));
    // Banner forms spec 10.1 names, at the start.
    expect(noteTags("Initial inbound reply from Instantly campaign")).toEqual(tags(1, 0, 0));
    expect(noteTags("<p>\n  </p>🔔 Prospect reply detected in Instantly")).toEqual(tags(1, 0, 0));
    expect(noteTags("✉️&nbsp;New reply from prospect (2026-10-05)")).toEqual(tags(1, 0, 0));
    expect(noteTags("Prospect's new reply received 09:00Z")).toEqual(tags(1, 0, 0));
    expect(noteTags("Prospect replied with a phone number")).toEqual(tags(1, 0, 0));
    expect(noteTags("INITIAL INBOUND REPLY FROM INSTANTLY CAMPAIGN")).toEqual(tags(1, 0, 0));
    // Run / phase prefixes: one, two and three tokens before " - ".
    expect(noteTags("R24 - Inbound reply from prospect")).toEqual(tags(1, 0, 0));
    expect(noteTags("<b>R24 RP1 - Prospect reply detected</b>")).toEqual(tags(1, 0, 0));
    expect(noteTags("R24 RP1 FU2 - New prospect reply")).toEqual(tags(1, 0, 0));
    // The same banners NOT at the title are the AI's own notes about the
    // prospect: replies when a marker is present, nothing otherwise.
    expect(noteTags("<b>⏳ Scenario E</b> cool-off: the prospect's Initial inbound reply from Instantly campaign came Sep 15.")).toEqual(tags(0, 1, 0));
    expect(noteTags("Note: Prospect reply detected on Sep 1 was handled by Ken.")).toEqual(tags(0, 1, 0));
    expect(noteTags("Thread review. Inbound reply from the prospect still pending a decision.")).toEqual(tags(0, 0, 0));
    expect(noteTags("Replying to prospect: Reply sent via Instantly")).toEqual(tags(0, 1, 0));
    // Title-only means the 300-character head: a banner after that is never an inbound.
    expect(noteTags(`${"x".repeat(320)} Initial inbound reply from Instantly campaign`)).toEqual(tags(0, 0, 0));
  });

  it("an Adam Stone reply is a non-inbound note carrying a reply marker; a marker-less AC note is not a reply", () => {
    expect(noteTags("<b>✉️ Our reply sent via Instantly API (Follow up #2)</b>")).toEqual(tags(0, 1, 0));
    expect(noteTags("Reply sent.")).toEqual(tags(0, 1, 0));
    expect(noteTags("handled: call booked for Monday")).toEqual(tags(0, 1, 0));
    expect(noteTags("<b>Instantly send ID:</b> 01a0b231-c612")).toEqual(tags(0, 1, 0));
    expect(noteTags("Applied Scenario C (objection: price).")).toEqual(tags(0, 1, 0));
    // The quoted thread the AI's reply notes carry: From ... To within 200 characters.
    expect(noteTags("<b>From:</b> adam@example.com<br><b>To:</b> prospect@example.com<br>Follow up #1 sent")).toEqual(tags(0, 1, 0));
    expect(noteTags(`From: adam@example.com ${"-".repeat(180)} To: prospect@example.com`)).toEqual(tags(0, 1, 0));
    expect(noteTags(`From: adam@example.com ${"-".repeat(210)} To: prospect@example.com`)).toEqual(tags(0, 0, 0));
    expect(noteTags("From: adam@example.com only")).toEqual(tags(0, 0, 0));
    // AC notes with no marker: the SLA does not count them as an answer.
    expect(noteTags("Deal marked Lost (No Show) via v1 PUT.")).toEqual(tags(0, 0, 0));
    expect(noteTags("Call booked for Monday.")).toEqual(tags(0, 0, 0));
    expect(noteTags("GATE EVAL (2026-10-05): close gate due today, no reply since Aug 4.")).toEqual(tags(0, 0, 0));
  });

  it("the cap note is cap-final / GATE-HOLD / zero-send anywhere, an independent flag that stacks on a reply or an inbound", () => {
    expect(noteTags("<b>[r322-B2 P1] FU#5 cap-final sent</b>")).toEqual(tags(0, 0, 1));
    expect(noteTags("CAP-FINAL reached; thread parked")).toEqual(tags(0, 0, 1));
    expect(noteTags("Manager GATE-HOLD applied")).toEqual(tags(0, 0, 1));
    expect(noteTags("gate hold stands")).toEqual(tags(0, 0, 1));
    expect(noteTags("Lane fog unresolved -&gt; zero-send")).toEqual(tags(0, 0, 1));
    expect(noteTags("Zero-Send window extended")).toEqual(tags(0, 0, 1));
    // Independence: a cap note that is also the AI's reply counts as both ...
    expect(noteTags("<b>FU#5 cap-final sent — census-verified</b><br><b>Instantly send ID:</b> 01a0")).toEqual(tags(0, 1, 1));
    expect(noteTags("Reply sent (final). Thread now GATE-HOLD.")).toEqual(tags(0, 1, 1));
    // ... and a prospect inbound that mentions the cap is still an inbound, never a reply.
    expect(noteTags("📩 Prospect reply detected after FU#5 cap-final — Reply sent earlier, Scenario E")).toEqual(tags(1, 0, 1));
    // EC-018's shape: the cap line first, the prospect mentioned after. A cap, nothing else.
    expect(noteTags("FU#5 cap-final sent 2026-10-05 UTC. Thread: B. (ASA Rotu Ubum). Prospect replied Sep 20, no action.")).toEqual(tags(0, 0, 1));
  });

  it("a reply is never an inbound and an inbound is never a reply: every marker inside an inbound is ignored", () => {
    const loaded =
      "📩 Initial inbound reply from Instantly campaign<br>Reply sent. Handled. Scenario B. Instantly send ID: x<br>" +
      "From: a@example.com To: b@example.com";
    expect(noteTags(loaded)).toEqual(tags(1, 0, 0));
    expect(noteTags("R23 RP5 - Prospect reply detected (SDR cycle R23)<br>Our reply sent + Handled")).toEqual(tags(1, 0, 0));
    // The mirror: the same markers with the banner moved off the title.
    expect(noteTags("Reply sent. Handled. Initial inbound reply from Instantly campaign was on Sep 15.")).toEqual(tags(0, 1, 0));
    // Across every note shape above and in the real fixture, both can never be 1.
    const fixture: { user_id: number; content: string }[] = JSON.parse(
      readFileSync(new URL("./fixtures/ac-notes.json", import.meta.url), "utf8"),
    );
    expect(fixture).toHaveLength(71);
    const counts = { inbound: 0, reply: 0, cap: 0, neither: 0 };
    for (const n of fixture) {
      expect(n.user_id).toBe(SDR_OWNER_ID);
      const t = noteTags(n.content);
      expect(t.inbound + t.reply).toBeLessThanOrEqual(1);
      counts.inbound += t.inbound;
      counts.reply += t.reply;
      counts.cap += t.cap;
      if (t.inbound === 0 && t.reply === 0) counts.neither += 1;
    }
    // The fixture exercises every tag and the "AC note that is no reply" case.
    expect(counts.inbound).toBeGreaterThan(0);
    expect(counts.reply).toBeGreaterThan(0);
    expect(counts.cap).toBeGreaterThan(0);
    expect(counts.neither).toBeGreaterThan(0);
  });

  it("edge bodies: empty, HTML-only, quoted-only, and a banner inside a quote tag nothing or only what the title says", () => {
    expect(noteTags("")).toEqual(tags(0, 0, 0));
    expect(noteTags("<div></div>")).toEqual(tags(0, 0, 0));
    expect(noteTags("<p>&nbsp;</p><br><style>p{}</style>")).toEqual(tags(0, 0, 0));
    expect(noteTags("   \n\t ")).toEqual(tags(0, 0, 0));
    // A quoted thread alone: no banner at the title, no reply marker.
    expect(noteTags("&gt; On Fri, Oct 2, 2026 at 8:21 AM Adam wrote:<br>&gt; Thanks for reaching out<br>&gt; Adam")).toEqual(tags(0, 0, 0));
    // The AI's reply quoting the prospect's banner: the quoted banner does
    // not make it an inbound; the quoted From/To makes it a reply.
    expect(noteTags(
      "Reply sent via Instantly API<br><br>&gt; 📩 Initial inbound reply from Instantly campaign<br>" +
      "&gt; From: prospect@example.com<br>&gt; To: adam@example.com",
    )).toEqual(tags(0, 1, 0));
    expect(noteTags("<blockquote>Initial inbound reply from Instantly campaign</blockquote>")).toEqual(tags(1, 0, 0));
  });

  // OBSERVATION OBS-1: spec 9.1 / 10.1 tolerate "leading
  // emoji" before the banner; INBOUND_RE tolerates ANY run of non-word,
  // non-space characters, so a quote mark counts like an emoji and a
  // quoted-only note whose first line is the quoted banner is tagged as a
  // prospect inbound (it opens first_inbound_at on the rollup). No bot note
  // in the 71-note fixture starts that way. Fixed in fix round 4 (F31): '>'
  // is excluded from the leading tolerance, so this is a plain pass now.
  it("F31 / OBS-1: a banner quoted at the very title (leading '>') is not a prospect inbound", () => {
    expect(noteTags("&gt; Initial inbound reply from Instantly campaign<br>&gt; From: p@example.com")).toEqual(tags(0, 0, 0));
  });
});

describe("SLA-U-009 rollup: first_inbound_at / first_reply_at / cap_at derive from exactly those tags (real cron dispatch)", () => {
  let h: AuthHarness;
  let printed: string[];
  const FAKE_TOKEN = "qa-005-131-fake-pipedrive-token";
  const TODAY = utcDay(new Date());
  const at = (hhmmss: string) => `${TODAY} ${hhmmss}`;
  const iso = (hhmmss: string) => `${TODAY}T${hhmmss}Z`;
  const rollup = (dealId: number) =>
    h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
  const noteTagRows = async (dealId: number) =>
    (await h.env.DB.prepare("SELECT note_id, inbound, reply, cap FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time, note_id")
      .bind(dealId).all<{ note_id: number; inbound: number; reply: number; cap: number }>()).results;

  beforeEach(async () => {
    // CR-9: the notes are stamped TODAY 08:00-10:00 and /api/sla only counts
    // inbounds at or before now, so the clock is pinned past them (only Date
    // is faked; Miniflare's timers stay real) -- green at any UTC hour.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    h = await createAuthHarness();
    // The index needs a Pipedrive token (fail-closed gate) and an `ok` quota
    // reading; the token is fake and never leaves the stub.
    h.env.PIPEDRIVE_API_TOKEN = FAKE_TOKEN;
    await h.seedQuota(3_000_000, 4_130_000);
    printed = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(" ")); });
    }
  });

  afterEach(async () => {
    for (const line of printed) expect(line).not.toContain(FAKE_TOKEN);
    vi.unstubAllGlobals();
    await h.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const A = 931001;
  const B = 931002;
  const C = 931003;

  /** Deal A: the inbound sits in the middle of AC notes that look like
   *  replies and inbounds but are not, at the title. */
  const pageA = () => [
    // Before any inbound: AC's own thread note (reply tag) -- not a reply TO anything yet.
    rawNote(101, { deal_id: A, add_time: at("08:00:00"), content: "<b>From:</b> adam@example.com<br><b>To:</b> prospect@example.com<br>Follow up #1 sent" }),
    // A mid-body banner: reply, not inbound; must not open first_inbound_at.
    rawNote(102, { deal_id: A, add_time: at("08:30:00"), content: "<b>⏳ Scenario E</b> cool-off. Prospect's Initial inbound reply from Instantly campaign came Sep 15." }),
    // THE inbound, carrying every reply marker inside its quoted thread (EC-017).
    rawNote(103, { deal_id: A, add_time: at("09:00:00"), content: INITIAL }),
    // A reply at the SAME second as the inbound: not strictly after.
    rawNote(104, { deal_id: A, add_time: at("09:00:00"), content: "Reply sent via Instantly (same second)" }),
    // A follow-on inbound that also says "reply sent": inbound, never a reply.
    rawNote(105, { deal_id: A, add_time: at("09:10:00"), content: "<b>🔔 Prospect reply detected in Instantly</b> + AI reply sent, Instantly send ID: 77" }),
    // The first real AC reply after the inbound.
    rawNote(106, { deal_id: A, add_time: at("09:15:00"), content: "<p>Reply sent via Instantly (Follow up #1)</p>" }),
    // Later replies never move it.
    rawNote(107, { deal_id: A, add_time: at("09:20:00"), content: "Handled by Ken: call booked." }),
    // The cap note, which is also a reply marker note: cap_at from the cap tag, first_reply_at untouched.
    rawNote(108, { deal_id: A, add_time: at("10:00:00"), content: "<b>[r322-B2 P1] FU#5 cap-final sent — census-verified</b><br><b>Instantly send ID:</b> 01a0" }),
  ];

  /** Deal B: cap and reply in ONE note, then only edge bodies. */
  const pageB = () => [
    rawNote(201, { deal_id: B, add_time: at("08:00:00"), content: INITIAL }),
    rawNote(202, { deal_id: B, add_time: at("08:30:00"), content: "FU#5 cap-final sent<br><b>Instantly send ID:</b> abc" }),
    rawNote(203, { deal_id: B, add_time: at("09:00:00"), content: "" }),
    rawNote(204, { deal_id: B, add_time: at("09:30:00"), content: "<div></div>" }),
    rawNote(205, { deal_id: B, add_time: at("10:00:00"), content: "&gt; On Fri, Oct 2, 2026 at 8:21 AM Adam wrote:<br>&gt; Thanks for reaching out" }),
    // The AI's reply quoting the banner: a reply after the cap, but with no
    // inbound after the cap it is not a "reply after cap" either.
    rawNote(206, { deal_id: B, add_time: at("10:30:00"), content: "Reply sent<br>&gt; 📩 Initial inbound reply from Instantly campaign<br>&gt; From: p@example.com To: adam@example.com" }),
  ];

  /** Deal C: edge bodies only -- a rollup row the SLA can never count. */
  const pageC = () => [
    rawNote(301, { deal_id: C, add_time: at("08:00:00"), content: "" }),
    rawNote(302, { deal_id: C, add_time: at("08:05:00"), content: "<p>&nbsp;</p>" }),
    rawNote(303, { deal_id: C, add_time: at("08:10:00"), content: "&gt; On Fri, Oct 2, 2026 at 8:21 AM Adam wrote:<br>&gt; quoted thread only" }),
  ];

  it("the three rollup timestamps follow the tags note by note; a reply at the inbound's second or before it never counts; the first reply never moves", async () => {
    const calls = stubPipedrive({ notes: () => envelope([...pageA(), ...pageB(), ...pageC()], paging(false)) });
    await h.tick(AUDIT_CRON);

    // The author rule is enforced upstream of noteTags: the index only ever
    // asks Pipedrive for Adam Stone's (1000107) notes.
    const asked = notesCalls(calls);
    expect(asked.length).toBeGreaterThan(0);
    for (const c of asked) expect(c.query.user_id).toBe(String(SDR_OWNER_ID));
    expect((await h.env.DB.prepare("SELECT status FROM sdr_ac_note_cursor WHERE name = ?").bind(LIVE_CURSOR).first<{ status: string }>())?.status).toBe("caught_up");

    // Deal A: what each note was tagged ...
    expect(await noteTagRows(A)).toEqual([
      { note_id: 101, inbound: 0, reply: 1, cap: 0 },
      { note_id: 102, inbound: 0, reply: 1, cap: 0 },
      { note_id: 103, inbound: 1, reply: 0, cap: 0 },
      { note_id: 104, inbound: 0, reply: 1, cap: 0 },
      { note_id: 105, inbound: 1, reply: 0, cap: 0 },
      { note_id: 106, inbound: 0, reply: 1, cap: 0 },
      { note_id: 107, inbound: 0, reply: 1, cap: 0 },
      { note_id: 108, inbound: 0, reply: 1, cap: 1 },
    ]);
    // ... and what the rollup made of it.
    const a = await rollup(A);
    expect(a).toMatchObject({
      first_inbound_at: iso("09:00:00"),
      first_reply_at: iso("09:15:00"),
      first_reply_head: "Reply sent via Instantly (Follow up #1)",
      cap_at: iso("10:00:00"),
      inbound_after_cap_at: null,
      reply_after_cap_at: null,
      reply_after_cap_head: null,
    });
    expect(String(a!.first_inbound_head)).toMatch(/^📩 Initial inbound reply from Instantly campaign From: prospect@example.com/);
    expect(String(a!.cap_head)).toMatch(/^\[r322-B2 P1\] FU#5 cap-final sent/);

    // Deal B: the cap note that is also a reply is BOTH the first reply and the cap.
    expect(await noteTagRows(B)).toEqual([
      { note_id: 201, inbound: 1, reply: 0, cap: 0 },
      { note_id: 202, inbound: 0, reply: 1, cap: 1 },
      { note_id: 203, inbound: 0, reply: 0, cap: 0 },
      { note_id: 204, inbound: 0, reply: 0, cap: 0 },
      { note_id: 205, inbound: 0, reply: 0, cap: 0 },
      { note_id: 206, inbound: 0, reply: 1, cap: 0 },
    ]);
    expect(await rollup(B)).toMatchObject({
      first_inbound_at: iso("08:00:00"),
      first_reply_at: iso("08:30:00"),
      first_reply_head: "FU#5 cap-final sent Instantly send ID: abc",
      cap_at: iso("08:30:00"),
      cap_head: "FU#5 cap-final sent Instantly send ID: abc",
      inbound_after_cap_at: null,
      reply_after_cap_at: null,
    });

    // Deal C: edge bodies index as notes with no tags and leave a rollup
    // row with no timestamps -- invisible to the SLA window.
    expect(await noteTagRows(C)).toEqual([
      { note_id: 301, inbound: 0, reply: 0, cap: 0 },
      { note_id: 302, inbound: 0, reply: 0, cap: 0 },
      { note_id: 303, inbound: 0, reply: 0, cap: 0 },
    ]);
    expect(await rollup(C)).toMatchObject({
      first_inbound_at: null, first_inbound_head: null, first_reply_at: null, first_reply_head: null,
      cap_at: null, cap_head: null, inbound_after_cap_at: null, reply_after_cap_at: null,
    });
    const heads = (await h.env.DB.prepare("SELECT head FROM sdr_ac_notes WHERE deal_id = ? ORDER BY note_id").bind(C).all<{ head: string }>()).results;
    expect(heads.map((r) => r.head)).toEqual(["", "", "> On Fri, Oct 2, 2026 at 8:21 AM Adam wrote: > quoted thread only"]);

    // The SLA page, D1 only, sees exactly deals A and B answered at 0.3h /
    // 0.5h and nothing from C.
    const admin = await h.seedUser({ email: "qa-admin@example.com", role: "admin", client_id: null });
    const cookie = await h.sessionFor(admin);
    const res = await h.api("GET", "/api/sla?days=7", { cookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { overall: Record<string, unknown>; breaches: { deal_id: number }[]; cap_locked: { deal_id: number }[] };
    expect(body.overall).toMatchObject({ inbound: 2, answered: 2, unanswered: 0, breaching: 0, p50_hours: 0.3, p90_hours: 0.5 });
    expect(body.breaches).toEqual([]);
    expect(body.cap_locked).toEqual([]);

    // A second tick re-reads the page (overlap) and adds a later reply and a
    // later cap note on A: nothing earliest moves.
    vi.unstubAllGlobals();
    stubPipedrive({
      notes: () => envelope([
        ...pageA(),
        rawNote(109, { deal_id: A, add_time: at("11:00:00"), content: "Reply sent (Follow up #2)" }),
        rawNote(110, { deal_id: A, add_time: at("11:30:00"), content: "GATE-HOLD applied" }),
      ], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    expect(await rollup(A)).toMatchObject({
      first_inbound_at: iso("09:00:00"), first_reply_at: iso("09:15:00"),
      first_reply_head: "Reply sent via Instantly (Follow up #1)", cap_at: iso("10:00:00"),
      inbound_after_cap_at: null, reply_after_cap_at: null,
    });
    expect((await noteTagRows(A)).map((r) => r.note_id)).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110]);
  }, 30_000);

  it("a deal whose only inbound-looking notes are mid-body banners or quoted banners stays unanswered-less: no first_inbound_at, so no SLA row", async () => {
    const D = 931004;
    stubPipedrive({
      notes: () => envelope([
        rawNote(401, { deal_id: D, add_time: at("08:00:00"), content: "Scenario E: the Initial inbound reply from Instantly campaign of Sep 15 was answered." }),
        rawNote(402, { deal_id: D, add_time: at("08:30:00"), content: "Reply sent<br>&gt; Prospect reply detected (quoted)" }),
        rawNote(403, { deal_id: D, add_time: at("09:00:00"), content: "cap-final sent" }),
      ], paging(false)),
    });
    await h.tick(AUDIT_CRON);
    expect(await noteTagRows(D)).toEqual([
      { note_id: 401, inbound: 0, reply: 1, cap: 0 },
      { note_id: 402, inbound: 0, reply: 1, cap: 0 },
      { note_id: 403, inbound: 0, reply: 0, cap: 1 },
    ]);
    // Replies with no inbound to answer, a cap with no inbound after it.
    expect(await rollup(D)).toMatchObject({
      first_inbound_at: null, first_reply_at: null, cap_at: iso("09:00:00"), inbound_after_cap_at: null, reply_after_cap_at: null,
    });
    const admin = await h.seedUser({ email: "qa-admin2@example.com", role: "admin", client_id: null });
    const res = await h.api("GET", "/api/sla?days=14", { cookie: await h.sessionFor(admin) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { overall: { inbound: number } }).overall.inbound).toBe(0);
  }, 30_000);
});
