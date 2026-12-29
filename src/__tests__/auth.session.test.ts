// AUTH-U-010 .. -031, the session half of task 6: the 30-day cookie, what
// keeps a user signed in, and the three ways a session stops working --
// sign-out, expiry, and being disabled (spec 18).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, ORIGIN, setCookieLine, setCookieValue, type AuthHarness } from "./helpers/auth";
import { SESSION_TTL_DAYS } from "../types";
import { sha256Hex } from "../crypto";

let h: AuthHarness;

beforeEach(async () => {
  h = await createAuthHarness();
});
afterEach(async () => {
  await h.dispose();
});

const DAY_MS = 86_400_000;

/** Signs a seeded, active user in and hands back the raw cookie token. */
async function signedIn(email = "ae@westpeak.example"): Promise<string> {
  await h.seedUser({ email, role: "admin", client_id: null });
  const res = await h.signIn({ email });
  expect(res.status).toBe(302);
  const token = setCookieValue(res, "sdr_session");
  expect(token).toBeTruthy();
  return token as string;
}

const me = (cookie: string | null) =>
  h.fetch(
    new Request(`${ORIGIN}/api/me`, cookie === null ? {} : { headers: { Cookie: `sdr_session=${cookie}` } }),
  );

describe("the session cookie", () => {
  it("AUTH-U-010: is HttpOnly, Secure, SameSite=Lax and lasts 30 days", async () => {
    await h.seedUser({ email: "ae@westpeak.example", role: "admin", client_id: null });
    const res = await h.signIn({ email: "ae@westpeak.example" });

    const line = setCookieLine(res, "sdr_session") as string;
    expect(line).toContain("HttpOnly");
    expect(line).toContain("Secure");
    expect(line).toContain("SameSite=Lax");
    expect(line).toContain("Path=/");
    expect(line).toContain(`Max-Age=${SESSION_TTL_DAYS * 86400}`);
  });

  it("AUTH-U-023: dates the row exactly 30 days out", async () => {
    await signedIn();
    const [row] = await h.sessions();
    const delta = Date.parse(String(row.expires_at)) - Date.now();
    // A second of slack for the round trip; the point is 30 days, not 29.
    expect(Math.abs(delta - SESSION_TTL_DAYS * DAY_MS)).toBeLessThan(5_000);
  });

  it("AUTH-U-013: stores only hashes -- never a raw session or invite token", async () => {
    const invite = await h.seedInvite({ email: "new@acme.com" });
    const token = await signedIn();

    const [session] = await h.sessions();
    expect(session.token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(await h.sessions())).not.toContain(token);
    expect(JSON.stringify(await h.invites())).not.toContain(invite.token);
  });
});

describe("a live session", () => {
  it("carries the user across requests, and /api/me never leaks the Google subject", async () => {
    const token = await signedIn();
    const res = await me(token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; user: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(body.user.email).toBe("ae@westpeak.example");
    expect(body.user.role).toBe("admin");
    expect(body.user.client_id).toBeNull();
    expect(Object.keys(body.user)).not.toContain("google_sub");
    // An admin has no scope, so there is no client to name.
    expect(body.user.client_name).toBeNull();
  });

  // 4.7. The list view renders "which client am I looking at" from this field
  // and from nothing else -- without it a member sees rows with no way to tell
  // whose they are.
  it("4.7: /api/me names the client a member is scoped to", async () => {
    await h.seedClient(583, "Westpeak");
    await h.seedUser({ email: "dana@westpeak.example", role: "member", client_id: 583 });
    const res = await h.signIn({ email: "dana@westpeak.example" });
    const token = setCookieValue(res, "sdr_session") as string;

    const body = (await (await me(token)).json()) as { user: Record<string, unknown> };
    expect(body.user.client_id).toBe(583);
    expect(body.user.client_name).toBe("Westpeak");
  });

  it("the gate is closed by default: no cookie is 401, not a 404 or an asset", async () => {
    const res = await me(null);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthenticated" });
  });

  it("AUTH-U-030: a made-up cookie is rejected and creates nothing", async () => {
    const res = await me("not-a-real-token-at-all");
    expect(res.status).toBe(401);
    expect(await h.sessions()).toHaveLength(0);
    expect(await h.users()).toHaveLength(0);
  });

  it("AUTH-U-011: an expired session stops working", async () => {
    const token = await signedIn();
    expect((await me(token)).status).toBe(200);

    await h.env.DB.prepare("UPDATE sdr_sessions SET expires_at = ?")
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();

    expect((await me(token)).status).toBe(401);
    // Expiry is enforced in SQL on the read, NOT by deleting the row: the row
    // is still there and still refused.
    expect(await h.sessions()).toHaveLength(1);
  });

  it("AUTH-U-012: disabling someone kills their live session on the next request", async () => {
    const token = await signedIn();
    expect((await me(token)).status).toBe(200);

    await h.env.DB.prepare("UPDATE sdr_users SET status = 'disabled'").run();
    expect((await me(token)).status).toBe(401);

    // AUTH-INT-003's other half: re-enabling lets them straight back in on
    // the SAME cookie, because nothing about the session row changed.
    await h.env.DB.prepare("UPDATE sdr_users SET status = 'active'").run();
    expect((await me(token)).status).toBe(200);
  });
});

describe("signing out", () => {
  const logout = (cookie: string | null) =>
    h.fetch(
      new Request(`${ORIGIN}/api/auth/logout`, {
        method: "POST",
        ...(cookie === null ? {} : { headers: { Cookie: `sdr_session=${cookie}` } }),
      }),
    );

  it("AUTH-U-024: deletes the row, so a copied cookie dies too", async () => {
    const token = await signedIn();
    const copied = token;

    const res = await logout(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(setCookieLine(res, "sdr_session")).toContain("Max-Age=0");
    expect(await h.sessions()).toHaveLength(0);

    expect((await me(copied)).status).toBe(401);
  });

  it("AUTH-U-031: signing out twice, or with no session at all, is harmless", async () => {
    const token = await signedIn();
    expect((await logout(token)).status).toBe(200);
    expect((await logout(token)).status).toBe(200);
    expect((await logout(null)).status).toBe(200);
    expect((await logout("garbage")).status).toBe(200);
    expect(await h.sessions()).toHaveLength(0);
    // Signing out never touches the user.
    expect(await h.users()).toHaveLength(1);
  });

  it("only the session that signed out ends -- another device stays in", async () => {
    await h.seedUser({ email: "ae@westpeak.example", role: "admin", client_id: null });
    const a = setCookieValue(await h.signIn({ email: "ae@westpeak.example" }), "sdr_session") as string;
    const b = setCookieValue(await h.signIn({ email: "ae@westpeak.example" }), "sdr_session") as string;
    expect(a).not.toBe(b);
    expect(await h.sessions()).toHaveLength(2);

    await logout(a);
    expect((await me(a)).status).toBe(401);
    expect((await me(b)).status).toBe(200);
  });

  it("AUTH-U-025: a returning user signs in again without a second account", async () => {
    await signedIn();
    expect(await h.users()).toHaveLength(1);

    const res = await h.signIn({ email: "ae@westpeak.example" });
    expect(res.status).toBe(302);
    expect(await h.users()).toHaveLength(1);
    expect(await h.sessions()).toHaveLength(2);
  });
});
