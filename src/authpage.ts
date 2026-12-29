// The two server-rendered pages: the sign-in card a refused visitor lands on
// (GAP-5) and the invite-acceptance card behind GET /invite/:token (4.9).
//
// These are rendered on the SERVER, not by the SPA, because both depend on
// state the browser cannot be trusted with or does not yet have. A refusal
// carries a reason the client never learns any other way, and an invite token
// must be resolved BEFORE anything is drawn: a live token names the inviter,
// the client and the role, while a dead one must render "no longer valid"
// with NO Google button at all -- there is nothing to click that could
// succeed (E2E-010). A static asset cannot tell those two apart.
//
// Mockup B is the source of truth for both. They share one layout and the
// same stylesheet the SPA uses (/app.css), so the entry screens and the app
// cannot drift into looking like two different products.

import type { Role } from "./types";

/** Every interpolated value below reaches this first. The invite email, the
 *  client name and the inviter all come out of the database, which means they
 *  came from an admin's form submission -- untrusted text in an HTML context. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** `Sep 28, 2026`, the shape mockup B draws. Written out by hand rather than
 *  through Intl so the string is identical in every runtime the tests and the
 *  Worker run in, and so a locale on the box cannot reorder it. */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** Why the sign-in was refused, in the visitor's language. The CODE remains
 *  the contract (it is on the response as X-SDR-Error); this is only how the
 *  refusal reads to a person who has just been bounced out of Google.
 *
 *  Unknown codes fall back deliberately: id-token verification can refuse for
 *  reasons this map does not enumerate, and a blank card is worse than a
 *  generic one. */
const REFUSAL_TEXT: Record<string, string> = {
  sso_unconfigured: "Sign-in is not configured on this deployment yet. Contact your administrator.",
  invalid_state: "That sign-in attempt expired or was already used. Start again from this page.",
  email_not_verified: "Google has not verified that email address, so it cannot be used to sign in.",
  token_exchange_failed: "Google could not complete the sign-in. Please try again.",
  not_invited: "Outbound Deck is invite-only, and there is no invitation for that address.",
  invite_invalid: "That invitation is no longer valid — it may have expired or already been used.",
  invite_email_mismatch:
    "That Google account is not the address this invitation was sent to. Sign in with the invited address.",
  google_account_mismatch: "That Google account is already linked to a different Outbound Deck user.",
};

export function refusalText(code: string): string {
  return REFUSAL_TEXT[code] ?? "Sign-in was refused. Please try again, or ask for a new invitation.";
}

const ROLE_LABEL: Record<Role, string> = { admin: "Admin", member: "Member" };

/** The Google button. `invite` threads the token through the OAuth round trip
 *  so the callback can consume the right invitation. */
function googleButton(invite?: string | null, next?: string | null): string {
  // `next` (F109) is the caller's safeNext() result; the start route checks it again.
  const href = invite ? `/auth/google/start?invite=${encodeURIComponent(invite)}`
    : next ? `/auth/google/start?next=${encodeURIComponent(next)}` : "/auth/google/start";
  return `<a class="btn-google" href="${escapeHtml(href)}">
        <svg class="g-mark" viewBox="0 0 18 18" aria-hidden="true">
          <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/>
          <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/>
          <path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z"/>
          <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.46 3.44 1.35l2.58-2.58C13.46.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/>
        </svg>
        <span>Continue with Google</span>
      </a>`;
}

/** The shell both cards sit in: the dark gradient, the marketing column from
 *  mockup B, and one card beside it. The mockup draws sign-in and accept side
 *  by side to show both entry points at once; only one is ever real. */
function authPage(title: string, card: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · Outbound Deck</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20viewBox=%270%200%2064%2064%27%3E%0A%20%20%3Cdefs%3E%0A%20%20%20%20%3ClinearGradient%20id=%27g%27%20x1=%270%27%20y1=%270%27%20x2=%271%27%20y2=%271%27%3E%0A%20%20%20%20%20%20%3Cstop%20offset=%270%27%20stop-color=%27%232f6fed%27/%3E%0A%20%20%20%20%20%20%3Cstop%20offset=%271%27%20stop-color=%27%235a92ff%27/%3E%0A%20%20%20%20%3C/linearGradient%3E%0A%20%20%3C/defs%3E%0A%20%20%3Crect%20width=%2764%27%20height=%2764%27%20rx=%2716%27%20fill=%27url%28%23g%29%27/%3E%0A%20%20%3Ctext%20x=%2732%27%20y=%2742%27%20font-family=%27Inter,%20Arial,%20Helvetica,%20sans-serif%27%20font-size=%2724%27%20font-weight=%27700%27%20letter-spacing=%270.5%27%20fill=%27%23fff%27%20text-anchor=%27middle%27%3EOD%3C/text%3E%0A%3C/svg%3E%0A" />
<link rel="stylesheet" href="/app.css" />
</head>
<body class="auth-body">
  <main class="auth-page">
    <section class="auth-pitch">
      <div class="auth-brand">
        <span class="auth-logo">OD</span>
        <span class="auth-wordmark">Outbound Deck<small>SALES OPERATIONS</small></span>
      </div>
      <h1>Your outbound sales,<br />in one place.</h1>
      <ul class="auth-ticks">
        <li><span class="tick" aria-hidden="true"></span>Every reply in one inbox.</li>
        <li><span class="tick" aria-hidden="true"></span>Lead sourcing, sending and booking.</li>
        <li><span class="tick" aria-hidden="true"></span>Invite-only, with Google sign-in.</li>
      </ul>
    </section>
    <section class="auth-cardwrap">${card}</section>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** The plain sign-in card, with an optional refusal banner above the button. */
export function renderSignIn(error?: string | null, next?: string | null): Response {
  const banner = error
    ? `<p class="auth-error" role="alert" data-error="${escapeHtml(error)}">${escapeHtml(refusalText(error))}</p>`
    : "";
  return authPage("Sign in", `<div class="auth-card" data-view="signin">
      <h2>Sign in to Outbound Deck</h2>
      <p class="auth-sub">Use the Google account your invitation was sent to.</p>
      ${banner}
      ${googleButton(null, next)}
      <p class="auth-foot">Access is invite-only. If you don't have an invitation, ask an
      administrator to send you one.</p>
    </div>`);
}

export interface InviteView {
  email: string;
  role: Role;
  clientName: string | null;
  inviter: string;
  expiresAt: string;
  token: string;
}

/** The acceptance card: who invited you, and exactly what you are accepting,
 *  BEFORE you hand Google anything (UX-B-001). */
export function renderInvite(v: InviteView): Response {
  // An admin invite binds to no client, so there is no client row to show.
  const clientRow = v.clientName
    ? `<div class="kv"><dt>Client</dt><dd>${escapeHtml(v.clientName)}</dd></div>`
    : `<div class="kv"><dt>Client</dt><dd class="muted">All clients</dd></div>`;
  return authPage("You've been invited", `<div class="auth-card" data-view="invite">
      <span class="auth-badge">Invitation</span>
      <h2>You&#39;ve been invited</h2>
      <p class="auth-sub"><strong>${escapeHtml(v.inviter)}</strong> invited you to
      Outbound Deck.</p>
      <dl class="auth-details">
        <div class="kv"><dt>Invited address</dt><dd>${escapeHtml(v.email)}</dd></div>
        ${clientRow}
        <div class="kv"><dt>Role</dt><dd>${escapeHtml(ROLE_LABEL[v.role])}</dd></div>
        <div class="kv"><dt>Invitation expires</dt><dd>${escapeHtml(formatDate(v.expiresAt))}</dd></div>
      </dl>
      ${googleButton(v.token)}
      <p class="auth-foot">Signing in with a different Google account will be refused — the
      invitation is bound to the address above.</p>
    </div>`);
}

/** Expired, revoked, consumed and never-existed are ONE page, deliberately:
 *  telling a stranger which of those a token is confirms the token was real.
 *  No Google button at all -- E2E-010 asserts there is nothing to click. */
export function renderInviteInvalid(): Response {
  return authPage("Invitation not valid", `<div class="auth-card" data-view="invite-invalid">
      <span class="auth-badge is-dead">Invitation</span>
      <h2>This invite is no longer valid</h2>
      <p class="auth-sub">This invitation has expired, been revoked, or already been used.</p>
      <p class="auth-foot">Ask an administrator to send you a new invitation.
      Links are single-use and expire seven days after they are issued.</p>
    </div>`);
}
