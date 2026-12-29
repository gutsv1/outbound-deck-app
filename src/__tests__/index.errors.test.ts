// F73 (fix round 5): a throw inside an ASYNC /api handler must land in the
// router's JSON 500 catch-all, not reject worker.fetch.
//
// `return apiRouter(...)` inside the try block handed back a pending promise;
// its rejection settled after the try had already exited, so production served
// Cloudflare's 1101 error page instead of {ok:false,error:"server_error"}.
// The trigger here is a real handler with no catch of its own
// (handleListClients) reading a table that no longer exists.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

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

describe("F73 — async handler throws", () => {
  it("F73: a throwing /api handler is answered by the JSON 500, not a rejected fetch", async () => {
    await h.env.DB.prepare("PRAGMA foreign_keys = OFF").run();
    await h.env.DB.prepare("DROP TABLE sdr_clients").run();

    const res = await h.api("GET", "/api/clients", { cookie: admin });

    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type") ?? "").toContain("application/json");
    const body = (await res.json()) as { ok: boolean; error: string; detail?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("server_error");
    expect(body.detail ?? "").toContain("sdr_clients");
  });

  it("F73 control: the same route still answers 200 when nothing throws", async () => {
    const res = await h.api("GET", "/api/clients", { cookie: admin });
    expect(res.status).toBe(200);
  });
});
