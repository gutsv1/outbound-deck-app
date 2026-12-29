// Outbound Deck roles + page permissions (2026-11-30).
// Five roles, page-level view/edit/action, enforced here (backend) and in the
// nav/router (frontend). Existing users were promoted to super_admin by
// migration 0060 exactly once; new users default to 'member'.

import type { Env, SdrUser } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

export type AppRole = "super_admin" | "admin" | "manager" | "member" | "viewer";
export type PermLevel = "none" | "view" | "edit" | "action";

export const APP_ROLES: AppRole[] = ["super_admin", "admin", "manager", "member", "viewer"];
export const ROLE_LABELS: Record<AppRole, string> = {
  super_admin: "Super Admin", admin: "Admin", manager: "Manager",
  member: "Team Member", viewer: "Viewer",
};
const LEVEL_RANK: Record<PermLevel, number> = { none: 0, view: 1, edit: 2, action: 3 };

/** Every gated page. `api` lists the API path prefixes that belong to it. */
export interface PageDef { key: string; label: string; group: string; api: string[] }
export const PAGES: PageDef[] = [
  { key: "leaddashboard", label: "Lead Dashboard", group: "SDR Ops", api: ["/api/leaddashboard"] },
  { key: "leadsources", label: "Lead Sources", group: "SDR Ops", api: ["/api/leadsources", "/api/obgate"] },
  { key: "lead_automation", label: "Lead Automation", group: "SDR Ops", api: ["/api/lead-automation"] },
  { key: "mailboxes", label: "All Mailboxes", group: "SDR Ops", api: ["/api/mailboxes", "/api/mh", "/api/integrations"] },
  { key: "mailbox_connection", label: "Mailbox Connection", group: "SDR Ops", api: ["/api/mh-dbl", "/api/pd"] },
  { key: "domain_tracking", label: "Domain Tracking", group: "SDR Ops", api: ["/api/domains", "/api/domain"] },
  { key: "campaign_performance", label: "Campaign Performance", group: "SDR Ops", api: ["/api/coldcampaigns", "/api/campaigns", "/api/reports", "/api/outbound"] },
  { key: "audit", label: "Intent Audit", group: "SDR Ops", api: ["/api/audit"] },
  { key: "sla", label: "Reply SLA", group: "SDR Ops", api: ["/api/sla"] },
  { key: "directives", label: "Directives", group: "SDR Ops", api: ["/api/directives"] },
  { key: "customizer", label: "Customizer", group: "SDR Ops", api: ["/api/customizer"] },
  { key: "bookings", label: "Bookings", group: "SDR Ops", api: ["/api/bookings"] },
  { key: "agents", label: "Agents", group: "SDR Ops", api: ["/api/agents"] },
  { key: "deals", label: "Deals", group: "SDR Ops", api: ["/api/deals"] },
  { key: "users", label: "User Management", group: "Administration", api: ["/api/users"] },
  { key: "invites", label: "Invites", group: "Administration", api: ["/api/invites"] },
  { key: "ai_responder", label: "AI Responder", group: "Administration", api: ["/api/airesponder"] },
];

/** Baseline permissions per role (a per-user row overrides a single page). */
// User Management, Invites and AI Responder are administration pages: no
// non-admin role gets them by default, not even read-only. The admin role
// gets `action` on every one of them from this list, never by name, so a page
// added here cannot be left at `none` for an Admin.
// Lead Automation (2026-12-04, plan AD-13) is admin-only too: it shows the
// lead-load ledger and, in Phase 2, switches spend on BuiltWith, ELV and
// Instantly, so Manager, Team Member and Viewer default to none.
const ADMIN_ONLY_PAGES = ["users", "invites", "ai_responder", "lead_automation"];
const VIEW_ALL: Record<string, PermLevel> = Object.fromEntries(
  PAGES.filter((p) => !ADMIN_ONLY_PAGES.includes(p.key)).map((p) => [p.key, "view"]),
);
const NONE_ADMIN: Record<string, PermLevel> = Object.fromEntries(ADMIN_ONLY_PAGES.map((k) => [k, "none"]));
export const ROLE_DEFAULTS: Record<AppRole, Record<string, PermLevel>> = {
  super_admin: Object.fromEntries(PAGES.map((p) => [p.key, "action"])),
  admin: { ...VIEW_ALL, ...Object.fromEntries(ADMIN_ONLY_PAGES.map((k) => [k, "action" as PermLevel])), ...Object.fromEntries(
    PAGES.filter((p) => !ADMIN_ONLY_PAGES.includes(p.key)).map((p) => [p.key, "action" as PermLevel])) },
  manager: { ...VIEW_ALL, ...NONE_ADMIN, ...Object.fromEntries(
    ["leaddashboard", "leadsources", "campaign_performance", "sla"].map((k) => [k, "edit" as PermLevel])) },
  member: { ...VIEW_ALL, ...NONE_ADMIN, leaddashboard: "action", sla: "edit" },
  viewer: { ...VIEW_ALL, ...NONE_ADMIN },
};

export function effectiveRole(user: SdrUser): AppRole {
  const raw = (user as unknown as { app_role?: string | null }).app_role;
  if (raw && APP_ROLES.includes(raw as AppRole)) return raw as AppRole;
  // Legacy rows (should not exist after 0060) keep their old power.
  return user.role === "admin" ? "super_admin" : "member";
}

export function isAdminRole(role: AppRole): boolean {
  return role === "super_admin" || role === "admin";
}

/** The user's permission map: role defaults with per-user overrides applied. */
export async function permissionsFor(env: Env, user: SdrUser): Promise<Record<string, PermLevel>> {
  const role = effectiveRole(user);
  const base: Record<string, PermLevel> = { ...(ROLE_DEFAULTS[role] || ROLE_DEFAULTS.viewer) };
  try {
    const rows = await env.DB.prepare("SELECT page, level FROM sdr_page_perms WHERE user_id = ?")
      .bind(user.id).all<{ page: string; level: PermLevel }>();
    for (const r of rows.results ?? []) if (r.page in base) base[r.page] = r.level;
  } catch { /* table missing → role defaults stand */ }
  return base;
}

export async function can(env: Env, user: SdrUser, page: string, need: PermLevel = "view"): Promise<boolean> {
  if (effectiveRole(user) === "super_admin") return true;
  const perms = await permissionsFor(env, user);
  const have = perms[page] ?? "none";
  return LEVEL_RANK[have] >= LEVEL_RANK[need];
}

/** The gated page an API path belongs to (longest prefix wins), or null. */
export function pageForApi(path: string): string | null {
  let best: { page: string; len: number } | null = null;
  for (const p of PAGES) {
    for (const prefix of p.api) {
      if (path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "?")) {
        if (!best || prefix.length > best.len) best = { page: p.key, len: prefix.length };
      }
    }
  }
  return best ? best.page : null;
}

export async function auditPerm(env: Env, actor: SdrUser, action: string, target: { id?: number; email?: string } | null, detail: unknown): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO sdr_perm_audit (actor_id, actor_email, action, target_id, target_email, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(actor.id, actor.email, action, target?.id ?? null, target?.email ?? null, JSON.stringify(detail ?? {}).slice(0, 800), new Date().toISOString()).run();
  } catch { /* audit must never break a request */ }
}

// ── User Management API (super_admin / admin only) ─────────────────────────

function refuse(): Response { return json({ ok: false, error: "admin_required" }, 403); }

/** GET /api/users — accounts + roles + effective page levels. */
export async function handleUsersList(env: Env, user: SdrUser): Promise<Response> {
  const role = effectiveRole(user);
  if (!isAdminRole(role)) return refuse();
  const rows = await env.DB.prepare(
    "SELECT id, email, name, role, COALESCE(app_role, CASE role WHEN 'admin' THEN 'super_admin' ELSE 'member' END) AS app_role, status, client_id FROM sdr_users WHERE status = 'active' ORDER BY id ASC",
  ).all<{ id: number; email: string; name: string | null; role: string; app_role: string; status: string; client_id: number | null }>();
  const users = [];
  for (const u of rows.results ?? []) {
    const perms = await permissionsFor(env, u as unknown as SdrUser);
    users.push({ ...u, level: ROLE_LABELS[effectiveRole(u as unknown as SdrUser)], perms });
  }
  const overrides: Record<string, Record<string, PermLevel>> = {};
  try {
    const ov = await env.DB.prepare("SELECT user_id, page, level FROM sdr_page_perms").all<{ user_id: number; page: string; level: PermLevel }>();
    for (const r of ov.results ?? []) (overrides[r.user_id] ||= {})[r.page] = r.level;
  } catch { /* none */ }
  return json({ ok: true, users, overrides, pages: PAGES, roles: APP_ROLES.map((r) => ({ key: r, label: ROLE_LABELS[r] })), me: { id: user.id, role } });
}

/** POST /api/users/role { id, role } — change a user's role. */
export async function handleUserSetRole(request: Request, env: Env, user: SdrUser): Promise<Response> {
  const actorRole = effectiveRole(user);
  if (!isAdminRole(actorRole)) return refuse();
  let b: { id?: number; role?: string };
  try { b = await request.json() as { id?: number; role?: string }; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const id = Number(b.id || 0);
  const role = String(b.role || "");
  if (!id || !APP_ROLES.includes(role as AppRole)) return json({ ok: false, error: "bad_input", roles: APP_ROLES }, 400);
  const target = await env.DB.prepare("SELECT id, email, COALESCE(app_role,'member') AS app_role FROM sdr_users WHERE id = ?").bind(id)
    .first<{ id: number; email: string; app_role: string }>();
  if (!target) return json({ ok: false, error: "not_found" }, 404);
  // Nobody edits their own role — a Super Admin cannot quietly demote or
  // promote themselves, and an Admin cannot escalate through the UI.
  if (target.id === user.id) return json({ ok: false, error: "self_role_change_blocked", detail: "Ask another Super Admin to change your role." }, 403);
  // Only a Super Admin may create or remove Super Admins, or touch one.
  if ((target.app_role === "super_admin" || role === "super_admin") && actorRole !== "super_admin") {
    return json({ ok: false, error: "super_admin_required" }, 403);
  }
  await env.DB.prepare("UPDATE sdr_users SET app_role = ? WHERE id = ?").bind(role, id).run();
  await auditPerm(env, user, "role_changed", { id: target.id, email: target.email }, { from: target.app_role, to: role });
  return json({ ok: true, id, role });
}

/** POST /api/users/perms { id, page, level } — set one page's level ("reset" clears). */
export async function handleUserSetPerm(request: Request, env: Env, user: SdrUser): Promise<Response> {
  const actorRole = effectiveRole(user);
  if (!isAdminRole(actorRole)) return refuse();
  let b: { id?: number; page?: string; level?: string };
  try { b = await request.json() as { id?: number; page?: string; level?: string }; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const id = Number(b.id || 0);
  const page = String(b.page || "");
  const level = String(b.level || "");
  if (!id || !PAGES.some((p) => p.key === page)) return json({ ok: false, error: "bad_input" }, 400);
  const target = await env.DB.prepare("SELECT id, email, COALESCE(app_role,'member') AS app_role FROM sdr_users WHERE id = ?").bind(id)
    .first<{ id: number; email: string; app_role: string }>();
  if (!target) return json({ ok: false, error: "not_found" }, 404);
  if (target.id === user.id) return json({ ok: false, error: "self_change_blocked" }, 403);
  if (target.app_role === "super_admin" && actorRole !== "super_admin") return json({ ok: false, error: "super_admin_required" }, 403);
  // An Admin cannot grant a level above their own on that page.
  if (actorRole !== "super_admin") {
    const mine = await permissionsFor(env, user);
    if (LEVEL_RANK[level as PermLevel] > LEVEL_RANK[mine[page] ?? "none"]) {
      return json({ ok: false, error: "cannot_grant_above_own", cap: mine[page] ?? "none" }, 403);
    }
  }
  if (level === "reset") {
    await env.DB.prepare("DELETE FROM sdr_page_perms WHERE user_id = ? AND page = ?").bind(id, page).run();
  } else {
    if (!(level in LEVEL_RANK)) return json({ ok: false, error: "bad_input" }, 400);
    await env.DB.prepare(
      "INSERT INTO sdr_page_perms (user_id, page, level) VALUES (?, ?, ?) ON CONFLICT(user_id, page) DO UPDATE SET level = excluded.level",
    ).bind(id, page, level).run();
  }
  await auditPerm(env, user, "permission_changed", { id: target.id, email: target.email }, { page, level });
  return json({ ok: true, id, page, level });
}

/** GET /api/users/audit — recent role/permission changes. */
export async function handlePermAudit(env: Env, user: SdrUser): Promise<Response> {
  if (!isAdminRole(effectiveRole(user))) return refuse();
  const rows = await env.DB.prepare(
    "SELECT actor_email, action, target_email, detail, created_at FROM sdr_perm_audit ORDER BY id DESC LIMIT 100",
  ).all<{ actor_email: string; action: string; target_email: string; detail: string; created_at: string }>();
  return json({ ok: true, entries: rows.results ?? [] });
}

/** GET /api/users/me — the caller's role + page levels (drives the nav). */
export async function handleMyPermissions(env: Env, user: SdrUser): Promise<Response> {
  const role = effectiveRole(user);
  return json({ ok: true, role, label: ROLE_LABELS[role], is_admin: isAdminRole(role), perms: await permissionsFor(env, user), pages: PAGES });
}

/** POST /api/users/remove { id } — revoke an account's access.
 *  SOFT removal on purpose: the row is disabled and every session is deleted,
 *  but the user record survives so lead responses, send history and the audit
 *  trail keep pointing at a real person. */
export async function handleUserRemove(request: Request, env: Env, user: SdrUser): Promise<Response> {
  const actorRole = effectiveRole(user);
  if (!isAdminRole(actorRole)) return json({ ok: false, error: "admin_required" }, 403);
  let b: { id?: number };
  try { b = await request.json() as { id?: number }; } catch { return json({ ok: false, error: "bad_json" }, 400); }
  const id = Number(b.id || 0);
  if (!id) return json({ ok: false, error: "missing_id" }, 400);
  const target = await env.DB.prepare(
    "SELECT id, email, COALESCE(app_role,'member') AS app_role, status FROM sdr_users WHERE id = ?",
  ).bind(id).first<{ id: number; email: string; app_role: string; status: string }>();
  if (!target) return json({ ok: false, error: "not_found" }, 404);
  if (target.id === user.id) {
    return json({ ok: false, error: "self_remove_blocked", detail: "You cannot remove your own account. Ask another Super Admin." }, 403);
  }
  // Only a Super Admin may remove a Super Admin.
  if (target.app_role === "super_admin" && actorRole !== "super_admin") {
    return json({ ok: false, error: "super_admin_required" }, 403);
  }
  // Never leave the workspace without a way to administer it.
  if (target.app_role === "super_admin") {
    const left = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_users WHERE COALESCE(app_role,'') = 'super_admin' AND status = 'active' AND id <> ?",
    ).bind(id).first<{ n: number }>();
    if (!left || left.n < 1) {
      return json({ ok: false, error: "last_super_admin", detail: "This is the last active Super Admin — promote someone else first." }, 409);
    }
  }
  await env.DB.prepare("UPDATE sdr_users SET status = 'disabled', app_role = app_role WHERE id = ?").bind(id).run();
  // Kill every live session: access ends now, not at the next token refresh.
  const killed = await env.DB.prepare("DELETE FROM sdr_sessions WHERE user_id = ?").bind(id).run();
  await auditPerm(env, user, "user_removed", { id: target.id, email: target.email },
    { role: target.app_role, sessions_revoked: killed.meta?.changes ?? 0 });
  return json({ ok: true, id, email: target.email, sessions_revoked: killed.meta?.changes ?? 0 });
}
