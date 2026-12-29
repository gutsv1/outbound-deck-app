// SLA-U-012: cap-locked LOWER-BOUND semantics on the rollup
// row, driven end to end -- fake Pipedrive notes -> the real AUDIT_CRON
// dispatch (h.tick) -> sdr_ac_deal_rollup -> GET /api/sla as an admin.
//
// What "lower bound" means, read off ROLLUP_SQL / stampsCte in src/acnotes.ts and the
// cap_locked filter in src/sla.ts, and pinned here:
//   1. cap_at is the EARLIEST cap note (a later cap never moves it);
//   2. inbound_after_cap_at is the FIRST inbound strictly after cap_at and
//      never moves -- later inbounds do not update it;
//   3. an inbound BEFORE the cap never sets it -- "before" as the notes
//      read, not as they were indexed: since CR-5 the chain is re-derived
//      from sdr_ac_notes, so a cap indexed late re-dates it (deal B);
//   4. an AC reply after the cap is not an inbound and never sets it;
//   5. a note that is both cap and inbound sets cap_at only (EC-018);
//   6. so /api/sla shows ONE row per deal, gap from the FIRST post-cap inbound,
//      however many post-cap inbounds the index saw (under-count, never over);
//   7. the 45-day note prune (and the re-read that follows it, which passes
//      the NOT EXISTS gate again) cannot create or move a cap-locked row.
// Coverage rows: EC-018, EC-019, EC-020 (reply_after_cap_at null -> row
// present, placeholder is the UI's job).
//
// Pipedrive is never reached: helpers/acstub.ts answers by origin; the token
// is the harness's fake and must never be printed.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { utcDay } from "../acnotes";
import { AUDIT_CRON } from "../types";
import { PIPEDRIVE_TOKEN } from "./helpers/harness";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { dealsCalls, envelope, paging, rawNote, stubPipedrive } from "./helpers/acstub";

let h: AuthHarness;
let admin: string;
let printed: string[];

/** Evidence dumps (API bodies, rollup rows) when the runner names a folder. */
const EVIDENCE = process.env.SLA_U_012_EVIDENCE ?? null;
function evidence(name: string, data: unknown): void {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), JSON.stringify(data, null, 2));
}

const dayAgo = (n: number) => utcDay(new Date(Date.now() - n * 86_400_000));
/** Yesterday: strictly in the past at any time of day, inside both windows. */
const D1 = dayAgo(1);
/** Three days ago: inside the 45-day note retention. */
const D3 = dayAgo(3);
/** 46 days ago: outside the 45-day note retention, inside the 90-day rollup one. */
const OLD = dayAgo(46);
const at = (day: string, hhmm: string) => `${day} ${hhmm}:00`;
const iso = (day: string, hhmm: string) => `${day}T${hhmm}:00Z`;

const inbound = (body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: Westpeak Wordpress</p><p>Reply body: ${body}</p>`;
const REPLY = "<p>Reply sent to prospect</p>";
const CAP = "<p>cap-final: thread locked</p>";
const CAP2 = "<p>GATE-HOLD: second cap on the same thread</p>";
/** EC-018: tagged inbound AND cap in one note. */
const BOTH = "<p>Prospect reply detected</p><p>cap-final: thread locked</p><p>Campaign: Westpeak Wordpress</p><p>Reply body: ok</p>";

// Deals under test.
const A = 910001; // three post-cap inbounds, two caps
const B = 910002; // inbound before the cap only; later an AC reply after it
const C = 910003; // one note that is both cap and inbound
const P = 910004; // cap-locked 46 days ago: notes pruned, rollup kept, out of window
const Q = 910005; // inbound 46 days ago (pruned), cap 3 days ago (kept)

const note = (id: number, deal: number, stamp: string, content: string) => rawNote(id, { deal_id: deal, add_time: stamp, content });

const TICK1 = [
  note(101, A, at(D1, "08:00"), inbound("Tell me more")),
  note(102, A, at(D1, "08:30"), REPLY),
  note(103, A, at(D1, "09:00"), CAP),
  note(104, A, at(D1, "10:00"), inbound("Still interested")),
  note(105, A, at(D1, "11:00"), inbound("Following up again")),
  note(106, A, at(D1, "11:30"), CAP2),
  note(107, A, at(D1, "12:00"), inbound("Third time writing")),

  note(201, B, at(D1, "08:00"), inbound("Tell me more")),
  note(202, B, at(D1, "08:30"), REPLY),
  note(203, B, at(D1, "09:00"), CAP),

  note(301, C, at(D1, "09:00"), BOTH),

  note(401, P, at(OLD, "08:00"), inbound("Tell me more")),
  note(402, P, at(OLD, "09:00"), CAP),
  note(403, P, at(OLD, "10:00"), inbound("Still interested")),

  note(501, Q, at(OLD, "08:00"), inbound("Tell me more")),
  note(502, Q, at(D3, "09:00"), CAP),
];

const TICK2 = [
  ...TICK1,
  note(108, A, at(D1, "13:00"), inbound("Fourth time writing")),
  note(109, A, at(D1, "13:30"), REPLY),
  note(204, B, at(D1, "10:00"), REPLY), // an AC reply AFTER the cap: not an inbound
  note(205, B, at(D1, "07:00"), CAP),   // an EARLIER cap arriving late: cap_at moves, nothing else
  note(302, C, at(D1, "09:45"), inbound("Second thoughts")),
];

const rollup = async (dealId: number) => {
  const row = await h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(dealId).first<Record<string, unknown>>();
  if (row === null) return null;
  // updated_at moves on every upsert that passes the gate; it is not a claim.
  const { updated_at: _u, ...rest } = row;
  return rest;
};
const noteRows = async (dealId: number) =>
  (await h.env.DB.prepare("SELECT note_id, add_time, inbound, reply, cap FROM sdr_ac_notes WHERE deal_id = ? ORDER BY add_time, note_id").bind(dealId).all<Record<string, unknown>>()).results;
const audits = async () =>
  (await h.env.DB.prepare("SELECT deal_id, intent FROM sdr_intent_audit WHERE deal_id IN (?, ?, ?, ?, ?)").bind(A, B, C, P, Q).all<Record<string, unknown>>()).results;
const lastLog = (tag: string) => JSON.parse(printed.filter((l) => l.startsWith(`${tag} {`)).at(-1)!.slice(tag.length + 1));
const sla = async (days: 7 | 14) => {
  const res = await h.api("GET", `/api/sla?days=${days}`, { cookie: admin });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown> & { cap_locked: Record<string, unknown>[]; overall: Record<string, unknown> };
};

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  // The fake token: gets the cron past its fail-closed gate; the stub below
  // answers every pipedrive.com call, so nothing can reach the live CRM.
  h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
  // 72 %: `ok`, five pages allowed; no quota probe needed.
  await h.seedQuota(3_000_000, 4_130_000);
  printed = [];
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  for (const line of printed) {
    expect(line).not.toContain("api_token");
    expect(line).not.toContain(PIPEDRIVE_TOKEN);
  }
  vi.unstubAllGlobals();
  await h.dispose();
  vi.restoreAllMocks();
});

describe("cap-locked lower bound (SLA-U-012)", () => {
  it("SLA-U-012: inbound_after_cap_at is the FIRST inbound strictly after the FIRST cap and never moves; the SLA view under-counts and never over-counts; the prune cannot create a row", async () => {
    let page = TICK1;
    const calls = stubPipedrive({ notes: () => envelope(page, paging(false)) });

    // ── Tick 1: the real cron dispatch indexes the page and prunes ──────────
    await h.tick(AUDIT_CRON);
    expect(lastLog("sdr_ac_notes")).toMatchObject({ notes: TICK1.length, inbound: 9, flagged: 0, pruned: 4, last_error: null });
    // One lookup per inbound deal, the stub's default "deal missing" answer.
    expect([...dealsCalls(calls)].sort()).toEqual([A, B, C, P, Q]);
    // None of the inbound bodies carries an intent: no audit rows, no verifier noise.
    expect(await audits()).toEqual([]);

    const a1 = await rollup(A);
    expect(a1).toMatchObject({
      lane: "westi", lane_source: "campaign",
      first_inbound_at: iso(D1, "08:00"), first_reply_at: iso(D1, "08:30"),
      // (1) the FIRST cap, not the 11:30 GATE-HOLD
      cap_at: iso(D1, "09:00"), cap_head: "cap-final: thread locked",
      // (2) the FIRST inbound after it, not 11:00 or 12:00
      inbound_after_cap_at: iso(D1, "10:00"),
      // EC-020: no AI reply since
      reply_after_cap_at: null, reply_after_cap_head: null,
    });
    // The index DID see three post-cap inbounds; the rollup keeps one stamp.
    const aNotes1 = await noteRows(A);
    expect(aNotes1.filter((n) => n.inbound === 1 && String(n.add_time) > iso(D1, "09:00"))).toHaveLength(3);
    expect(aNotes1.filter((n) => n.cap === 1)).toHaveLength(2);

    // (3) EC-019: inbound before the cap only -> not cap-locked.
    const b1 = await rollup(B);
    expect(b1).toMatchObject({
      first_inbound_at: iso(D1, "08:00"), first_reply_at: iso(D1, "08:30"),
      cap_at: iso(D1, "09:00"), inbound_after_cap_at: null, reply_after_cap_at: null,
    });

    // (5) EC-018: cap and inbound in one note -> cap_at only.
    const c1 = await rollup(C);
    expect(c1).toMatchObject({
      first_inbound_at: iso(D1, "09:00"), cap_at: iso(D1, "09:00"),
      inbound_after_cap_at: null, reply_after_cap_at: null, first_reply_at: null,
    });

    // (7) The old deals: rollups hold the chain, their notes are gone.
    const p1 = await rollup(P);
    expect(p1).toMatchObject({ first_inbound_at: iso(OLD, "08:00"), cap_at: iso(OLD, "09:00"), inbound_after_cap_at: iso(OLD, "10:00") });
    const q1 = await rollup(Q);
    expect(q1).toMatchObject({ first_inbound_at: iso(OLD, "08:00"), cap_at: iso(D3, "09:00"), inbound_after_cap_at: null });
    expect(await noteRows(P)).toEqual([]);
    expect((await noteRows(Q)).map((n) => n.note_id)).toEqual([502]);

    // ── GET /api/sla after tick 1 ───────────────────────────────────────────
    const s14a = await sla(14);
    evidence("api-sla-14d-after-tick1.json", s14a);
    // (6) ONE row, for A only, gap from the FIRST post-cap inbound: 1.0 h.
    expect(s14a.cap_locked).toEqual([{
      deal_id: A, lane: "westi",
      cap_at: iso(D1, "09:00"), cap_head: "cap-final: thread locked",
      inbound_after_cap_at: iso(D1, "10:00"), gap_hours: 1,
      reply_after_cap_at: null, reply_after_cap_head: null,
      pipedrive_url: `https://example-co.pipedrive.com/deal/${A}`,
    }]);
    // A, B, C are in the window; P and Q (first inbound 46 d ago) are not.
    expect(s14a.overall).toMatchObject({ inbound: 3 });
    expect(JSON.stringify(s14a)).not.toContain("api_token");
    const s7a = await sla(7);
    evidence("api-sla-7d-after-tick1.json", s7a);
    expect(s7a.cap_locked.map((r) => r.deal_id)).toEqual([A]);

    // ── Tick 2: later inbounds, a reply after the cap, an earlier cap, a re-read ──
    page = TICK2;
    await h.tick(AUDIT_CRON);
    // Re-read of tick-1 notes applies nothing twice, except the 4 pruned old
    // ones, which pass the NOT EXISTS gate again and are pruned again.
    expect(lastLog("sdr_ac_notes")).toMatchObject({ notes: 5 + 4, pruned: 4, last_error: null });
    expect(dealsCalls(calls)).toHaveLength(5); // no new lookups: attempts are burnt

    const a2 = await rollup(A);
    expect(a2).toMatchObject({
      first_inbound_at: iso(D1, "08:00"), first_reply_at: iso(D1, "08:30"), cap_at: iso(D1, "09:00"),
      // (2) a FOURTH post-cap inbound at 13:00 moves nothing
      inbound_after_cap_at: iso(D1, "10:00"),
      // the first AC reply after that inbound is now known
      reply_after_cap_at: iso(D1, "13:30"), reply_after_cap_head: "Reply sent to prospect",
    });
    expect((await noteRows(A)).filter((n) => n.inbound === 1 && String(n.add_time) > iso(D1, "09:00"))).toHaveLength(4);

    const b2 = await rollup(B);
    expect(b2).toMatchObject({
      // (1) the earlier cap wins cap_at ...
      cap_at: iso(D1, "07:00"),
      // ... and since CR-5 the chain is re-derived from the notes, so the
      // 08:00 inbound indexed BEFORE that cap is now after it, with its 08:30
      // reply -- the answer an in-order index gives. (4) the 10:00 AC reply
      // is still not an inbound.
      inbound_after_cap_at: iso(D1, "08:00"), reply_after_cap_at: iso(D1, "08:30"),
      first_inbound_at: iso(D1, "08:00"), first_reply_at: iso(D1, "08:30"),
    });
    expect((await noteRows(B)).filter((n) => n.reply === 1 && String(n.add_time) > iso(D1, "09:00"))).toHaveLength(1);

    // (5) a genuine inbound after the combined note makes the row, gap 0.75 -> 0.8 h.
    expect(await rollup(C)).toMatchObject({ cap_at: iso(D1, "09:00"), inbound_after_cap_at: iso(D1, "09:45"), reply_after_cap_at: null });

    // (7) prune + re-read: the old rollups are unchanged column for column.
    expect(await rollup(P)).toEqual(p1);
    expect(await rollup(Q)).toEqual(q1);
    expect(await noteRows(P)).toEqual([]);
    expect((await noteRows(Q)).map((n) => n.note_id)).toEqual([502]);

    const s14b = await sla(14);
    evidence("api-sla-14d-after-tick2.json", s14b);
    expect(s14b.cap_locked).toEqual([
      {
        deal_id: A, lane: "westi", cap_at: iso(D1, "09:00"), cap_head: "cap-final: thread locked",
        inbound_after_cap_at: iso(D1, "10:00"), gap_hours: 1,
        reply_after_cap_at: iso(D1, "13:30"), reply_after_cap_head: "Reply sent to prospect",
        pipedrive_url: `https://example-co.pipedrive.com/deal/${A}`,
      },
      {
        deal_id: C, lane: "westi", cap_at: iso(D1, "09:00"), cap_head: "Prospect reply detected cap-final: thread locked Campaign: Westpeak Wordpress Reply body: ok",
        inbound_after_cap_at: iso(D1, "09:45"), gap_hours: 0.8,
        reply_after_cap_at: null, reply_after_cap_head: null,
        pipedrive_url: `https://example-co.pipedrive.com/deal/${C}`,
      },
      // CR-5: B's earlier cap re-derived its chain (see b2 above).
      {
        deal_id: B, lane: "westi", cap_at: iso(D1, "07:00"), cap_head: "cap-final: thread locked",
        inbound_after_cap_at: iso(D1, "08:00"), gap_hours: 1,
        reply_after_cap_at: iso(D1, "08:30"), reply_after_cap_head: "Reply sent to prospect",
        pipedrive_url: `https://example-co.pipedrive.com/deal/${B}`,
      },
    ]);
    // Still one row per deal: eight post-cap inbounds across A, B, C -> three rows.
    expect(s14b.cap_locked.map((r) => r.deal_id)).toEqual([A, C, B]);
    expect(s14b.overall).toMatchObject({ inbound: 3 });

    evidence("rollup-rows.json", { tick1: { A: a1, B: b1, C: c1, P: p1, Q: q1 }, tick2: { A: a2, B: b2, C: await rollup(C), P: await rollup(P), Q: await rollup(Q) } });
    evidence("notes-rows.json", { A: await noteRows(A), B: await noteRows(B), C: await noteRows(C), P: await noteRows(P), Q: await noteRows(Q) });
    evidence("cron-log-lines.json", printed.filter((l) => l.startsWith("sdr_ac_notes") || l.startsWith("sdr_intent_audit")));
  }, 60_000);
});
