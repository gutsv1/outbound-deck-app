// sitelang.test.ts — English-site check (AD-5, test-plan-engine
// "Verifying"): ENG-UNIT-030..033, ENG-INT-034 (client side), ENG-UNIT-022
// (via the probe), plus the SSRF refusals. Pure + stubbed fetch
// (helpers/sitestub.ts). No Miniflare, no real network.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSafeHost, newSiteBudget, normaliseLangTag, pageSignals, siteLangRetryable, siteLanguage, siteVerdict } from "../sitelang";
import {
  LA_SITE_PROBE_MAX_BYTES, LA_SITE_PROBE_MAX_REDIRECTS, LA_SITE_PROBE_TIMEOUT_MS, LA_SITE_PROBE_USER_AGENT,
  LA_SITE_PROBES_PER_TICK, type Env,
} from "../types";
import { stubSites } from "./helpers/sitestub";

const E = {} as Env;
const EN_TITLE = "Plumbing and heating services for your home and business";
const EN_DESC = "We are a family business with over twenty years of experience. Call us for a free quote and we will be there the same day.";
const FR_TITLE = "Plomberie et chauffage pour votre maison et votre entreprise";
const FR_DESC = "Nous sommes une entreprise familiale avec plus de vingt ans d'expérience. Appelez-nous pour un devis gratuit, nous serons là le jour même.";
const page = (head: string, body = "", htmlAttrs = ""): string =>
  `<!DOCTYPE html><html${htmlAttrs}><head>${head}</head><body>${body}</body></html>`;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("ENG-UNIT-030 English-site check reads <html lang> on the homepage", () => {
  it("ENG-UNIT-030: lang=fr-FR on https://<domain>/ -> fr, non_english_site for a FR lead", async () => {
    const { calls } = stubSites({ "https://boulangerie.example/": { html: page(`<title>${EN_TITLE}</title>`, "", ' lang="fr-FR"') } });
    const r = await siteLanguage(E, "Boulangerie.Example");
    expect(r).toEqual({ domain: "boulangerie.example", ok: true, lang: "fr-fr", source: "html_lang", english: null, error: null });
    expect(siteVerdict("FR", r)).toBe("non_english_site");
    expect(calls.map((c) => c.url)).toEqual(["https://boulangerie.example/"]);
  });

  it("ENG-UNIT-030: lang=en-GB / EN / en_US is english; html lang wins over a conflicting header and meta", async () => {
    for (const attr of [' lang="en-GB"', " LANG=EN", " lang='en_US' class=x", ' xml:lang="en"']) {
      stubSites({ "https://a.example/": { html: page("<meta http-equiv=\"content-language\" content=\"de\">", "", attr), headers: { "content-language": "fr" } } });
      const r = await siteLanguage(E, "a.example");
      expect(r.source).toBe("html_lang");
      expect(siteVerdict("DE", r)).toBe("english");
      vi.unstubAllGlobals();
    }
  });

  it("ENG-UNIT-030: an empty or junk lang (\"\", und, x) falls through to the next signal", () => {
    for (const v of ["", "und", "x", "mul", "zxx-Latn", "12"]) expect(normaliseLangTag(v)).toBeNull();
    expect(normaliseLangTag(" de-AT , en")).toBe("de-at");
    expect(pageSignals(page("", "", ' lang=""')).html_lang).toBeNull();
  });
});

describe("ENG-UNIT-031 English-site check falls back to the Content-Language header", () => {
  it("ENG-UNIT-031: no html lang -> Content-Language header (first value counts)", async () => {
    stubSites({
      "https://de.example/": { html: page(`<title>${EN_TITLE}</title>`), headers: { "content-language": "de-DE, en" } },
      "https://en.example/": { html: page(`<title>${FR_TITLE}</title>`), headers: { "content-language": "en" } },
    });
    const de = await siteLanguage(E, "de.example");
    expect(de).toMatchObject({ ok: true, lang: "de-de", source: "content_language" });
    expect(siteVerdict("DE", de)).toBe("non_english_site");
    const en = await siteLanguage(E, "en.example");
    expect(siteVerdict("NL", en)).toBe("english");
  });

  it("ENG-UNIT-031: no header either -> <meta http-equiv=content-language>", async () => {
    stubSites({ "https://m.example/": { html: page('<meta content="es" http-equiv="Content-Language">') } });
    const r = await siteLanguage(E, "m.example");
    expect(r).toMatchObject({ lang: "es", source: "meta_language" });
    expect(siteVerdict("ES", r)).toBe("non_english_site");
  });
});

describe("ENG-UNIT-032 English-site check falls back to isEnglish() on title + meta description", () => {
  it("ENG-UNIT-032: English title + description -> english; French -> non_english_site", async () => {
    stubSites({
      "https://en.example/": { html: page(`<title>${EN_TITLE}</title><meta name="description" content="${EN_DESC}">`) },
      "https://fr.example/": { html: page(`<title>${FR_TITLE}</title><meta property="og:description" content="${FR_DESC}">`) },
    });
    const en = await siteLanguage(E, "en.example");
    expect(en).toMatchObject({ ok: true, lang: null, source: "text", english: true });
    expect(siteVerdict("FR", en)).toBe("english");
    const fr = await siteLanguage(E, "fr.example");
    expect(fr).toMatchObject({ lang: null, source: "text", english: false });
    expect(siteVerdict("FR", fr)).toBe("non_english_site");
  });

  it("ENG-UNIT-032: a short head uses the visible text (scripts and styles ignored); nothing usable -> language_unknown", async () => {
    const script = `<script>var s = "${EN_DESC} ${EN_DESC}";</script><style>.the{}</style>`;
    stubSites({
      "https://short.example/": { html: page("<title>Home</title>", `${script}<p>${EN_DESC}</p>`) },
      "https://fronly.example/": { html: page("<title>Accueil</title>", `${script}<p>${FR_DESC}</p>`) },
      "https://empty.example/": { html: page("<title>Home</title>", script) },
    });
    expect((await siteLanguage(E, "short.example")).english).toBe(true);
    expect((await siteLanguage(E, "fronly.example")).english).toBe(false);
    const empty = await siteLanguage(E, "empty.example");
    expect(empty).toMatchObject({ ok: true, lang: null, source: null, english: null });
    expect(siteVerdict("IT", empty)).toBe("language_unknown");
  });

  it("ENG-UNIT-022: verdicts via the probe: English / non_english_site / language_unknown; an IE lead is not_applicable", async () => {
    stubSites({ "https://x.example/": { html: page("", "", ' lang="fr"') } });
    const r = await siteLanguage(E, "x.example");
    expect(siteVerdict("FR", r)).toBe("non_english_site");
    expect(siteVerdict("IE", r)).toBe("not_applicable");
    expect(siteVerdict("BE", { ...r, lang: null, english: null })).toBe("language_unknown");
  });
});

describe("ENG-UNIT-033 English-site probe is bounded: 5 s timeout, 64 KB, no cookies, generic User-Agent", () => {
  it("ENG-UNIT-033: the policy constants", () => {
    expect(LA_SITE_PROBE_TIMEOUT_MS).toBe(5000);
    expect(LA_SITE_PROBE_MAX_BYTES).toBe(65536);
    expect(LA_SITE_PROBE_USER_AGENT).not.toMatch(/westpeak|sdr|jethatch|@|http/i);
  });

  it("ENG-UNIT-033: one GET, manual redirects, generic UA, no Cookie / Authorization / Accept-Language", async () => {
    const { calls } = stubSites({ "https://a.example/": { html: page("", "", ' lang="en"') } });
    await siteLanguage(E, "a.example");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", redirect: "manual" });
    expect(calls[0].headers["user-agent"]).toBe(LA_SITE_PROBE_USER_AGENT);
    for (const h of ["cookie", "authorization", "accept-language"]) expect(calls[0].headers[h]).toBeUndefined();
    const src = readFileSync(new URL("../sitelang.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/credentials:\s*"include"|Cookie"?\s*:/);
    expect(src).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
  });

  it("ENG-UNIT-033: a hung response and a body that never ends both end as timeout (retryable)", async () => {
    stubSites({ "https://hang.example/": "hang", "https://stall.example/": "stall" });
    for (const d of ["hang.example", "stall.example"]) {
      const t0 = Date.now();
      const r = await siteLanguage(E, d, { timeoutMs: 60 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(r).toMatchObject({ ok: false, error: "timeout", lang: null });
      expect(siteLangRetryable(r.error)).toBe(true);
      expect(siteVerdict("FR", r)).toBe("language_unknown");
    }
  });

  it("ENG-UNIT-033: at most 64 KB is read: an endless body stops, a tag past the cap is never seen", async () => {
    const late = `<!-- ${"x".repeat(70_000)} --><html lang="fr">`;
    const { pulled } = stubSites({
      "https://big.example/": { stream: 16_384, html: "<html><body>" },
      "https://late.example/": { html: late },
    });
    const big = await siteLanguage(E, "big.example");
    expect(big.ok).toBe(true);
    // The probe consumes <= 64 KB; the stream itself pre-pulls one chunk
    // (highWaterMark 1) and the head is a chunk of its own.
    expect(pulled()).toBeGreaterThanOrEqual(LA_SITE_PROBE_MAX_BYTES);
    expect(pulled()).toBeLessThanOrEqual(LA_SITE_PROBE_MAX_BYTES + 2 * 16_384);
    const r = await siteLanguage(E, "late.example");
    expect(r).toMatchObject({ ok: true, lang: null });
  });
});

describe("SSRF: the probe only ever reaches public http(s) hosts on the default port", () => {
  it("refuses IPs, localhost and internal names before any request (no budget spent)", async () => {
    const { calls } = stubSites({});
    const b = newSiteBudget(1);
    for (const d of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "[::1]", "::1", "localhost", "foo.localhost",
      "printer.local", "db.internal", "router.home.arpa", "127.0.0.1.nip.io", "10-0-0-1.sslip.io", "2130706433", "x.example:8080"]) {
      const r = await siteLanguage(E, d, { budget: b });
      expect(r.ok).toBe(false);
      expect(["bad_domain", "unsafe_target"]).toContain(r.error);
      expect(siteLangRetryable(r.error)).toBe(false);
    }
    expect(calls).toHaveLength(0);
    expect(b.remaining).toBe(1);
    expect(isSafeHost("www.boulangerie.fr")).toBe(true);
  });

  it("every redirect hop is re-checked: IP, metadata host, non-http schemes, userinfo, ports are refused unfetched", async () => {
    for (const loc of ["http://169.254.169.254/latest/meta-data/", "http://[::1]/", "https://localhost/", "ftp://files.example/",
      "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "https://u:p@x.example/", "https://x.example:8443/", "//10.1.2.3/"]) {
      const { calls } = stubSites({ "https://r.example/": { redirect: loc } });
      const r = await siteLanguage(E, "r.example");
      expect(r.error).toBe("unsafe_target");
      expect(calls).toHaveLength(1);
      vi.unstubAllGlobals();
    }
  });

  it("a safe redirect chain is followed (relative too); a loop stops after the hop limit", async () => {
    let { calls } = stubSites({
      "https://a.example/": { redirect: "https://www.a.example/", status: 301 },
      "https://www.a.example/": { redirect: "/en/", status: 302 },
      "https://www.a.example/en/": { html: page("", "", ' lang="en"') },
    });
    expect(await siteLanguage(E, "a.example")).toMatchObject({ ok: true, lang: "en" });
    expect(calls).toHaveLength(3);
    vi.unstubAllGlobals();
    ({ calls } = stubSites({ "https://loop.example/": { redirect: "https://loop.example/" } }));
    expect((await siteLanguage(E, "loop.example")).error).toBe("too_many_redirects");
    expect(calls).toHaveLength(LA_SITE_PROBE_MAX_REDIRECTS + 1);
  });

  it("SITE_PROBE_BASE (stubs only) trusts its own origin; a redirect off it is still checked", async () => {
    const env = { SITE_PROBE_BASE: "http://127.0.0.1:8796/site/" } as Env;
    const { calls } = stubSites({
      "http://127.0.0.1:8796/site/fr.example/": { html: page("", "", ' lang="fr"') },
      "http://127.0.0.1:8796/site/evil.example/": { redirect: "http://10.0.0.5/" },
    });
    expect((await siteLanguage(env, "fr.example")).lang).toBe("fr");
    expect((await siteLanguage(env, "evil.example")).error).toBe("unsafe_target");
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:8796/site/fr.example/", "http://127.0.0.1:8796/site/evil.example/"]);
    expect((await siteLanguage({ SITE_PROBE_BASE: "file:///tmp" } as Env, "fr.example")).error).toBe("unsafe_target");
  });
});

describe("ENG-INT-034 Site-language probes are budgeted and a mass network failure retries", () => {
  it("ENG-INT-034: 12 probes on one tick budget -> 10 requests, 2 budget failures (retryable)", async () => {
    const pages = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`https://s${i}.example/`, { html: page("", "", ' lang="en"') }]));
    const { calls } = stubSites(pages);
    const b = newSiteBudget();
    expect(b.remaining).toBe(LA_SITE_PROBES_PER_TICK);
    const out = [];
    for (let i = 0; i < 12; i++) out.push(await siteLanguage(E, `s${i}.example`, { budget: b }));
    expect(calls).toHaveLength(LA_SITE_PROBES_PER_TICK);
    expect(out.filter((r) => r.error === "budget")).toHaveLength(12 - LA_SITE_PROBES_PER_TICK);
  });

  it("ENG-INT-034: network / 5xx / 429 are retryable; 404 / 403 are answers (not retryable); all are language_unknown", async () => {
    stubSites({
      "https://net.example/": "network", "https://e503.example/": { status: 503 }, "https://e429.example/": { status: 429 },
      "https://e404.example/": { status: 404 }, "https://e403.example/": { status: 403 },
    });
    const want: Record<string, [string, boolean]> = {
      "net.example": ["network", true], "e503.example": ["upstream_error", true], "e429.example": ["upstream_error", true],
      "e404.example": ["http_error", false], "e403.example": ["http_error", false],
    };
    for (const [d, [err, retry]] of Object.entries(want)) {
      const r = await siteLanguage(E, d);
      expect(r).toMatchObject({ ok: false, error: err });
      expect(siteLangRetryable(r.error)).toBe(retry);
      expect(siteVerdict("FR", r)).toBe("language_unknown");
    }
    expect(logs.every((l) => l.startsWith("sdr_lead_automation site_probe "))).toBe(true);
  });
});
