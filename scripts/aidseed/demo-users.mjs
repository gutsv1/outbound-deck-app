// The two fictional people of the DEMO set (scripts/seed-aidrafts.mjs --demo):
// Jasper, the Admin whose name is on screen in the QA video, and Riley, a
// Team Member (who must not see AI Responder). Sessions use the repo's own
// mechanism, as e2e/playwright/session.mjs does: a local-only token whose
// SHA-256 is a row in sdr_sessions, sent as the `sdr_session` cookie. No
// Google, no real account, no credential: these tokens only open the
// throwaway local D1 of scripts/aidraft-demo.sh.

import { createHash } from "node:crypto";
import { q } from "../mhseed/util.mjs";

export const DEMO_USERS = Object.freeze({
  admin: { token: "demo-local-jasper-session", email: "jasper@example.test", name: "Jasper Avery", role: "admin", client_id: null },
  // 583 is the one tenant the migrations seed (harness CLIENT_ID).
  member: { token: "demo-local-riley-session", email: "riley@example.test", name: "Riley Chen", role: "member", client_id: 583 },
});

/** Users (idempotent) + one 30-day session each. */
export function demoUsersSql(now = new Date()) {
  const expires = new Date(now.getTime() + 30 * 86_400_000).toISOString();
  const out = [];
  for (const s of Object.values(DEMO_USERS)) {
    const sha = createHash("sha256").update(s.token).digest("hex");
    out.push(
      `INSERT OR IGNORE INTO sdr_users (email, name, role, client_id, status) VALUES (${q(s.email)}, ${q(s.name)}, ${q(s.role)}, ${q(s.client_id)}, 'active');`,
      `UPDATE sdr_users SET name = ${q(s.name)}, role = ${q(s.role)}, client_id = ${q(s.client_id)}, status = 'active' WHERE email = ${q(s.email)};`,
      `INSERT OR REPLACE INTO sdr_sessions (token_hash, user_id, expires_at) SELECT '${sha}', id, '${expires}' FROM sdr_users WHERE email = ${q(s.email)};`,
    );
  }
  return out;
}
