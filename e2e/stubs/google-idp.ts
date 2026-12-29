// Fake Google IdP (spec 12, plan R-9). Nothing in CI needs a real Google
// credential: the Worker points GOOGLE_AUTH_URL / GOOGLE_TOKEN_URL /
// GOOGLE_JWKS_URL at this handler and runs its REAL code path against it.
//
// It is deliberately capable of lying. `signInAs` / `issueCode` take the full
// claim set, so a test can mint a token with the wrong `aud`, a non-Google
// `iss`, an `exp` in the past, `email_verified: false`, or a signature from a
// key the JWKS does not publish. An IdP that could only say yes would hide a
// missing check until production -- which is precisely what GAP-4 flagged
// about spec 12, and what AUTH-U-019/020/021 exist to stop.
//
// Usable two ways: as a `fetch` handler installed over `globalThis.fetch` in
// the unit tests, or wrapped in an HTTP server for the browser E2Es.

import { signJwt, signingKeys, wrongKeys } from "./jwt";

/** Where the stub pretends to live. Not google.com, so a request that escaped
 *  the stub is obvious in a trace rather than silently reaching the internet. */
export const STUB_ORIGIN = "https://accounts.stub.test";

/** What a real Google ID token carries in `iss`. The stub defaults to it so
 *  the issuer check passes unless a test deliberately breaks it. */
export const GOOGLE_ISSUER = "https://accounts.google.com";

export interface IdentityClaims {
  email: string;
  sub?: string;
  name?: string | null;
  /** Defaults true. False exercises the 403 email_not_verified path. */
  email_verified?: boolean;
  /** Defaults to the configured client id. Anything else is AUTH-U-019. */
  aud?: string;
  /** Defaults to GOOGLE_ISSUER. Anything else is AUTH-U-020. */
  iss?: string;
  /** Defaults +3600. Negative mints an already-expired token (AUTH-U-021). */
  expiresInSec?: number;
  /** Signs with a keypair the JWKS does not publish. */
  forgeSignature?: boolean;
}

export interface FakeGoogleIdp {
  readonly authUrl: string;
  readonly tokenUrl: string;
  readonly jwksUrl: string;
  /** Who the consent screen signs in as on the next /auth hit. */
  signInAs(claims: IdentityClaims): void;
  /** A code bound to these claims, without driving the consent screen. */
  issueCode(claims: IdentityClaims): string;
  mintIdToken(claims: IdentityClaims): Promise<string>;
  /** The token endpoint answers `status` ONCE, then behaves normally. */
  failNextTokenExchange(status: number, body?: string): void;
  /** Every form the token endpoint received, in order. */
  readonly tokenRequests: Record<string, string>[];
  fetch(request: Request): Promise<Response>;
}

export function createFakeGoogleIdp(opts: {
  clientId: string;
  clientSecret: string;
}): FakeGoogleIdp {
  const codes = new Map<string, IdentityClaims>();
  const tokenRequests: Record<string, string>[] = [];
  let nextIdentity: IdentityClaims | null = null;
  let failNext: { status: number; body: string } | null = null;
  let seq = 0;

  const mint = async (c: IdentityClaims): Promise<string> => {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      {
        iss: c.iss ?? GOOGLE_ISSUER,
        aud: c.aud ?? opts.clientId,
        sub: c.sub ?? `sub-${c.email}`,
        email: c.email,
        email_verified: c.email_verified ?? true,
        name: c.name === undefined ? "Stub User" : c.name,
        iat: nowSec,
        exp: nowSec + (c.expiresInSec ?? 3600),
      },
      c.forgeSignature ? await wrongKeys() : await signingKeys(),
    );
  };

  const issueCode = (c: IdentityClaims): string => {
    seq += 1;
    const code = `stub-code-${seq}`;
    codes.set(code, c);
    return code;
  };

  const json = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  return {
    authUrl: `${STUB_ORIGIN}/o/oauth2/v2/auth`,
    tokenUrl: `${STUB_ORIGIN}/token`,
    jwksUrl: `${STUB_ORIGIN}/oauth2/v3/certs`,
    tokenRequests,
    signInAs(claims) {
      nextIdentity = claims;
    },
    issueCode,
    mintIdToken: mint,
    failNextTokenExchange(status, body = '{"error":"server_error"}') {
      failNext = { status, body };
    },

    async fetch(request) {
      const url = new URL(request.url);

      // The consent screen. Approves instantly as whoever `signInAs` named
      // and bounces back to the Worker's callback with code + state.
      if (url.pathname === "/o/oauth2/v2/auth") {
        if (!nextIdentity) return json({ error: "stub: no signInAs identity" }, 400);
        const redirect = url.searchParams.get("redirect_uri");
        if (!redirect) return json({ error: "stub: no redirect_uri" }, 400);
        const back = new URL(redirect);
        back.searchParams.set("code", issueCode(nextIdentity));
        const state = url.searchParams.get("state");
        if (state !== null) back.searchParams.set("state", state);
        return new Response(null, { status: 302, headers: { Location: back.toString() } });
      }

      if (url.pathname === "/token") {
        const form = Object.fromEntries(new URLSearchParams(await request.text()));
        tokenRequests.push(form);
        if (failNext) {
          const { status, body } = failNext;
          failNext = null;
          return new Response(body, { status, headers: { "Content-Type": "application/json" } });
        }
        if (form.client_id !== opts.clientId || form.client_secret !== opts.clientSecret) {
          return json({ error: "invalid_client" }, 401);
        }
        if (form.grant_type !== "authorization_code") {
          return json({ error: "unsupported_grant_type" }, 400);
        }
        const claims = codes.get(form.code ?? "");
        // Single-use, like the real thing: a replayed code is dead.
        if (!claims) return json({ error: "invalid_grant" }, 400);
        codes.delete(form.code);
        return json({
          access_token: "stub-access-token",
          token_type: "Bearer",
          expires_in: 3599,
          id_token: await mint(claims),
        });
      }

      if (url.pathname === "/oauth2/v3/certs") {
        const keys = await signingKeys();
        return json({ keys: [keys.jwk] });
      }

      return json({ error: "stub: unrouted", path: url.pathname }, 404);
    },
  };
}
