// Self-assigned call/demo tasks move to the human SDR (2026-10-08, 800140).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isCallTask, runCallTaskReassign } from "../reassign";
import { createHarness, type Harness } from "./helpers/harness";

describe("isCallTask", () => {
  it("RA-U-001: call/demo hand-offs match; Adam's own follow-ups do not", () => {
    for (const s of ["DEMO CALL — James UtegiLora, 4:45 PM ET today", "Call to Book 607-555-1367", "Lead Gave Availability - Book ASAP", "LOCK SLOT NOW — send draft", "Send Zoom invite - Edmund Li demo", "Call - CET", "SDR call with Leo - Fri Oct 23, 10:30am Saint Lucia time", "Intro call w/ Dana"])
      expect(isCallTask({ subject: s, type: "task" }), s).toBe(true);
    for (const s of ["Follow up #1 — check for demo booking", "Follow up on Instantly reply", "FU#3 gate watch", "Callback check-in note", "Follow up #1 - confirm call day (Oct 23 or Oct 26)"])
      expect(isCallTask({ subject: s, type: "task" }), s).toBe(false);
    expect(isCallTask({ subject: "anything", type: "call" })).toBe(true);
  });
  it("RA-U-004 (2026-10-19, Abe): a BFY YES task is never a call hand-off, even as a call/meeting type", () => {
    for (const s of ["BFY YES - Jane Doe, Acme Co", "BFY YES Jane (lowercase prefix match)", "BFY YES — build the agent"])
      expect(isCallTask({ subject: s, type: "call" }), s).toBe(false);
    expect(isCallTask({ subject: "BFY YES - Jane Doe", type: "meeting" })).toBe(false);
    expect(isCallTask({ subject: "Demo call for BFY YES list", type: "task" })).toBe(true);
  });
});

describe("runCallTaskReassign", () => {
  let h: Harness; let puts: { id: string; body: Record<string, unknown> }[] = [];
  beforeEach(async () => {
    h = await createHarness(true, true); puts = [];
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const ok = (d: unknown) => new Response(JSON.stringify({ success: true, data: d }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.hostname.endsWith("pipedrive.com")) {
        if (url.pathname.endsWith("/activities") && (init?.method ?? "GET") === "GET") {
          expect(url.searchParams.get("user_id")).toBe("1000107");
          return ok([{ id: 1, subject: "DEMO CALL — James", type: "task", deal_id: 800140 }, { id: 2, subject: "Follow up #1", type: "task", deal_id: 5 }, { id: 3, subject: "x", type: "call", deal_id: 6 }]);
        }
        const m = /\/activities\/(\d+)$/.exec(url.pathname);
        if (m && init?.method === "PUT") { puts.push({ id: m[1], body: JSON.parse(String(init.body)) }); return ok({ id: Number(m[1]) }); }
      }
      return previous(input as RequestInfo, init);
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  it("RA-U-002: moves only call/demo tasks to 10000121", async () => {
    expect(await runCallTaskReassign(h.env, new Date("2026-10-08T21:00:00Z"))).toMatchObject({ checked: 3, moved: 2 });
    expect(puts.map((p) => p.id)).toEqual(["1", "3"]);
    expect(puts[0].body).toEqual({ user_id: 10000121 });
  });
  it("RA-U-003: a red Pipedrive budget skips the sweep", async () => {
    await h.seedQuota(10_000, 4_630_000);
    expect(await runCallTaskReassign(h.env)).toMatchObject({ moved: 0, skipped: "quota_red" });
    expect(puts).toHaveLength(0);
  });
});
