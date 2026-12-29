// AE Reminders audit screen API: GET /api/ae-reminders (aeremindersadmin.ts),
// through the real router with real sessions. D1 only, no network.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const SLOW = 60_000;
type Body = Record<string, any>;
let h: AuthHarness;
let admin: string;
let member: string;
let seq = 0;

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

async function reminder(o: { status: string; mode?: string; ae?: string; dead?: number; skip?: string; err?: string; gmail?: string; createdMin?: number; kind?: string }) {
  const n = ++seq;
  const ev = `https://api.calendly.com/scheduled_events/R${n}`;
  const t = ago(o.createdMin ?? 5);
  const b = await h.env.DB.prepare(
    `INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, route_key, start_time, invitee_name, invitee_email, host_email, status, next_attempt_at)
     VALUES ('created', ?, ?, 'et', 'outbound', ?, 'Ana Prospect', 'ana@prospect.com', ?, 'done', ?)`,
  ).bind(ev, t, new Date(Date.now() + 86_400_000).toISOString(), o.ae ?? "bob@westpeak.example", t).run();
  await h.env.DB.prepare(
    `INSERT INTO ae_demo_reminders (event_uri, kind, mode, booking_event_id, route_key, ae_email, invitee_email, start_time, subject,
       status, skip_reason, attempts, dead, gmail_id, last_error, next_attempt_at, created_at, updated_at, sent_at)
     VALUES (?, ?, ?, ?, 'outbound', ?, 'ana@prospect.com', ?, 'Your Westpeak demo tomorrow', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(ev, o.kind ?? "24h", o.mode ?? "live", b.meta.last_row_id, o.ae ?? "bob@westpeak.example", new Date(Date.now() + 86_400_000).toISOString(),
    o.status, o.skip ?? null, o.dead ?? 0, o.gmail ?? null, o.err ?? null, o.status === "failed" && !o.dead ? ago(-5) : null,
    t, t, o.status === "sent" ? t : null).run();
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "m@client.com", role: "member", client_id: 583 }));
  const t = new Date().toISOString();
  await h.env.DB.prepare("INSERT INTO ae_roster (email, name, active, created_at, updated_at) VALUES ('bob@westpeak.example', 'Bob', 1, ?, ?)").bind(t, t).run();
  await h.env.DB.prepare("INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES ('ae_reminders.mode', 'shadow', 't', ?)").bind(t).run();
});

afterEach(async () => {
  await h?.dispose();
});

describe("GET /api/ae-reminders", () => {
  it("is admin only; no session is 401", async () => {
    const r = await h.api("GET", "/api/ae-reminders", { cookie: member });
    expect(r.status).toBe(403);
    expect(((await r.json()) as Body).error).toBe("admin_required");
    expect((await h.api("GET", "/api/ae-reminders")).status).toBe(401);
  }, SLOW);

  it("lists every state with labels, counts, settings and the AE filter list", async () => {
    await reminder({ status: "sent", gmail: "gm-1" });
    await reminder({ status: "shadow", mode: "shadow" });
    await reminder({ status: "skipped", skip: "other_domain", ae: "william@pelicaniq.example" });
    await reminder({ status: "failed", dead: 0, err: "gmail_503: backend error" });
    await reminder({ status: "failed", dead: 1, err: "token_invalid_grant" });
    const r = await h.api("GET", "/api/ae-reminders", { cookie: admin });
    expect(r.status).toBe(200);
    const d = (await r.json()) as Body;
    expect(d.settings).toMatchObject({ mode: "shadow", routes: ["outbound"] });
    expect(d.configured).toEqual({ service_account: false });
    expect(d.counts).toMatchObject({ sent: 1, shadow: 1, skipped: 1, retrying: 1, failed: 1 });
    expect(d.rows.map((x: Body) => x.state).sort()).toEqual(["failed", "retrying", "sent", "shadow", "skipped"]);
    const sent = d.rows.find((x: Body) => x.state === "sent");
    expect(sent).toMatchObject({ gmail_id: "gm-1", ae: { email: "bob@westpeak.example", name: "Bob" }, invitee: { email: "ana@prospect.com", name: "Ana Prospect" } });
    expect(d.rows.find((x: Body) => x.state === "skipped").detail).toBe("AE is not on westpeak.example");
    expect(d.rows.find((x: Body) => x.state === "retrying").next_attempt_at).toBeTruthy();
    expect(d.aes.map((a: Body) => a.email).sort()).toEqual(["bob@westpeak.example", "william@pelicaniq.example"]);
  }, SLOW);

  it("filters by status, mode, AE and window; bad values fall back", async () => {
    await reminder({ status: "sent" });
    await reminder({ status: "shadow", mode: "shadow" });
    await reminder({ status: "skipped", skip: "other_domain", ae: "william@pelicaniq.example" });
    await reminder({ status: "sent", createdMin: 3 * 24 * 60 });
    const get = async (q: string) => ((await (await h.api("GET", "/api/ae-reminders" + q, { cookie: admin })).json()) as Body);
    expect((await get("?status=sent")).rows).toHaveLength(2);
    expect((await get("?status=sent&days=1")).rows).toHaveLength(1);
    expect((await get("?mode=shadow")).rows).toHaveLength(1);
    expect((await get("?ae=william%40pelicaniq.example")).rows).toHaveLength(1);
    const bad = await get("?status=nope&days=5&mode=x&ae=%3Cscript%3E");
    expect(bad.filters).toEqual({ status: "all", mode: "all", days: 7, ae: "all" });
    expect(bad.rows).toHaveLength(4);
  }, SLOW);
});
