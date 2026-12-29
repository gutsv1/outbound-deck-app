// CARD-U-009 / CARD-U-010 against the real roster: AE_LOOKUP_SQL (spec §5.3)
// over migrations 0001..0028 in Miniflare D1, fed into aeMention() the way
// the drain will (run af4b2396). One harness for the file:
// the cases only read, except the last, which changes rows it owns.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AE_LOOKUP_SQL, aeMention, bookedCard, type CardAe } from "../bookingcards";
import { CALENDLY_BOOKING_ROUTES } from "../types";
import { createHarness, type Harness } from "./helpers/harness";

const SLOW = 30_000;
let h: Harness;
beforeAll(async () => { h = await createHarness(); }, SLOW);
afterAll(async () => { await h.dispose(); });

/** What the drain does: resolve the host, then build the CardAe. */
async function cardAe(host: string | null): Promise<CardAe> {
  const row = host
    ? await h.env.DB.prepare(AE_LOOKUP_SQL).bind(host).first<{ email: string; slack_user_id: string | null }>()
    : null;
  return { host_email: host, roster: row ? { email: row.email, slack_user_id: row.slack_user_id } : null };
}

// Appendix A.3 / migration 0028.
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

describe("AE @-mention from sdr_pipedrive_users.slack_user_id", () => {
  it("CARD-U-009: all 12 AEs on the roster are mentioned with their Slack id", async () => {
    const rows = await h.env.DB.prepare("SELECT email FROM sdr_pipedrive_users WHERE active = 1").all<{ email: string }>();
    expect(rows.results.map((r) => r.email).sort()).toEqual(Object.keys(SLACK_IDS));
    for (const [email, id] of Object.entries(SLACK_IDS)) {
      expect(aeMention(await cardAe(email))).toBe(`<@${id}>`);
      expect(aeMention(await cardAe(email.toUpperCase()))).toBe(`<@${id}>`);
    }
  }, SLOW);

  it("CARD-U-009: Jarvis hosting as jarvis@bryt.example is mentioned through the alias", async () => {
    for (const host of ["jarvis@bryt.example", "Jarvis@Bryt.example"]) {
      const a = await cardAe(host);
      expect(aeMention(a)).toBe("<@U0EXAMPL002>");
      const card = bookedCard({ route: CALENDLY_BOOKING_ROUTES["inlume"], deal_id: 802221, lead: { name: "Luis Ferreira", email: "luis@nasigevo-okore.pt" }, ae: a });
      expect(card.split("\n").at(-1)).toBe("AE: <@U0EXAMPL002>");
    }
  }, SLOW);

  it("CARD-U-010: no Slack id, inactive, unknown or no host fall back without a broken mention", async () => {
    expect(aeMention(await cardAe("nobody@example.com"))).toBe("unknown (nobody@example.com)");
    expect(aeMention(await cardAe(null))).toBe("unknown");

    await h.env.DB.prepare("UPDATE sdr_pipedrive_users SET slack_user_id = NULL WHERE email = 'glen.burton@westpeak.example'").run();
    expect(aeMention(await cardAe("glen.burton@westpeak.example"))).toBe("glen.burton");

    await h.env.DB.prepare("UPDATE sdr_pipedrive_users SET active = 0 WHERE email = 'jarvis@westpeak.example'").run();
    expect(aeMention(await cardAe("jarvis@westpeak.example"))).toBe("unknown (jarvis@westpeak.example)");
    expect(aeMention(await cardAe("jarvis@bryt.example"))).toBe("unknown (jarvis@bryt.example)");

    // A D1 edit takes effect on the next card, with no redeploy (CARD-INT-009).
    await h.env.DB.prepare("UPDATE sdr_pipedrive_users SET slack_user_id = 'U0NEWID99' WHERE email = 'glen.burton@westpeak.example'").run();
    expect(aeMention(await cardAe("glen.burton@westpeak.example"))).toBe("<@U0NEWID99>");
  }, SLOW);
});
