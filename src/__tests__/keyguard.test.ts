// Instantly key guard (2026-10-09).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_KEY_RE, KEY_KEEP, isAgentKey, keptKeys, runKeyGuard } from "../keyguard";
import type { Env } from "../types";
import { createHarness, type Harness } from "./helpers/harness";

describe("isAgentKey", () => {
  it("KG-U-001: agent-minted names match; kept and other teams' keys do not", () => {
    for (const n of ["agent-2026-10-08", "reply-monitor-2026-10-09", "my-sdr-key", "SDR-Agent"]) expect(isAgentKey(n), n).toBe(true);
    for (const n of ["outbound-deck-sender", "outbound-deck-mh-reader", "crm-sync", "warmup tool"]) expect(isAgentKey(n), n).toBe(false);
  });
});

describe("KEY_KEEP", () => {
  it("KG-U-004: KEY_GUARD_KEEP adds exact names; blank adds none", () => {
    const keep = keptKeys({ KEY_GUARD_KEEP: " Ana's agent, crm-monitor ,," } as Env);
    expect(AGENT_KEY_RE.test("Ana's agent")).toBe(true);
    expect(isAgentKey("Ana's agent", keep)).toBe(false);
    expect(isAgentKey("crm-monitor", keep)).toBe(false);
    expect(isAgentKey("crm-monitor-2", keep)).toBe(true);
    expect([...keptKeys({ KEY_GUARD_KEEP: "" } as Env)]).toEqual([...KEY_KEEP]);
  });
});

describe("runKeyGuard", () => {
  let h: Harness; let deletes: string[] = [];
  beforeEach(async () => {
    h = await createHarness(true, true); deletes = [];
    Object.assign(h.env, { INSTANTLY_KEY_WESTPEAK: "k", KEY_GUARD_MODE: "active" });
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === "api.instantly.ai") {
        if (init?.method === "DELETE") { deletes.push(url.pathname.split("/").pop()!); return new Response("{}", { status: 200 }); }
        return new Response(JSON.stringify({ items: [{ id: "a", name: "outbound-deck-sender" }, { id: "b", name: "reply-monitor-2026-10-09" }, { id: "c", name: "crm-sync" }] }), { status: 200 });
      }
      return previous(input as RequestInfo, init);
    });
  });
  afterEach(async () => { vi.unstubAllGlobals(); await h.dispose(); });
  it("KG-U-002: deletes the agent key only, logs the unknown one", async () => {
    expect(await runKeyGuard(h.env)).toEqual({ deleted: ["westpeak:reply-monitor-2026-10-09"], unknown: ["westpeak:crm-sync"] });
    expect(deletes).toEqual(["b"]);
  });
  it("KG-U-005: only KEY_GUARD_MODE = \"active\" deletes; unset and any other value only log", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const mode of [undefined, "", "shadow", "Active"]) {
      h.env.KEY_GUARD_MODE = mode;
      log.mockClear();
      expect(await runKeyGuard(h.env), String(mode)).toEqual({ deleted: [], unknown: ["westpeak:crm-sync"] });
      expect(log.mock.calls.flat().join(" ")).toContain('"would_delete":["westpeak:reply-monitor-2026-10-09"]');
    }
    log.mockRestore();
    expect(deletes).toEqual([]);
  });
  it("KG-U-006: a key named in KEY_GUARD_KEEP is neither deleted nor logged", async () => {
    h.env.KEY_GUARD_KEEP = "reply-monitor-2026-10-09";
    expect(await runKeyGuard(h.env)).toEqual({ deleted: [], unknown: ["westpeak:crm-sync"] });
    expect(deletes).toEqual([]);
  });
  it("KG-U-003: keeps the Mailbox Health read key outbound-deck-mh-reader (GAP-1)", async () => {
    // The guard leaves both of the app's own keys alone.
    expect(KEY_KEEP).toContain("outbound-deck-mh-reader");
    expect(isAgentKey("outbound-deck-mh-reader")).toBe(false);
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "api.instantly.ai") return previous(input as RequestInfo, init);
      if (init?.method === "DELETE") { deletes.push(url.pathname.split("/").pop()!); return new Response("{}", { status: 200 }); }
      return new Response(JSON.stringify({ items: [{ id: "r", name: "outbound-deck-mh-reader" }, { id: "s", name: "outbound-deck-sender" }] }), { status: 200 });
    });
    expect(await runKeyGuard(h.env)).toEqual({ deleted: [], unknown: [] });
    expect(deletes).toEqual([]);
  });
});
