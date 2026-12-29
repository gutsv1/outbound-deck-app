// AID-U-081 / AID-U-082 for AI reply drafts -- the AI Responder
// page in the roles model. It is an administration page: Super Admin and Admin
// get `action`, nobody else gets it at all. Decision A11: the admin defaults
// are built from the admin-only list, never by naming pages, which is what
// lets an Admin (Jasper) open a page added after the roles work.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_ROLES, PAGES, ROLE_DEFAULTS, pageForApi } from "../users";
import * as worker from "../index";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("AI Responder page registration", () => {
  it("AID-U-081 PAGES contains ai_responder in the Administration group", () => {
    expect(PAGES.find((p) => p.key === "ai_responder")).toEqual({
      key: "ai_responder", label: "AI Responder", group: "Administration", api: ["/api/airesponder"],
    });
    expect(PAGES.filter((p) => p.key === "ai_responder")).toHaveLength(1);
  });

  it("AID-U-081 role defaults: super_admin and admin = action, manager, member, viewer = none", () => {
    expect(ROLE_DEFAULTS.super_admin.ai_responder).toBe("action");
    expect(ROLE_DEFAULTS.admin.ai_responder).toBe("action");
    expect(ROLE_DEFAULTS.manager.ai_responder).toBe("none");
    expect(ROLE_DEFAULTS.member.ai_responder).toBe("none");
    expect(ROLE_DEFAULTS.viewer.ai_responder).toBe("none");
  });

  it("AID-U-081 the other pages keep their defaults, and every role has a level for every page", () => {
    for (const page of PAGES) {
      expect(ROLE_DEFAULTS.super_admin[page.key], page.key).toBe("action");
      expect(ROLE_DEFAULTS.admin[page.key], page.key).toBe("action");
      for (const role of APP_ROLES) expect(ROLE_DEFAULTS[role][page.key], `${role} ${page.key}`).toBeDefined();
    }
    for (const role of ["manager", "member", "viewer"] as const) {
      expect(ROLE_DEFAULTS[role].users).toBe("none");
      expect(ROLE_DEFAULTS[role].invites).toBe("none");
    }
    expect(ROLE_DEFAULTS.manager.leaddashboard).toBe("edit");
    expect(ROLE_DEFAULTS.member.leaddashboard).toBe("action");
    expect(ROLE_DEFAULTS.viewer.leaddashboard).toBe("view");
  });

  it("AID-U-081 pageForApi maps the config API to ai_responder and the draft routes to leaddashboard", () => {
    expect(pageForApi("/api/airesponder/kb/3")).toBe("ai_responder");
    expect(pageForApi("/api/airesponder")).toBe("ai_responder");
    expect(pageForApi("/api/airesponder/settings")).toBe("ai_responder");
    expect(pageForApi("/api/leaddashboard/draft")).toBe("leaddashboard");
    expect(pageForApi("/api/leaddashboard/draft/redraft")).toBe("leaddashboard");
    expect(pageForApi("/api/airesponderx")).toBeNull();
  });

  it("AID-U-082 src/index.ts still exports only its default handler, and types.ts imports nothing", () => {
    expect(Object.keys(worker)).toEqual(["default"]);
    expect(readFileSync(join(SRC, "types.ts"), "utf8")).not.toMatch(/^\s*import\s/m);
  });
});
