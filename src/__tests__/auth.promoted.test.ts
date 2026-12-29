// A teammate promoted in User Management must get in everywhere an
// administrator does, and nobody else may gain anything from it.
import { describe, expect, it } from "vitest";
import { withPromotedRole } from "../auth";
import type { SdrUser } from "../types";

const row = (role: string, app_role: string | null) =>
  ({ id: 1, email: "a@b.example", name: null, role, app_role, client_id: 7, status: "active" }) as unknown as SdrUser;

describe("withPromotedRole", () => {
  it("raises an account whose app_role is admin or super_admin, and drops its client scope", () => {
    for (const r of ["admin", "super_admin"]) {
      expect(withPromotedRole(row("member", r))).toMatchObject({ role: "admin", client_id: null, app_role: r });
    }
  });
  it("leaves every other account exactly as stored", () => {
    for (const r of [null, "manager", "member", "viewer", "nonsense"]) {
      const u = row("member", r);
      expect(withPromotedRole(u)).toBe(u);
    }
    const admin = row("admin", "viewer");
    expect(withPromotedRole(admin)).toBe(admin);
  });
});
