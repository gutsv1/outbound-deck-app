// Auth-side extension of the harness: the same real Miniflare D1 and the same
// real router, plus the fake Google IdP from e2e/stubs wired in over the
// global `fetch` the Worker uses to reach Google.
//
// The stub is routed BY ORIGIN, not by replacing fetch outright: Miniflare's
// D1 and R2 bindings are proxies that speak HTTP to workerd, and swallowing
// their requests here would break every row assertion in the file.

import { vi } from "vitest";
import { createHarness, type Harness } from "./harness";
import { createFakeGoogleIdp, STUB_ORIGIN, type FakeGoogleIdp, type IdentityClaims } from "../../../e2e/stubs/google-idp";
import { createMailgunSink, MAILGUN_STUB_ORIGIN, type MailgunSink } from "../../../e2e/stubs/mailgun";
import { INVITE_TTL_DAYS, SESSION_COOKIE, type Role } from "../../types";
import { sha256Hex } from "../../crypto";

/** The sink's credentials. Not real, and not reachable: MAILGUN_API_BASE
 *  points at the stub origin, so a send that escaped it fails loudly. */
export const MAILGUN_DOMAIN = "mg.outbound-deck.test";
export const MAILGUN_KEY = "stub-mailgun-key";

export const CLIENT_ID_GOOGLE = "stub-client.apps.googleusercontent.com";
export const CLIENT_SECRET_GOOGLE = "stub-client-secret";
export const ORIGIN = "https://outbound-deck.test";

export interface SeedInvite {
  email: string;
  role?: Role;
  client_id?: number | null;
  invited_by?: string;
  status?: string;
  /** Defaults to +7 days. Pass a past ISO string for an expired invite. */
  expires_at?: string;
}

export interface AuthHarness extends Harness {
  idp: FakeGoogleIdp;
  /** Every invite email the Worker managed to send, and the switches that
   *  make Mailgun refuse. */
  mailgun: MailgunSink;
  /** A live session cookie value for this user id, without driving Google. */
  sessionFor(userId: number): Promise<string>;
  /** A JSON request at the API carrying `cookie` as the session, if given. */
  api(
    method: string,
    path: string,
    opts?: { cookie?: string | null; body?: unknown },
  ): Promise<Response>;
  /** Hits /auth/google/start and returns the state cookie + the consent URL. */
  begin(invite?: string): Promise<{ cookie: string; authUrl: string }>;
  /** Drives the consent screen as `who`; returns the callback URL Google sends back. */
  consent(authUrl: string, who: IdentityClaims): Promise<string>;
  callback(url: string, cookie: string | null): Promise<Response>;
  /** start -> consent -> callback, the whole flow. */
  signIn(who: IdentityClaims, invite?: string): Promise<Response>;
  /** The RAW invite token. Only the hash reaches the table. */
  seedInvite(opts: SeedInvite): Promise<{ id: number; token: string }>;
  seedUser(opts: { email: string; role?: Role; client_id?: number | null; status?: string; google_sub?: string | null }): Promise<number>;
  sessions(): Promise<Record<string, unknown>[]>;
  users(): Promise<Record<string, unknown>[]>;
  invites(): Promise<Record<string, unknown>[]>;
  /** A tenant to scope against. 0001 seeds only 583. */
  seedClient(id: number, name?: string): Promise<void>;
}

/** The value of a named cookie out of a response's Set-Cookie headers. */
export function setCookieValue(res: Response, name: string): string | null {
  const all = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
  for (const line of all) {
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1).split(";")[0];
  }
  return null;
}

export function setCookieLine(res: Response, name: string): string | null {
  const all = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
  return all.find((l) => l.startsWith(`${name}=`)) ?? null;
}

export async function createAuthHarness(): Promise<AuthHarness> {
  const h = await createHarness();
  const idp = createFakeGoogleIdp({
    clientId: CLIENT_ID_GOOGLE,
    clientSecret: CLIENT_SECRET_GOOGLE,
  });

  h.env.GOOGLE_CLIENT_ID = CLIENT_ID_GOOGLE;
  h.env.GOOGLE_CLIENT_SECRET = CLIENT_SECRET_GOOGLE;
  h.env.GOOGLE_AUTH_URL = idp.authUrl;
  h.env.GOOGLE_TOKEN_URL = idp.tokenUrl;
  h.env.GOOGLE_JWKS_URL = idp.jwksUrl;

  const mailgun = createMailgunSink({ domain: MAILGUN_DOMAIN, apiKey: MAILGUN_KEY });
  h.env.MAILGUN_API_BASE = mailgun.apiBase;
  h.env.MAILGUN_DOMAIN = MAILGUN_DOMAIN;
  h.env.MAILGUN_API_KEY = MAILGUN_KEY;

  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).origin === STUB_ORIGIN) {
      return idp.fetch(new Request(input as RequestInfo, init) as unknown as Request);
    }
    if (new URL(url).origin === MAILGUN_STUB_ORIGIN) {
      return mailgun.fetch(new Request(input as RequestInfo, init) as unknown as Request);
    }
    return realFetch(input as RequestInfo, init);
  });

  const DB = h.env.DB;
  const all = async (sql: string) =>
    (await DB.prepare(sql).all<Record<string, unknown>>()).results ?? [];

  const begin: AuthHarness["begin"] = async (invite) => {
    const q = invite === undefined ? "" : `?invite=${encodeURIComponent(invite)}`;
    const res = await h.fetch(new Request(`${ORIGIN}/auth/google/start${q}`));
    return {
      cookie: setCookieValue(res, "sdr_oauth_state") ?? "",
      authUrl: res.headers.get("Location") ?? "",
    };
  };

  const consent: AuthHarness["consent"] = async (authUrl, who) => {
    idp.signInAs(who);
    const res = await idp.fetch(new Request(authUrl));
    return res.headers.get("Location") ?? "";
  };

  const callback: AuthHarness["callback"] = (url, cookie) =>
    h.fetch(
      new Request(url, cookie === null ? {} : { headers: { Cookie: `sdr_oauth_state=${cookie}` } }),
    );

  const sessionFor: AuthHarness["sessionFor"] = async (userId) => {
    const token = `raw-session-${Math.random().toString(36).slice(2)}`;
    await DB.prepare(
      "INSERT INTO sdr_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
    )
      .bind(await sha256Hex(token), userId, new Date(Date.now() + 86_400_000).toISOString())
      .run();
    return token;
  };

  const api: AuthHarness["api"] = (method, path, opts = {}) =>
    h.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(opts.cookie ? { Cookie: `${SESSION_COOKIE}=${opts.cookie}` } : {}),
        },
        // A raw string passes through, so a test can post a body that is
        // deliberately not valid JSON.
        body:
          opts.body === undefined
            ? undefined
            : typeof opts.body === "string"
              ? opts.body
              : JSON.stringify(opts.body),
      }),
    );

  return {
    ...h,
    idp,
    mailgun,
    sessionFor,
    api,
    begin,
    consent,
    callback,
    signIn: async (who, invite) => {
      const { cookie, authUrl } = await begin(invite);
      return callback(await consent(authUrl, who), cookie);
    },
    seedInvite: async (opts) => {
      const token = `raw-invite-token-${Math.random().toString(36).slice(2)}`;
      const hash = await sha256Hex(token);
      const role = opts.role ?? "member";
      const expires =
        opts.expires_at ?? new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000).toISOString();
      const res = await DB.prepare(
        `INSERT INTO sdr_invites (email, token_hash, role, client_id, invited_by, status, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          opts.email,
          hash,
          role,
          opts.client_id === undefined ? (role === "admin" ? null : 583) : opts.client_id,
          opts.invited_by ?? "toby@westpeak.example",
          opts.status ?? "pending",
          expires,
          opts.status === "consumed" ? new Date().toISOString() : null,
        )
        .run();
      return { id: Number(res.meta.last_row_id), token };
    },
    seedUser: async (opts) => {
      const role = opts.role ?? "member";
      const res = await DB.prepare(
        `INSERT INTO sdr_users (email, name, role, client_id, status, google_sub, invited_by)
         VALUES (?, ?, ?, ?, ?, ?, 'toby@westpeak.example')`,
      )
        .bind(
          opts.email,
          "Seeded User",
          role,
          opts.client_id === undefined ? (role === "admin" ? null : 583) : opts.client_id,
          opts.status ?? "active",
          opts.google_sub ?? null,
        )
        .run();
      return Number(res.meta.last_row_id);
    },
    seedClient: async (id, name) => {
      await DB.prepare("INSERT OR IGNORE INTO sdr_clients (id, name) VALUES (?, ?)")
        .bind(id, name ?? `Client ${id}`)
        .run();
    },
    sessions: () => all("SELECT * FROM sdr_sessions"),
    users: () => all("SELECT * FROM sdr_users ORDER BY id"),
    invites: () => all("SELECT * FROM sdr_invites ORDER BY id"),
    dispose: async () => {
      vi.unstubAllGlobals();
      await h.dispose();
    },
  };
}
