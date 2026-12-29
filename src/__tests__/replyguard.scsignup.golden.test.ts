// SC-SU-034 / spec §4.4 golden master (2026-11-24, SalesCanyon self-signup
// policy). Generated on UNTOUCHED origin/master before any src/ change: every
// pipeline / workspace this fix must not affect (12, 59, 37, 66, 37 on an SC
// workspace, deal-less requests, and pipeline 63 with an existing demo) must
// answer exactly as master did. NEVER regenerate this snapshot (no `vitest -u`
// on this file): a diff here is a regression by definition.
//
// Weekday names, dates and clock times are normalised in `instruction`
// because the drafts carry dynamic weekdays. slots / offered_slots /
// off_hours / autobook are not snapshotted.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { guardCall, stubGuardUpstreams } from "./helpers/guardstub";
import { openSlotFixture } from "./helpers/ptslots";
import { SALESCANYON_DEMO_LINK, defaultSchedulingUrl } from "../replyguard";

let h: Harness;
const fx = openSlotFixture();
type Ctx = { name: string; pipeline: number | null; workspace?: string; booking?: boolean };
const CONTEXTS: Ctx[] = [
  { name: "p12 westpeak", pipeline: 12, workspace: "westpeak" },
  { name: "p59 pelicaniq", pipeline: 59, workspace: "pelicaniq" },
  { name: "p37 westpeak", pipeline: 37, workspace: "westpeak" },
  { name: "p66 salescanyon", pipeline: 66, workspace: "salescanyon" },
  { name: "p37 salescanyon (pipeline wins)", pipeline: 37, workspace: "salescanyon" },
  { name: "no deal, westpeak", pipeline: null, workspace: "westpeak" },
  { name: "no deal, no workspace", pipeline: null },
  { name: "p63 with existing demo", pipeline: 63, workspace: "salescanyon", booking: true },
];
const pipeOf = new Map<number, number>();

const IN = {
  other: "Sounds interesting, tell me more",
  phone: "Can you just call me? 555-201-3344",
  avail: "I'm free next week, what times do you have?",
  askLink: "Can you send me a calendar link?",
  leadCal: "please book via my calendar: https://calendly.com/lead-co/30min",
};
const PLAIN = "Thanks for getting back to me. Happy to share more about how it works whenever suits you.";
type Draft = { name: string; inbound: string; outbound: (link: string) => string; extra?: Record<string, unknown> };
const DRAFTS: Draft[] = [
  { name: "plain", inbound: IN.other, outbound: () => PLAIN },
  { name: "link x PHONE_REQUEST", inbound: IN.phone, outbound: (l) => `Happy to chat, grab a time here: ${l}` },
  { name: "link x AVAILABILITY", inbound: IN.avail, outbound: (l) => `Happy to chat, grab a time here: ${l}` },
  { name: "link x OTHER", inbound: IN.other, outbound: (l) => `Happy to chat, grab a time here: ${l}` },
  { name: "link x lead asked for link", inbound: IN.askLink, outbound: (l) => `Of course, here it is: ${l}` },
  { name: "two open times + SC demo link", inbound: IN.other, outbound: () => `Would ${fx.slotA} or ${fx.slotB} work? Or pick any time here: ${SALESCANYON_DEMO_LINK}` },
  { name: "two open times, no link", inbound: IN.other, outbound: () => `Would ${fx.slotA} or ${fx.slotB} work?` },
  { name: "one time not open", inbound: IN.other, outbound: () => `Would ${fx.dayA} 3:00 PM PT work?` },
  { name: "lead own calendar + plain", inbound: IN.leadCal, outbound: () => PLAIN },
  { name: "book_demo_failed + link", inbound: IN.other, outbound: (l) => `Here is the link: ${l}`, extra: { book_demo_failed: true } },
];

const DAY_RE = /\b(?:Mon|Tues?|Wed(?:nes)?|Thu(?:rs?)?|Fri|Sat(?:ur)?|Sun)(?:day)?\b/g;
const MONTH_RE = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b/g;
const ISO_RE = /\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g;
const TIME_RE = /\b\d{1,2}(?::\d{2})?\s*(?:AM|PM|am|pm)\b/g;
const norm = (s: unknown): unknown => typeof s !== "string" ? s
  : s.replace(ISO_RE, "<ISO>").replace(MONTH_RE, "<DATE>").replace(DAY_RE, "<DAY>").replace(TIME_RE, "<TIME>");

function pick(r: Record<string, unknown>): Record<string, unknown> {
  return {
    allow: r.allow, action: r.action, intent: r.intent, reason: r.reason,
    required_task_subject: r.required_task_subject, owner_check: r.owner_check,
    pipeline_id: r.pipeline_id, link_sent: r.link_sent, lead_calendar: r.lead_calendar,
    signup_url: r.signup_url, has_slots: Array.isArray(r.slots), instruction: norm(r.instruction),
  };
}

const dealIdOf = (ci: number, di: number): number => 910_000 + ci * 100 + di;

beforeAll(async () => {
  h = await createHarness(true, true);
  (h.env as unknown as Record<string, string>).CALENDLY_PAT = "pat";
  CONTEXTS.forEach((c, ci) => DRAFTS.forEach((_d, di) => { if (c.pipeline !== null) pipeOf.set(dealIdOf(ci, di), c.pipeline); }));
  stubGuardUpstreams({ open: fx.open, pipeline: (id) => pipeOf.get(id) ?? 63 });
  for (const [ci, c] of CONTEXTS.entries()) {
    if (!c.booking) continue;
    for (const di of DRAFTS.keys()) {
      await h.env.DB.prepare("INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(dealIdOf(ci, di), "saleout", "salescanyon-ai", "https://api.calendly.com/event_types/SC1", `https://api.calendly.com/scheduled_events/G${ci}-${di}`, fx.open[0], new Date().toISOString()).run();
    }
  }
}, 60_000);
afterAll(async () => { vi.unstubAllGlobals(); await h.dispose(); });

describe("SC-SU-034 golden master: non-SC-outbound answers identical to master", () => {
  for (const [ci, c] of CONTEXTS.entries()) {
    for (const [di, d] of DRAFTS.entries()) {
      it(`SC-SU-034 [${c.name}] ${d.name}`, async () => {
        const link = defaultSchedulingUrl(c.pipeline, c.workspace ?? null);
        const body: Record<string, unknown> = { lead_timezone: "America/Los_Angeles", inbound: d.inbound, outbound: d.outbound(link), ...d.extra };
        if (c.pipeline !== null) body.deal_id = dealIdOf(ci, di);
        if (c.workspace !== undefined) body.workspace = c.workspace;
        expect(pick(await guardCall(h, body))).toMatchSnapshot();
      }, 30_000);
    }
  }
});
