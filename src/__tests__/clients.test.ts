// GET /api/clients -- the tenants a session may see.
//
// The load-bearing case is the member's: they are ANSWERED, not refused, but
// with exactly their own client and never a directory of everyone else's. Two
// of these are negative assertions about what a member cannot learn.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";

let h: AuthHarness;
let admin: string;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(
    await h.seedUser({ email: "toby@westpeak.example", role: "admin", client_id: null }),
  );
});

afterEach(async () => {
  await h.dispose();
});

const clients = (cookie: string | null) => h.api("GET", "/api/clients", { cookie });

async function memberOf(clientId: number | null): Promise<string> {
  const id = await h.seedUser({
    email: `member${clientId}@acme.com`,
    role: "member",
    client_id: clientId,
  });
  return h.sessionFor(id);
}

describe("an admin", () => {
  it("gets every client, name-sorted", async () => {
    await h.seedClient(901, "Acme");
    await h.seedClient(902, "Zeta");

    expect(await (await clients(admin)).json()).toEqual({
      ok: true,
      clients: [
        { id: 901, name: "Acme" },
        { id: CLIENT_ID, name: "Westpeak" },
        { id: 902, name: "Zeta" },
      ],
    });
  });

  it("gets the seeded tenant on a fresh install, not an empty list", async () => {
    // 0001 seeds (583, 'Westpeak'). The invite form's picker is built from
    // this, so an empty answer here would leave an admin unable to invite
    // anyone to the only client that exists.
    expect(await (await clients(admin)).json()).toEqual({
      ok: true,
      clients: [{ id: CLIENT_ID, name: "Westpeak" }],
    });
  });
});

describe("a member", () => {
  it("is answered with their own client rather than refused", async () => {
    expect(await (await clients(await memberOf(CLIENT_ID))).json()).toEqual({
      ok: true,
      clients: [{ id: CLIENT_ID, name: "Westpeak" }],
    });
  });

  it("NEGATIVE: cannot enumerate the other tenants", async () => {
    await h.seedClient(901, "Acme");
    await h.seedClient(902, "Zeta");

    const body = (await (await clients(await memberOf(CLIENT_ID))).json()) as {
      clients: { id: number }[];
    };
    expect(body.clients.map((c) => c.id)).toEqual([CLIENT_ID]);
  });

  it("a member with NO client is refused by the SCHEMA, before this route sees them", async () => {
    // The failure mode resolveScope() (former src/conversations.ts) was built to
    // avoid -- branching on `client_id` instead of `role`, which promotes a
    // corrupt row to an admin -- turns out to be unreachable from here: 0001
    // carries `CHECK (role = 'admin' OR client_id IS NOT NULL)`, so the row
    // cannot be written at all.
    //
    // handleListClients() still branches on `role` and still answers that
    // case with an EMPTY list. Asserting the CHECK rather than deleting the
    // test, because the reason the branch is safe is the constraint, and a
    // migration that dropped it should fail here and not in production.
    await expect(
      h.seedUser({ email: "orphan@acme.com", role: "member", client_id: null }),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("a member whose client row is gone gets an empty list, not an invented name", async () => {
    const cookie = await memberOf(CLIENT_ID);
    await h.env.DB.prepare("DELETE FROM sdr_clients WHERE id = ?").bind(CLIENT_ID).run();
    expect(await (await clients(cookie)).json()).toEqual({ ok: true, clients: [] });
  });
});

describe("the gate", () => {
  it("is 401 for no session at all -- this is not a public endpoint", async () => {
    const res = await clients(null);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthenticated" });
  });

  it("never caches -- onboarding a client must show up on the next load", async () => {
    expect((await clients(admin)).headers.get("Cache-Control")).toBe("no-store");
  });
});
