// Google OAuth 2.0 authorization-code flow and ID-token verification (4.10).
//
// Verification here is REAL and is the security boundary of the whole
// product: an ID token is the only evidence Outbound Deck ever gets that the
// person at the other end owns the email address it is about to hand a
// session to. Five things are checked, in this order, and every one of them
// has refused real attacks somewhere:
//
//   alg   -- RS256 only. `{"alg":"none"}` is the oldest JWT attack there is.
//   sig   -- against the key Google's JWKS publishes for the token's `kid`.
//   aud   -- our client id. A token minted for ANOTHER application is a
//            perfectly valid, correctly signed, unexpired Google token; only
//            `aud` distinguishes it from ours (AUTH-U-019).
//   iss   -- accounts.google.com. (AUTH-U-020.)
//   exp   -- not in the past, no leeway. (AUTH-U-021.)
//
// `email_verified` is checked by the caller, not here: it is an authorization
// decision with its own spec'd response (403 email_not_verified), not a
// question about whether the token is genuine.

import type { Env, SdrUser } from "./types";
import { OAUTH_STATE_COOKIE, OAUTH_STATE_TTL_MIN } from "./types";
import { randomToken, timingSafeEqual } from "./crypto";
import { renderSignIn } from "./authpage";
import {
  clearStateCookie,
  consumeInvite,
  createInvitedUser,
  createSession,
  findLiveInvite,
  readCookie,
  sessionCookie,
  setCookie,
  touchSignIn,
  userByEmail,
  userByGoogleSub,
} from "./auth";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

/** Both spellings Google has ever minted. NOT overridable by env -- an
 *  issuer the deployment could configure is not a check. */
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** Carries the error code the callback answers with, so the route does not
 *  have to re-derive which check failed from a message string. */
export class IdTokenError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

export function authorizeUrl(env: Env, clientId: string, state: string, redirectUri: string): string {
  const url = new URL(env.GOOGLE_AUTH_URL || AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  // Google omits `email` from the ID token unless the account has actually
  // granted it; asking every time keeps a re-consent from silently yielding
  // a token we cannot map to a user.
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

/** Exchanges the code. Throws on anything that is not a 200 with an
 *  `id_token` -- the caller turns that into 502 and consumes NOTHING, so the
 *  invite in the state cookie survives a bad minute at Google (AUTH-U-028). */
export async function exchangeCode(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<string> {
  const body = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID ?? "",
    client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const res = await fetch(env.GOOGLE_TOKEN_URL || TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`token endpoint ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const payload = (await res.json()) as { id_token?: unknown };
  if (typeof payload.id_token !== "string" || payload.id_token.length === 0) {
    throw new Error("token endpoint returned no id_token");
  }
  return payload.id_token;
}

export async function verifyIdToken(env: Env, idToken: string): Promise<GoogleIdentity> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new IdTokenError("invalid_id_token");

  const header = decodeSegment(parts[0]) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "RS256") throw new IdTokenError("invalid_id_token");

  const jwk = await findKey(env, typeof header.kid === "string" ? header.kid : null);
  const key = await crypto.subtle.importKey("jwk", jwk, RSA, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    RSA.name,
    key,
    b64urlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) throw new IdTokenError("invalid_id_token_signature");

  const claims = decodeSegment(parts[1]) as Record<string, unknown>;

  // A configured-empty client id must not turn into `aud === undefined`
  // matching an audience-less token. Fail closed instead (R-4).
  const clientId = env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new IdTokenError("sso_unconfigured");
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
  if (!audOk) throw new IdTokenError("invalid_id_token_audience");

  if (typeof claims.iss !== "string" || !ISSUERS.has(claims.iss)) {
    throw new IdTokenError("invalid_id_token_issuer");
  }

  // Seconds since epoch, and no leeway: Google mints these an hour out, and
  // a skew allowance is a window an attacker replays a dead token in.
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
    throw new IdTokenError("expired_id_token");
  }

  if (typeof claims.sub !== "string" || !claims.sub) throw new IdTokenError("invalid_id_token");
  if (typeof claims.email !== "string" || !claims.email) throw new IdTokenError("invalid_id_token");

  return {
    sub: claims.sub,
    email: claims.email.toLowerCase(),
    name: typeof claims.name === "string" ? claims.name : null,
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
  };
}

/** Fetched per verification, not cached. Sign-ins are rare and Google
 *  rotates these keys; a stale in-process cache would refuse every token
 *  minted after a rotation until the isolate happened to be recycled. */
async function findKey(env: Env, kid: string | null): Promise<JsonWebKey> {
  const res = await fetch(env.GOOGLE_JWKS_URL || JWKS_URL);
  if (!res.ok) throw new IdTokenError("jwks_unavailable");
  const { keys } = (await res.json()) as { keys?: JsonWebKey[] };
  const key = (keys ?? []).find((k) => (k as { kid?: string }).kid === kid);
  if (!key) throw new IdTokenError("invalid_id_token_signature");
  return key;
}

function b64urlBytes(segment: string): Uint8Array {
  const bin = atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlBytes(segment)));
  } catch {
    throw new IdTokenError("invalid_id_token");
  }
}

function b64urlText(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ── The signed `state` cookie ───────────────────────────────────────────────
// Carries the nonce and the invite token across the round trip to Google
// (4.10). HMAC-SHA-256 keyed on GOOGLE_CLIENT_SECRET: the deployment already
// has to hold that secret for the code exchange, and inventing a second one
// would mean a `wrangler secret put` nobody remembers to run, with the
// signature quietly falling back to a constant when it is missing. The
// signature is what makes a tampered cookie -- an attacker swapping in their
// own invite token, or a nonce they also put in the query string -- fail
// closed (AUTH-U-017).

interface StateClaims {
  /** The nonce echoed through Google as `state`. */
  n: string;
  /** The invite token this sign-in is redeeming, if any. */
  i: string | null;
  /** Issued-at, ms. The Max-Age below is a hint the client may ignore; THIS
   *  is what actually expires a half-finished sign-in (AUTH-U-018). */
  t: number;
  /** Where to land after sign-in (F109): a safeNext() path, else absent. */
  r?: string | null;
}

/** F109: the only return targets are same-origin relative paths. One leading
 *  '/', never '//' or '/\\' (protocol-relative to another host), no scheme,
 *  no control characters, and nothing the sign-in itself serves (a loop).
 *  Returns the normalised path + query, or null. Checked at
 *  /auth/google/start AND again at the callback, after the HMAC. */
export function safeNext(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const base = "https://next.invalid";
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.origin !== base) return null;
  const path = u.pathname;
  if (path.startsWith("//") || path === "/signin" || path.startsWith("/auth/") || path.startsWith("/api/") || path.startsWith("/invite/")) return null;
  return path === "/" && !u.search ? null : path + u.search;
}

async function stateSignature(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  let bin = "";
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signState(secret: string, claims: StateClaims): Promise<string> {
  const payload = b64urlText(JSON.stringify(claims));
  return `${payload}.${await stateSignature(secret, payload)}`;
}

/** Null for every unusable shape: malformed, or a signature that does not
 *  match. Nothing inside is trusted until the HMAC has. */
export async function verifyState(secret: string, cookie: string): Promise<StateClaims | null> {
  const dot = cookie.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = cookie.slice(0, dot);
  if (!timingSafeEqual(cookie.slice(dot + 1), await stateSignature(secret, payload))) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlBytes(payload))) as StateClaims;
    if (typeof claims.n !== "string" || typeof claims.t !== "number") return null;
    return { n: claims.n, i: typeof claims.i === "string" ? claims.i : null, t: claims.t, r: safeNext(claims.r) };
  } catch {
    return null;
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────

/** Must match the Authorized redirect URI on the Google OAuth client exactly,
 *  and is sent again on the token exchange, where Google re-compares it. */
function redirectUri(env: Env): string {
  return new URL("/auth/google/callback", env.APP_BASE_URL).toString();
}

/** A refused sign-in also KILLS THE STATE, so one nonce buys one attempt: a
 *  callback that failed late (a mismatched invite, an unverified email)
 *  cannot be replayed with a different code.
 *
 *  GAP-5: this renders the SIGN-IN CARD, not a JSON error. Every caller of
 *  this function is a browser mid-redirect -- Google has just sent the visitor
 *  back to /auth/google/callback -- so a JSON blob is the literal end of the
 *  road: a wall of braces, no explanation, and nothing to click to try again.
 *  The card says what went wrong and puts the Google button back.
 *
 *  THE CODE REMAINS THE CONTRACT. It moves to the `X-SDR-Error` header and
 *  onto the banner as `data-error`, so tests and logs still read it exactly;
 *  only its presentation changed. The STATUS is unchanged on every path. */
function refuse(error: string, status: number): Response {
  const page = renderSignIn(error);
  const headers = new Headers(page.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-SDR-Error", error);
  headers.append("Set-Cookie", clearStateCookie());
  return new Response(page.body, { status, headers });
}

/** GET /auth/google/start?invite=:token */
export async function handleGoogleStart(request: Request, env: Env): Promise<Response> {
  const clientId = env.GOOGLE_CLIENT_ID;
  const secret = env.GOOGLE_CLIENT_SECRET;
  // Fails CLOSED (R-4): an unconfigured deployment must not bounce the user
  // to a consent screen that will reject them with Google's own error page.
  if (!clientId || !secret) return refuse("sso_unconfigured", 503);

  const nonce = randomToken();
  const params = new URL(request.url).searchParams;
  const invite = params.get("invite");
  // F109: an unsafe `next` is dropped (sign-in lands on /), never refused.
  const next = invite ? null : safeNext(params.get("next"));
  const cookie = await signState(secret, { n: nonce, i: invite, t: Date.now(), ...(next ? { r: next } : {}) });

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizeUrl(env, clientId, nonce, redirectUri(env)),
      "Set-Cookie": setCookie(OAUTH_STATE_COOKIE, cookie, OAUTH_STATE_TTL_MIN * 60),
      "Cache-Control": "no-store",
    },
  });
}

/** GET /auth/google/callback */
export async function handleGoogleCallback(request: Request, env: Env): Promise<Response> {
  const secret = env.GOOGLE_CLIENT_SECRET;
  if (!env.GOOGLE_CLIENT_ID || !secret) return refuse("sso_unconfigured", 503);

  const url = new URL(request.url);
  const cookie = readCookie(request, OAUTH_STATE_COOKIE);
  const state = cookie ? await verifyState(secret, cookie) : null;
  // No cookie, a tampered cookie, a stale one, and a `state` that does not
  // echo the nonce are ONE answer on purpose -- distinguishing them tells a
  // forger which half of the pair they got wrong.
  if (!state) return refuse("invalid_state", 400);
  if (Date.now() - state.t > OAUTH_STATE_TTL_MIN * 60_000) return refuse("invalid_state", 400);
  const echoed = url.searchParams.get("state");
  if (!echoed || !timingSafeEqual(echoed, state.n)) return refuse("invalid_state", 400);

  const code = url.searchParams.get("code");
  if (!code) return refuse("invalid_state", 400);

  let identity: GoogleIdentity;
  try {
    identity = await verifyIdToken(env, await exchangeCode(env, code, redirectUri(env)));
  } catch (err) {
    // A failed verification is a 403 naming the check that refused it. A
    // failed EXCHANGE is a 502: Google had a bad minute, nothing has been
    // consumed, and the invite in the (now cleared) state is still live, so
    // re-opening the link works (AUTH-U-028).
    if (err instanceof IdTokenError) return refuse(err.code, 403);
    console.warn("google token exchange failed:", String(err).slice(0, 200));
    return refuse("token_exchange_failed", 502);
  }

  if (!identity.emailVerified) return refuse("email_not_verified", 403);

  if (state.i) {
    const invite = await findLiveInvite(env, state.i);
    // Unknown, revoked, consumed and expired are one dead-link answer.
    if (!invite) return refuse("invite_invalid", 403);
    // Case-insensitive, like the column's collation (AUTH-U-026). NOT
    // consumed on a mismatch -- the real recipient still needs this link
    // (AUTH-U-002).
    if (invite.email.toLowerCase() !== identity.email) {
      return refuse("invite_email_mismatch", 403);
    }
    const claimed = await userByGoogleSub(env, identity.sub);
    if (claimed && claimed.email.toLowerCase() !== identity.email) {
      return refuse("google_account_mismatch", 403);
    }
    // The guarded UPDATE is the race winner, not the SELECT above: two
    // simultaneous acceptances both see a live invite, and exactly one of
    // them changes a row (AUTH-U-027).
    if (!(await consumeInvite(env, invite.id))) return refuse("invite_invalid", 403);
    return signIn(env, request, await createInvitedUser(env, invite, identity.sub, identity.name));
  }

  // Google SSO alone NEVER creates an account (4.10). A disabled row is not
  // an account for this purpose either.
  const user = await userByEmail(env, identity.email);
  if (!user || user.status !== "active") return refuse("not_invited", 403);
  const claimed = await userByGoogleSub(env, identity.sub);
  if (claimed && claimed.id !== user.id) return refuse("google_account_mismatch", 403);
  await touchSignIn(env, user.id, identity.sub, identity.name);
  return signIn(env, request, user, safeNext(state.r));
}

async function signIn(env: Env, request: Request, user: SdrUser, next: string | null = null): Promise<Response> {
  const token = await createSession(env, user.id, request);
  // F109: back where the session expired; safeNext() already ran twice.
  const headers = new Headers({ Location: next ?? "/", "Cache-Control": "no-store" });
  headers.append("Set-Cookie", sessionCookie(token));
  // The state has done its job; leaving it set would hand the next sign-in a
  // stale invite token.
  headers.append("Set-Cookie", clearStateCookie());
  return new Response(null, { status: 302, headers });
}
