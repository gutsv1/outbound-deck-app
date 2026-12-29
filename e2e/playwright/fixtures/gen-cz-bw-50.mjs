// Generates the CZH-E2E-001 fixtures (deterministic):
//   cz-bw-50.csv         raw BuiltWith export, real header (BOM + CRLF), 50 rows
//   cz-bw-50-result.csv  the host's _personalized.csv for those 50 rows
//   cz-bw-50-rows.json   the 50 host rows: 30 ok, 12 ok_for_all, 8 ok + empty services
//   node e2e/playwright/fixtures/gen-cz-bw-50.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const headerLine = readFileSync(resolve(here, "../../../src/__tests__/fixtures/customizer/bw-header.csv"), "utf8")
  .replace(/^﻿/, "").trim();
const header = headerLine.split(",");
const q = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

const rows = [];
const hostRows = [];
for (let i = 0; i < 50; i++) {
  const n = String(i + 1).padStart(2, "0");
  const domain = `acme${n}.example`;
  const email = `owner${n}@${domain}`;
  const company = `Acme ${n}, Inc.`; // quoted comma on purpose
  const rec = Object.fromEntries(header.map((h) => [h, ""]));
  Object.assign(rec, {
    Name: `Pat ${n}`, Title: "Owner", Email: email, Domain: domain, "Location on Site": `https://${domain}/`,
    "Primary Domain": domain, Spend: "$250", Revenue: "$1m", Followers: "120", Employees: "10",
    "Company Name": company, Vertical: "Marketing", "BuiltWith Rank": String(1000 + i), Telephones: "+1 555 0100",
    Emails: `${email};info@${domain}`, City: "Vancouver", State: "BC", Postcode: "V5K", Country: "CA",
    "First Detected": "2024-01-01", "Last Detected": "2026-10-01",
  });
  rows.push(header.map((h) => q(rec[h])).join(","));

  const kind = i < 30 ? "ok" : i < 42 ? "catch_all" : "empty";
  hostRows.push({
    idx: i, company, website: `https://www.${domain}/`, email, first_name: `Pat`,
    services: kind === "empty" ? "" : "SEO audits and PPC management",
    examples: kind === "empty" ? "" : `We recently worked with Beta ${n} to double their organic leads in 90 days.`,
    elv_result: kind === "catch_all" ? "ok_for_all" : "ok",
    dnc: false, raw: { "Company Name": company, Domain: domain },
  });
}
writeFileSync(resolve(here, "cz-bw-50.csv"), "﻿" + [headerLine, ...rows].join("\r\n") + "\r\n");
writeFileSync(resolve(here, "cz-bw-50-rows.json"), JSON.stringify(hostRows, null, 1) + "\n");
const rh = ["company", "website", "email", "first_name", "services", "examples", "elv result"];
writeFileSync(resolve(here, "cz-bw-50-result.csv"),
  [rh.join(","), ...hostRows.map((r) => [r.company, r.website, r.email, r.first_name, r.services, r.examples, r.elv_result].map(q).join(","))].join("\n") + "\n");
console.log("wrote 3 fixtures");
