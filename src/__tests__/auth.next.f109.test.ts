// F109 (fix round 5b-2): the deep link survives sign-in.
// /signin?next= -> the Google button carries it -> /auth/google/start puts it
// in the HMAC-signed state -> the callback re-validates it and redirects
// there. `next` must be a same-origin relative path: one leading '/', never
// '//' or a backslash, no scheme, no control characters, not a sign-in or API
// route. Every other value lands on '/'. Fails on origin/master 991a40e (the
// callback always answered Location: /).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLIENT_SECRET_GOOGLE, createAuthHarness, ORIGIN, setCookieValue, type AuthHarness } from "./helpers/auth";
import { safeNext, signState, verifyState } from "../google";

const ACCEPT: [string, string][] = [
  ["/audit?lane=bry&intent=AVAILABILITY", "/audit?lane=bry&intent=AVAILABILITY"],
  ["/sla?days=7&tab=breaching", "/sla?days=7&tab=breaching"],
  ["/deals/42", "/deals/42"],
  ["/conversations?q=a%20b", "/conversations?q=a%20b"],
  ["/audit#frag", "/audit"],
];
const REJECT: unknown[] = [
  null, undefined, "", 42, "audit", "/", "//evil.test", "//evil.test/audit", "///evil.test", "/\\evil.test", "\\\\evil.test",
  "/..//evil.test", "https://evil.test/audit", "http:/evil.test", "javascript:alert(1)", " /audit", "/audit\r\nSet-Cookie: x=1",
  "/\tevil", "/a\u0000b", "/signin", "/signin?next=%2Faudit", "/auth/google/start", "/api/me", "/invite/abc", "/" + "a".repeat(2100),
];

describe("F109 safeNext()", () => {
  it.each(ACCEPT)("F109: accepts %s", (raw, want) => {
    expect(safeNext(raw)).toBe(want);
  });
  it.each(REJECT.map((r) => [JSON.stringify(r), r]))("F109: open-redirect guard rejects %s", (_label, raw) => {
    expect(safeNext(raw as string)).toBeNull();
  });
  it("F109: a state signed with a hostile r (or none) verifies with r = null -- the callback re-checks after the HMAC", async () => {
    const hostile = await signState(CLIENT_SECRET_GOOGLE, { n: "nonce", i: null, t: Date.now(), r: "//evil.test" });
    expect((await verifyState(CLIENT_SECRET_GOOGLE, hostile))!.r).toBeNull();
    const plain = await signState(CLIENT_SECRET_GOOGLE, { n: "nonce", i: null, t: Date.now() });
    expect((await verifyState(CLIENT_SECRET_GOOGLE, plain))!.r).toBeNull();
  });
});

let h: AuthHarness;
beforeEach(async () => {
  h = await createAuthHarness();
  await h.seedUser({ email: "ae@westpeak.example", role: "admin", client_id: null });
});
afterEach(async () => {
  await h.dispose();
});

/** start?next=<raw> -> consent -> callback; the callback response. */
async function flow(next: string | null, invite?: string) {
  const q = new URLSearchParams();
  if (invite) q.set("invite", invite);
  if (next !== null) q.set("next", next);
  const start = await h.fetch(new Request(`${ORIGIN}/auth/google/start?${q}`));
  expect(start.status).toBe(302);
  const cookie = setCookieValue(start, "sdr_oauth_state") ?? "";
  const cb = await h.consent(start.headers.get("Location") ?? "", { email: invite ? "new@acme.com" : "ae@westpeak.example" });
  return h.callback(cb, cookie);
}

describe("F109 through the real OAuth round trip", () => {
  it("F109: /signin?next= puts the deep link on the Google button; a hostile one is dropped", async () => {
    const ok = await (await h.fetch(new Request(`${ORIGIN}/signin?next=${encodeURIComponent("/audit?lane=bry&intent=AVAILABILITY")}`))).text();
    expect(ok).toContain('href="/auth/google/start?next=%2Faudit%3Flane%3Dbry%26intent%3DAVAILABILITY"');
    for (const bad of ["//evil.test", "https://evil.test", "/\\evil.test", "/api/me"]) {
      const html = await (await h.fetch(new Request(`${ORIGIN}/signin?next=${encodeURIComponent(bad)}`))).text();
      expect(html, bad).toContain('href="/auth/google/start"');
      expect(html, bad).not.toContain("evil");
    }
  });

  it("F109: sign-in lands back on the filtered /audit view (CSR-011)", async () => {
    const res = await flow("/audit?lane=bry&intent=AVAILABILITY");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/audit?lane=bry&intent=AVAILABILITY");
    expect(await h.sessions()).toHaveLength(1);
  });

  it.each(["//evil.test", "https://evil.test/x", "/\\evil.test", "/..//evil.test", "/signin", "javascript:alert(1)"])(
    "F109: open redirect refused at start -- next=%s lands on /", async (bad) => {
      const res = await flow(bad);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/");
    },
  );

  it("F109: no next -> '/' as before; an invite sign-in ignores next", async () => {
    expect((await flow(null)).headers.get("Location")).toBe("/");
    const invite = await h.seedInvite({ email: "new@acme.com" });
    const res = await flow("/audit", invite.token);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
  });
});
