// Outbound Deck Customizer -- phone + placeholder rules (2026-11-16, Rue lists).
//
// WHY this file exists: SDR lead lists (Rue's Cold Calling sheets) arrive with
// an unnamed phone column in any format ("+86 769 5550 0109", "(415) 555-
// 0100", blank) and placeholder contacts ("Ask for Decision maker" / "C
// Suite"). The Worker normalizes phones on ingest (czingest), the review rows
// carry them and the Cold Calling load sends only NANP ones. Pure: no D1/R2.
//
// Rules (mirrored 1:1 by scripts/customizer/cznorm.py; shared vectors in
// scripts/customizer/fixtures/phone_vectors.json keep the two in sync):
//  - Output is E.164 with the number's own country, or "" + flag "invalid".
//  - No "+"/"00": 10 digits (or 1 + 10) that pass NANP -> +1. Otherwise a
//    known row country (GB, AU, ...) supplies the calling code, else invalid.
//  - +1 must be a valid NANP number; other countries 8..15 digits.
//  - Blank in -> "" with no flag (rows without a phone still flow for email).

export type PhoneFlag = "invalid" | null;
export interface CzPhone { phone: string; flag: PhoneFlag }

/** ISO country -> calling code, for national numbers without "+". */
export const COUNTRY_CODES: Record<string, string> = {
  US: "1", CA: "1", GB: "44", UK: "44", AU: "61", NZ: "64", IE: "353", DE: "49", FR: "33", ES: "34",
  IT: "39", NL: "31", MX: "52", BR: "55", IN: "91", ZA: "27", CN: "86",
};

const SPLIT = /[;,/|]|\s+or\s+/i;
const EXT = /\s*(?:ext\.?|extension|x|#)\s*\d{1,6}\s*$/i;

/** NANP: NXX-NXX-XXXX, no N11 area code, not one repeated digit. */
export function isNanp10(d: string): boolean {
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) && d.slice(1, 3) !== "11" && !/^(\d)\1+$/.test(d);
}

export function isNanpE164(e164: string): boolean {
  return /^\+1\d{10}$/.test(e164) && isNanp10(e164.slice(2));
}

const bad: CzPhone = { phone: "", flag: "invalid" };

function intl(d: string): CzPhone {
  if (d.startsWith("1")) return d.length === 11 && isNanp10(d.slice(1)) ? { phone: `+${d}`, flag: null } : bad;
  if (d.length < 8 || d.length > 15 || d.startsWith("0") || new Set(d).size <= 2) return bad;
  return { phone: `+${d}`, flag: null };
}

/** One cell (first number of a multi-value cell) -> E.164 or invalid. */
export function normalizePhone(raw: string | null | undefined, country = ""): CzPhone {
  const cell = String(raw ?? "").trim();
  if (!cell) return { phone: "", flag: null };
  const part = cell.split(SPLIT).map((p) => p.trim()).find((p) => /\d/.test(p));
  if (!part) return bad;
  const s = part.replace(EXT, "");
  let d = s.replace(/\D/g, "");
  if (s.startsWith("+")) return intl(d);
  if (d.startsWith("00")) return intl(d.slice(2));
  if (d.startsWith("011") && d.length > 11) return intl(d.slice(3));
  if (d.length === 10 && isNanp10(d)) return { phone: `+1${d}`, flag: null };
  if (d.length === 11 && d.startsWith("1") && isNanp10(d.slice(1))) return { phone: `+${d}`, flag: null };
  const cc = COUNTRY_CODES[country.trim().toUpperCase()];
  if (!cc || cc === "1") return bad;
  d = d.replace(/^0+/, "");
  return d.startsWith(cc) && d.length > 10 ? intl(d) : intl(cc + d);
}

/** A cell that reads like a phone number (column sniffing only). */
export function looksLikePhone(v: string): boolean {
  const s = v.trim();
  if (!/^\+?[\d\s().\-/]+$/.test(s)) return false;
  const n = s.replace(/\D/g, "").length;
  return n >= 7 && n <= 15;
}

// ── Placeholder contacts ────────────────────────────────────────────────
// SDR lists put a dial instruction where a name would be. It is kept as
// contact_name / title for the dialer, never used as a real first_name.
const NAME_PLACEHOLDER = /^(?:ask\s+for\s+(?:the\s+)?)?(?:decision[\s-]*makers?|owner|business\s+owner|manager|gatekeeper)$/i;
const TITLE_PLACEHOLDER = /^(?:c[\s-]*(?:suite|level)|executive|executives|management|decision[\s-]*makers?)$/i;

export function isNamePlaceholder(v: string): boolean {
  return NAME_PLACEHOLDER.test(v.trim());
}
export function isTitlePlaceholder(v: string): boolean {
  return TITLE_PLACEHOLDER.test(v.trim());
}

export type UnnamedRole = "phone" | "contact_name" | "title";

/** What an UNNAMED column holds, from its sampled non-blank values: phones
 *  (>= 60% look like one), a name placeholder or a title placeholder (>= 80%),
 *  else null. Name is checked before title ("Decision maker" is a name). */
export function unnamedRole(values: string[]): UnnamedRole | null {
  const vals = values.map((v) => v.trim()).filter(Boolean);
  if (vals.length === 0) return null;
  const share = (f: (v: string) => boolean) => vals.filter(f).length / vals.length;
  if (share(looksLikePhone) >= 0.6) return "phone";
  if (share(isNamePlaceholder) >= 0.8) return "contact_name";
  if (share(isTitlePlaceholder) >= 0.8) return "title";
  return null;
}

/** The first candidate cell that normalizes (Phone 1 junk, Phone 2 good ->
 *  Phone 2); "invalid" when cells were present but none was usable. */
export function bestPhone(cells: string[], country = ""): CzPhone {
  let seen = false;
  for (const c of cells) {
    if (!c || !c.trim()) continue;
    seen = true;
    const p = normalizePhone(c, country);
    if (p.phone) return p;
  }
  return seen ? { phone: "", flag: "invalid" } : { phone: "", flag: null };
}
