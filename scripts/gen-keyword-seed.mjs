#!/usr/bin/env node
// Turns Usman's keyword sheet (CSV: phrase,bucket,status,api_ok,sites_found,
// fit_risk,confirmations,note,date) into the INSERT block of migration 0031.
// Usage: node scripts/gen-keyword-seed.mjs /srv/docs/kb.csv > seed.sql
// Normalization matches src/obkeywords.ts normPhrase(). Semicolons become commas,
// and no double dash is emitted (the test harness splits on both).
import { readFileSync } from "node:fs";

function parseCsv(text) {
  const rows = []; let row = []; let cur = ""; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); rows.push(row); row = []; cur = "";
    } else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim()));
}

const sq = (v) => (v === null ? "NULL" : `'${String(v).replace(/;/g, ",").replace(/'/g, "''")}'`);
const yes = (v) => (/^(yes|y|true|1)$/i.test(String(v).trim()) ? 1 : 0);
const norm = (v) => String(v).trim().toLowerCase().replace(/\s+/g, " ");

const [head, ...data] = parseCsv(readFileSync(process.argv[2], "utf8"));
const ix = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
const out = [];
for (const r of data) {
  const g = (k) => (r[ix[k]] ?? "").trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(g("date")) ? `${g("date")}T00:00:00.000Z` : "2026-10-28T00:00:00.000Z";
  const note = [g("confirmations"), g("note")].filter(Boolean).join(" / ") || null;
  out.push(`INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES (${[
    sq(norm(g("phrase"))), sq(norm(g("bucket"))), sq(norm(g("status")) || "test"), yes(g("api_ok")), "NULL",
    sq(norm(g("fit_risk")) || null), yes(g("sites_found")), sq(note), sq("usman-sheet"), sq("usman"), sq(date), sq(date),
  ].join(", ")}) ON CONFLICT (bucket, phrase) DO NOTHING;`);
}
process.stdout.write(`-- Seed: ${out.length} rows from Usman's sheet.\n${out.join("\n")}\n`);
