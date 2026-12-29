// Lead Automation category table (run a629f256, Phase 2 task 13, AD-9).
// DATA ONLY: brand x BuiltWith META.Vertical -> the custom variables the
// brand's LEGACY BuiltWith copy needs, plus the CloudPeak low-fit list.
//
// DRAFT (GAP-1): Adam's draft for Pedro's review, seeded from what the live
// loaders already send, not invented:
//  - CloudPeak: verticals from /srv/bwwork/web1203/bin/build.py (VMAP = the
//    store verticals, V_DROP = dropped ones); wording follows the variables
//    on live LEGACY CloudPeak BuiltWith leads (Westpeak Customizer).
//  - Inlume: /srv/refill-1204/bin/bwbuild4.py (INV_V, the MED and vet
//    tuples, EXPL).
//  - PelicanIQ: bwbuild4.py VF ("same mapping as plq1203 (approved)").
//  - Low-fit: web1203 V_DROP non-store verticals + /srv/lists-work/cpfit.py
//    (positive-reply analysis 2026-11-17).
// Review table: runs/a629f256.../category-table-draft.md. lacore matches the
// keys through normVertical, so case and spacing do not matter.
import type { LaBrand, LaCategoryRows, LaNameRules } from "./lacore";

/** Approved by Pedro 2026-12-05 (all five recommendations accepted). */
export const CATEGORY_TABLE_STATUS: "draft" | "approved" = "approved";

/** Custom variables each Customizer profile's LIVE copy uses (active
 *  variants of the LEGACY BuiltWith campaigns, read 2026-12-04). Every row
 *  of the profile's brand fills all of them (LA-U-024). */
export const REQUIRED_VARS: Readonly<Record<"westpeak" | "inlume" | "plq", readonly string[]>> = {
  westpeak: ["services", "explanation", "explanation2", "examples"],
  inlume: ["services", "ai_subject", "customers", "explanation"],
  plq: ["services", "examples"],
};

/** Reviewer notes (AD-9), shown next to the draft status. */
export const CATEGORY_TABLE_NOTES: readonly string[] = [
  "Approved 2026-12-05 from the live loaders' maps.",
  "CloudPeak: Society and the other non-store verticals are low-fit and dropped.",
  "CloudPeak: Health And Fitness and Pets are left out (the live builder hands them to Inlume).",
  "Inlume Health And Fitness: only practice-like company names load (dental, chiro, physio, counseling, nutrition, optometry, medical); gyms, fitness studios, spas and salons are dropped.",
  "Inlume Pets: only veterinary names load; pet stores are dropped.",
  "PelicanIQ: Law, Govt And Politics is left out until a law-firm name rule exists.",
  "Adult is in no table, so it is never loaded.",
];

// -- CloudPeak (profile westpeak) ------------------------------------------
// Copy: "...read about your {{services}}. {{explanation}} {{examples}}" and
// "Hope you're doing well. {{explanation2}} Are you interested...".

/** bt = who they are, services = what they sell, what = "your ___",
 *  n + unit = the live "they saw N new orders in just 30 days" line. */
const cp = (bt: string, services: string, what: string, n: number, unit: "orders" | "inquiries") => ({
  business_type: bt,
  services,
  explanation: `I work at Westpeak, helping ${bt} get more customers and grow their sales.`,
  explanation2: `Our AI-powered platform makes marketing your ${what} easy. Our automated features save you time and help boost sales by connecting you with more customers.`,
  examples: `We recently launched a marketing campaign for one of our clients and they saw ${n} new ${unit} in just 30 days.`,
});
/** web1203's "online" fallback (verticals outside VMAP and V_DROP). */
const CP_GENERIC = cp("online stores", "products", "online store", 120, "orders");

const CLOUDPEAK: LaCategoryRows = {
  "Style And Fashion": cp("fashion brands", "clothing and accessories", "fashion brand", 150, "orders"),
  "Home And Garden": cp("home and garden stores", "home and garden products", "store", 120, "orders"),
  "Food And Drink": cp("food and drink brands", "food and drink products", "food business", 120, "orders"),
  "Art And Entertainment": cp("creative businesses", "creative work", "business", 150, "inquiries"),
  "Technology And Computing": cp("tech retailers", "tech products", "online store", 95, "orders"),
  "Sports": cp("sports retailers", "sports gear", "store", 120, "orders"),
  "Automotive And Vehicles": cp("automotive businesses", "automotive products", "business", 75, "inquiries"),
  "Hobbies And Interests": cp("hobby stores", "hobby supplies", "store", 120, "orders"),
  "Business And Industrial": cp("suppliers", "supplies", "supply business", 120, "orders"),
  "Family And Parenting": cp("baby and kids stores", "baby and kids products", "store", 120, "orders"),
  "Shopping": cp("retailers", "products", "retail store", 120, "orders"),
  "Travel": cp("travel businesses", "travel experiences", "travel business", 95, "inquiries"),
  "Science": CP_GENERIC,
  "Unknown": CP_GENERIC,
  // Low-fit verticals (LA_LOW_FIT) keep the generic row so the filter
  // counts them as low_fit (rule 8) rather than unmapped_category (rule 7).
  // The row is never sent while the vertical is on the list.
  "Law, Govt And Politics": CP_GENERIC,
  "Religion And Spirituality": CP_GENERIC,
  "Real Estate": CP_GENERIC,
  "Careers": CP_GENERIC,
  "Education": CP_GENERIC,
  "Finance": CP_GENERIC,
  "News": CP_GENERIC,
  "Society": CP_GENERIC,
};

/** CloudPeak low-fit verticals: web1203 V_DROP "nonstore_vertical" plus
 *  Society (cpfit.py: charities, associations, non-profits, societies). */
export const LA_LOW_FIT: readonly string[] = [
  "Law, Govt And Politics", "Religion And Spirituality", "Real Estate", "Careers",
  "Education", "Finance", "News", "Society",
];

// -- Inlume (profile inlume) --------------------------------------------------
// Copy: "...new {{services}} clients for {{companyName}} ... your
// {{ai_subject}} growth lead", "new {{customers}} inquires. I asked because
// {{explanation}}." The copy adds the full stop, so explanation has none
// (bwbuild4 adds one, which renders as "..").

/** bwbuild4 tuple (bt, services, customers, ai_subject, unit) + EXPL[bt]. */
const inv = (bt: string, services: string, customers: string, ai_subject: string, unit: string, help: string) => ({
  business_type: bt,
  services,
  customers,
  ai_subject,
  explanation: `I work at Inlume and help ${bt} ${help}`,
  examples: `We recently launched a marketing campaign for a client, resulting in over a 35 percent increase in new ${unit} within 15 days.`,
});

const INLUME: LaCategoryRows = {
  // bwbuild4 MED: the fallback for Health And Fitness without a name match.
  "Health And Fitness": inv("medical practices", "medical services", "patients", "patients", "appointments",
    "get more patients, increase appointments, and grow their online presence"),
  "Pets": inv("veterinary clinics", "veterinary care", "patients", "clients", "appointments",
    "reach more pet owners, fill appointments, and grow their online presence"),
};

/** bwbuild4 INVK, minus fitness studios and (med) spas (Pedro 2026-12-05).
 *  Order matters: the drops run first, then the practice types. */
const INV_DROP = /hospital|health ?system|universit|college|school|county|government|pharma|insurance|staffing|software|consult|association|society|foundation|journal|news|yoga|pilates|fitness|\bgym|crossfit|barre|personal ?train|\bspas?\b|med ?spa|medical ?spa|salon|massage|aesthetic|botox|laser|cosmetic|beauty|nails?\b|tanning|barber/i;
const PRACTICE = [
  [/dental|dentist|\bdds\b|\bdmd\b|orthodont|endodont|periodont/i, inv("dental practices", "dental services", "patients", "patients", "appointments",
    "get more patients, fill their schedules, and grow their online presence")],
  [/chiro/i, inv("chiropractors", "chiropractic care", "patients", "patients", "appointments",
    "get more patients, increase bookings, and grow their online presence")],
  [/physio|physical ?therap|rehab|sports ?injur|osteopat/i, inv("physical therapy clinics", "physical therapy services", "patients", "patients", "appointments",
    "get more patients, fill appointments, and grow their online presence")],
  [/counsel|therap|psych|mental|behavioral/i, inv("counseling practices", "therapy services", "patients", "clients", "sessions",
    "reach more clients, book more sessions, and grow their online presence")],
  [/nutrition|dietit/i, inv("nutrition practices", "nutrition services", "patients", "clients", "bookings",
    "get more clients, increase bookings, and grow their online reach")],
  [/optomet|eye ?care|vision|optical|optician/i, inv("optometry practices", "eye care services", "patients", "patients", "appointments",
    "get more patients, increase appointments, and grow their online presence")],
  [/clinic|medical|medicine|physician|doctor|\bmd\b|health ?care|family ?practice|pediatric|urgent ?care|derm|podiat|ortho|cardio|wom[ae]n'?s ?health|obgyn|\bent\b|allergy|sleep|\bpain\b|wellness|acupunct|naturopath|integrative|holistic/i,
    null],
] as const;

const INLUME_NAMES: LaNameRules = {
  "Health And Fitness": [
    { rx: INV_DROP, vars: null },
    ...PRACTICE.map(([rx, vars]) => ({ rx, vars: vars ?? INLUME["Health And Fitness"] })),
  ],
  "Pets": [
    { rx: /association|society|foundation|universit|college|school|rescue|shelter|humane|journal|news|insurance|pharma/i, vars: null },
    { rx: /\bvets?\b|veterin|animal ?hosp|pet ?hosp|animal ?clinic|vetclinic|vethosp|\bdvm\b/i, vars: INLUME["Pets"] },
  ],
};

/** Company-name rules per brand (only Inlume has any). */
export const LA_NAME_RULES: Readonly<Record<LaBrand, LaNameRules | null>> = {
  cloudpeak: null,
  inlume: INLUME_NAMES,
  pelicaniq: null,
};

// -- PelicanIQ (profile plq) ----------------------------------------------------
// Copy: "...read about your {{services}}. {{examples}} Do you have 10 minutes".

/** bwbuild4 VF (services, business_type) and its examples line. */
const plq = (services: string, bt: string) => ({
  business_type: bt,
  services,
  customers: "clients",
  examples: `We recently worked with ${bt} that are booking meetings with interested clients each month. We create personalized email sequences, find targeted prospects, and set up those meetings.`,
});

const PELICANIQ: LaCategoryRows = {
  "Business And Industrial": plq("business services", "B2B companies"),
  "Technology And Computing": plq("technology solutions", "technology companies"),
  "Finance": plq("financial services", "financial services firms"),
  "Real Estate": plq("real estate services", "real estate firms"),
  "Education": plq("training programs", "training and education providers"),
  "Careers": plq("staffing and recruiting services", "staffing firms"),
  "Science": plq("scientific and technical services", "science and engineering companies"),
  "Unknown": plq("services", "B2B companies"),
};

/** The draft table per brand. A brand with no rows -> 409
 *  category_table_missing on enable. */
export const LA_CATEGORY_TABLE: Readonly<Record<LaBrand, LaCategoryRows>> = {
  cloudpeak: CLOUDPEAK,
  inlume: INLUME,
  pelicaniq: PELICANIQ,
};

/** True when the brand has at least one row (enable gate, AD-9). */
export function hasCategoryTable(brand: LaBrand): boolean {
  return Object.keys(LA_CATEGORY_TABLE[brand] ?? {}).length > 0;
}
