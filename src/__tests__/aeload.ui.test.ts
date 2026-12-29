// AE Load week navigator (2026-11-19): AE-UI-001..003, public/aeload.js as drawn.
//
// The server decides what a non-current week carries (is_current_week:false,
// nulls for the now-only numbers); these cases pin that the screen follows it:
// Prev / Next move one week with pushState (no reload), the week stays in
// ?week=, "This week" returns, the limits disable the buttons, and another
// week draws no tomorrow / 24h numbers and never reads Calendly busyness.
// Harness: bootSpa() (helpers/spa.ts), the bookings.ui pattern.

import { describe, expect, it } from "vitest";
import { bootSpa, type Call, type Resp } from "./helpers/spa";

const SCRIPTS = ["invites.js", "status.js", "agents.js", "deals.js", "audit.js", "sla.js", "directives.js", "customizer.js", "bookings.js", "mailboxes.js", "mailboxactions.js", "mailboxdomain.js", "outbound.js", "outboundlists.js", "aeload.js"];
const TODAY = "2026-11-19"; // Thursday; this week = Nov 16 - Nov 22
const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const add = (ymd: string, n: number) => new Date(Date.parse(ymd + "T12:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const days = (from: string) => WD.map((weekday, i) => ({ date: add(from, i), weekday, business: i < 5 }));
const cells = (from: string, n: number) => days(from).map((d, i) => ({ date: d.date, n: i === 0 ? n : 0, n_call: 0, n_ce: i === 0 ? n : 0, cap: i < 5 ? 6 : 0, pct: i < 5 ? (i === 0 ? 50 : 0) : null, level: i < 5 ? "green" : "none" }));
const card = { email: "bob@westpeak.example", name: "Bob", daily_capacity: 6, weekly_capacity: 25 };

const LIVE = {
  ok: true, seeded: 0, generated_at: "2026-11-19T20:00:00.000Z", today: TODAY, tomorrow: "2026-11-20", days: days("2026-11-16"),
  week: { from: "2026-11-16", to: "2026-11-22" },
  summary: { tomorrow_total: 2, tomorrow_on_roster: 2, at_capacity: 0, free_slots_tomorrow: 4, active_aes: 1 }, off_roster: [],
  aes: [{ ...card, days: cells("2026-11-16", 3), week: { n: 3, cap: 25, pct: 12, level: "green" }, tomorrow: { n: 2, free: 4, level: "green" },
    next_demo: "2026-11-20T17:00:00Z", booked_24h: 1, cancels_7d: 0, load_pct: 10, can_take_more: true }],
};
const weekBody = (from: string) => ({
  ok: true, seeded: 0, generated_at: "2026-11-19T20:00:00.000Z", today: TODAY, tomorrow: "2026-11-20", days: days(from),
  week: { from, to: add(from, 6) }, is_current_week: false,
  summary: { week_total: 7, week_on_roster: 7, week_full: 0, free_slots_week: 18, active_aes: 1 }, off_roster: [],
  aes: [{ ...card, days: cells(from, 7), week: { n: 7, cap: 25, pct: 28, level: "green" }, tomorrow: null, next_demo: null,
    booked_24h: null, cancels_7d: null, load_pct: null, can_take_more: false }],
});

function respond(c: Call): Resp {
  const u = new URL(c.url, "https://outbound-deck.test");
  if (u.pathname === "/api/ae-load/busy") return { status: 200, body: { ok: true, status: "ok", aes: {} } };
  if (u.pathname !== "/api/ae-load") return { status: 200, body: { ok: true } };
  const w = u.searchParams.get("week");
  if (w === null) return { status: 200, body: LIVE };
  if (w === "2027-06-07") return { status: 400, body: { ok: false, error: "week_out_of_range" } };
  return { status: 200, body: weekBody(w) };
}

async function boot(url = "/ae-load") {
  const s = await bootSpa(url, SCRIPTS, respond);
  await s.clock.flush();
  const nav = () => s.dom.one("#ae-weeknav")!.innerHTML;
  const body = () => s.dom.one("#ae-body")!.innerHTML;
  const click = async (sel: string) => { s.dom.one("#ae-root")!.fire("click", { target: s.dom.one(sel)! }); await s.clock.flush(); };
  const loads = () => s.calls.map((c) => c.url).filter((x) => x.startsWith("/api/ae-load"));
  return { ...s, nav, body, click, loads };
}

describe("AE Load week navigator", () => {
  it("AE-UI-001 the current week: label, THIS WEEK tag, no This week button, live numbers and busyness", async () => {
    const s = await boot();
    expect(s.nav()).toContain("Week of Nov 16 – Nov 22");
    expect(s.nav()).toContain("THIS WEEK");
    expect(s.dom.one(".ae-week-today")).toBeNull();
    expect(s.dom.one(".ae-week-prev")!.disabled).toBe(false);
    expect(s.dom.one(".ae-week-next")!.disabled).toBe(false);
    expect(s.body()).toContain("Booked 24h");
    expect(s.body()).toContain("CAN TAKE MORE");
    expect(s.loads()).toEqual(["/api/ae-load", "/api/ae-load/busy"]);
  });

  it("AE-UI-002 Next moves one week ahead (URL kept, no reload, no now-only numbers); This week returns", async () => {
    const s = await boot();
    await s.click(".ae-week-next");
    expect(s.location.pathname + s.location.search).toBe("/ae-load?week=2026-11-23");
    expect(s.nav()).toContain("Week of Nov 23 – Nov 29");
    expect(s.nav()).not.toContain("THIS WEEK");
    expect(s.dom.one(".ae-week-today")).not.toBeNull();
    expect(s.body()).toContain("WEEK OF NOV 23 – NOV 29");
    expect(s.body()).toContain('<b class="ae-week">7 / 25</b>');
    for (const gone of ["Booked 24h", "Cancels 7d", "Next demo", "TOMORROW", "CAN TAKE MORE", "free slots tomorrow"]) expect(s.body(), gone).not.toContain(gone);
    await s.click(".ae-week-next");
    expect(s.location.search).toBe("?week=2026-11-30");
    await s.click(".ae-week-prev");
    expect(s.location.search).toBe("?week=2026-11-23");
    await s.click(".ae-week-today");
    expect(s.location.pathname + s.location.search).toBe("/ae-load");
    expect(s.nav()).toContain("Week of Nov 16 – Nov 22");
    expect(s.body()).toContain("Booked 24h");
    expect(s.loads()).toEqual(["/api/ae-load", "/api/ae-load/busy", "/api/ae-load?week=2026-11-23", "/api/ae-load?week=2026-11-30", "/api/ae-load?week=2026-11-23", "/api/ae-load"]);
    expect(s.replaced).toEqual([]);
  });

  it("AE-UI-003 a linked week loads on its own; the limits disable Prev / Next; out of range offers This week", async () => {
    const far = await boot("/ae-load?week=2027-02-10"); // Wednesday of the 12th week ahead
    expect(far.loads()).toEqual(["/api/ae-load?week=2027-02-10"]);
    expect(far.nav()).toContain("Week of Feb 8 – Feb 14");
    expect(far.dom.one(".ae-week-next")!.disabled).toBe(true);
    expect(far.dom.one(".ae-week-prev")!.disabled).toBe(false);
    const old = await boot("/ae-load?view=table&week=2026-09-21"); // 8 weeks back
    expect(old.dom.one(".ae-week-prev")!.disabled).toBe(true);
    expect(old.dom.one(".ae-week-next")!.disabled).toBe(false);
    expect(old.body()).not.toContain("NEXT DEMO");
    await old.click(".ae-week-next");
    expect(old.location.search).toBe("?view=table&week=2026-09-28");
    const out = await boot("/ae-load?week=2027-06-07");
    expect(out.body()).toContain("That week isn’t available");
    expect(out.dom.one(".ae-week-today")).not.toBeNull();
    const bad = await boot("/ae-load?week=nope");
    expect(bad.loads()[0]).toBe("/api/ae-load");
  });
});
