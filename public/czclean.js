/* Customizer -> "Clean a list" (clean-only, 2026-11-16). Rue gets SDR lead
 * lists in Google Sheets and needs a cleaned CSV without running the
 * personalization pipeline. Everything runs in the browser: no upload, no
 * D1/R2, no row cap (170k rows / 20 MB in a few seconds).
 *
 * On top of the basic cleaning:
 *  - columns found by header name/alias, blank header cells by their values;
 *  - the email column is re-paired to its company ONLY when the list is
 *    actually row-shifted (more emails match a neighbour row's website than
 *    their own); an aligned list keeps every email on its own row;
 *  - unmatched emails go to the rejected file (clean.py only counted them).
 * Every function here is DOM-free (CL-U-*); the panel lives in customizer.js. */
"use strict";

const CL_EMAIL = /^[a-z0-9._%+'-]+@([a-z0-9-]+\.)+[a-z]{2,24}$/;
const CL_FILEEXT = /\.(png|jpe?g|gif|webp|svg|js|css|ico|bmp|tiff?|pdf|mp4)$/;
const CL_JUNK = ["example.", "sentry", "wixpress", "domain.com", "email.com", "yourdomain", "test@", "noreply", "no-reply",
  "donotreply", "@2x", "u003e", "%20"];
const CL_PERSONAL = new Set(["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com", "live.com",
  "msn.com", "me.com", "mail.com", "ymail.com", "gmx.com", "protonmail.com", "proton.me", "comcast.net", "att.net",
  "sbcglobal.net", "verizon.net", "qq.com", "163.com", "126.com", "yahoo.co.uk", "hotmail.co.uk", "btinternet.com",
  "rogers.com", "shaw.ca", "sympatico.ca", "googlemail.com"]);
// Same placeholder rules as src/czphone.ts (a dial instruction, not a name).
const CL_NAME_PH = /^(?:ask\s+for\s+(?:the\s+)?)?(?:decision[\s-]*makers?|owner|business\s+owner|manager|gatekeeper)$/i;
const CL_TITLE_PH = /^(?:c[\s-]*(?:suite|level)|executive|executives|management|decision[\s-]*makers?)$/i;
const CL_OUT_COLS = ["company_name", "website", "domain", "email", "email_type", "email_matches_website", "phone",
  "phone_type", "contact_name", "title"];
const CL_REASONS = { unmatched_email: "Email matched no company", no_email: "No email or phone", bad_email: "Bad / junk email",
  duplicate_email: "Duplicate email", duplicate_domain: "Duplicate company (domain)" };

function clWs(s) {
  return String(s == null ? "" : s).replace(/ /g, " ").replace(/\s+/g, " ").trim();
}
function clEmail(s) {
  let e = clWs(s).toLowerCase();
  if (e.startsWith("mailto:")) e = e.slice(7);
  return e.replace(/^[ .;,<>"']+|[ .;,<>"']+$/g, "");
}
function clDomain(u) {
  let s = clWs(u).toLowerCase().replace(/^[a-z]+:\/\//, "");
  s = s.split("/")[0].split("?")[0].split("#")[0].split(":")[0];
  s = s.replace(/^www\d?\./, "").replace(/^\.+|\.+$/g, "");
  return /^([a-z0-9-]+\.)+[a-z]{2,24}$/.test(s) ? s : "";
}
/** Website label for the personal-email name match ("acme-co.com" -> "acmeco"). */
function clLabel(d) {
  return d ? d.split(".")[0].replace(/[^a-z0-9]/g, "") : "";
}

/** clean.py phone(): -> [e164, "NANP" | "intl"] or ["", "invalid"]; blank -> ["", ""]. */
function clPhone(raw) {
  let p = clWs(raw);
  if (!p) return ["", ""];
  p = p.replace(/\s*(?:ext\.?|x|#)\s*\d+$/i, "");
  const plus = p.startsWith("+") || p.startsWith("00");
  let d = p.replace(/\D/g, "");
  if (p.startsWith("00")) d = d.slice(2);
  if (!plus) {
    if (d.length === 10) d = "1" + d;
    else if (!(d.length === 11 && d[0] === "1")) return ["", "invalid"];
  }
  if (d.startsWith("1")) {
    if (d.length !== 11 || "01".includes(d[1]) || "01".includes(d[4]) || new Set(d.slice(1)).size === 1) return ["", "invalid"];
    return ["+" + d, "NANP"];
  }
  if (d.length >= 8 && d.length <= 15) return ["+" + d, "intl"];
  return ["", "invalid"];
}
function clLooksLikePhone(v) {
  const s = v.trim();
  if (!/^\+?[\d\s().\-/]+$/.test(s)) return false;
  const n = s.replace(/\D/g, "").length;
  return n >= 7 && n <= 15;
}

/** RFC-4180-ish parser: BOM, CRLF/LF/CR, quoted fields with "" and newlines.
 *  The delimiter is "," unless the first line has none and has ";" or a tab. */
function clParseCsv(text) {
  let s = String(text || "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const nl = s.search(/\r|\n/);
  const first = nl < 0 ? s : s.slice(0, nl);
  const delim = first.includes(",") ? "," : first.includes(";") ? ";" : first.includes("\t") ? "\t" : ",";
  const D = delim.charCodeAt(0);
  const rows = [];
  let row = [], i = 0;
  const n = s.length;
  while (i < n) {
    let field;
    if (s.charCodeAt(i) === 34) {
      let j = i + 1, out = "";
      for (;;) {
        const q = s.indexOf('"', j);
        if (q < 0) { out += s.slice(j); j = n; break; }
        out += s.slice(j, q);
        if (s.charCodeAt(q + 1) === 34) { out += '"'; j = q + 2; } else { j = q + 1; break; }
      }
      let k = j;
      while (k < n) { const c = s.charCodeAt(k); if (c === D || c === 10 || c === 13) break; k++; }
      field = out + s.slice(j, k);
      i = k;
    } else {
      let k = i;
      while (k < n) { const c = s.charCodeAt(k); if (c === D || c === 10 || c === 13) break; k++; }
      field = s.slice(i, k);
      i = k;
    }
    row.push(field);
    const c = s.charCodeAt(i);
    if (c === D) { i++; if (i === n) row.push(""); continue; }
    if (c === 13 && s.charCodeAt(i + 1) === 10) i += 2; else i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}
function clCsvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
/** Rows -> CSV text, CRLF like Python's csv module (Excel/Sheets open it). */
function clToCsv(header, rows) {
  const out = [header.map(clCsvCell).join(",")];
  for (const r of rows) out.push(r.map(clCsvCell).join(","));
  return out.join("\r\n") + "\r\n";
}

// ── Column detection ───────────────────────────────────────────────────────
const CL_ALIASES = {
  company: ["company", "company_name", "companyname", "company name", "business", "business_name", "business name",
    "organization", "organisation", "account", "account_name", "account name"],
  email: ["email", "e-mail", "email_address", "email address", "e-mail address", "emails", "contact_email", "contact email", "work email"],
  website: ["website", "domain", "url", "site", "web", "web site", "website_url", "website url", "company_website",
    "company website", "homepage", "company domain", "company_url", "company url"],
  phone: ["phone", "phone_number", "phone number", "telephone", "tel", "mobile", "mobile phone", "cell", "phone 1",
    "phone1", "phone_1", "phone 2", "phone2", "phone_2", "company phone", "work phone", "direct phone", "contact phone"],
  contact_name: ["first", "first_name", "first name", "firstname", "contact", "contact_name", "contact name", "name",
    "full_name", "full name"],
  title: ["title", "job_title", "job title", "position", "role"],
};
function clNormHeader(h) {
  return clWs(h).toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ");
}
/** What a BLANK-header column holds, from its non-blank values (sampled):
 *  emails / websites / phones (>= 60%), a name / title placeholder (>= 80%). */
function clSniff(values) {
  const vals = values.map((v) => clWs(v)).filter(Boolean);
  if (!vals.length) return null;
  const share = (f) => vals.filter(f).length / vals.length;
  if (share((v) => v.includes("@") && !/\s/.test(v)) >= 0.6) return "email";
  if (share((v) => !!clDomain(v) && !v.includes("@") && /[./]/.test(v)) >= 0.6 && share((v) => /\s/.test(v)) < 0.2) return "website";
  if (share(clLooksLikePhone) >= 0.6) return "phone";
  if (share((v) => CL_NAME_PH.test(v)) >= 0.8) return "contact_name";
  if (share((v) => CL_TITLE_PH.test(v)) >= 0.8) return "title";
  return null;
}
/** header + data rows -> { company, email, website, contact_name, title: index|-1,
 *  phones: [index...], names: header with blank cells named by their role }. */
function clDetectColumns(header, rows) {
  const cols = { company: -1, email: -1, website: -1, contact_name: -1, title: -1, phones: [] };
  const norm = header.map(clNormHeader);
  const alias = {};
  for (const role of Object.keys(CL_ALIASES)) for (const a of CL_ALIASES[role]) alias[a.replace(/_/g, " ")] = role;
  norm.forEach((h, i) => {
    const role = alias[h];
    if (!role) return;
    if (role === "phone") cols.phones.push(i);
    else if (cols[role] < 0) cols[role] = i;
  });
  const sample = rows.length > 2000 ? rows.slice(0, 2000) : rows;
  norm.forEach((h, i) => {
    if (h) return;
    const role = clSniff(sample.map((r) => r[i] || ""));
    if (!role) return;
    if (role === "phone") { if (!cols.phones.length) cols.phones.push(i); }
    else if (cols[role] < 0) cols[role] = i;
  });
  const names = header.map((h, i) => {
    if (clWs(h)) return clWs(h);
    if (cols.phones.includes(i)) return "phone";
    for (const r of ["company", "email", "website", "contact_name", "title"]) if (cols[r] === i) return r;
    return "column_" + (i + 1);
  });
  return Object.assign(cols, { names });
}

// ── Email re-pairing ───────────────────────────────────────────────────────
/** True when the email column is row-shifted against the website column:
 *  more emails match a neighbour row's website (+-3) than their own row's. */
function clIsShifted(emails, sites) {
  let same = 0, off = 0;
  for (let i = 0; i < emails.length; i++) {
    const e = emails[i];
    const at = e.indexOf("@");
    if (at < 0) continue;
    const ed = e.slice(at + 1);
    if (CL_PERSONAL.has(ed)) continue;
    if (sites[i] === ed) { same++; continue; }
    for (let k = -3; k <= 3; k++) if (k && sites[i + k] === ed) { off++; break; }
  }
  return off > same;
}
/** emails[i] / sites[i] (normalized) -> { emailsFor: Map(row -> [email]), unmatched: [row], counts }.
 *  Shifted lists use clean.py's rules; aligned lists keep each email in place. */
function clRepair(emails, sites) {
  const emailsFor = new Map();
  const counts = { by_domain: 0, by_parent_domain: 0, personal_by_name: 0, in_place: 0, unmatched_email: 0 };
  const unmatched = [];
  const give = (j, e) => { const l = emailsFor.get(j); if (l) l.push(e); else emailsFor.set(j, [e]); };
  const shifted = clIsShifted(emails, sites);
  if (!shifted) {
    emails.forEach((e, i) => { if (e.includes("@")) { give(i, e); counts.in_place++; } });
    return { emailsFor, unmatched, counts, shifted };
  }
  const wd = new Map();
  sites.forEach((d, i) => { if (d && !wd.has(d)) wd.set(d, i); });
  const labels = sites.map(clLabel);
  for (let i = 0; i < emails.length; i++) {
    const e = emails[i];
    if (!e.includes("@")) continue;
    const ed = e.split("@")[1];
    if (wd.has(ed)) { give(wd.get(ed), e); counts.by_domain++; continue; }
    const base = ed.split(".");
    let hit = -1;
    // Most specific parent first (clean.py took any one of them).
    for (let k = 1; k < base.length - 1 && hit < 0; k++) {
      const p = base.slice(k).join(".");
      if (wd.has(p)) hit = wd.get(p);
    }
    if (hit >= 0) { give(hit, e); counts.by_parent_domain++; continue; }
    const lp = e.split("@")[0].replace(/[^a-z0-9]/g, "");
    let m = -1;
    if (lp.length >= 5) {
      for (const j of [i - 2, i - 1, i, i + 1]) {
        if (j < 0 || j >= emails.length) continue;
        const lb = labels[j];
        if (lb.includes(lp) || (lb.length >= 5 && lp.includes(lb))) { m = j; break; }
      }
    }
    if (m >= 0 && CL_PERSONAL.has(ed)) { give(m, e); counts.personal_by_name++; }
    else { counts.unmatched_email++; unmatched.push(i); }
  }
  return { emailsFor, unmatched, counts, shifted };
}

// ── Clean ──────────────────────────────────────────────────────────────────
/** First phone cell that normalizes; "invalid" if cells were there but none did. */
function clBestPhone(cells) {
  let seen = false;
  for (const c of cells) {
    const p = clPhone(c);
    if (p[0]) return p;
    if (p[1]) seen = true;
  }
  return seen ? ["", "invalid"] : ["", ""];
}
function clBadEmail(em) {
  return !CL_EMAIL.test(em) || CL_FILEEXT.test(em) || CL_JUNK.some((j) => em.includes(j));
}
/** Parsed rows (header first) -> { ok, header, cleaned[][], rejected[][], rejectedHeader, stats, columns }. */
function clCleanRows(all) {
  if (!all || all.length < 2) return { ok: false, error: "empty_file" };
  const header = all[0];
  let width = header.length;
  for (let i = 1; i < all.length; i++) if (all[i].length > width) width = all[i].length;
  const raw = all.slice(1).map((r) => (r.length >= width ? r : r.concat(Array(width - r.length).fill(""))));
  const col = clDetectColumns(header, raw);
  if (col.email < 0 && !col.phones.length) return { ok: false, error: "missing_columns", header };
  const cell = (r, i) => (i < 0 ? "" : r[i] || "");
  const emails = raw.map((r) => clEmail(cell(r, col.email)));
  const sites = raw.map((r) => clDomain(cell(r, col.website)));
  const rp = clRepair(emails, sites);
  const rejHeader = [];
  for (let i = 0; i < width; i++) rejHeader.push(i < col.names.length ? col.names[i] : "column_" + (i + 1));
  rejHeader.push("reason");
  const rejected = [];
  for (const i of rp.unmatched) rejected.push(raw[i].concat("unmatched_email"));
  const stats = { input_rows: raw.length, records: 0, cleaned: 0, shifted: rp.shifted, repair: rp.counts,
    rejected: { unmatched_email: rp.unmatched.length, no_email: 0, bad_email: 0, duplicate_email: 0, duplicate_domain: 0 },
    phones: { NANP: 0, intl: 0, none: 0 }, phone_invalid_blanked: 0, emails: { business: 0, personal: 0, none: 0 } };
  const seen = new Set();
  const byKey = new Map();
  const visit = (r, em, extra) => {
    stats.records++;
    const cells = r.slice();
    if (col.email >= 0) cells[col.email] = em;
    if (extra) for (const p of col.phones) cells[p] = "";
    em = clEmail(em);
    const ph = clBestPhone(col.phones.map((p) => cells[p]));
    let reason = "";
    if (!em && !ph[0]) reason = "no_email";
    else if (em && clBadEmail(em)) reason = "bad_email";
    else if (em && seen.has(em)) reason = "duplicate_email";
    if (reason) { stats.rejected[reason]++; rejected.push(cells.concat(reason)); return; }
    if (em) seen.add(em);
    const edom = em ? em.split("@")[1] : "";
    const personal = CL_PERSONAL.has(edom);
    const dom = clDomain(cell(cells, col.website)) || (personal ? "" : edom);
    if (ph[1] === "invalid") stats.phone_invalid_blanked++;
    const name = clWs(cell(cells, col.contact_name));
    const rec = [clWs(cell(cells, col.company)) || dom, dom ? "https://" + dom : "", dom, em,
      em ? (personal ? "personal" : "business") : "",
      em ? (personal ? "n/a" : dom && (edom === dom || edom.endsWith("." + dom) || dom.endsWith("." + edom)) ? "yes" : "no") : "",
      ph[0], ph[0] ? ph[1] : "", CL_NAME_PH.test(name) ? "" : name, clWs(cell(cells, col.title))];
    const key = dom || em || "phone:" + ph[0];
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { rec, cells }); return; }
    stats.rejected.duplicate_domain++;
    if (!prev.rec[6] && rec[6]) { rejected.push(prev.cells.concat("duplicate_domain")); byKey.set(key, { rec, cells }); }
    else rejected.push(cells.concat("duplicate_domain"));
  };
  raw.forEach((r, i) => {
    const em = rp.emailsFor.get(i) || [];
    visit(r, em[0] || "", false);
    for (let k = 1; k < em.length; k++) visit(r, em[k], true);
  });
  const cleaned = [];
  for (const { rec } of byKey.values()) {
    cleaned.push(rec);
    stats.phones[rec[7] || "none"]++;
    stats.emails[rec[4] || "none"]++;
  }
  stats.cleaned = cleaned.length;
  return { ok: true, header: CL_OUT_COLS, cleaned, rejectedHeader: rejHeader, rejected, stats, columns: col };
}
/** CSV text -> clCleanRows result + the two CSV texts ready to download. */
function clCleanCsv(text) {
  const res = clCleanRows(clParseCsv(text));
  if (!res.ok) return res;
  res.cleanedCsv = clToCsv(res.header, res.cleaned);
  res.rejectedCsv = clToCsv(res.rejectedHeader, res.rejected);
  return res;
}
