// BKSCHEMA-U-001..004 for TASK-004-001 -- migration 0028 through the real
// harness, on top of 0001..0027: the booking ledger and its idempotency key,
// the AE Slack ids, the Calendly host alias, and the active roster it must
// not grow: the alias lives in its own table precisely so that resolving
// jarvis@bryt.example does not add a thirteenth active roster row.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness, type Harness } from "./helpers/harness";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const M0028 = join(MIGRATIONS, "0028_sdr_booking_events.sql");

/** Appendix A.3: roster email -> Slack user id, verified 2026-10-29. */
const SLACK_IDS: Record<string, string> = {
  "aron.klyne@westpeak.example": "U0EXAMPL004",
  "bob@westpeak.example": "U0EXAM012",
  "cameron.nash@westpeak.example": "U0EXAMPL003",
  "devon.sawyer@westpeak.example": "U0EXAMPL010",
  "glen.burton@westpeak.example": "U0EXAMPL005",
  "jarvis@westpeak.example": "U0EXAMPL002",
  "justin.dove@westpeak.example": "U0EXAMPL007",
  "marc.bowers@westpeak.example": "U0EXAMPL008",
  "mark.ratner@westpeak.example": "U0EXAMPL001",
  "remi.lambert@westpeak.example": "U0EXAMPL009",
  "toby@westpeak.example": "U0EXAMPL011",
  "william.collins@pelicaniq.example": "U0EXAMPL006",
};

/** spec 5.3, verbatim: the drain's AE lookup. */
const AE_SQL =
  "SELECT u.email, u.pipedrive_user_id, u.slack_user_id FROM sdr_pipedrive_users u " +
  "WHERE u.active = 1 AND u.email = COALESCE(" +
  "(SELECT email FROM sdr_ae_email_aliases WHERE alias_email = ?1), ?1)";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.dispose();
});

function insertEvent(kind: string, eventUri: string, status = "pending") {
  return h.env.DB.prepare(
    "INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, " +
      "start_time, invitee_email, status, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      kind,
      eventUri,
      "2026-10-29T17:00:00.000Z",
      "https://api.calendly.com/event_types/ET1",
      "2026-10-30T17:00:00.000000Z",
      "lead@example.com",
      status,
      "2026-10-29T17:01:00.000Z",
    )
    .run();
}

describe("BKSCHEMA-U-001: 0028 applies on top of 0001..0027", () => {
  it("lands after 0027 and creates the ledger, its indexes and the alias table", async () => {
    // 0027 (reply-SLA) is on master, so 0028 is simply the next number.
    expect(existsSync(join(MIGRATIONS, "0027_sdr_reply_deadlines.sql"))).toBe(true);
    const names = (
      await h.env.DB.prepare("SELECT type, name FROM sqlite_master").all<{ type: string; name: string }>()
    ).results.map((r) => `${r.type}:${r.name}`);
    for (const n of [
      "table:sdr_reply_deadlines",
      "table:sdr_booking_events",
      "table:sdr_ae_email_aliases",
      "index:idx_sdr_booking_events_due",
      "index:idx_sdr_booking_events_received",
      "index:idx_sdr_booking_events_invitee",
    ]) {
      expect(names, n).toContain(n);
    }
  });

  it("UNIQUE(kind, event_uri) rejects a duplicate but allows the cancel of the same meeting", async () => {
    await insertEvent("created", "https://api.calendly.com/scheduled_events/E1");
    await expect(insertEvent("created", "https://api.calendly.com/scheduled_events/E1")).rejects.toThrow(
      /UNIQUE/,
    );
    await insertEvent("canceled", "https://api.calendly.com/scheduled_events/E1");
    const n = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_booking_events").first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it("the status and kind CHECKs reject unknown values; defaults are pending / 0 attempts", async () => {
    await expect(insertEvent("created", "E-bogus", "bogus")).rejects.toThrow(/CHECK/);
    await expect(insertEvent("rescheduled", "E-kind")).rejects.toThrow(/CHECK/);
    await h.env.DB.prepare(
      "INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, " +
        "invitee_email, next_attempt_at) VALUES ('created', 'E-def', 'r', 'et', 's', 'e', 'n')",
    ).run();
    const row = await h.env.DB.prepare(
      "SELECT status, attempts, rescheduled FROM sdr_booking_events WHERE event_uri = 'E-def'",
    ).first();
    expect(row).toEqual({ status: "pending", attempts: 0, rescheduled: 0 });
  });
});

describe("BKSCHEMA-U-002: AE Slack ids and the Calendly host alias", () => {
  it("seeds slack_user_id for all 12 roster emails", async () => {
    const rows = (
      await h.env.DB.prepare("SELECT email, slack_user_id FROM sdr_pipedrive_users ORDER BY email").all<{
        email: string;
        slack_user_id: string | null;
      }>()
    ).results;
    expect(Object.fromEntries(rows.map((r) => [r.email, r.slack_user_id]))).toEqual(SLACK_IDS);
  });

  it("jarvis@bryt.example resolves to Jarvis's roster row via the spec 5.3 SQL, case-insensitive", async () => {
    for (const host of ["jarvis@bryt.example", "Jarvis@Bryt.example"]) {
      const hit = await h.env.DB.prepare(AE_SQL).bind(host).first();
      expect(hit, host).toEqual({
        email: "jarvis@westpeak.example",
        pipedrive_user_id: 10000135,
        slack_user_id: "U0EXAMPL002",
      });
    }
    // A roster address still resolves to itself; an unknown host resolves to nothing.
    const direct = await h.env.DB.prepare(AE_SQL).bind("bob@westpeak.example").first<{ slack_user_id: string }>();
    expect(direct?.slack_user_id).toBe("U0EXAM012");
    expect(await h.env.DB.prepare(AE_SQL).bind("nobody@example.com").first()).toBeNull();
  });
});

describe("BKSCHEMA-U-003: the alias did not add a roster row", () => {
  it("the AE roster still has exactly the 12 active AEs", async () => {
    const active = await h.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_pipedrive_users WHERE active = 1",
    ).first<{ n: number }>();
    expect(active?.n).toBe(12);
  });
});

describe("BKSCHEMA-U-004: 0028 is safe for the harness splitter", () => {
  it("has no ; (or --) inside a string literal", () => {
    const sql = readFileSync(M0028, "utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    const literals = sql.match(/'(?:[^']|'')*'/g) ?? [];
    expect(literals.length).toBeGreaterThan(0);
    for (const lit of literals) {
      expect(lit, lit).not.toMatch(/;/);
      expect(lit, lit).not.toMatch(/--/);
    }
  });
});
