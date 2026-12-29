// Draft language check (2026-11-05, Rue sheet rows 3 + 4). Dependency-free.
// - Row 4: Westi answered English-writing leads in Spanish/German/... because
//   it guessed the language from the mail-client quote header or the region.
// - Row 3: a genuinely foreign-language reply never said the demo is held in
//   English.
// LOG-ONLY by default: evaluateDraft returns the codes in language_warnings
// and send-reply stores them on the sdr_sent_replies row. Only the literal
// SDR_LANG_GUARD_MODE "active" turns them into refusals.

const STOPWORDS = new Set((
  // Words shared with ES/PT/FR/IT/DE (a, an, in, no, me, do, as, so, will) are left out.
  "the and or but of to on at for with from by is are was were be been being it its this that these those " +
  "i you we they he she my your our their us them does did have has had would can could should may " +
  "not yes if about what when how which who there here just also all any some more very thanks thank please"
).split(" "));

export const LANG_MIN_WORDS = 15;
export const LANG_EN_RATIO = 0.12;

/** Cut the quoted history: everything from the first reply header on. */
const QUOTE_RE = /^\s*(?:>|On .{0,200}wrote:|El .{0,200}escribi[oó]:?|Le .{0,200}a [ée]crit\s*:?|Am .{0,200}schrieb.{0,40}:?|Em .{0,200}escreveu:?|Il .{0,200}ha scritto:?|Op .{0,200}schreef.{0,40}:?|Da: |From: |De: |Von: |-{2,}\s*Original Message|-{2,}\s*Mensaje original|_{5,})/im;
export function stripQuoted(text: string): string {
  const m = QUOTE_RE.exec(text);
  return (m ? text.slice(0, m.index) : text);
}

/** Words without URLs, emails, slot strings and digits. */
function words(text: string): string[] {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+|\S+@\S+/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .toLowerCase()
    .split(/[^\p{L}']+/u)
    .filter((w) => w.length > 0);
}

/** true / false, or null when too short to tell. */
export function isEnglish(text: string): boolean | null {
  const w = words(text);
  if (w.length < LANG_MIN_WORDS) return null;
  const hits = w.filter((x) => STOPWORDS.has(x)).length;
  return hits / w.length >= LANG_EN_RATIO;
}

const DEMO_RE = /\b(?:demo|d[ée]mo|call|meeting|reuni[oó]n|r[ée]union|chamada|anruf|termin|chiamata|videollamada)/i;
const DEMO_LANG_RE = /(?:ingl[eé]s|anglais|englisch|inglese|english|angielsk|angli[cč]tin|engels)/i;

export type LangWarning = "reply_in_english" | "set_demo_language";

/** Warnings for a draft vs the lead's newest words (quotes stripped). */
export function languageWarnings(draft: string, inbound: string): LangWarning[] {
  const d = isEnglish(stripQuoted(draft));
  if (d !== false) return [];
  const lead = isEnglish(stripQuoted(inbound));
  if (lead === true) return ["reply_in_english"];
  // Foreign-language draft about a demo/call with no "the demo is in English".
  if (DEMO_RE.test(draft) && !DEMO_LANG_RE.test(draft)) return ["set_demo_language"];
  return [];
}

export const LANG_INSTRUCTIONS: Record<LangWarning, string> = {
  reply_in_english: "The lead wrote in English. Reply in English; do not infer the language from region, timezone, domain or mail-client quote headers.",
  set_demo_language: "Keep the lead's language, but add one sentence that the demo is held in English (e.g. \"La demo es en inglés.\").",
};

export function langGuardActive(env: { SDR_LANG_GUARD_MODE?: string }): boolean {
  return env.SDR_LANG_GUARD_MODE === "active";
}
