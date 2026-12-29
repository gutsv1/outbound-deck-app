import { describe, expect, it } from "vitest";
import { categoryVars, nameVars } from "../lacore";
import { LA_CATEGORY_TABLE, LA_NAME_RULES } from "../lacategories";

const inv = (vertical: string, company: string, domain = "example.com") => {
  const row = categoryVars(LA_CATEGORY_TABLE.inlume, vertical);
  return row ? nameVars(LA_NAME_RULES.inlume, vertical, company, domain, row) : null;
};

describe("Inlume name rules (Pedro 2026-12-05)", () => {
  it("drops gyms, fitness studios, spas and salons", () => {
    for (const c of ["Iron Gym", "Core Pilates Studio", "Glow Med Spa", "Serenity Day Spa", "Luxe Hair Salon", "Valley Fitness"])
      expect(inv("Health And Fitness", c), c).toBeNull();
  });
  it("drops hospitals, associations and non-practice names", () => {
    for (const c of ["Mercy Hospital", "State Dental Association", "Acme Software", "Healthy Living Blog"])
      expect(inv("Health And Fitness", c), c).toBeNull();
  });
  it("maps practice types to their own copy row", () => {
    expect(inv("Health And Fitness", "Bright Smile Dental")?.business_type).toBe("dental practices");
    expect(inv("Health And Fitness", "Back In Line Chiropractic")?.business_type).toBe("chiropractors");
    expect(inv("Health And Fitness", "Peak Physical Therapy")?.business_type).toBe("physical therapy clinics");
    expect(inv("Health And Fitness", "Northside Family Practice")?.business_type).toBe("medical practices");
    expect(inv("Health And Fitness", "", "smithdental.com")?.business_type).toBe("dental practices");
  });
  it("every mapped row still fills the Inlume copy variables", () => {
    const v = inv("Health And Fitness", "Clear Vision Optometry")!;
    for (const k of ["services", "ai_subject", "customers", "explanation"]) expect(v[k], k).toBeTruthy();
    expect(v.explanation.endsWith(".")).toBe(false);
  });
  it("Pets keeps only veterinary names", () => {
    expect(inv("Pets", "Oak Street Veterinary Clinic")?.business_type).toBe("veterinary clinics");
    expect(inv("Pets", "Happy Paws Animal Hospital")?.business_type).toBe("veterinary clinics");
    expect(inv("Pets", "Pet Supplies Plus")).toBeNull();
    expect(inv("Pets", "Doggy Day Spa")).toBeNull();
    expect(inv("Pets", "State Veterinary Association")).toBeNull();
  });
  it("brands without name rules keep their row", () => {
    const row = categoryVars(LA_CATEGORY_TABLE.cloudpeak, "Shopping")!;
    expect(nameVars(LA_NAME_RULES.cloudpeak, "Shopping", "Any Shop", "any.com", row)).toEqual(row);
  });
});
