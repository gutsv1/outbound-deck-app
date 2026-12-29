// Sessions, cookies, and the user side of accepting an invite (4.10, 18).
//
// The cookie carries 256 bits of CSPRNG; only its SHA-256 reaches
// `sdr_sessions`, so a dump of the database cannot mint a session or an
// invite link (AUTH-U-013). Expiry is enforced IN SQL on every request rather
// than by a sweeper, so a stolen cookie dies with its row and a disabled user
// is locked out on their next request, not on their next sign-in (18).

import type { Env, Role, SdrUser } from "./types";
import { OAUTH_STATE_COOKIE, SESSION_COOKIE, SESSION_TTL_DAYS } from "./types";
import { isoIn, randomToken, sha256Hex } from "./crypto";

const DAY_MS = 86_400_000;
export const SESSION_TTL_MS = SESSION_TTL_DAYS * DAY_MS;

/** Truncated before it reaches D1; the column's comment says 300. */
const MAX_UA = 300;

// ── Cookies ─────────────────────────────────────────────────────────────────

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** `Secure` unconditionally, including on localhost. A dev-only exception is
 *  how a cookie ships without it -- and the one place this runs is behind
 *  Cloudflare, which is always https. */
export function setCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export const sessionCookie = (token: string): string =>
  setCookie(SESSION_COOKIE, token, SESSION_TTL_MS / 1000);

export const clearSessionCookie = (): string => clearCookie(SESSION_COOKIE);
export const clearStateCookie = (): string => clearCookie(OAUTH_STATE_COOKIE);

// ── Sessions ────────────────────────────────────────────────────────────────

/** Returns the RAW token for the cookie. It is never stored and never logged;
 *  this return value is the only copy that exists. */
export async function createSession(
  env: Env,
  userId: number,
  request: Request,
): Promise<string> {
  const token = randomToken();
  const ua = (request.headers.get("User-Agent") ?? "").slice(0, MAX_UA) || null;
  await env.DB.prepare(
    "INSERT INTO sdr_sessions (token_hash, user_id, expires_at, user_agent) VALUES (?, ?, ?, ?)",
  )
    .bind(await sha256Hex(token), userId, isoIn(SESSION_TTL_MS), ua)
    .run();
  return token;
}

/** The gate in src/index.ts. `null` means unauthenticated, for every reason:
 *  no cookie, an unknown token, an expired row, or a disabled user. The three
 *  conditions are ONE SQL predicate on purpose -- splitting them into
 *  application checks is how an expiry comparison gets skipped on one path. */
export async function getSessionUser(request: Request, env: Env): Promise<SdrUser | null> {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const user = await env.DB.prepare(
    `SELECT u.* FROM sdr_sessions s
       JOIN sdr_users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`,
  )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<SdrUser>();
  return user ? withPromotedRole(user) : null;
}

/** An account promoted to Admin or Super Admin in User Management changes
 *  `app_role` only; most handlers still ask for `role === "admin"`. Without
 *  this, a promoted teammate was refused nearly every screen. It only ever
 *  raises: any other app_role leaves the row as stored. */
export function withPromotedRole(user: SdrUser): SdrUser {
  const appRole = (user as unknown as { app_role?: string | null }).app_role;
  if (user.role === "admin" || (appRole !== "admin" && appRole !== "super_admin")) return user;
  return { ...user, role: "admin", client_id: null };
}

/** Deletes the ROW, not just the cookie, so a copied cookie dies too (18).
 *  Idempotent: no cookie, an unknown token and a double sign-out are all a
 *  no-op 200 (AUTH-U-031). */
export async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = readCookie(request, SESSION_COOKIE);
  if (token) {
    await env.DB.prepare("DELETE FROM sdr_sessions WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Set-Cookie": clearSessionCookie(),
    },
  });
}

// ── Invite consumption ──────────────────────────────────────────────────────
// Only the REDEEM half lives here. Issuing, listing, revoking and Mailgun are
// task 7 -- but a sign-in cannot be written without redemption, so this is it.

export interface PendingInvite {
  id: number;
  email: string;
  role: Role;
  client_id: number | null;
  invited_by: string;
  /** Rendered on the acceptance card so the visitor sees what they are
   *  accepting before they sign in (UX-B-001). */
  expires_at: string;
}

/** A live invite for this raw token, or null for every dead shape there is:
 *  unknown, revoked, already consumed, or past `expires_at` (AUTH-U-004/005/
 *  006/029). Expiry is compared in SQL against an ISO string, the same shape
 *  every timestamp in this database is written in. */
export async function findLiveInvite(
  env: Env,
  rawToken: string,
): Promise<PendingInvite | null> {
  return env.DB.prepare(
    `SELECT id, email, role, client_id, invited_by, expires_at FROM sdr_invites
      WHERE token_hash = ? AND status = 'pending' AND expires_at > ?`,
  )
    .bind(await sha256Hex(rawToken), new Date().toISOString())
    .first<PendingInvite>();
}

/** Single-use, enforced by the UPDATE rather than by a preceding read: D1 has
 *  no transaction spanning the two, so `status = 'pending'` in the WHERE is
 *  the only thing standing between two simultaneous acceptances and two
 *  accounts (AUTH-U-027). `consumed_at` is set in the SAME statement because
 *  0001's CHECK refuses the row otherwise -- the audit trail cannot be
 *  forgotten here even by accident.
 *
 *  Returns false if someone else won the race. */
export async function consumeInvite(env: Env, inviteId: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE sdr_invites SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(new Date().toISOString(), inviteId)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

// ── Users ───────────────────────────────────────────────────────────────────

export async function userByEmail(env: Env, email: string): Promise<SdrUser | null> {
  // COLLATE NOCASE on the column means this hits the same row regardless of
  // the casing Google handed us (AUTH-U-026).
  return env.DB.prepare("SELECT * FROM sdr_users WHERE email = ?")
    .bind(email.toLowerCase())
    .first<SdrUser>();
}

/** Whoever already claims this Google identity. `google_sub` is UNIQUE where
 *  present (0003), so this is 0 or 1 row -- and the callback has to ask
 *  BEFORE writing, or the constraint surfaces as a 500 instead of a legible
 *  refusal. */
export async function userByGoogleSub(env: Env, sub: string): Promise<SdrUser | null> {
  return env.DB.prepare("SELECT * FROM sdr_users WHERE google_sub = ?")
    .bind(sub)
    .first<SdrUser>();
}

/** Records the identity and dates the sign-in. `name` only ever fills a gap:
 *  COALESCE so a Google profile that has since lost its display name cannot
 *  blank a name already on the row. */
export async function touchSignIn(
  env: Env,
  userId: number,
  sub: string,
  name: string | null,
): Promise<void> {
  await env.DB.prepare(
    "UPDATE sdr_users SET google_sub = ?, name = COALESCE(name, ?), last_seen_at = ? WHERE id = ?",
  )
    .bind(sub, name, new Date().toISOString(), userId)
    .run();
}

/** `role`, `client_id` and `invited_by` come from the INVITE ROW and from
 *  nowhere else -- not the query string, not the ID token, not the callback's
 *  arguments (AUTH-U-003). The email is the invite's, lowercased, so the row
 *  matches the address the link was actually sent to.
 *
 *  ON CONFLICT covers an address that somehow already has a row: the identity
 *  is bound and the sign-in dated, but role and client_id are NOT rewritten.
 *  An invite must never be able to re-scope an existing account. */
export async function createInvitedUser(
  env: Env,
  invite: PendingInvite,
  sub: string,
  name: string | null,
): Promise<SdrUser> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO sdr_users (email, name, role, client_id, google_sub, invited_by, last_seen_at, app_role)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       google_sub   = excluded.google_sub,
       name         = COALESCE(sdr_users.name, excluded.name),
       last_seen_at = excluded.last_seen_at`,
  )
    // app_role is explicit: a new account is a Team Member unless an
    // administrator changes it afterwards. NULL here used to fall back to a
    // legacy mapping and hid the whole app behind role checks.
    .bind(invite.email.toLowerCase(), name, invite.role, invite.client_id, sub, invite.invited_by, now, 'member')
    .run();
  const user = await userByEmail(env, invite.email);
  if (!user) throw new Error("invited user vanished immediately after insert");
  return user;
}
