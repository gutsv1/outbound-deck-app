// Lead Sources (2026-11-20, Pedro: "add this on outbound deck so I can present").
// Per-source scoreboard + the criteria for feeding the outbound campaigns.
// SNAPSHOT, not a live feed: Customizer loads carry no source label in
// Instantly, so the numbers are rebuilt by script (D1 lg_cz_rows category /
// country joined to Instantly outcomes in BigQuery) and pasted here. The route
// is admin only and D1-free; the page (public/leadsources.js) only draws it.

import { json } from "./obshared";
import type { SdrUser } from "./types";

export interface SourceRow { brand: string; code: string; label: string; loaded: number; contacted: number; replied: number; positive: number; negative: number }
export type Verdict = "early" | "scale" | "watch" | "pause";

export const LEAD_SOURCE_SNAPSHOT = {
  "as_of": "2026-11-20",
  "window": "Leads loaded Nov 12-19 through the Customizer (two CloudPeak rows from the Nov 9-12 loader). Outcomes from Instantly as of Nov 20.",
  "sources": [
    {
      "brand": "CloudPeak",
      "code": "storeleads:r9b",
      "label": "Store Leads round 9b: older stores and extra countries",
      "loaded": 126466,
      "contacted": 53026,
      "replied": 864,
      "positive": 56,
      "negative": 119
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:cp19",
      "label": "Store Leads Nov 19 round: EU and older US/CA stores",
      "loaded": 24517,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "CloudPeak",
      "code": "builtwith:WooCommerce",
      "label": "BuiltWith: WooCommerce sites, all-time",
      "loaded": 9761,
      "contacted": 9751,
      "replied": 107,
      "positive": 12,
      "negative": 27
    },
    {
      "brand": "CloudPeak",
      "code": "r7-shopify-90d",
      "label": "Store Leads: Shopify stores created in the last 90 days (second load)",
      "loaded": 9234,
      "contacted": 3127,
      "replied": 33,
      "positive": 5,
      "negative": 4
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:w5",
      "label": "Store Leads wave 5",
      "loaded": 8394,
      "contacted": 8349,
      "replied": 103,
      "positive": 38,
      "negative": 29
    },
    {
      "brand": "CloudPeak",
      "code": "woocommerce-recently-added",
      "label": "WooCommerce sites, recently added",
      "loaded": 6741,
      "contacted": 6741,
      "replied": 127,
      "positive": 55,
      "negative": 44
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:w3",
      "label": "Store Leads wave 3",
      "loaded": 5132,
      "contacted": 5132,
      "replied": 62,
      "positive": 27,
      "negative": 13
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:cpt",
      "label": "Store Leads targeted categories (Nov 17)",
      "loaded": 2521,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "CloudPeak",
      "code": "r5-Thryv",
      "label": "BuiltWith: Thryv users",
      "loaded": 2284,
      "contacted": 2284,
      "replied": 9,
      "positive": 0,
      "negative": 1
    },
    {
      "brand": "CloudPeak",
      "code": "builtwith:BigCommerce",
      "label": "BuiltWith: BigCommerce sites, all-time",
      "loaded": 1877,
      "contacted": 1877,
      "replied": 30,
      "positive": 0,
      "negative": 3
    },
    {
      "brand": "CloudPeak",
      "code": "RealEstateAgent",
      "label": "BuiltWith: real-estate agent sites",
      "loaded": 1738,
      "contacted": 1737,
      "replied": 14,
      "positive": 2,
      "negative": 5
    },
    {
      "brand": "CloudPeak",
      "code": "r5-Podium",
      "label": "BuiltWith: Podium users",
      "loaded": 1655,
      "contacted": 1655,
      "replied": 13,
      "positive": 0,
      "negative": 4
    },
    {
      "brand": "Inlume",
      "code": "storeleads:r9",
      "label": "Store Leads health, pets and fitness (round 9)",
      "loaded": 26220,
      "contacted": 10557,
      "replied": 270,
      "positive": 48,
      "negative": 36
    },
    {
      "brand": "Inlume",
      "code": "storeleads:i19",
      "label": "Store Leads health (Nov 19)",
      "loaded": 3925,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "Inlume",
      "code": "storeleads:i19sm",
      "label": "Store Leads health, email found on site (Nov 19)",
      "loaded": 3615,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "Inlume",
      "code": "r4-bigsmall",
      "label": "Store Leads health, round 4 size band",
      "loaded": 3454,
      "contacted": 3453,
      "replied": 220,
      "positive": 21,
      "negative": 25
    },
    {
      "brand": "Inlume",
      "code": "medical - hospital",
      "label": "Medical list: hospitals",
      "loaded": 2957,
      "contacted": 2893,
      "replied": 48,
      "positive": 6,
      "negative": 8
    },
    {
      "brand": "Inlume",
      "code": "r5-tiny",
      "label": "Store Leads health, round 5 small stores",
      "loaded": 2826,
      "contacted": 2826,
      "replied": 71,
      "positive": 26,
      "negative": 16
    },
    {
      "brand": "Inlume",
      "code": "builtwith-list:i19sm-MedicalBusiness-Sch",
      "label": "BuiltWith: medical business sites, email found on site (Nov 19)",
      "loaded": 1954,
      "contacted": 11,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "Inlume",
      "code": "medical - doctor",
      "label": "Medical list: doctors",
      "loaded": 1856,
      "contacted": 1855,
      "replied": 38,
      "positive": 2,
      "negative": 10
    },
    {
      "brand": "Inlume",
      "code": "r5-ProSites",
      "label": "BuiltWith: ProSites users",
      "loaded": 1771,
      "contacted": 1771,
      "replied": 11,
      "positive": 0,
      "negative": 3
    },
    {
      "brand": "Inlume",
      "code": "medical - clinical",
      "label": "Medical list: clinics",
      "loaded": 1754,
      "contacted": 1752,
      "replied": 49,
      "positive": 2,
      "negative": 13
    },
    {
      "brand": "Pelican",
      "code": "storeleads:r11p",
      "label": "Store Leads B2B categories (Nov 19)",
      "loaded": 15295,
      "contacted": 6860,
      "replied": 41,
      "positive": 8,
      "negative": 8
    },
    {
      "brand": "Pelican",
      "code": "storeleads:r9",
      "label": "Store Leads B2B categories (round 9)",
      "loaded": 12372,
      "contacted": 12372,
      "replied": 87,
      "positive": 12,
      "negative": 13
    },
    {
      "brand": "Pelican",
      "code": "b2b - saas companies us",
      "label": "B2B list: US SaaS companies",
      "loaded": 11142,
      "contacted": 11140,
      "replied": 82,
      "positive": 11,
      "negative": 21
    },
    {
      "brand": "Pelican",
      "code": "b2b - websites us",
      "label": "B2B list: US websites",
      "loaded": 5045,
      "contacted": 5045,
      "replied": 37,
      "positive": 5,
      "negative": 10
    },
    {
      "brand": "Pelican",
      "code": "builtwith-list:r11p-Hubspot",
      "label": "BuiltWith: HubSpot users (Nov 19)",
      "loaded": 3401,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "Pelican",
      "code": "builtwith-list:r9-Hubspot",
      "label": "BuiltWith: HubSpot users (round 9)",
      "loaded": 2145,
      "contacted": 2141,
      "replied": 11,
      "positive": 0,
      "negative": 1
    },
    {
      "brand": "Pelican",
      "code": "builtwith-list:r9-Tidio",
      "label": "BuiltWith: Tidio users (round 9)",
      "loaded": 1840,
      "contacted": 844,
      "replied": 3,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "Pelican",
      "code": "builtwith-list:r11p-SoftwareApplication-",
      "label": "BuiltWith: software application sites (Nov 19)",
      "loaded": 1825,
      "contacted": 0,
      "replied": 0,
      "positive": 0,
      "negative": 0
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:r7-shopify (first load)",
      "label": "Store Leads: Shopify stores created in the last 90 days (first load, Nov 9-12)",
      "loaded": 20396,
      "contacted": 20386,
      "replied": 281,
      "positive": 102,
      "negative": 70
    },
    {
      "brand": "CloudPeak",
      "code": "storeleads:recent-stores-list",
      "label": "Store Leads: recently created stores list (Nov 9-12)",
      "loaded": 5619,
      "contacted": 5619,
      "replied": 115,
      "positive": 43,
      "negative": 36
    }
  ],
  "hosts": [
    {
      "brand": "CloudPeak",
      "code": "Other",
      "label": "Other",
      "loaded": 110576,
      "contacted": 53811,
      "replied": 617,
      "positive": 146,
      "negative": 128
    },
    {
      "brand": "CloudPeak",
      "code": "Google",
      "label": "Google",
      "loaded": 52960,
      "contacted": 23459,
      "replied": 670,
      "positive": 61,
      "negative": 147
    },
    {
      "brand": "CloudPeak",
      "code": "Microsoft",
      "label": "Microsoft",
      "loaded": 48604,
      "contacted": 28224,
      "replied": 241,
      "positive": 5,
      "negative": 12
    },
    {
      "brand": "Inlume",
      "code": "Other",
      "label": "Other",
      "loaded": 27854,
      "contacted": 13643,
      "replied": 205,
      "positive": 39,
      "negative": 40
    },
    {
      "brand": "Inlume",
      "code": "Google",
      "label": "Google",
      "loaded": 22343,
      "contacted": 13678,
      "replied": 606,
      "positive": 83,
      "negative": 108
    },
    {
      "brand": "Inlume",
      "code": "Microsoft",
      "label": "Microsoft",
      "loaded": 18582,
      "contacted": 12230,
      "replied": 207,
      "positive": 20,
      "negative": 21
    },
    {
      "brand": "Pelican",
      "code": "Other",
      "label": "Other",
      "loaded": 24037,
      "contacted": 15800,
      "replied": 158,
      "positive": 36,
      "negative": 33
    },
    {
      "brand": "Pelican",
      "code": "Microsoft",
      "label": "Microsoft",
      "loaded": 22990,
      "contacted": 16806,
      "replied": 110,
      "positive": 0,
      "negative": 10
    },
    {
      "brand": "Pelican",
      "code": "Google",
      "label": "Google",
      "loaded": 16890,
      "contacted": 11525,
      "replied": 50,
      "positive": 5,
      "negative": 12
    }
  ],
  "countries": [
    {
      "brand": "CloudPeak",
      "code": "GB",
      "label": "GB",
      "loaded": 63691,
      "contacted": 21885,
      "replied": 547,
      "positive": 30,
      "negative": 55
    },
    {
      "brand": "CloudPeak",
      "code": "US",
      "label": "US",
      "loaded": 61180,
      "contacted": 20886,
      "replied": 228,
      "positive": 30,
      "negative": 56
    },
    {
      "brand": "CloudPeak",
      "code": "AU",
      "label": "AU",
      "loaded": 37558,
      "contacted": 29454,
      "replied": 300,
      "positive": 15,
      "negative": 55
    },
    {
      "brand": "CloudPeak",
      "code": "CA",
      "label": "CA",
      "loaded": 11429,
      "contacted": 8920,
      "replied": 102,
      "positive": 21,
      "negative": 27
    },
    {
      "brand": "CloudPeak",
      "code": "Unknown",
      "label": "Unknown",
      "loaded": 10967,
      "contacted": 10965,
      "replied": 183,
      "positive": 81,
      "negative": 55
    },
    {
      "brand": "CloudPeak",
      "code": "NZ",
      "label": "NZ",
      "loaded": 6412,
      "contacted": 882,
      "replied": 13,
      "positive": 2,
      "negative": 1
    },
    {
      "brand": "CloudPeak",
      "code": "IE",
      "label": "IE",
      "loaded": 4422,
      "contacted": 4366,
      "replied": 60,
      "positive": 6,
      "negative": 13
    },
    {
      "brand": "CloudPeak",
      "code": "SG",
      "label": "SG",
      "loaded": 4139,
      "contacted": 2220,
      "replied": 22,
      "positive": 6,
      "negative": 4
    },
    {
      "brand": "CloudPeak",
      "code": "HK",
      "label": "HK",
      "loaded": 1758,
      "contacted": 1758,
      "replied": 5,
      "positive": 1,
      "negative": 2
    },
    {
      "brand": "CloudPeak",
      "code": "NL",
      "label": "NL",
      "loaded": 1527,
      "contacted": 234,
      "replied": 3,
      "positive": 0,
      "negative": 1
    }
  ],
  "rules": {
    "scale": 4,
    "pause": 2,
    "target": 8,
    "min_contacted": 1500,
    "test_size": "2,000-3,000",
    "unproven_cap_pct": 20
  },
  "findings": [
    "The positive-rate drop comes from the lead source, not the copy: the template is unchanged and the sources that worked before still work.",
    "Volume targets were filled with weaker pools once the good ones ran out. Round 9b alone is 126k of the roughly 212k CloudPeak leads loaded Nov 12-19 and makes 1.06 positives per 1,000.",
    "Microsoft-hosted inboxes almost never answer positively: 5 positives from 28,224 contacted in CloudPeak and 0 from 16,806 in Pelican.",
    "Proven pools are used up: a fresh pull of 41,300 recent Shopify and WooCommerce stores on Nov 20 gave only 530 leads we had not loaded before."
  ],
  "criteria": [
    "Every load carries a source label: platform or list, country, store age and pull round.",
    "Hard gates before loading: demo countries only, English sites, business-domain email (no free-mail), verified address, not Microsoft-hosted (CloudPeak and Pelican), CloudPeak low-fit filter, not already contacted.",
    "A new source starts as a test of 2,000-3,000 leads and is read 7 days after the last send.",
    "Scale a source at 4 or more positives per 1,000 contacted. The target is 8 (0.8%).",
    "Pause a source below 2 per 1,000, or earlier if replies run worse than 1 positive to 3 negatives after 1,500 contacted.",
    "Unproven sources are capped at about 20% of daily new leads, even if mailboxes sit idle.",
    "The scoreboard is reviewed daily; a source that drops below the bar is paused, not topped up."
  ],
  "changes": [
    "Paused LEGACY - Pelican - B-recycled - Migrated (2 positives from 20,400 contacted) and removed it from the nightly recycled feed.",
    "Automated loads now reject Microsoft-hosted inboxes (CloudPeak, Pelican) and non-demo countries (CloudPeak). Lists loaded by hand in the Customizer are not gated yet.",
    "Not-yet-contacted leads that fail those rules are being moved to the paused HOLD campaign (reversible).",
    "Queued the 530 new leads from recent Shopify and WooCommerce stores."
  ],
  "open": [
    "Volume versus quality: proven sources supply a small fraction of the CloudPeak target of 18,843 new leads a day.",
    "The thresholds above (test size, 4 and 2 per 1,000, 20% cap) are proposals; only the 0.8% target is agreed.",
    "Leads are not yet stamped with their source in Instantly, so this page is a snapshot rebuilt by script, not a live feed."
  ]
};

/** Verdict for one segment under the snapshot's own rules (positives per 1,000 contacted). */
export function sourceVerdict(contacted: number, positive: number, rules = LEAD_SOURCE_SNAPSHOT.rules): Verdict {
  if (contacted < rules.min_contacted) return "early";
  const per1k = (positive / contacted) * 1000;
  return per1k >= rules.scale ? "scale" : per1k >= rules.pause ? "watch" : "pause";
}

const withVerdict = (rows: readonly SourceRow[]) => rows.map((r) => ({ ...r, verdict: sourceVerdict(r.contacted, r.positive) }));

export function handleLeadSourceScoreboard(user: SdrUser): Response {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  const s = LEAD_SOURCE_SNAPSHOT;
  return json({ ok: true, ...s, sources: withVerdict(s.sources), hosts: withVerdict(s.hosts), countries: withVerdict(s.countries) });
}
