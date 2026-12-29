// AE roster (2026-11-02): GET / POST /api/ae-roster, PATCH /api/ae-roster/:email,
// POST /api/ae-roster/seed. Backs the AE Load board's capacities.
//
// WHY: Pedro's rule is no spreadsheets -- who is an AE and how many demos
// they can take lives here and is edited in Outbound Deck.
// Rules:
// - admin only, first line (same gate as src/mailboxes.ts); D1 only; a D1
//   error is 503 ae_load_unavailable, never a 500; Cache-Control: no-store.
// - An empty roster seeds itself on the first GET: every distinct AE
//   (ae_email, else host_email) of an SDR-route booking whose start is in the
//   last 30 days or later, minus SEED_EXCLUDED. "seed" re-runs it, adding only
//   the missing ones (INSERT OR IGNORE): edits and deactivations stay.
// - Deactivate is active = 0, never a DELETE.

import { SDR_ROUTES } from "./aecore";
import type { RosterRow } from "./aeboard";
import { bad, json, nowIso, readBody } from "./obshared";
import type { Env, SdrUser } from "./types";

export const SEED_EXCLUDED = ["pedro.moreira@westpeak.example", "toby@westpeak.example", "jasper@westpeak.example"] as const;
export const SEED_DAYS = 30;
export const DEFAULT_DAILY = 6;
export const DEFAULT_WEEKLY = 25;
const COLS = "email, name, active, daily_capacity, weekly_capacity, slack_user_id, notes, source, updated_by, created_at, updated_at";
const LOG = "sdr_ae_load";

/** Admin gate + the 503 boundary shared by the AE Load routes. */
export async function aeGuarded(user: SdrUser, route: string, body: () => Promise<Response>): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    return await body();
  } catch (err) {
    console.warn(`${LOG} ${route}_failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "ae_load_unavailable" }, 503);
  }
}

export interface SeedSource { email: string | null; name: string | null; slack_user_id: string | null }

/** Distinct, lower-cased, valid, non-excluded candidates. */
export function seedCandidates(rows: SeedSource[]): { email: string; name: string; slack_user_id: string | null }[] {
  const out = new Map<string, { email: string; name: string; slack_user_id: string | null }>();
  for (const r of rows) {
    const email = normEmail(r.email);
    if (!email || (SEED_EXCLUDED as readonly string[]).includes(email) || out.has(email)) continue;
    out.set(email, { email, name: (r.name ?? "").trim() || email.split("@")[0], slack_user_id: normSlack(r.slack_user_id) });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function normEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) ? e : null;
}
export function normSlack(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toUpperCase();
  return /^[UW][A-Z0-9]{6,15}$/.test(s) ? s : null;
}

/** Adds the missing seed candidates. Returns how many rows were inserted. */
export async function seedRoster(env: Env, now = new Date(), by = "seed"): Promise<number> {
  const since = new Date(now.getTime() - SEED_DAYS * 86_400_000).toISOString();
  const marks = SDR_ROUTES.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT lower(trim(coalesce(ae_email, host_email))) AS email, max(host_name) AS name, max(ae_slack_user_id) AS slack_user_id
       FROM sdr_booking_events
      WHERE kind = 'created' AND route_key IN (${marks}) AND start_time >= ?
      GROUP BY 1`,
  ).bind(...SDR_ROUTES, since).all<SeedSource>();
  const cands = seedCandidates(results ?? []);
  if (!cands.length) return 0;
  const ts = nowIso(now);
  const stmt = env.DB.prepare(
    `INSERT OR IGNORE INTO ae_roster (email, name, active, daily_capacity, weekly_capacity, slack_user_id, notes, source, updated_by, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, NULL, 'seed_bookings', ?, ?, ?)`,
  );
  const res = await env.DB.batch(cands.map((c) => stmt.bind(c.email, c.name, DEFAULT_DAILY, DEFAULT_WEEKLY, c.slack_user_id, by, ts, ts)));
  return res.reduce((s, r) => s + (r.meta?.changes ?? 0), 0);
}

/** The roster, seeding an empty table first. */
export async function loadRoster(env: Env, now = new Date()): Promise<{ rows: (RosterRow & Record<string, unknown>)[]; seeded: number }> {
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM ae_roster").first<{ n: number }>();
  const seeded = (count?.n ?? 0) === 0 ? await seedRoster(env, now) : 0;
  const { results } = await env.DB.prepare(`SELECT ${COLS} FROM ae_roster ORDER BY active DESC, name`).all<RosterRow & Record<string, unknown>>();
  return { rows: results ?? [], seeded };
}

export async function handleRosterList(env: Env, user: SdrUser): Promise<Response> {
  return aeGuarded(user, "roster_list", async () => {
    const { rows, seeded } = await loadRoster(env);
    return json({ ok: true, roster: rows, seeded, excluded: SEED_EXCLUDED, defaults: { daily_capacity: DEFAULT_DAILY, weekly_capacity: DEFAULT_WEEKLY } });
  });
}

export async function handleRosterSeed(env: Env, user: SdrUser): Promise<Response> {
  return aeGuarded(user, "roster_seed", async () => {
    const added = await seedRoster(env, new Date(), user.email);
    return json({ ok: true, added });
  });
}

type Fields = Record<string, string | number | null>;
const intIn = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/** Validates the editable fields present in `b`. Returns fields or an error code. */
export function rosterFields(b: Record<string, unknown>): Fields | string {
  const f: Fields = {};
  if ("name" in b) {
    const n = typeof b.name === "string" ? b.name.trim() : "";
    // eslint-disable-next-line no-control-regex
    if (n.length < 1 || n.length > 80 || /[\u0000-\u001f\u007f]/.test(n)) return "invalid_name";
    f.name = n;
  }
  if ("active" in b) { if (typeof b.active !== "boolean") return "invalid_active"; f.active = b.active ? 1 : 0; }
  if ("daily_capacity" in b) { if (!intIn(b.daily_capacity, 0, 50)) return "invalid_daily_capacity"; f.daily_capacity = b.daily_capacity as number; }
  if ("weekly_capacity" in b) { if (!intIn(b.weekly_capacity, 0, 250)) return "invalid_weekly_capacity"; f.weekly_capacity = b.weekly_capacity as number; }
  if ("slack_user_id" in b) {
    if (b.slack_user_id === null || b.slack_user_id === "") f.slack_user_id = null;
    else { const s = normSlack(b.slack_user_id); if (!s) return "invalid_slack_user_id"; f.slack_user_id = s; }
  }
  if ("notes" in b) {
    if (b.notes !== null && typeof b.notes !== "string") return "invalid_notes";
    const n = typeof b.notes === "string" ? b.notes.trim() : "";
    if (n.length > 500) return "invalid_notes";
    f.notes = n || null;
  }
  return f;
}

export async function handleRosterCreate(request: Request, env: Env, user: SdrUser): Promise<Response> {
  return aeGuarded(user, "roster_create", async () => {
    const b = await readBody(request);
    if (!b) return bad("invalid_body");
    const email = normEmail(b.email);
    if (!email) return bad("invalid_email");
    if (!("name" in b)) return bad("invalid_name");
    const f = rosterFields(b);
    if (typeof f === "string") return bad(f);
    const ts = nowIso();
    const r = await env.DB.prepare(
      `INSERT OR IGNORE INTO ae_roster (email, name, active, daily_capacity, weekly_capacity, slack_user_id, notes, source, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?)`,
    ).bind(email, f.name, f.active ?? 1, f.daily_capacity ?? DEFAULT_DAILY, f.weekly_capacity ?? DEFAULT_WEEKLY,
      f.slack_user_id ?? null, f.notes ?? null, user.email, ts, ts).run();
    if (!r.meta?.changes) return json({ ok: false, error: "duplicate" }, 409);
    const row = await env.DB.prepare(`SELECT ${COLS} FROM ae_roster WHERE email = ?`).bind(email).first();
    return json({ ok: true, ae: row }, 201);
  });
}

export async function handleRosterUpdate(request: Request, env: Env, user: SdrUser, rawEmail: string): Promise<Response> {
  return aeGuarded(user, "roster_update", async () => {
    let email: string | null = null;
    try { email = normEmail(decodeURIComponent(rawEmail)); } catch { email = null; }
    if (!email) return json({ ok: false, error: "not_found" }, 404);
    const b = await readBody(request);
    if (!b) return bad("invalid_body");
    const f = rosterFields(b);
    if (typeof f === "string") return bad(f);
    const keys = Object.keys(f);
    if (!keys.length) return bad("nothing_to_update");
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const r = await env.DB.prepare(`UPDATE ae_roster SET ${sets}, updated_by = ?, updated_at = ? WHERE email = ?`)
      .bind(...keys.map((k) => f[k]), user.email, nowIso(), email).run();
    if (!r.meta?.changes) return json({ ok: false, error: "not_found" }, 404);
    const row = await env.DB.prepare(`SELECT ${COLS} FROM ae_roster WHERE email = ?`).bind(email).first();
    return json({ ok: true, ae: row });
  });
}
