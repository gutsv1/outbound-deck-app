// GET /api/clients -- the tenants this session may see.
//
// §4 defines no such endpoint, and three call sites were working around its
// absence rather than inventing one (task 9's header scope chip, detail.js's
// clientLabel(), and the admin invite screen's client picker, which was
// reduced to guessing the option list from whichever clients happened to be
// named on existing invites). This is that endpoint.
//
// ── THE SCOPE RULE, AND WHY IT IS NOT `adminOnly()` ──────────────────────────
//
// An admin is scoped to no client and gets the whole list: enumerating tenants
// is what they are for, and it is what makes the switcher and the invite
// picker possible.
//
// A member is NOT refused -- they are answered with the one client they
// already belong to. That is deliberately the same shape, not a 403:
//
//   * It is not an enumeration. A member learns nothing they did not already
//     have; /api/me has carried their own client_id and client_name since
//     task 8. The list is a projection of their own scope, never a directory.
//   * It mirrors the former resolveScope() (src/conversations.ts, removed 2026-11-03) -- branch on
//     `user.role`, and a member whose client_id is NULL sees NOTHING rather
//     than everything. That failure mode (a corrupt or half-migrated row
//     silently becoming an admin) is the one the read path is built to avoid,
//     so this file avoids it the same way rather than a new way.
//   * The alternative, a 403, would push every caller into a role branch to
//     find out whether it may even ask, which is how the scope chip ends up
//     with two code paths that drift.

import type { Env, SdrUser } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

interface ClientRow {
  id: number;
  name: string;
}

export async function handleListClients(env: Env, user: SdrUser): Promise<Response> {
  // Sorted by NAME, not id. The id is the dashboard's and carries no meaning
  // to read in order; the picker and the switcher are both read alphabetically.
  if (user.role === "admin") {
    const rows =
      (await env.DB.prepare("SELECT id, name FROM sdr_clients ORDER BY name, id").all<ClientRow>())
        .results ?? [];
    return json({ ok: true, clients: rows });
  }

  // Branching on `role` and NOT on `client_id` -- see the note above. 0001's
  // `CHECK (role = 'admin' OR client_id IS NOT NULL)` means this row cannot
  // currently be written, so this is defence behind a constraint rather than
  // a live path; it stays because the day that CHECK is relaxed, the default
  // has to be "sees nothing" and not "sees everything".
  if (user.client_id === null || user.client_id === undefined) {
    return json({ ok: true, clients: [] });
  }

  const own = await env.DB.prepare("SELECT id, name FROM sdr_clients WHERE id = ?")
    .bind(user.client_id)
    .first<ClientRow>();
  // A member whose client row is missing gets an empty list, not a fabricated
  // one. /api/me already returns a null client_name in that case and the UI
  // renders "Unknown client" from it; inventing a name here would give the two
  // endpoints different opinions about the same broken row.
  return json({ ok: true, clients: own ? [own] : [] });
}
