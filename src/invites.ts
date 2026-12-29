// Issuing, listing and revoking invites (§4.8, §4.9). The REDEEM half lives in
// src/auth.ts and is reused here rather than respelled.
//
// ── Where this file departs from the spec: AUTH GAP-1 ──────────────────────
//
// §4.8 says a reissue REVOKES the outstanding invite, and separately that a
// Mailgun failure DELETES the invite row. Together they are a lockout: an
// admin clicks Resend during a Mailgun outage, the old invite is revoked, the
// new one is deleted, and the recipient holds zero working links with no way
// back. Worse, delete-on-failure makes a mail outage a total inability to
// onboard anybody.
//
// So: the invite is issued, the send is ATTEMPTED, and the row stands either
// way. A send failure is reported on the response (`email_sent: false`, plus
// `email_detail` for diagnostics) and the link is handed back so the admin can
// pass it on by hand. Nothing is rolled back, so nobody ends up with zero
// valid invites because Mailgun was having a bad minute (INVITE-U-012,
// INVITE-E2E-007). Older pending invites are superseded only after the new row
// exists, never before.
//
// The token is 256 bits of CSPRNG and only its SHA-256 reaches the table, so
// the email and this response are the only two copies that exist
// (INVITE-U-014).

import type { Env, Role, SdrUser } from "./types";
import { INVITE_TTL_DAYS } from "./types";
import { isoIn, randomToken, sha256Hex } from "./crypto";
import { sendInviteEmail } from "./mailgun";
import { findLiveInvite } from "./auth";
import { renderInvite, renderInviteInvalid } from "./authpage";

const DAY_MS = 86_400_000;
export const INVITE_TTL_MS = INVITE_TTL_DAYS * DAY_MS;

/** Admin invites can be limited to the company's own domain (§4.8): the
 *  ADMIN_EMAIL_DOMAIN var, "example.com" or "@example.com". Blank = any. */
function adminEmailAllowed(env: Env, email: string): boolean {
  const domain = (env.ADMIN_EMAIL_DOMAIN ?? "").trim().toLowerCase().replace(/^@/, "");
  return domain === "" || email.endsWith(`@${domain}`);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): Response =>
  json({ ok: false, error, ...extra }, status);

/** §4.8 wants a specific `403 admin_required`, distinct from the session
 *  gate's 401 in src/index.ts -- which is why the check is here and not in the
 *  router (INVITE-U-001/002/003/004). Every route in this file calls it
 *  FIRST, before reading a body or touching a row. */
function adminOnly(user: SdrUser): Response | null {
  return user.role === "admin" ? null : refuse(403, "admin_required");
}

// ── Validation ──────────────────────────────────────────────────────────────

interface InviteDraft {
  email: string;
  role: Role;
  client_id: number | null;
}

/** A `Response` is a refusal; anything else is the validated draft. The email
 *  is LOWERCASED here, once, so the stored address matches the one the link is
 *  sent to and `sdr_users.email COLLATE NOCASE` finds it (INVITE-U-008). */
async function validate(env: Env, body: unknown): Promise<Response | InviteDraft> {
  const b = (body ?? {}) as Record<string, unknown>;

  const rawEmail = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rawEmail)) return refuse(400, "invalid_email");

  const role: Role = b.role === undefined ? "member" : (b.role as Role);
  if (role !== "admin" && role !== "member") return refuse(400, "invalid_role");

  if (role === "admin") {
    if (!adminEmailAllowed(env, rawEmail)) {
      return refuse(400, "admin_email_domain");
    }
    // An admin is NOT scoped to a client, so a client_id in the body is
    // dropped rather than stored (INVITE-U-013). 0001's CHECK permits a NULL
    // here only for role = 'admin'; storing one anyway would make the row
    // claim a tenant boundary the admin does not actually have.
    return { email: rawEmail, role, client_id: null };
  }

  // §4.8's error string, verbatim -- the admin screen shows it.
  const clientId = typeof b.client_id === "number" ? b.client_id : Number.NaN;
  if (!Number.isInteger(clientId) || clientId <= 0) return refuse(400, "client_id required");

  const client = await env.DB.prepare("SELECT id FROM sdr_clients WHERE id = ?")
    .bind(clientId)
    .first<{ id: number }>();
  // Caught here rather than at the foreign key: an invite bound to a client
  // that does not exist is a link whose recipient signs in scoped to nothing.
  if (!client) return refuse(400, "unknown_client");

  return { email: rawEmail, role, client_id: clientId };
}

// ── POST /api/invites ───────────────────────────────────────────────────────

interface LiveInvite {
  id: number;
  role: Role;
  client_id: number | null;
}

/** The outstanding invite for this address, if the recipient is holding one
 *  that still works. An EXPIRED pending row is deliberately not one: reissuing
 *  over it is an ordinary first-time issue, because there is nothing left to
 *  lose (INVITE-U-019). */
async function liveInviteFor(env: Env, email: string): Promise<LiveInvite | null> {
  return env.DB.prepare(
    `SELECT id, role, client_id FROM sdr_invites
      WHERE email = ? AND status = 'pending' AND expires_at > ?
      ORDER BY id DESC LIMIT 1`,
  )
    .bind(email, new Date().toISOString())
    .first<LiveInvite>();
}

export async function handleCreateInvite(
  request: Request,
  env: Env,
  user: SdrUser,
): Promise<Response> {
  const denied = adminOnly(user);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse(400, "invalid_json");
  }

  const draft = await validate(env, body);
  if (draft instanceof Response) return draft;

  // §4.8: an address that already signs in does not need an invite, and
  // issuing one would hand a second route into an existing account.
  const existing = await env.DB.prepare("SELECT status FROM sdr_users WHERE email = ?")
    .bind(draft.email)
    .first<{ status: string }>();
  if (existing?.status === "active") return refuse(409, "already_a_user");

  // A DISABLED row is not an absent one, and treating it as one is a trap.
  // The link would WORK: the invite is consumed on acceptance, and
  // createInvitedUser()'s ON CONFLICT deliberately leaves `status` alone --
  // so the session gate (`u.status = 'active'`) then refuses the account the
  // acceptance just re-bound, and the next sign-in is a bare 403 not_invited
  // with the token already spent. v1 has no re-enable route, so nobody can
  // rescue them. Refusing HERE costs the admin one clear error instead.
  if (existing?.status === "disabled") return refuse(409, "user_disabled");

  // An invite binds to exactly ONE client for its whole life. Re-scoping an
  // outstanding invite by POSTing a different client_id would change what a
  // link already sitting in someone's inbox grants -- revoke it and issue a
  // new one instead, which is two deliberate actions (INVITE-U-021).
  const live = await liveInviteFor(env, draft.email);
  if (live && (live.role !== draft.role || live.client_id !== draft.client_id)) {
    return refuse(409, "invite_rebind_refused", {
      detail: "revoke the outstanding invite before inviting to a different client or role",
    });
  }

  return issueAndSend(env, user, draft, live);
}

/** The invite lifecycle in order, and the whole point of this function:
 *
 *    1. insert the invite                 (it is live the moment it exists)
 *    2. try to email the link             (a convenience, not the deliverable)
 *    3. revoke what came before           (ALWAYS -- the new row is live
 *                                          whether or not the mail went out)
 *    4. answer with `email_sent` and the link, so a failed send is something
 *       the admin can act on instead of a dead end
 *
 *  Step 3 must not move above step 1: revoking first and failing to write the
 *  replacement leaves the recipient with nothing, which is the lockout this
 *  ordering exists to prevent (INVITE-U-012). */
async function issueAndSend(
  env: Env,
  user: SdrUser,
  draft: InviteDraft,
  live: LiveInvite | null,
): Promise<Response> {
  const token = randomToken();
  const expiresAt = isoIn(INVITE_TTL_MS);
  const inserted = await env.DB.prepare(
    `INSERT INTO sdr_invites (email, token_hash, role, client_id, invited_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      draft.email,
      await sha256Hex(token),
      draft.role,
      draft.client_id,
      user.email,
      expiresAt,
    )
    .run();
  const inviteId = Number(inserted.meta.last_row_id);

  const clientName =
    draft.client_id === null
      ? null
      : ((
          await env.DB.prepare("SELECT name FROM sdr_clients WHERE id = ?")
            .bind(draft.client_id)
            .first<{ name: string }>()
        )?.name ?? null);

  // The link is the deliverable; the email is only the convenient way to
  // deliver it. So the raw token comes back on the response and the admin can
  // pass the URL on by whatever channel they already use. This is also the
  // only place the raw token can come from -- the table holds the hash
  // (INVITE-U-014).
  const link = `${env.APP_BASE_URL}/invite/${token}`;

  const sent = await sendInviteEmail(env, {
    to: draft.email,
    link,
    invitedBy: user.email,
    role: draft.role,
    clientName,
    expiresAt,
  });

  // A failed send does NOT roll the invite back, and that is deliberate. The
  // invite is a URL; mailing it is a convenience. An outage at Mailgun must
  // not be an outage at Outbound Deck, so the row stands and the response says
  // `email_sent: false` with the link attached for the admin to hand over.
  // (This replaces §4.8's delete-on-failure, which turned a mail outage into
  // an inability to onboard anybody at all. AUTH GAP-1's ordering only existed
  // to stop that rule destroying the invite somebody already held; with the
  // row kept, there is nothing to destroy.)

  // The old one dies either way -- and every EARLIER pending row for this
  // address with it, in one statement, so two admins inviting the same person
  // at the same moment converge on one live invite rather than two
  // (INVITE-U-020). Expiry is not in the WHERE: an already-dead pending row
  // is superseded too.
  //
  // `id <` and NOT `id <>`. With `<>` two concurrent issues revoke each
  // OTHER's row and the recipient is left holding nothing -- the same lockout
  // this file exists to prevent, arrived at from the other direction. `<` is
  // ordered, so the highest id always survives whichever way the two
  // statements interleave.
  const superseded = await env.DB.prepare(
    "UPDATE sdr_invites SET status = 'revoked' WHERE email = ? AND status = 'pending' AND id < ?",
  )
    .bind(draft.email, inviteId)
    .run();

  return json({
    ok: true,
    reissued: live !== null || (superseded.meta.changes ?? 0) > 0,
    // true  -> Mailgun took it and the recipient has mail.
    // false -> nothing was mailed. The invite is still live and `invite.link`
    //          is the URL to copy. `email_detail` says why, for whoever is
    //          fixing the mail configuration.
    email_sent: sent.ok,
    ...(sent.ok ? {} : { email_detail: sent.detail ?? "unknown" }),
    invite: {
      id: inviteId,
      email: draft.email,
      role: draft.role,
      client_id: draft.client_id,
      expires_at: expiresAt,
      link,
    },
  });
}

// ── GET /api/invites ────────────────────────────────────────────────────────

interface InviteListRow {
  id: number;
  email: string;
  role: Role;
  client_id: number | null;
  client_name: string | null;
  invited_by: string;
  status: string;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

/** `?status=`. DEFAULTS TO `pending`, which is what this route did before the
 *  parameter existed -- every caller that does not ask gets exactly the list
 *  it got yesterday.
 *
 *  `expired` is deliberately NOT one of these. It is DERIVED from expires_at
 *  and never stored (GAP-3, INVITE-U-018), so it is not a value the WHERE
 *  clause could filter on; an expired row IS a stored `pending` one and comes
 *  back under `?status=pending`, reported as `expired`. A filter value that
 *  silently meant something different in the query from what it means in the
 *  response is the kind of thing that reads as a data bug for months. */
const STATUS_FILTERS = ["pending", "consumed", "revoked", "all"] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

function isStatusFilter(v: string): v is StatusFilter {
  return (STATUS_FILTERS as readonly string[]).includes(v);
}

export async function handleListInvites(env: Env, user: SdrUser, url: URL): Promise<Response> {
  const denied = adminOnly(user);
  if (denied) return denied;

  const raw = url.searchParams.get("status");
  const filter = raw === null || raw === "" ? "pending" : raw;
  // A 400 rather than a silent fallback to the default. This parameter decides
  // WHICH ROWS THE ADMIN IS SHOWN: a typo that quietly answered `pending`
  // would show them a short list and let them conclude nobody had accepted,
  // which is the exact question this parameter exists to answer.
  if (!isStatusFilter(filter)) {
    return refuse(400, "invalid_status", { allowed: STATUS_FILTERS });
  }

  // The columns are named ONE BY ONE on purpose. `SELECT *` here would put
  // `token_hash` on the wire the day someone adds a field to the screen
  // (INVITE-U-010) -- the raw token lives only in the email, and its hash has
  // no business leaving the database either.
  // `consumed_at` is new on this payload and is the whole point of
  // `?status=consumed`: "did they accept yet" is immediately followed by
  // "when", and the row already held the answer.
  const select = `SELECT i.id, i.email, i.role, i.client_id, c.name AS client_name,
                i.invited_by, i.status, i.expires_at, i.consumed_at, i.created_at
           FROM sdr_invites i
           LEFT JOIN sdr_clients c ON c.id = i.client_id`;
  const order = "ORDER BY i.created_at DESC, i.id DESC";

  const stmt =
    filter === "all"
      ? env.DB.prepare(`${select} ${order}`)
      : env.DB.prepare(`${select} WHERE i.status = ? ${order}`).bind(filter);

  const rows = (await stmt.all<InviteListRow>()).results ?? [];

  const now = new Date().toISOString();
  return json({
    ok: true,
    status: filter,
    invites: rows.map((r) => ({
      ...r,
      // GAP-3: 'expired' is DERIVED, never stored. A status column that said
      // 'expired' would need a cron to stay truthful, and would be a lie for
      // however long the cron was behind (INVITE-U-018).
      //
      // Only a PENDING row can derive to `expired`. Before `?status=` this
      // guard was unnecessary because the WHERE made every row pending;
      // without it now, a consumed invite whose expiry has passed -- which is
      // most of them, since accepting does not move expires_at -- would be
      // reported as `expired` and the accepted row would disappear again from
      // the other direction.
      status: r.status === "pending" && r.expires_at <= now ? "expired" : r.status,
    })),
  });
}

// ── DELETE /api/invites/:id ─────────────────────────────────────────────────

export async function handleRevokeInvite(
  env: Env,
  user: SdrUser,
  inviteId: number,
): Promise<Response> {
  const denied = adminOnly(user);
  if (denied) return denied;

  // Marked revoked, never deleted: the row is the record of who invited whom
  // (INVITE-U-009). `status = 'pending'` in the WHERE is what makes a consumed
  // invite unreachable from this route.
  const res = await env.DB.prepare(
    "UPDATE sdr_invites SET status = 'revoked' WHERE id = ? AND status = 'pending'",
  )
    .bind(inviteId)
    .run();
  if ((res.meta.changes ?? 0) === 1) return json({ ok: true, revoked: true });

  const row = await env.DB.prepare("SELECT status FROM sdr_invites WHERE id = ?")
    .bind(inviteId)
    .first<{ status: string }>();
  if (!row) return refuse(404, "not_found");
  // An accepted invite is history, not a live grant: revoking it would imply
  // the account it created is being taken away, which this route cannot do
  // (INVITE-U-017). Disabling the USER is the action that was wanted.
  if (row.status === "consumed") return refuse(409, "invite_already_consumed");
  // Already revoked. Idempotent, because two admins clicking Revoke is not an
  // error condition.
  return json({ ok: true, revoked: false });
}

// ── GET /invite/:token — THE ONE PUBLIC ROUTE IN THIS FILE (4.9) ────────────
// Everything above is admin-gated. This is not: it is the page the recipient
// opens straight out of their inbox, before they have any session at all.
//
// Server-rendered because the token decides what may be drawn. A live token
// names the inviter, the client and the role; a dead one must render "no
// longer valid" with NO Google button, because there is nothing to click that
// could succeed (E2E-010). Expired, revoked, consumed and never-existed are
// deliberately ONE page: distinguishing them tells a stranger which tokens
// were real.

export async function handleInvitePage(env: Env, rawToken: string): Promise<Response> {
  const invite = await findLiveInvite(env, rawToken);
  if (!invite) return renderInviteInvalid();

  // One enrichment query for the two display names the card shows. `invited_by`
  // is an email address, so the inviter's name is a LEFT JOIN that falls back
  // to the address -- an admin who has never signed in has no name row yet,
  // and "someone@westpeak.example invited you" still reads correctly.
  const names = await env.DB.prepare(
    `SELECT c.name AS client_name, u.name AS inviter_name
       FROM sdr_invites i
       LEFT JOIN sdr_clients c ON c.id = i.client_id
       LEFT JOIN sdr_users   u ON u.email = i.invited_by
      WHERE i.id = ?`,
  )
    .bind(invite.id)
    .first<{ client_name: string | null; inviter_name: string | null }>();

  return renderInvite({
    email: invite.email,
    role: invite.role,
    clientName: names?.client_name ?? null,
    inviter: names?.inviter_name ?? invite.invited_by,
    expiresAt: invite.expires_at,
    token: rawToken,
  });
}
