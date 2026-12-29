// CR-8 (fix round 7b): D1 statements per invocation, measured, against
// Cloudflare's documented cap of 1,000 queries per Worker invocation on
// Workers Paid (developers.cloudflare.com/d1/platform/limits/, read
// 2026-10-07; "limits for individual queries apply to each individual
// statement contained within a batch", so every batched statement is
// counted here). Realistic volume per spec 8 (~2,300 AC notes/day): pages
// of 100 notes over ~40 deals, ~10 inbound, ~2 flagged. Worst case: every
// note a flagged inbound on its own deal. Both must stay under the cap for
// a 5-page audit tick (with a full verify batch and lookups) and an
// 8-page backfill call.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAuditBackfill, runIntentAudit } from "../audit";
import { handleDirectivesList } from "../directives";
import { indexNotes, utcDay } from "../acnotes";
import type { PipedriveNote } from "../pipedrive";
import type { SdrUser } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import { envelope, paging, rawDeal, rawNote, stubPipedrive } from "./helpers/acstub";
import { countingD1 } from "./helpers/d1count";

const CF_D1_QUERIES_PER_INVOCATION_PAID = 1000;
/** Our ceiling: half the cap, so a later feature has room before it bites. */
const OURS = CF_D1_QUERIES_PER_INVOCATION_PAID / 2;
const ADMIN = { id: 1, email: "a@westpeak.example", role: "admin", client_id: null } as unknown as SdrUser;
const PHONE = "<p>Initial inbound reply from Instantly campaign</p><p>Campaign: Westpeak Wordpress</p><p>Reply body: Please call me at 604-555-0100</p>";
const OTHER = "<p>Initial inbound reply from Instantly campaign</p><p>Campaign: Westpeak Wordpress</p><p>Reply body: thanks, noted</p>";
const REPLY = "<p>Reply sent to prospect</p>";
let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
});

type Mix = "realistic" | "worst";

/** An endless day of full pages in the given mix; ids unique per start. */
function day(mix: Mix, dayStr: string) {
  return (start: number) => {
    const rows = Array.from({ length: 100 }, (_, i) => {
      const k = start + i;
      const stamp = `${dayStr} ${String(Math.floor(k / 3600) % 24).padStart(2, "0")}:${String(Math.floor(k / 60) % 60).padStart(2, "0")}:${String(k % 60).padStart(2, "0")}`;
      const deal = mix === "worst" ? 900000 + k : 900000 + Math.floor(k / 2.5);
      const content = mix === "worst" ? PHONE : i % 50 === 0 ? PHONE : i % 10 === 5 ? OTHER : REPLY;
      return rawNote(5_000_000 + k, { deal_id: deal, add_time: stamp, content });
    });
    return envelope(rows, paging(true, start + 100));
  };
}

/** AUDIT_VERIFY_BATCH due rows in active mode, each needing a POST. */
async function seedDue(now: Date): Promise<void> {
  await h.env.DB.prepare("UPDATE sdr_settings SET value = 'active' WHERE key = 'intent_audit.mode'").run();
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  for (let i = 0; i < 20; i++) {
    await h.env.DB.prepare(
      "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, check_after, verbatim) " +
        "VALUES (?, 'PHONE_REQUEST', ?, 1, 'westi', ?, ?, ?, 'call me')",
    ).bind(800000 + i, 800000 + i, iso(-40 * 60_000), iso(-39 * 60_000), iso(-60_000)).run();
  }
}

describe("CR-8: D1 statements per invocation stay under Cloudflare's cap", () => {
  it.each(["realistic", "worst"] as const)("CR-8: a 5-page audit tick (%s mix) with a full active verify batch and lookups", async (mix) => {
    const now = new Date();
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES ('ac_notes', ?, 0, 'paging', ?)",
    ).bind(utcDay(now), utcDay(now)).run();
    await seedDue(now);
    await h.seedQuota(3_000_000, 4_130_000, now.toISOString());
    let posts = 0;
    stubPipedrive({
      notes: day(mix, utcDay(now)),
      deal: (id) => rawDeal(id, 12),
      activities: () => envelope([]),
      createActivity: () => envelope({ id: 7_000_000 + ++posts }),
    });
    const c = countingD1(h.env.DB);
    h.env.DB = c.db;
    const out = await runIntentAudit(h.env, now);
    console.info(`CR-8 evidence: audit tick ${mix}: ${c.count} D1 statements, pages ${out.index?.pages}, lookups ${out.lookups?.attempted}, verified ${out.verify?.checked}`);
    expect(out.error).toBeNull();
    expect(out.verify?.created).toBe(20);
    expect(c.count).toBeLessThanOrEqual(OURS);
    expect(out.index?.pages).toBe(5);
  }, 120_000);

  it.each(["realistic", "worst"] as const)("CR-8: an 8-page backfill call (%s mix)", async (mix) => {
    const now = new Date();
    await h.env.DB.prepare(
      "INSERT INTO sdr_ac_note_cursor (name, day, offset, status, seed_day) VALUES ('ac_notes', ?, 0, 'caught_up', ?)",
    ).bind(utcDay(now), utcDay(now)).run();
    await h.seedQuota(3_000_000, 4_130_000, now.toISOString());
    stubPipedrive({ notes: (start, d) => day(mix, d)(start), deal: (id) => rawDeal(id, 12) });
    const c = countingD1(h.env.DB);
    h.env.DB = c.db;
    const res = await handleAuditBackfill(h.env, ADMIN, now);
    const body = (await res.json()) as { pages_this_call: number; last_error: string | null };
    console.info(`CR-8 evidence: backfill call ${mix}: ${c.count} D1 statements, pages ${body.pages_this_call}`);
    expect(res.status).toBe(200);
    expect(body.last_error).toBeNull();
    expect(c.count).toBeLessThanOrEqual(OURS);
    expect(body.pages_this_call).toBe(8);
  }, 120_000);
});

describe("CR-8: a page's cost does not grow with its notes", () => {
  it("CR-8: one 100-note page is at most 10 statements, realistic or worst case (was ~1 per note + 1 per flag + 1 per deal)", async () => {
    for (const mix of ["realistic", "worst"] as const) {
      const raw = (await day(mix, "2026-10-06")(mix === "worst" ? 0 : 10_000).json()) as { data: Record<string, unknown>[] };
      const notes: PipedriveNote[] = raw.data.map((r) => ({
        id: r.id as number, deal_id: r.deal_id as number, person_id: 1, content: r.content as string,
        add_time: `${String(r.add_time).replace(" ", "T")}Z`, active_flag: true,
      }));
      const c = countingD1(h.env.DB);
      const out = await indexNotes({ ...h.env, DB: c.db }, notes, new Date());
      console.info(`CR-8 evidence: one ${mix} page: ${c.count} statements, ${out.applied} notes, ${out.flagged} flagged`);
      expect(out.applied).toBe(100);
      expect(c.count).toBeLessThanOrEqual(10);
    }
  }, 60_000);
});

describe("CR-8 / F91: GET /api/directives is a fixed handful of statements", () => {
  /** n directives with a delivery for each of six agents. */
  async function seedDirectives(n: number): Promise<void> {
    const at = new Date(Date.now() - 3 * 3_600_000).toISOString();
    for (let id = 1; id <= n; id++) {
      await h.env.DB.prepare(
        "INSERT INTO sdr_directives (id, author, created_at, target_mode, targets_json, body, message) VALUES (?, 'a@westpeak.example', ?, 'all', '\"all\"', 'b', 'm')",
      ).bind(id, at).run();
      for (let k = 0; k < 6; k++) {
        await h.env.DB.prepare(
          "INSERT INTO sdr_directive_deliveries (directive_id, agent_id, agent_name, lane, session_id, ok, skipped, error, message_id, sent_at) VALUES (?, ?, 'x', 'x', 's', 1, 0, NULL, 'm', ?)",
        ).bind(id, "agent-" + k, at).run();
      }
    }
  }
  async function cost(): Promise<number> {
    const c = countingD1(h.env.DB);
    const res = await handleDirectivesList({ ...h.env, DB: c.db }, ADMIN);
    expect(res.status).toBe(200);
    return c.count;
  }

  it("CR-8: 55 directives (history capped at 50) cost the same as 1 -- history is 2 statements, the whole GET at most 7", async () => {
    await seedDirectives(1);
    const one = await cost();
    await h.env.DB.prepare("DELETE FROM sdr_directive_deliveries").run();
    await h.env.DB.prepare("DELETE FROM sdr_directives").run();
    await seedDirectives(55);
    const many = await cost();
    console.info(`CR-8 evidence: GET /api/directives: ${one} statements with 1 directive, ${many} with 55`);
    expect(many).toBe(one);
    // lanes + fleet row + run samples + ledger (all lanes) + sent_today + history 2.
    expect(many).toBeLessThanOrEqual(7);
  }, 120_000);
});
