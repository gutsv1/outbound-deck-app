// AUTH-U-001 .. -006, -026, -027, -029: the three ways a sign-in is refused,
// and what accepting an invite actually writes.
//
// Only the REDEEM half is task 6. Issuing, listing, revoking and Mailgun are
// task 7, so invites are seeded straight into the table here -- but the two
// schema CHECKs 0001 enforces (an admin row may have a NULL client_id, a
// consumed invite must be dated in the same UPDATE) are asserted, because a
// write that violates either one fails at runtime rather than at typecheck.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, setCookieValue, type AuthHarness } from "./helpers/auth";

let h: AuthHarness;

beforeEach(async () => {
  h = await createAuthHarness();
});
afterEach(async () => {
  await h.dispose();
});

/** GAP-5: refusals render the sign-in card; the code lives on the header. */
async function expectRefused(res: Response, error: string) {
  expect(res.status).toBe(403);
  expect(res.headers.get("X-SDR-Error")).toBe(error);
  expect(await res.text()).toContain(`data-error="${error}"`);
  expect(await h.sessions()).toHaveLength(0);
}

describe("signing in without an invite", () => {
  it("AUTH-U-001: is refused and creates no account", async () => {
    const res = await h.signIn({ email: "stranger@acme.com" });
    await expectRefused(res, "not_invited");
    expect(await h.users()).toHaveLength(0);
  });

  it("a disabled user is not an account for this purpose either", async () => {
    await h.seedUser({ email: "gone@acme.com", status: "disabled" });
    await expectRefused(await h.signIn({ email: "gone@acme.com" }), "not_invited");
  });

  it("an active user gets a session and their row is dated and bound", async () => {
    await h.seedUser({ email: "ae@acme.com", client_id: 583 });
    const res = await h.signIn({ email: "ae@acme.com", sub: "google-sub-42" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");

    const [user] = await h.users();
    expect(user.google_sub).toBe("google-sub-42");
    expect(user.last_seen_at).toBeTruthy();
    expect(await h.sessions()).toHaveLength(1);
  });
});

describe("accepting an invite", () => {
  it("AUTH-U-003: binds the new user to the invite's client and role, and nothing else can influence it", async () => {
    const invite = await h.seedInvite({
      email: "new@acme.com",
      role: "member",
      client_id: 583,
      invited_by: "toby@westpeak.example",
    });

    // The callback carries attacker-chosen query params alongside the real
    // ones. None of them is an input to the row that gets written.
    const { cookie, authUrl } = await h.begin(invite.token);
    const back = new URL(await h.consent(authUrl, { email: "new@acme.com", name: "Dana Okafor" }));
    back.searchParams.set("client_id", "999");
    back.searchParams.set("role", "admin");
    const res = await h.callback(back.toString(), cookie);

    expect(res.status).toBe(302);
    const [user] = await h.users();
    expect(user.email).toBe("new@acme.com");
    expect(user.role).toBe("member");
    expect(user.client_id).toBe(583);
    expect(user.invited_by).toBe("toby@westpeak.example");
    expect(user.name).toBe("Dana Okafor");
    expect(setCookieValue(res, "sdr_session")).toBeTruthy();
  });

  it("consumes the invite and dates it in the same UPDATE (0001's CHECK)", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com" });
    expect((await h.signIn({ email: "new@acme.com" }, invite.token)).status).toBe(302);

    const [row] = await h.invites();
    expect(row.status).toBe("consumed");
    expect(row.consumed_at).toBeTruthy();
  });

  it("an admin invite creates a row with a NULL client_id", async () => {
    const invite = await h.seedInvite({
      email: "boss@westpeak.example",
      role: "admin",
      client_id: null,
    });
    expect((await h.signIn({ email: "boss@westpeak.example" }, invite.token)).status).toBe(302);

    const [user] = await h.users();
    expect(user.role).toBe("admin");
    expect(user.client_id).toBeNull();
  });

  it("AUTH-U-026: invite matching ignores letter case in the email address", async () => {
    const invite = await h.seedInvite({ email: "Dana.Okafor@Acme.com" });
    const res = await h.signIn({ email: "DANA.OKAFOR@acme.com" }, invite.token);
    expect(res.status).toBe(302);

    const [user] = await h.users();
    // Stored lowercased whatever casing either side used.
    expect(user.email).toBe("dana.okafor@acme.com");
  });

  it("AUTH-U-004: an invite link works exactly once", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com" });
    expect((await h.signIn({ email: "new@acme.com" }, invite.token)).status).toBe(302);

    const again = await h.signIn({ email: "new@acme.com" }, invite.token);
    expect(again.status).toBe(403);
    expect(again.headers.get("X-SDR-Error")).toBe("invite_invalid");
    expect(await h.users()).toHaveLength(1);
    // The first sign-in's session is untouched by the second attempt.
    expect(await h.sessions()).toHaveLength(1);
  });

  it("AUTH-U-005: an invite link stops working 7 days after it is issued", async () => {
    const invite = await h.seedInvite({
      email: "new@acme.com",
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    await expectRefused(await h.signIn({ email: "new@acme.com" }, invite.token), "invite_invalid");
    expect(await h.users()).toHaveLength(0);
    // Not consumed -- an expired invite is still wanted in the admin list.
    expect((await h.invites())[0].status).toBe("pending");
  });

  it("AUTH-U-006: a revoked invite stops working immediately", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com", status: "revoked" });
    await expectRefused(await h.signIn({ email: "new@acme.com" }, invite.token), "invite_invalid");
    expect(await h.users()).toHaveLength(0);
  });

  it("AUTH-U-029: an unrecognised invite token changes nothing", async () => {
    await h.seedInvite({ email: "new@acme.com" });
    await expectRefused(
      await h.signIn({ email: "new@acme.com" }, "a-token-nobody-ever-issued"),
      "invite_invalid",
    );
    expect(await h.users()).toHaveLength(0);
    expect((await h.invites())[0].status).toBe("pending");
  });
});

describe("the wrong person on the link", () => {
  it("AUTH-U-002: is declined and leaves the invite usable by its real recipient", async () => {
    const invite = await h.seedInvite({ email: "dana@acme.com" });

    await expectRefused(
      await h.signIn({ email: "someone.else@gmail.com" }, invite.token),
      "invite_email_mismatch",
    );
    expect(await h.users()).toHaveLength(0);
    expect((await h.invites())[0].status).toBe("pending");
    expect((await h.invites())[0].consumed_at).toBeNull();

    // The real recipient still gets in.
    expect((await h.signIn({ email: "dana@acme.com" }, invite.token)).status).toBe(302);
    expect((await h.invites())[0].status).toBe("consumed");
  });
});

describe("one Google identity, one user row (0003)", () => {
  it("a second invite cannot bind an identity another row already holds", async () => {
    await h.seedUser({ email: "dana@acme.com", google_sub: "google-sub-7" });
    const invite = await h.seedInvite({ email: "dana.alt@acme.com" });

    await expectRefused(
      await h.signIn({ email: "dana.alt@acme.com", sub: "google-sub-7" }, invite.token),
      "google_account_mismatch",
    );
    // Refused BEFORE the invite is spent, so the mistake costs nobody a link.
    expect((await h.invites())[0].status).toBe("pending");
    expect(await h.users()).toHaveLength(1);
  });

  it("nor can a plain returning sign-in", async () => {
    await h.seedUser({ email: "dana@acme.com", google_sub: "google-sub-7" });
    await h.seedUser({ email: "other@acme.com" });
    await expectRefused(
      await h.signIn({ email: "other@acme.com", sub: "google-sub-7" }),
      "google_account_mismatch",
    );
  });
});

describe("two people on one link at the same moment", () => {
  it("AUTH-U-027: produce exactly one account", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com" });

    const a = await h.begin(invite.token);
    const urlA = await h.consent(a.authUrl, { email: "new@acme.com" });
    const b = await h.begin(invite.token);
    const urlB = await h.consent(b.authUrl, { email: "new@acme.com" });

    const [resA, resB] = await Promise.all([
      h.callback(urlA, a.cookie),
      h.callback(urlB, b.cookie),
    ]);

    const codes = [resA.status, resB.status].sort();
    expect(codes).toEqual([302, 403]);
    const loser = resA.status === 403 ? resA : resB;
    expect(loser.headers.get("X-SDR-Error")).toBe("invite_invalid");

    expect(await h.users()).toHaveLength(1);
    expect(await h.sessions()).toHaveLength(1);
    expect((await h.invites())[0].status).toBe("consumed");
  });
});
