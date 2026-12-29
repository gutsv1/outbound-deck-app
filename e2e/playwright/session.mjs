// E2E sessions through the repo's OWN session mechanism (src/auth.ts): a
// local-only token whose SHA-256 is a row in sdr_sessions, sent as the
// `sdr_session` cookie -- the same approach as scripts/seed-demo.mjs and
// scripts/shoot25.py. No Google, no real account, no credential: these
// tokens only open a local D1 that run.sh just created.
//
//   node e2e/playwright/session.mjs > sessions.sql   # run.sh applies it
//   import { signIn } from "./session.mjs"; await signIn(context, "member");

import { createHash } from "node:crypto";

export const SESSIONS = Object.freeze({
  admin: { token: "e2e-local-admin-session", email: "e2e-admin@example.test", name: "Admin User", role: "admin", client_id: null },
  // 583 is the one tenant the migrations seed (harness CLIENT_ID).
  member: { token: "e2e-local-member-session", email: "e2e-member@example.test", name: "Member User", role: "member", client_id: 583 },
});

const sha = (s) => createHash("sha256").update(s).digest("hex");
const q = (v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** Users (idempotent) + one 30-day session each. Leaves every other row alone. */
export function sessionSql(now = new Date()) {
  const expires = new Date(now.getTime() + 30 * 86_400_000).toISOString();
  const out = [];
  for (const s of Object.values(SESSIONS)) {
    out.push(
      `INSERT OR IGNORE INTO sdr_users (email, name, role, client_id, status) VALUES (${q(s.email)}, ${q(s.name)}, ${q(s.role)}, ${q(s.client_id)}, 'active');`,
      `UPDATE sdr_users SET role = ${q(s.role)}, client_id = ${q(s.client_id)}, status = 'active' WHERE email = ${q(s.email)};`,
      `INSERT OR REPLACE INTO sdr_sessions (token_hash, user_id, expires_at) SELECT '${sha(s.token)}', id, '${expires}' FROM sdr_users WHERE email = ${q(s.email)};`,
    );
  }
  return out.join("\n") + "\n";
}

/** Put `role`'s session cookie on a Playwright BrowserContext. */
export async function signIn(context, role, baseURL = process.env.E2E_BASE_URL || "http://127.0.0.1:8787") {
  const s = SESSIONS[role];
  if (!s) throw new Error(`unknown role ${role}`);
  await context.addCookies([{ name: "sdr_session", value: s.token, url: baseURL, httpOnly: true, sameSite: "Lax" }]);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.stdout.write(sessionSql());
}
