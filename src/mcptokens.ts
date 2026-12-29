// Personal API tokens for the MCP server (src/mcp.ts) -- the Integrations page.
//
// ── INVARIANTS ──────────────────────────────────────────────────────────────
//
//   1. ONLY THE HASH IS STORED. The raw `obd_…` value is returned once, in the
//      201 of the create call, and never again. Lookups hash the bearer.
//   2. A TOKEN IS ITS CREATOR. It resolves to the creator's sdr_users row and
//      is refused unless that user is still active AND still an admin -- a
//      removed or demoted admin's tokens die with no extra bookkeeping.
//   3. ADMIN ONLY (v1). Every handler here refuses a member with 403; the MCP
//      surface is the admin SDR Ops read surface.
//   4. Any admin can list and revoke ANY token (shared oversight); a token is
//      always created for the caller.
//
// Routes (session-gated, below the gate in src/index.ts):
//   GET    /api/integrations/tokens        list (no secrets)
//   POST   /api/integrations/tokens        {name, expires_days} -> {token}
//   DELETE /api/integrations/tokens/:id    revoke (idempotent)
import type { Env, SdrUser } from "./types";
import { randomToken, sha256Hex } from "./crypto";

export const TOKEN_PREFIX = "obd_";
export const TOKEN_NAME_MAX = 60;
export const TOKEN_EXPIRY_DAYS = [0, 30, 90, 365] as const; // 0 = never
export const TOKEN_DEFAULT_EXPIRY_DAYS = 90;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const forbidden = () => json({ ok: false, error: "forbidden" }, 403);

export interface TokenRow {
  id: number;
  user_id: number;
  name: string;
  token_hint: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  owner_email: string;
  owner_name: string | null;
}

export function tokenState(t: Pick<TokenRow, "expires_at" | "revoked_at">, nowIso: string): "active" | "expired" | "revoked" {
  if (t.revoked_at) return "revoked";
  if (t.expires_at && t.expires_at <= nowIso) return "expired";
  return "active";
}

export async function handleTokensList(env: Env, user: SdrUser): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.user_id, t.name, t.token_hint, t.created_at, t.expires_at,
            t.last_used_at, t.revoked_at, u.email AS owner_email, u.name AS owner_name,
            (SELECT COUNT(*) FROM sdr_mcp_calls c WHERE c.token_id = t.id AND c.called_at > ?) AS calls_7d
       FROM sdr_api_tokens t JOIN sdr_users u ON u.id = t.user_id
      ORDER BY (t.revoked_at IS NULL) DESC, t.created_at DESC
      LIMIT 200`,
  )
    .bind(new Date(Date.now() - 7 * 86400_000).toISOString())
    .all<TokenRow & { calls_7d: number }>();
  const now = new Date().toISOString();
  return json({
    ok: true,
    tokens: (results ?? []).map((t) => ({ ...t, state: tokenState(t, now), mine: t.user_id === user.id })),
  });
}

export async function handleTokenCreate(request: Request, env: Env, user: SdrUser): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > TOKEN_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    return json({ ok: false, error: "invalid_name" }, 400);
  }
  const days = body.expires_days === undefined ? TOKEN_DEFAULT_EXPIRY_DAYS : Number(body.expires_days);
  if (!(TOKEN_EXPIRY_DAYS as readonly number[]).includes(days)) {
    return json({ ok: false, error: "invalid_expiry" }, 400);
  }
  const raw = TOKEN_PREFIX + randomToken();
  const now = new Date();
  const expires = days === 0 ? null : new Date(now.getTime() + days * 86400_000).toISOString();
  const hint = TOKEN_PREFIX + "…" + raw.slice(-4);
  const row = await env.DB.prepare(
    `INSERT INTO sdr_api_tokens (user_id, name, token_hash, token_hint, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(user.id, name, await sha256Hex(raw), hint, now.toISOString(), expires)
    .first<{ id: number }>();
  console.log("sdr_mcp_token", JSON.stringify({ op: "create", id: row?.id, by: user.id }));
  return json({ ok: true, id: row?.id, token: raw, token_hint: hint, name, expires_at: expires }, 201);
}

export async function handleTokenRevoke(env: Env, user: SdrUser, id: number): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  const hit = await env.DB.prepare("SELECT id, revoked_at FROM sdr_api_tokens WHERE id = ?").bind(id).first<{ id: number; revoked_at: string | null }>();
  if (!hit) return json({ ok: false, error: "not_found" }, 404);
  if (!hit.revoked_at) {
    await env.DB.prepare("UPDATE sdr_api_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(new Date().toISOString(), user.id, id)
      .run();
    console.log("sdr_mcp_token", JSON.stringify({ op: "revoke", id, by: user.id }));
  }
  return json({ ok: true });
}

/** Bearer -> {user, tokenId}, or null. Never throws on a bad header. */
export async function resolveApiToken(request: Request, env: Env): Promise<{ user: SdrUser; tokenId: number } | null> {
  const auth = request.headers.get("Authorization") ?? "";
  const m = auth.match(/^Bearer\s+(obd_[A-Za-z0-9_-]{20,100})\s*$/);
  if (!m) return null;
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT t.id AS token_id, u.* FROM sdr_api_tokens t JOIN sdr_users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > ?)
        AND u.status = 'active' AND u.role = 'admin'`,
  )
    .bind(await sha256Hex(m[1]), now)
    .first<SdrUser & { token_id: number }>();
  if (!row) return null;
  const { token_id, ...user } = row;
  return { user: user as SdrUser, tokenId: token_id };
}
