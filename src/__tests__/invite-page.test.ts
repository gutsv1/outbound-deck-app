// GET /invite/:token -- the page the recipient opens out of their inbox,
// before they have any session (4.9, mockup B).
//
// The property under test is the one E2E-010 turns on: a DEAD token must
// render a page with NO Google button on it. Not a disabled one, not one that
// fails on click -- absent. If a dead invite can still start an OAuth round
// trip, the visitor is bounced through Google only to be refused on the way
// back, which is the worst version of this screen.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";

let h: AuthHarness;

const DAY_MS = 86_400_000;
const ADMIN = "toby@westpeak.example";

beforeEach(async () => {
  h = await createAuthHarness();
  await h.seedUser({ email: ADMIN, role: "admin", client_id: null });
});
afterEach(async () => {
  await h.dispose();
});

const open = (token: string) => h.fetch(new Request(`${ORIGIN}/invite/${token}`));

async function page(token: string): Promise<{ status: number; html: string }> {
  const res = await open(token);
  return { status: res.status, html: await res.text() };
}

describe("the invite acceptance page", () => {
  it("is HTML, not the 501 stub and not the SPA shell", async () => {
    const { token } = await h.seedInvite({ email: "dana@acme.com", invited_by: ADMIN });
    const res = await open(token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).not.toContain("not_implemented");
  });

  // UX-B-001: the card names the inviter and every term of the invitation
  // BEFORE the visitor hands Google anything.
  it("UX-B-001: names the inviter, the address, the client, the role and the expiry", async () => {
    await h.seedClient(CLIENT_ID, "Westpeak");
    const expires = new Date(Date.now() + 7 * DAY_MS).toISOString();
    const { token } = await h.seedInvite({
      email: "dana@acme.com",
      role: "member",
      client_id: CLIENT_ID,
      invited_by: ADMIN,
      expires_at: expires,
    });

    const { html } = await page(token);
    expect(html).toContain("You&#39;ve been invited");
    // The inviter's display name, not their raw address, when there is one.
    expect(html).toContain("Seeded User");
    expect(html).toContain("dana@acme.com");
    expect(html).toContain("Westpeak");
    expect(html).toContain("Member");
    expect(html).toContain("Invitation expires");
    expect(html).toContain("Continue with Google");
    // The token is threaded through the OAuth round trip, or the callback has
    // no idea which invitation is being accepted.
    expect(html).toContain(`/auth/google/start?invite=${token}`);
  });

  // `invited_by` is an address, and the user row behind it is a LEFT JOIN --
  // the admin may have been removed since, or may never have signed in. The
  // card still has to say who sent it.
  it("falls back to the inviter's address when there is no user row behind it", async () => {
    const { token } = await h.seedInvite({
      email: "dana@acme.com",
      invited_by: "departed@westpeak.example",
    });
    const { html } = await page(token);
    expect(html).toContain("departed@westpeak.example");
  });

  // E2E-010. Four dead shapes, ONE page: distinguishing them would tell a
  // stranger which tokens were real.
  const dead: [string, () => Promise<string>][] = [
    [
      "expired",
      async () =>
        (
          await h.seedInvite({
            email: "dana@acme.com",
            invited_by: ADMIN,
            expires_at: new Date(Date.now() - DAY_MS).toISOString(),
          })
        ).token,
    ],
    [
      "revoked",
      async () =>
        (await h.seedInvite({ email: "dana@acme.com", invited_by: ADMIN, status: "revoked" })).token,
    ],
    [
      "already consumed",
      async () =>
        (await h.seedInvite({ email: "dana@acme.com", invited_by: ADMIN, status: "consumed" }))
          .token,
    ],
    ["never existed", async () => "a-token-that-was-never-issued"],
  ];

  for (const [what, mint] of dead) {
    it(`E2E-010: an ${what} invite renders "no longer valid" with NO Google button`, async () => {
      const { status, html } = await page(await mint());
      expect(status).toBe(200);
      expect(html).toContain("This invite is no longer valid");
      // THE assertion: nothing to click that would fail.
      expect(html).not.toContain("Continue with Google");
      expect(html).not.toContain("/auth/google/start");
    });
  }

  it("E2E-010: every dead shape renders the SAME bytes, so the page is no oracle", async () => {
    const bodies: string[] = [];
    for (const [, mint] of dead) bodies.push((await page(await mint())).html);
    for (const body of bodies) expect(body).toBe(bodies[0]);
  });

  it("does not reflect the token into the page it renders for a dead one", async () => {
    const { html } = await page("zzz-unknown-token-zzz");
    expect(html).not.toContain("zzz-unknown-token-zzz");
  });

  it("escapes a client name rather than letting it reach the page as markup", async () => {
    await h.seedClient(902, '<img src=x onerror="alert(1)">');
    const { token } = await h.seedInvite({
      email: "dana@acme.com",
      role: "member",
      client_id: 902,
      invited_by: ADMIN,
    });
    const { html } = await page(token);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });
});
