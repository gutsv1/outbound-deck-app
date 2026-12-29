// AUTH-U-014 .. -022 and -028: the state nonce that stops a forged callback,
// and the ID-token checks.
//
// GAP-4 is the reason this file is written the way it is. Spec 4.10 requires
// aud, iss and exp to be validated and spec 12 tested NONE of them, so every
// one of AUTH-U-019/020/021 drives a REAL RS256 token from the fake IdP with
// exactly one claim wrong and asserts the specific refusal. Delete the
// matching check in src/google.ts and the test goes 302 instead of 403 --
// which is the whole point: a stub that could only say yes would pass.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLIENT_SECRET_GOOGLE, createAuthHarness, ORIGIN, setCookieLine, setCookieValue, type AuthHarness } from "./helpers/auth";
import { IdTokenError, signState, verifyIdToken, verifyState } from "../google";
import { OAUTH_STATE_TTL_MIN } from "../types";

let h: AuthHarness;

beforeEach(async () => {
  h = await createAuthHarness();
  await h.seedUser({ email: "ae@westpeak.example", role: "admin", client_id: null });
});
afterEach(async () => {
  await h.dispose();
});

/** Runs the flow up to the callback URL, handing back the pieces so a test
 *  can corrupt exactly one of them. */
async function upToCallback(who: Record<string, unknown> = { email: "ae@westpeak.example" }) {
  const { cookie, authUrl } = await h.begin();
  const callbackUrl = await h.consent(authUrl, who as { email: string });
  return { cookie, authUrl, callbackUrl };
}

/** GAP-5: a refusal renders the SIGN-IN CARD, so the visitor gets a page with
 *  the Google button back on it rather than a JSON blob. The error CODE is
 *  still the contract -- it moved to the X-SDR-Error header and the banner's
 *  data-error attribute. Status and "no session was created" are unchanged. */
async function expectRefused(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("X-SDR-Error")).toBe(error);
  const html = await res.text();
  expect(html).toContain(`data-error="${error}"`);
  expect(html).toContain("Continue with Google");
  expect(await h.sessions()).toHaveLength(0);
}

describe("starting a sign-in", () => {
  it("AUTH-U-022: stashes the nonce and the invite token, then hands off to Google", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com" });
    const res = await h.fetch(new Request(`${ORIGIN}/auth/google/start?invite=${invite.token}`));

    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location") as string);
    expect(to.origin).toBe("https://accounts.stub.test");
    expect(to.searchParams.get("response_type")).toBe("code");
    expect(to.searchParams.get("client_id")).toBe("stub-client.apps.googleusercontent.com");
    expect(to.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
    expect(to.searchParams.get("scope")).toContain("email");

    // The nonce goes to Google in the clear; the COOKIE is what the callback
    // compares it against, and it is signed.
    const cookie = setCookieValue(res, "sdr_oauth_state") as string;
    const claims = await verifyState(CLIENT_SECRET_GOOGLE, cookie);
    expect(claims?.n).toBe(to.searchParams.get("state"));
    expect(claims?.i).toBe(invite.token);

    const line = setCookieLine(res, "sdr_oauth_state") as string;
    expect(line).toContain("HttpOnly");
    expect(line).toContain("Secure");
    expect(line).toContain(`Max-Age=${OAUTH_STATE_TTL_MIN * 60}`);
  });

  it("carries no invite token when the flow did not start from a link", async () => {
    const { cookie } = await h.begin();
    expect((await verifyState(CLIENT_SECRET_GOOGLE, cookie))?.i).toBeNull();
  });

  it("two starts never reuse a nonce", async () => {
    const a = await h.begin();
    const b = await h.begin();
    expect(a.cookie).not.toBe(b.cookie);
  });

  it("fails CLOSED when the deployment has no Google credentials", async () => {
    delete h.env.GOOGLE_CLIENT_SECRET;
    const res = await h.fetch(new Request(`${ORIGIN}/auth/google/start`));
    expect(res.status).toBe(503);
    expect(res.headers.get("X-SDR-Error")).toBe("sso_unconfigured");
  });

  // GAP-5. Every caller of refuse() is a browser mid-redirect, so the thing
  // the visitor actually receives has to be a page they can act on -- not a
  // dead end made of braces.
  it("GAP-5: a refusal renders the sign-in card, with a reason and a way to retry", async () => {
    delete h.env.GOOGLE_CLIENT_SECRET;
    const res = await h.fetch(new Request(`${ORIGIN}/auth/google/start`));
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Sign in to Outbound Deck");
    // A reason in prose, not a bare code.
    expect(html).toContain("Sign-in is not configured");
    // And the button is back, so the visitor is not stranded.
    expect(html).toContain("/auth/google/start");
    expect(html).not.toContain('{"ok":false');
  });
});

describe("the state nonce", () => {
  it("AUTH-U-016: a callback with no state cookie at all is refused", async () => {
    const { callbackUrl } = await upToCallback();
    await expectRefused(await h.callback(callbackUrl, null), 400, "invalid_state");
  });

  it("AUTH-U-014: a callback whose state does not match the cookie is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback();
    const forged = new URL(callbackUrl);
    forged.searchParams.set("state", "a-nonce-the-attacker-picked");
    await expectRefused(await h.callback(forged.toString(), cookie), 400, "invalid_state");
  });

  it("AUTH-U-017: a tampered state cookie is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback();
    // Re-signing with a key the Worker does not use is the realistic attack:
    // the attacker controls the payload but not the HMAC.
    const claims = (await verifyState(CLIENT_SECRET_GOOGLE, cookie)) as {
      n: string;
      i: string | null;
      t: number;
    };
    const tampered = await signState("not-the-client-secret", { ...claims, i: "smuggled-invite" });
    await expectRefused(await h.callback(callbackUrl, tampered), 400, "invalid_state");
  });

  it("a state cookie that is not even the right shape is refused", async () => {
    const { callbackUrl } = await upToCallback();
    await expectRefused(await h.callback(callbackUrl, "garbage"), 400, "invalid_state");
  });

  it("AUTH-U-018: a sign-in left half-finished for more than ten minutes has to be restarted", async () => {
    const { cookie, callbackUrl } = await upToCallback();
    const claims = (await verifyState(CLIENT_SECRET_GOOGLE, cookie)) as {
      n: string;
      i: string | null;
      t: number;
    };
    const aged = (minutes: number) =>
      signState(CLIENT_SECRET_GOOGLE, { ...claims, t: Date.now() - minutes * 60_000 });

    // Both sides of the boundary, because the TTL is a constant one edit from
    // being meaningless (GAP-6).
    await expectRefused(
      await h.callback(callbackUrl, await aged(OAUTH_STATE_TTL_MIN + 1)),
      400,
      "invalid_state",
    );

    const fresh = await h.callback(callbackUrl, await aged(OAUTH_STATE_TTL_MIN - 1));
    expect(fresh.status).toBe(302);
    expect(await h.sessions()).toHaveLength(1);
  });

  it("clears the state cookie on a refusal, so one nonce buys one attempt", async () => {
    const { callbackUrl } = await upToCallback();
    const res = await h.callback(callbackUrl, null);
    expect(setCookieLine(res, "sdr_oauth_state")).toContain("Max-Age=0");
  });

  it("a callback with no code at all is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback();
    const stripped = new URL(callbackUrl);
    stripped.searchParams.delete("code");
    await expectRefused(await h.callback(stripped.toString(), cookie), 400, "invalid_state");
  });
});

describe("the ID token", () => {
  it("AUTH-U-019: a token minted for a different application is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback({
      email: "ae@westpeak.example",
      aud: "someone-elses-app.apps.googleusercontent.com",
    });
    await expectRefused(await h.callback(callbackUrl, cookie), 403, "invalid_id_token_audience");
  });

  it("AUTH-U-020: a token from an issuer that is not Google is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback({
      email: "ae@westpeak.example",
      iss: "https://accounts.evil.example",
    });
    await expectRefused(await h.callback(callbackUrl, cookie), 403, "invalid_id_token_issuer");
  });

  it("AUTH-U-021: an expired token is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback({
      email: "ae@westpeak.example",
      expiresInSec: -60,
    });
    await expectRefused(await h.callback(callbackUrl, cookie), 403, "expired_id_token");
  });

  it("a token signed by a key the JWKS does not publish is refused", async () => {
    // Same `kid`, different key: the signature check has to be what refuses
    // this, not the key lookup.
    const { cookie, callbackUrl } = await upToCallback({
      email: "ae@westpeak.example",
      forgeSignature: true,
    });
    await expectRefused(await h.callback(callbackUrl, cookie), 403, "invalid_id_token_signature");
  });

  it('rejects {"alg":"none"} -- an unsigned token is not a token', async () => {
    const b64 = (o: unknown) =>
      btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      iss: "https://accounts.google.com",
      aud: h.env.GOOGLE_CLIENT_ID,
      sub: "sub-1",
      email: "ae@westpeak.example",
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.`;
    await expect(verifyIdToken(h.env, unsigned)).rejects.toBeInstanceOf(IdTokenError);
  });

  it("AUTH-U-015: a Google account with no verified email is refused", async () => {
    const { cookie, callbackUrl } = await upToCallback({
      email: "ae@westpeak.example",
      email_verified: false,
    });
    await expectRefused(await h.callback(callbackUrl, cookie), 403, "email_not_verified");
  });

  it("AUTH-U-028: if Google's token endpoint fails, nothing is consumed and the user can try again", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com", client_id: 583 });

    const { cookie, authUrl } = await h.begin(invite.token);
    const callbackUrl = await h.consent(authUrl, { email: "new@acme.com" });
    h.idp.failNextTokenExchange(503);

    const res = await h.callback(callbackUrl, cookie);
    expect(res.status).toBe(502);
    expect(res.headers.get("X-SDR-Error")).toBe("token_exchange_failed");
    expect(await h.sessions()).toHaveLength(0);
    expect(await h.users()).toHaveLength(1); // only the seeded admin
    expect((await h.invites())[0].status).toBe("pending");

    // And the whole thing works on the retry.
    const retry = await h.signIn({ email: "new@acme.com" }, invite.token);
    expect(retry.status).toBe(302);
    expect((await h.invites())[0].status).toBe("consumed");
  });

  it("the token exchange is a POST carrying the code, the secret and the redirect_uri", async () => {
    await h.signIn({ email: "ae@westpeak.example" });
    const [form] = h.idp.tokenRequests;
    expect(form.grant_type).toBe("authorization_code");
    expect(form.client_secret).toBe(CLIENT_SECRET_GOOGLE);
    expect(form.redirect_uri).toBe(`${ORIGIN}/auth/google/callback`);
    expect(form.code).toBeTruthy();
  });
});
