// src/sitelang.ts — English-site check for Lead Automation (AD-5, GAP-5).
//
// WHY THIS FILE EXISTS: European rules may only load leads whose website is in
// English. BuiltWith list metadata carries no language, so the engine's
// verifying stage reads each such lead's homepage once. That is an outbound
// GET to an arbitrary, untrusted domain from the Worker, so this file holds
// the rules that keep it cheap and safe:
//
//   1. BOUNDED. One probe = `https://<domain>/` with ONE deadline for the whole
//      probe (LA_SITE_PROBE_TIMEOUT_MS, redirects and body read included), at
//      most LA_SITE_PROBE_MAX_BYTES of body read, then the stream is
//      cancelled. No cookies, no credentials, a generic User-Agent, no
//      Accept-Language (it would make multilingual sites answer in English).
//   2. SSRF-SAFE. Redirects are followed by hand (redirect: "manual", at most
//      LA_SITE_PROBE_MAX_REDIRECTS hops) and EVERY hop is re-checked: only
//      http/https, default port, no userinfo, never an IP literal (v4 or v6,
//      so every private / loopback / link-local range), never localhost or an
//      internal suffix, never a name embedding an IPv4 (nip.io style). A
//      refused hop ends the probe as `unsafe_target`; nothing is fetched.
//   3. FAIL CLOSED, NEVER THROWS. Signal order: <html lang> -> Content-Language
//      (header, then <meta http-equiv>) -> isEnglish() (langcheck.ts) on title
//      + meta description, then on the visible page text if that was too
//      short. No signal -> lacore languageVerdict gives `language_unknown`,
//      which excludes the lead (clarifications GAP-5). A transport failure is
//      retryable (siteLangRetryable) so a mass outage retries the stage
//      instead of excluding every European lead (EC-017).
//   4. OWN BUDGET. A probe spends one unit of a SiteBudget
//      (LA_SITE_PROBES_PER_TICK) before any request; an empty budget fails
//      without a request.
//
// Residual risk: a public name that RESOLVES to a private address cannot be
// seen here (no resolver in a Worker fetch); Cloudflare's egress does not
// route to RFC 1918 space, which is the backstop.
// Log tag `sdr_lead_automation`; payload is the domain and an error code only.

import { languageVerdict, type LaLangVerdict } from "./lacore";
import { isEnglish } from "./langcheck";
import { DOMAIN_RE } from "./mhdns";
import {
  LA_SITE_PROBE_MAX_BYTES, LA_SITE_PROBE_MAX_REDIRECTS, LA_SITE_PROBE_TIMEOUT_MS, LA_SITE_PROBE_USER_AGENT,
  LA_SITE_PROBES_PER_TICK, type Env,
} from "./types";

export type SiteLangError =
  | "bad_domain" | "unsafe_target" | "budget" | "timeout" | "network"
  | "upstream_error" | "http_error" | "too_many_redirects";

/** Where `lang` came from; `text` = only the isEnglish() heuristic answered. */
export type SiteLangSource = "html_lang" | "content_language" | "meta_language" | "text" | null;

export interface SiteLangResult {
  domain: string;
  /** A homepage was read (2xx). */
  ok: boolean;
  /** Normalised language tag ("fr", "en-gb"), null when the page had none. */
  lang: string | null;
  source: SiteLangSource;
  /** isEnglish() verdict, only computed when there is no tag. */
  english: boolean | null;
  error: SiteLangError | null;
}

/** Per-tick homepage-probe budget (AD-5, R-5). */
export interface SiteBudget { remaining: number }
export const newSiteBudget = (probes = LA_SITE_PROBES_PER_TICK): SiteBudget => ({ remaining: probes });

/** Transport-type failures retry the stage; a refused or answered probe does not. */
export const siteLangRetryable = (e: SiteLangError | null): boolean =>
  e === "budget" || e === "timeout" || e === "network" || e === "upstream_error";

const BLOCKED_SUFFIX_RE = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|arpa|invalid|onion)$/;
const EMBEDDED_IPV4_RE = /(?:^|[.-])(?:\d{1,3}[.-]){3}\d{1,3}(?:[.-]|$)/;

/** A host name the probe may contact (rule 2). IP literals never are. */
export function isSafeHost(host: string): boolean {
  const h = String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (h.includes(":") || h.startsWith("[")) return false;
  if (/^[\d.]+$/.test(h)) return false;
  if (!DOMAIN_RE.test(h)) return false;
  if (BLOCKED_SUFFIX_RE.test(h) || EMBEDDED_IPV4_RE.test(h)) return false;
  return true;
}

/** http(s) only, default port, no userinfo, safe host. */
export function isSafeUrl(u: URL): boolean {
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password || u.port) return false;
  return isSafeHost(u.hostname);
}

// -- Pure parsers (no I/O) ----------------------------------------------------

/** A usable language tag, normalised ("en_GB" -> "en-gb"), or null. Only the
 *  first comma value counts; und / mul / zxx and junk are not tags. */
export function normaliseLangTag(raw: string | null | undefined): string | null {
  const t = String(raw ?? "").split(",")[0].trim().toLowerCase().replace(/_/g, "-");
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test(t) || t.length > 35) return null;
  const primary = t.split("-")[0];
  return ["und", "mul", "zxx"].includes(primary) ? null : t;
}

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** Attributes of one start tag's inner text, names lowercased. */
export function tagAttrs(inner: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of inner.matchAll(ATTR_RE)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return out;
}

const decodeEntities = (s: string): string => s
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
  .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
  .replace(/&quot;/gi, "\"").replace(/&#39;|&apos;/gi, "'");

export interface PageSignals {
  html_lang: string | null;
  meta_language: string | null;
  title: string;
  description: string;
  /** Visible text: scripts, styles, comments and tags removed. */
  text: string;
}

/** Everything the verdict needs from (the first bytes of) a homepage. */
export function pageSignals(html: string): PageSignals {
  const htmlTag = /<html\b([^>]*)>/i.exec(html);
  const ha = htmlTag ? tagAttrs(htmlTag[1]) : {};
  let metaLanguage: string | null = null;
  let description = "";
  for (const m of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const a = tagAttrs(m[1]);
    const key = (a["http-equiv"] ?? a.name ?? a.property ?? "").toLowerCase();
    if (key === "content-language" && metaLanguage === null) metaLanguage = normaliseLangTag(a.content);
    if ((key === "description" || key === "og:description") && !description) description = decodeEntities(a.content ?? "");
  }
  const title = decodeEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").trim();
  const body = /<body\b[^>]*>([\s\S]*)$/i.exec(html)?.[1] ?? html;
  const text = decodeEntities(body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^>]*>?/g, " ")).replace(/\s+/g, " ").trim();
  return {
    html_lang: normaliseLangTag(ha.lang ?? ha["xml:lang"]), meta_language: metaLanguage,
    title, description: description.trim(), text,
  };
}

/** Signal order of rule 3 -> lang/source/english of a read page. */
export function decideLanguage(sig: PageSignals, contentLanguage: string | null):
  Pick<SiteLangResult, "lang" | "source" | "english"> {
  if (sig.html_lang) return { lang: sig.html_lang, source: "html_lang", english: null };
  const header = normaliseLangTag(contentLanguage);
  if (header) return { lang: header, source: "content_language", english: null };
  if (sig.meta_language) return { lang: sig.meta_language, source: "meta_language", english: null };
  const head = `${sig.title} ${sig.description}`.trim();
  let english = isEnglish(head);
  if (english === null) english = isEnglish(`${head} ${sig.text}`.slice(0, 20_000));
  return { lang: null, source: english === null ? null : "text", english };
}

/** The lead's verdict from a probe (lacore owns the mapping, LA-U-022). */
export const siteVerdict = (country: string | null | undefined, r: SiteLangResult): LaLangVerdict =>
  languageVerdict(country, r.lang, r.english);

// -- The probe ----------------------------------------------------------------

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/** Rejects when `signal` aborts, so a body that never ends cannot hang. */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** At most `max` bytes of the body, decoded with the declared charset. */
async function readCapped(res: Response, max: number, signal: AbortSignal): Promise<string> {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder("utf-8"); }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await untilAbort(reader.read(), signal);
      if (done) break;
      const take = value.subarray(0, max - total);
      chunks.push(take);
      total += take.byteLength;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return decoder.decode(buf);
}

/** First URL of a probe and the origin trusted without the host check
 *  (only the SITE_PROBE_BASE stub origin, never in production). */
function startUrl(env: Env, d: string): { url: URL; trusted: string | null } | null {
  const base = (env.SITE_PROBE_BASE ?? "").trim();
  if (!base) return { url: new URL(`https://${d}/`), trusted: null };
  try {
    const b = new URL(base);
    if (b.protocol !== "http:" && b.protocol !== "https:") return null;
    return { url: new URL(`${b.href.replace(/\/+$/, "")}/${d}/`), trusted: b.origin };
  } catch { return null; }
}

/** Probe one domain's homepage (rules 1-4). Never throws. */
export async function siteLanguage(
  env: Env, domain: string,
  opts: { budget?: SiteBudget; timeoutMs?: number; maxBytes?: number } = {},
): Promise<SiteLangResult> {
  const d = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  const result = (error: SiteLangError | null, found: Partial<SiteLangResult> = {}): SiteLangResult => {
    if (error && error !== "bad_domain") {
      console.warn(`sdr_lead_automation site_probe ${JSON.stringify({ domain: d, error })}`);
    }
    return { domain: d, ok: error === null, lang: null, source: null, english: null, error, ...found };
  };
  if (!DOMAIN_RE.test(d)) return result("bad_domain");
  if (!isSafeHost(d)) return result("unsafe_target");
  const start = startUrl(env, d);
  if (!start) return result("unsafe_target");
  const budget = opts.budget ?? newSiteBudget();
  if (budget.remaining <= 0) return result("budget");
  budget.remaining -= 1;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? LA_SITE_PROBE_TIMEOUT_MS);
  let url = start.url;
  try {
    for (let hop = 0; hop <= LA_SITE_PROBE_MAX_REDIRECTS; hop++) {
      if (url.origin !== start.trusted && !isSafeUrl(url)) return result("unsafe_target");
      const res = await fetch(url.href, {
        method: "GET", redirect: "manual", signal,
        headers: { "User-Agent": LA_SITE_PROBE_USER_AGENT, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
      });
      if (REDIRECT.has(res.status)) {
        res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get("location");
        if (!loc) return result("http_error");
        try { url = new URL(loc, url); } catch { return result("unsafe_target"); }
        continue;
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => undefined);
        return result(res.status >= 500 || res.status === 429 ? "upstream_error" : "http_error");
      }
      const html = await readCapped(res, opts.maxBytes ?? LA_SITE_PROBE_MAX_BYTES, signal);
      return result(null, decideLanguage(pageSignals(html), res.headers.get("content-language")));
    }
    return result("too_many_redirects");
  } catch (e) {
    const timeout = signal.aborted || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"));
    return result(timeout ? "timeout" : "network");
  }
}
