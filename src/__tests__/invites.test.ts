// INVITE-U-001 .. INVITE-U-021: issuing, listing and revoking invites.
//
// Everything runs through the REAL router, the REAL migrations and the REAL
// Mailgun send path -- the sink in e2e/stubs/mailgun.ts answers the HTTP call,
// so the Basic auth header, the form encoding and the status handling are all
// exercised without a credential.
//
// INVITE-U-012 is the one that matters: it fails against §4.8 as written, and
// passes only because a reissue revokes the old invite AFTER the replacement
// is confirmed sent (AUTH GAP-1).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, MAILGUN_DOMAIN, MAILGUN_KEY, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { sha256Hex } from "../crypto";

let h: AuthHarness;
let adminId: number;
let admin: string;

const ADMIN_EMAIL = "toby@westpeak.example";
const INVITEE = "dana@acme.com";
const DAY_MS = 86_400_000;

beforeEach(async () => {
  h = await createAuthHarness();
  adminId = await h.seedUser({ email: ADMIN_EMAIL, role: "admin", client_id: null });
  admin = await h.sessionFor(adminId);
});

afterEach(async () => {
  await h.dispose();
});

const create = (body: unknown, cookie: string | null = admin) =>
  h.api("POST", "/api/invites", { cookie, body });

const list = (cookie: string | null = admin) => h.api("GET", "/api/invites", { cookie });

const revoke = (id: number, cookie: string | null = admin) =>
  h.api("DELETE", `/api/invites/${id}`, { cookie });

const member = { email: INVITEE, client_id: CLIENT_ID, role: "member" };

/** A member's session, for the guard cases. */
async function asMember(): Promise<string> {
  const id = await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID });
  return h.sessionFor(id);
}

describe("who may touch the invite routes", () => {
  it("INVITE-U-001: a member cannot send invites", async () => {
    const res = await create(member, await asMember());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: "forbidden_page" });
    // Refused BEFORE anything happened: no row, and no email.
    expect(await h.invites()).toHaveLength(0);
    expect(h.mailgun.messages).toHaveLength(0);
  });

  it("INVITE-U-002: a member cannot list invites", async () => {
    await h.seedInvite({ email: INVITEE });
    const res = await list(await asMember());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: "forbidden_page" });
  });

  it("INVITE-U-003: a member cannot revoke an invite", async () => {
    const { id } = await h.seedInvite({ email: INVITEE });
    const res = await revoke(id, await asMember());
    expect(res.status).toBe(403);
    expect((await h.invites())[0].status).toBe("pending");
  });

  it("INVITE-U-004: a signed-out visitor is refused on every invite route", async () => {
    const { id } = await h.seedInvite({ email: INVITEE });
    for (const res of [await create(member, null), await list(null), await revoke(id, null)]) {
      // 401 from the gate, NOT 403: unauthenticated and not-an-admin are
      // different answers, and the gate never reaches the handler.
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: "unauthenticated" });
    }
    expect((await h.invites())[0].status).toBe("pending");
    expect(h.mailgun.messages).toHaveLength(0);
  });
});

describe("what may be invited, as what", () => {
  it("INVITE-U-005: a member invite must name a client", async () => {
    const res = await create({ email: INVITEE, role: "member" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("client_id required");
    expect(await h.invites()).toHaveLength(0);
    expect(h.mailgun.messages).toHaveLength(0);
  });

  it("a client_id that names no tenant is refused before the invite is written", async () => {
    const res = await create({ email: INVITEE, role: "member", client_id: 999999 });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("unknown_client");
    expect(await h.invites()).toHaveLength(0);
  });

  it("AUTH-U-008: an admin invite can only go to an @westpeak.example address", async () => {
    const res = await create({ email: "outsider@acme.com", role: "admin" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("admin_email_domain");
    expect(await h.invites()).toHaveLength(0);
  });

  it("INVITE-U-013: an admin invite is not scoped to a client", async () => {
    // A client_id in the body is DROPPED, not stored: an admin sees every
    // client, and a row claiming one would be a tenant boundary that is not
    // real. 0001's CHECK allows the NULL only for role = 'admin'.
    const res = await create({ email: "sam@westpeak.example", role: "admin", client_id: CLIENT_ID });
    expect(res.status).toBe(200);
    const [row] = await h.invites();
    expect(row.role).toBe("admin");
    expect(row.client_id).toBeNull();
  });

  it("INVITE-U-006: inviting someone who already has an account is refused", async () => {
    await h.seedUser({ email: INVITEE, role: "member", client_id: CLIENT_ID });
    const res = await create(member);
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toBe("already_a_user");
    expect(await h.invites()).toHaveLength(0);
    expect(h.mailgun.messages).toHaveLength(0);
  });

  it("inviting a DISABLED user is refused before anything is consumed", async () => {
    // Without this the invite is issued, the link works, the token is spent
    // on acceptance -- and the recipient is then refused by the session gate
    // forever, because nothing re-enables the row.
    await h.seedUser({ email: INVITEE, role: "member", client_id: CLIENT_ID, status: "disabled" });
    const res = await create(member);
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toBe("user_disabled");
    expect(await h.invites()).toHaveLength(0);
    expect(h.mailgun.messages).toHaveLength(0);
  });

  it("a body that is not JSON is a 400, not a 500", async () => {
    const res = await create("{not json");
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("invalid_json");
  });
});

describe("the invite that gets issued, and the email that carries it", () => {
  it("INVITE-U-007: a new invite expires exactly 7 days out", async () => {
    const before = Date.now();
    const res = await create(member);
    expect(res.status).toBe(200);
    const [row] = await h.invites();
    const expires = Date.parse(String(row.expires_at));
    // A window rather than an equality: the clock moves between the two
    // lines. Wide enough not to flake, tight enough that 6 or 8 days fails.
    expect(expires).toBeGreaterThanOrEqual(before + 7 * DAY_MS - 5_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 5_000);
  });

  it("INVITE-U-008: an invite records who sent it, and stores the address lowercased", async () => {
    const res = await create({ ...member, email: "Dana.Okafor@ACME.com" });
    expect(res.status).toBe(200);
    const [row] = await h.invites();
    expect(row.email).toBe("dana.okafor@acme.com");
    expect(row.invited_by).toBe(ADMIN_EMAIL);
    expect(row.status).toBe("pending");
    expect(row.consumed_at).toBeNull();
    // Sent to the lowercased address too, not to whatever the form had.
    expect(h.mailgun.last()?.to).toBe("dana.okafor@acme.com");
  });

  it("INVITE-U-014: the invite email carries the only copy of the raw token", async () => {
    const res = await create(member);
    const link = h.mailgun.lastLink();
    expect(link).toMatch(/^https:\/\/outbound-deck\.test\/invite\//);
    const token = link!.split("/invite/")[1];

    // The same URL comes back on the response, so an admin can hand it over
    // without the email. Both are the one token; neither is stored anywhere.
    const body = await res.json() as { email_sent: boolean; invite: { link: string } };
    expect(body.email_sent).toBe(true);
    expect(body.invite.link).toBe(link);

    const [row] = await h.invites();
    // The table holds the HASH. The raw token exists in the email, in the
    // response, and in the recipient's inbox -- nowhere a database dump could
    // reach.
    expect(row.token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(row)).not.toContain(token);

    // And it actually works: the token out of the email signs the invitee in.
    const signedIn = await h.signIn({ email: INVITEE, sub: "g-dana" }, token);
    expect(signedIn.status).toBe(302);
    expect((await h.invites())[0].status).toBe("consumed");
  });
});

describe("Mailgun", () => {
  it("INVITE-U-015: the outbound Mailgun request is addressed and formed correctly", async () => {
    await create(member);
    const sent = h.mailgun.last()!;
    // The sink refuses a wrong domain or a wrong key before recording
    // anything, so a recorded message already proves both -- asserted here
    // anyway so a change to either is a failure that NAMES the field.
    expect(sent.domain).toBe(MAILGUN_DOMAIN);
    expect(sent.apiKey).toBe(MAILGUN_KEY);
    expect(sent.from).toBe("Outbound Deck <notifications@test>");
    expect(sent.to).toBe(INVITEE);
    expect(sent.subject).toContain("Outbound Deck");
    // Text and HTML say the same things: a client that strips HTML must not
    // lose the inviter, the link, or the single-use warning.
    for (const body of [sent.text, sent.html]) {
      expect(body).toContain(ADMIN_EMAIL);
      expect(body).toContain(h.mailgun.lastLink()!);
      expect(body).toContain("once");
    }
  });

  it("INVITE-U-011: with Mailgun unconfigured, the invite is still created and the link is returned", async () => {
    // A deploy that forgot `wrangler secret put`. Empty string counts as
    // unset -- wrangler.toml carries "" placeholders.
    h.env.MAILGUN_API_KEY = "";
    const res = await create(member);
    // 200, not 502. The invite is a URL and the URL is in the response; the
    // email is only the convenient delivery, so a broken mail configuration
    // must not be a broken invite (this replaces §4.8's delete-on-failure).
    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean; email_sent: boolean; email_detail: string; invite: { link: string };
    };
    expect(body.ok).toBe(true);
    expect(body.email_sent).toBe(false);
    expect(body.email_detail).toBe("mailgun_unconfigured");

    // The row survives, and the link handed back is that row's token.
    const rows = await h.invites();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    const token = body.invite.link.split("/invite/")[1];
    expect(rows[0].token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(rows)).not.toContain(token);

    // And it is a real invitation: the admin passing it on by hand works.
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, token)).status).toBe(302);
  });

  it.each([400, 401, 429, 500, 503])(
    "INVITE-U-016: Mailgun answering %i does not fail the invite",
    async (status) => {
      h.mailgun.failNext(status);
      const res = await create(member);
      expect(res.status).toBe(200);
      const body = await res.json() as {
        email_sent: boolean; email_detail: string; invite: { link: string };
      };
      expect(body.email_sent).toBe(false);
      expect(body.email_detail).toContain(`mailgun_${status}`);
      // A 4xx is not "their fault, so fine" -- it is still mail nobody got,
      // which is why it is reported. It is no longer fatal to the invite.
      expect(h.mailgun.messages).toHaveLength(0);
      const rows = await h.invites();
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).toBe(await sha256Hex(body.invite.link.split("/invite/")[1]));
    },
  );
});

describe("reissuing, and the lockout AUTH GAP-1 closed", () => {
  it("AUTH-U-007: re-inviting someone who has a pending invite replaces it", async () => {
    const first = await create(member);
    expect((await first.json() as { reissued: boolean }).reissued).toBe(false);
    const firstToken = h.mailgun.lastLink()!.split("/invite/")[1];

    const second = await create(member);
    expect(second.status).toBe(200);
    expect((await second.json() as { reissued: boolean }).reissued).toBe(true);

    const rows = await h.invites();
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe("revoked");
    expect(rows[1].status).toBe("pending");
    // The superseded link is dead the moment the new one is in the inbox.
    const dead = await h.signIn({ email: INVITEE, sub: "g-dana" }, firstToken);
    expect(dead.status).toBe(403);
  });

  it("INVITE-U-012: a failed resend leaves exactly one working invite — the new one", async () => {
    // The person is holding a working invite.
    await create(member);
    const heldToken = h.mailgun.lastLink()!.split("/invite/")[1];
    const [held] = await h.invites();

    // Mailgun is having a bad minute and the admin clicks Resend.
    h.mailgun.failAlways(503);
    const res = await create(member);
    // The resend SUCCEEDS as an invite and fails only as an email.
    expect(res.status).toBe(200);
    const body = await res.json() as {
      email_sent: boolean; email_detail: string; invite: { link: string };
    };
    expect(body.email_sent).toBe(false);
    expect(body.email_detail).toContain("mailgun_503");

    // One live invite, and it is the NEW one: the old row is superseded. The
    // recipient is not stranded either way, so the admin is never told to
    // chase a link that has been revoked.
    const pending = (await h.invites()).filter((r) => r.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0].id).not.toBe(held.id);

    // The link handed back on the response is the working one. THIS is the
    // assertion the whole change exists for: mail is broken and the admin can
    // still onboard the person.
    const freshToken = body.invite.link.split("/invite/")[1];
    expect(pending[0].token_hash).toBe(await sha256Hex(freshToken));
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, freshToken)).status).toBe(302);

    // And the superseded one is dead, as after any reissue.
    const dead = await h.signIn({ email: INVITEE, sub: "g-dana" }, heldToken);
    expect(dead.status).toBe(403);
  });
});

describe("recovering, and the shapes reissue must not silently change", () => {
  it("INVITE-E2E-007 (unit half): once Mailgun recovers, retrying works and the old invite dies", async () => {
    await create(member);
    const heldToken = h.mailgun.lastLink()!.split("/invite/")[1];
    h.mailgun.failAlways(503);
    const failed = await create(member);
    expect(failed.status).toBe(200);
    expect((await failed.json() as { email_sent: boolean }).email_sent).toBe(false);

    h.mailgun.recover();
    const res = await create(member);
    expect(res.status).toBe(200);
    const body = await res.json() as { reissued: boolean; email_sent: boolean };
    expect(body.reissued).toBe(true);
    expect(body.email_sent).toBe(true);

    // Exactly one live invite, and it is the NEW one.
    const pending = (await h.invites()).filter((r) => r.status === "pending");
    expect(pending).toHaveLength(1);
    const freshToken = h.mailgun.lastLink()!.split("/invite/")[1];
    expect(freshToken).not.toBe(heldToken);
    expect(pending[0].token_hash).toBe(await sha256Hex(freshToken));
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, freshToken)).status).toBe(302);
  });

  it("INVITE-U-019: resending an expired invite issues a fresh 7-day link", async () => {
    const { id } = await h.seedInvite({
      email: INVITEE,
      client_id: CLIENT_ID,
      expires_at: new Date(Date.now() - DAY_MS).toISOString(),
    });
    const res = await create(member);
    expect(res.status).toBe(200);

    const rows = await h.invites();
    const fresh = rows.find((r) => r.id !== id)!;
    expect(fresh.status).toBe("pending");
    expect(Date.parse(String(fresh.expires_at))).toBeGreaterThan(Date.now() + 6 * DAY_MS);
    // The expired row is superseded rather than left pending, so the list
    // does not accumulate dead rows for one address.
    expect(rows.find((r) => r.id === id)!.status).toBe("revoked");
  });

  it("INVITE-U-021: the client an invite binds to cannot be changed on the way in", async () => {
    await h.env.DB.prepare("INSERT INTO sdr_clients (id, name) VALUES (584, 'Acme')").run();
    await create(member);
    const [held] = await h.invites();

    // Re-scoping an outstanding invite would change what a link already in
    // someone's inbox grants. Revoke first, then invite -- two actions.
    const res = await create({ ...member, client_id: 584 });
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toBe("invite_rebind_refused");

    const after = await h.invites();
    expect(after).toHaveLength(1);
    expect(after[0].client_id).toBe(held.client_id);
    expect(after[0].status).toBe("pending");
    expect(h.mailgun.messages).toHaveLength(1);
  });
});

describe("listing and revoking", () => {
  it("INVITE-U-010: the invites list returns what the screen needs and never a token", async () => {
    await create(member);
    const res = await list();
    expect(res.status).toBe(200);
    const body = await res.json() as { invites: Record<string, unknown>[] };
    expect(body.invites).toHaveLength(1);
    const [row] = body.invites;
    expect(row).toMatchObject({
      email: INVITEE,
      role: "member",
      client_id: CLIENT_ID,
      client_name: "Westpeak",
      invited_by: ADMIN_EMAIL,
      status: "pending",
    });
    expect(row.expires_at).toBeTruthy();
    expect(row.created_at).toBeTruthy();
    // Neither the raw token nor its hash leaves the database.
    const serialised = JSON.stringify(body);
    expect(serialised).not.toContain("token");
    expect(serialised).not.toContain((await h.invites())[0].token_hash);
  });

  it("INVITE-U-018: an invite past its expiry shows as Expired in the list", async () => {
    await h.seedInvite({
      email: INVITEE,
      client_id: CLIENT_ID,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const body = await (await list()).json() as { invites: { status: string }[] };
    // Derived on read (GAP-3). The stored status is still 'pending' -- a
    // stored 'expired' would need a cron to stay truthful.
    expect(body.invites[0].status).toBe("expired");
    expect((await h.invites())[0].status).toBe("pending");
  });

  // ── ?status= ───────────────────────────────────────────────────────────
  // Before this parameter existed the route hardcoded WHERE status =
  // 'pending', so mockup F's green "Accepted" row was literally unrenderable
  // and an admin had no way to answer "did they accept yet" at all.

  /** One invite in each of the three stored states, plus an expired one. */
  async function seedEveryState(): Promise<void> {
    await h.seedInvite({ email: "pending@acme.com", client_id: CLIENT_ID });
    await h.seedInvite({ email: "accepted@acme.com", client_id: CLIENT_ID, status: "consumed" });
    await h.seedInvite({ email: "revoked@acme.com", client_id: CLIENT_ID, status: "revoked" });
    await h.seedInvite({
      email: "expired@acme.com",
      client_id: CLIENT_ID,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
  }

  const listed = async (qs = "") => {
    const res = await h.api("GET", `/api/invites${qs}`, { cookie: admin });
    const body = (await res.json()) as { invites?: { email: string; status: string }[] };
    // `invites` is absent on a refusal, which the 400 case asserts on.
    const rows = body.invites ?? [];
    return { res, body, rows, emails: rows.map((r) => r.email).sort() };
  };

  it("defaults to pending, so every caller that does not ask sees yesterday's list", async () => {
    await seedEveryState();
    const { emails } = await listed();
    // The expired one is a STORED 'pending' row (GAP-3), so it belongs here.
    expect(emails).toEqual(["expired@acme.com", "pending@acme.com"]);
  });

  it("?status=consumed answers the question the screen could not ask", async () => {
    await seedEveryState();
    const { rows } = await listed("?status=consumed");
    expect(rows.map((r) => r.email)).toEqual(["accepted@acme.com"]);
    expect(rows[0].status).toBe("consumed");
  });

  it("a consumed invite whose expiry has passed is still 'consumed', not 'expired'", async () => {
    // Accepting does not move expires_at, so MOST consumed invites are past
    // it. Deriving 'expired' from the timestamp alone -- which is what the
    // pending-only WHERE used to make safe -- would hide the accepted row all
    // over again, from the other direction.
    await h.seedInvite({
      email: "accepted@acme.com",
      client_id: CLIENT_ID,
      status: "consumed",
      expires_at: new Date(Date.now() - 86_400_000).toISOString(),
    });
    const { rows } = await listed("?status=consumed");
    expect(rows[0].status).toBe("consumed");
  });

  it("?status=revoked and ?status=all each return exactly their set", async () => {
    await seedEveryState();
    expect((await listed("?status=revoked")).emails).toEqual(["revoked@acme.com"]);
    expect((await listed("?status=all")).emails).toEqual([
      "accepted@acme.com",
      "expired@acme.com",
      "pending@acme.com",
      "revoked@acme.com",
    ]);
  });

  it("carries consumed_at, so the screen can say WHEN they accepted", async () => {
    await h.seedInvite({ email: "accepted@acme.com", client_id: CLIENT_ID, status: "consumed" });
    const { rows } = await listed("?status=consumed");
    expect((rows[0] as unknown as { consumed_at: string }).consumed_at).toBeTruthy();
  });

  it("an unknown status is a 400, NOT a silent fallback to pending", async () => {
    await seedEveryState();
    // A typo that quietly answered `pending` would show a short list and let
    // the admin conclude nobody had accepted -- the exact wrong answer to the
    // exact question this parameter exists for.
    const { res, body } = await listed("?status=accepted");
    expect(res.status).toBe(400);
    // Names the values it WOULD have accepted -- "accepted" is the obvious
    // guess for the consumed filter and it is not one of them.
    expect(body).toMatchObject({
      ok: false,
      error: "invalid_status",
      allowed: ["pending", "consumed", "revoked", "all"],
    });
  });

  it("an EMPTY status= is the default rather than an error", async () => {
    await seedEveryState();
    expect((await listed("?status=")).emails).toEqual(["expired@acme.com", "pending@acme.com"]);
  });

  it("a member is still refused, whatever they ask for", async () => {
    const res = await h.api("GET", "/api/invites?status=all", { cookie: await asMember() });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: "forbidden_page" });
  });

  it("INVITE-U-009: revoking an invite marks it revoked rather than erasing it", async () => {
    await create(member);
    const [before] = await h.invites();
    const token = h.mailgun.lastLink()!.split("/invite/")[1];

    const res = await revoke(Number(before.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: true });

    // The row survives: it is the record of who invited whom.
    const [after] = await h.invites();
    expect(after.status).toBe("revoked");
    expect(after.token_hash).toBe(before.token_hash);
    expect(after.invited_by).toBe(ADMIN_EMAIL);
    // And the link in the inbox is dead immediately.
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, token)).status).toBe(403);
    // A revoked invite is not a pending one, so the screen stops showing it.
    expect((await (await list()).json() as { invites: unknown[] }).invites).toHaveLength(0);
  });
});

describe("revoking the rows that are not pending, and two admins at once", () => {
  it("INVITE-U-017: revoking an already-accepted invite does not disturb the user it created", async () => {
    await create(member);
    const token = h.mailgun.lastLink()!.split("/invite/")[1];
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, token)).status).toBe(302);
    const [invite] = await h.invites();
    const usersBefore = await h.users();

    const res = await revoke(Number(invite.id));
    // An accepted invite is history, not a live grant. Taking the account
    // away is disabling the USER, which this route cannot do.
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toBe("invite_already_consumed");

    const [after] = await h.invites();
    expect(after.status).toBe("consumed");
    expect(after.consumed_at).not.toBeNull();
    expect(await h.users()).toEqual(usersBefore);
  });

  it("revoking an unknown invite is a 404, and revoking twice is harmless", async () => {
    const { id } = await h.seedInvite({ email: INVITEE, client_id: CLIENT_ID });
    expect((await revoke(99999)).status).toBe(404);
    expect((await revoke(id)).status).toBe(200);
    const second = await revoke(id);
    // Two admins clicking Revoke is not an error condition.
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, revoked: false });
    expect((await h.invites())[0].status).toBe("revoked");
  });

  it("INVITE-U-020: two admins inviting the same person at once leave one invite, not two", async () => {
    const other = await h.sessionFor(
      await h.seedUser({ email: "sam@westpeak.example", role: "admin", client_id: null }),
    );
    const [a, b] = await Promise.all([
      create(member),
      h.api("POST", "/api/invites", { cookie: other, body: member }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    // Both sends went out. Exactly ONE link is still live -- not two, and
    // (the failure this caught) not zero either: `id <>` in the supersede
    // makes the two statements revoke each other's row.
    expect(h.mailgun.messages).toHaveLength(2);
    const pending = (await h.invites()).filter((r) => r.status === "pending");
    expect(pending).toHaveLength(1);

    const tokens = h.mailgun.messages.map((m) => m.text.match(/\/invite\/(\S+)/)![1]);
    const hashes = await Promise.all(tokens.map(sha256Hex));
    expect(hashes).toContain(pending[0].token_hash);
    // And the surviving link actually signs the person in.
    const live = tokens[hashes.indexOf(String(pending[0].token_hash))];
    expect((await h.signIn({ email: INVITEE, sub: "g-dana" }, live)).status).toBe(302);
  });
});
