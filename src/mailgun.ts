// Mailgun HTTP delivery and the invite email (§4.8).
//
// One outbound call: the Mailgun messages API, form-encoded, HTTP Basic
// `api:<key>`. The credentials are WORKER SECRETS supplied at deploy time and
// are never present in CI -- an unset key or domain is therefore not a type
// error but a runtime `{ ok: false }` (R-4).
//
// A send failure is NOT fatal to the invite. The invite is a URL held in the
// table; mailing it is the convenient delivery, not the delivery itself. So
// `ok: false` here means "the admin has to hand the link over themselves",
// and src/invites.ts answers 200 with `email_sent: false` plus the link.
//
// The RAW invite token appears here and nowhere else: the table holds only its
// SHA-256 (INVITE-U-014). The email and the create-invite response are the two
// copies that exist.

import type { Env, Role } from "./types";

/** Overridden by `MAILGUN_API_BASE` for the sink stub in `e2e/stubs/mailgun.ts`;
 *  unset in production, the same wiring the fake IdP uses. */
const DEFAULT_API_BASE = "https://api.mailgun.net";

export interface InviteEmail {
  to: string;
  /** The accept URL, raw token and all. */
  link: string;
  invitedBy: string;
  role: Role;
  /** NULL for an admin invite -- it is not scoped to one client. */
  clientName: string | null;
  expiresAt: string;
}

/** `ok: false` covers every failure there is: unconfigured, 4xx, 5xx, or the
 *  fetch never completing. The caller treats all four identically: the invite
 *  stands, `email_sent: false` goes back to the admin screen, and the link is
 *  offered for copy-and-paste. A 4xx is still worth reporting in `detail` --
 *  it is the difference between a wrong key and a bad domain for whoever fixes
 *  the configuration. */
export interface SendResult {
  ok: boolean;
  detail?: string;
}

// ── The email ───────────────────────────────────────────────────────────────

const day = (iso: string): string => iso.slice(0, 10);

const scopeOf = (e: InviteEmail): string =>
  e.role === "admin" ? "every client" : (e.clientName ?? "your client");

export function inviteSubject(e: InviteEmail): string {
  return e.role === "admin"
    ? "You have been invited to Outbound Deck (admin)"
    : "You have been invited to Outbound Deck";
}

/** Plain text and HTML say the SAME three things -- who invited you, what you
 *  get access to, and that the link is single-use, dated and tied to one
 *  address. A recipient whose client strips HTML must not lose the warning. */
export function inviteText(e: InviteEmail): string {
  return [
    `${e.invitedBy} has invited you to Outbound Deck.`,
    "",
    `Access: ${scopeOf(e)}`,
    "",
    "Open this link and sign in with Google:",
    e.link,
    "",
    `The link can be used once, expires ${day(e.expiresAt)}, and works only`,
    `for ${e.to}.`,
  ].join("\n");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function inviteHtml(e: InviteEmail): string {
  const link = escapeHtml(e.link);
  return [
    `<p>${escapeHtml(e.invitedBy)} has invited you to Outbound Deck.</p>`,
    `<p>Access: ${escapeHtml(scopeOf(e))}</p>`,
    `<p><a href="${link}">Sign in with Google</a></p>`,
    `<p>${link}</p>`,
    `<p>The link can be used once, expires ${day(e.expiresAt)}, and works`,
    `only for ${escapeHtml(e.to)}.</p>`,
  ].join("\n");
}

// ── The send ────────────────────────────────────────────────────────────────

/** Never throws. Every failure shape is a `SendResult`, because the caller
 *  still holds a live invite row it must not lose to an exception, and the
 *  admin still needs an answer to act on (§4.8, as amended here). */
export async function sendInviteEmail(env: Env, email: InviteEmail): Promise<SendResult> {
  const key = env.MAILGUN_API_KEY;
  const domain = env.MAILGUN_DOMAIN;
  // Fails CLOSED. An empty string is as unset as undefined -- wrangler.toml
  // carries `""` placeholders and a deploy that forgot `wrangler secret put`
  // must refuse, not send to a domain called "".
  if (!key || !domain) return { ok: false, detail: "mailgun_unconfigured" };

  const form = new URLSearchParams({
    from: env.MAILGUN_FROM,
    to: email.to,
    subject: inviteSubject(email),
    text: inviteText(email),
    html: inviteHtml(email),
  });

  const base = env.MAILGUN_API_BASE || DEFAULT_API_BASE;
  let res: Response;
  try {
    res = await fetch(`${base}/v3/${domain}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`api:${key}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
  } catch (err) {
    return { ok: false, detail: `mailgun_unreachable: ${String(err).slice(0, 120)}` };
  }

  if (!res.ok) {
    // A 4xx and a 5xx are the same answer: nothing was delivered.
    const body = await res.text().catch(() => "");
    return { ok: false, detail: `mailgun_${res.status}: ${body.slice(0, 120)}` };
  }
  return { ok: true };
}

/** Admin diagnostic: ask Mailgun who we are, in both regions, READ-ONLY.
 *  Returns status codes and a short body — never the key, never a send. */
export async function probeMailgun(env: Env): Promise<{
  key_set: boolean; domain_set: boolean; domain: string | null;
  us: { status: number; body: string }; eu: { status: number; body: string };
  configured_base: string;
}> {
  const key = env.MAILGUN_API_KEY;
  const domain = env.MAILGUN_DOMAIN;
  const auth: Record<string, string> = key ? { Authorization: `Basic ${btoa(`api:${key}`)}` } : {};
  const hit = async (base: string) => {
    if (!key) return { status: 0, body: "no key" };
    try {
      const res = await fetch(`${base}/v3/domains?limit=1`, { headers: auth });
      const body = (await res.text().catch(() => "")).slice(0, 160);
      return { status: res.status, body };
    } catch (err) {
      return { status: -1, body: String(err).slice(0, 120) };
    }
  };
  const [us, eu] = await Promise.all([hit("https://api.mailgun.net"), hit("https://api.eu.mailgun.net")]);
  return {
    key_set: Boolean(key), domain_set: Boolean(domain), domain: domain ?? null,
    us, eu, configured_base: env.MAILGUN_API_BASE || DEFAULT_API_BASE,
  };
}
