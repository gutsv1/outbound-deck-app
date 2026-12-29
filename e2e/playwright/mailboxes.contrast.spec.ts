// MH-E2E-CONTRAST-001..005 (visual fix batch): the four Mailboxes screens at
// 1440x900 and 1280x800 keep WCAG AA from COMPUTED colours (contrast.mjs):
// text >= 4.5:1 (large 3:1), level fills solid and >= 3:1 on their track,
// dots >= 3:1, unrated bars never filled (D1). Stale items are covered by
// seeding pelicaniq stale (--stale=pelicaniq) for this file only; afterAll
// restores the default seed. E2E_SHOTS=<dir> also saves a screenshot of each
// screen per size (the fix-batch before/after evidence).

import { expect, test, type Page } from "@playwright/test";
import { contrastAudit } from "./contrast.mjs";
import { reseed } from "./d1.mjs";
import { SESSIONS, signIn } from "./session.mjs";

const BASE_URL = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";

const SIZES = [{ width: 1440, height: 900 }, { width: 1280, height: 800 }];
// R1 (visual fix batch 3): the drill-down labels are also checked at the
// mockup's 1568 and at 1501, just above the 1181-1500px full-row layout.
const DRILL_SIZES = [{ width: 1568, height: 1174 }, { width: 1501, height: 900 }, ...SIZES];
const SEED_ARGS = process.env.E2E_SEED_ARGS;
const SHOTS = process.env.E2E_SHOTS || "";

type Screen = { id: string; name: string; path: () => string; ready: string };
let staleDomain = "";
const SCREENS: Screen[] = [
  { id: "MH-E2E-CONTRAST-001", name: "cards", path: () => "/mailboxes", ready: "a.mh-card[data-domain]" },
  { id: "MH-E2E-CONTRAST-002", name: "table", path: () => "/mailboxes?view=table", ready: "tr.mh-row" },
  { id: "MH-E2E-CONTRAST-003", name: "drill", path: () => "/mailboxes/westpeakorder.example", ready: "article.md-mbx" },
  { id: "MH-E2E-CONTRAST-004", name: "actions", path: () => "/mailboxes?tab=actions", ready: "tr.ma-row" },
  { id: "MH-E2E-CONTRAST-005", name: "drill-stale", path: () => "/mailboxes/" + staleDomain, ready: "article.md-mbx.is-stale" },
];

async function open(page: Page, s: Screen) {
  await page.goto(s.path());
  await expect(page.locator(s.ready).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

test.describe("Mailboxes contrast (AA, computed colours)", () => {
  // This file runs first in the suite: the reseed lands right after the
  // server starts, and on a 2-core CI runner the first read after it once
  // hung past the test timeout (PR run 41392043678). Wait here, with short
  // per-request timeouts, until the server answers with the stale fleet.
  test.beforeAll(async ({ playwright }, info) => {
    info.setTimeout(180_000);
    process.env.E2E_SEED_ARGS = ((SEED_ARGS || "") + " --stale=pelicaniq").trim();
    reseed();
    const api = await playwright.request.newContext({ baseURL: BASE_URL,
      extraHTTPHeaders: { cookie: `sdr_session=${SESSIONS.admin.token}` } });
    try {
      for (let i = 1; !staleDomain; i++) {
        try {
          const r = await api.get("/api/mailboxes?workspace=pelicaniq", { timeout: 15_000 });
          const d = r.ok() ? ((await r.json()).domains || []).find((x: { stale: boolean }) => x.stale) : null;
          if (d) staleDomain = d.domain;
        } catch (err) {
          if (i >= 8) throw err;
        }
        if (!staleDomain && i >= 8) throw new Error("no stale pelicaniq domain after the --stale=pelicaniq reseed");
        if (!staleDomain) await new Promise((r) => setTimeout(r, 1000));
      }
    } finally {
      await api.dispose();
    }
  });
  test.afterAll(() => {
    if (SEED_ARGS === undefined) delete process.env.E2E_SEED_ARGS; else process.env.E2E_SEED_ARGS = SEED_ARGS;
    reseed();
  });

  for (const s of SCREENS) {
    for (const size of SIZES) {
      test(`${s.id} ${s.name} at ${size.width}x${size.height}: text AA, bars and dots 3:1, unrated never filled`, async ({ page, context }) => {
        await signIn(context, "admin");
        await page.setViewportSize(size);
        await open(page, s);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${s.name}-${size.width}x${size.height}.png` });
        const { counts, failures } = await contrastAudit(page);
        expect(failures).toEqual([]);
        expect(counts.text).toBeGreaterThan(20);
        if (s.name !== "actions") expect(counts.bars).toBeGreaterThan(0);
        if (s.name.startsWith("drill")) expect(counts.unrated + counts.bars).toBeGreaterThan(5);
      });
    }
  }

  // Visual fix batch 3: a stale card's tint is visibly off the page (was 1.01:1).
  for (const s of [SCREENS[0], SCREENS[4]]) {
    test(`MH-E2E-CONTRAST-STALE-001 ${s.name}: stale cards are tinted >= 1.05:1 against the page`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.setViewportSize(SIZES[0]);
      await open(page, s);
      const r = await page.evaluate(() => {
        const lum = (s: string) => { const p = (/rgba?\(([^)]+)\)/.exec(s) || ["", "255,255,255"])[1].split(/[\s,/]+/).map(Number);
          const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * f(p[0]) + 0.7152 * f(p[1]) + 0.0722 * f(p[2]); };
        const opaque = [document.querySelector("main"), document.body, document.documentElement]
          .map((e) => (e ? getComputedStyle(e).backgroundColor : "")).find((c) => c && !/rgba\(.*,\s*0\)$/.test(c));
        const page = lum(opaque || "rgb(255, 255, 255)");
        return [...document.querySelectorAll(".mh-card.is-stale, .md-mbx.is-stale")].map((e) => {
          const [x, y] = [lum(getComputedStyle(e).backgroundColor), page].sort((p, q) => q - p);
          return (x + 0.05) / (y + 0.05);
        });
      });
      expect(r.length).toBeGreaterThan(0);
      expect(Math.min(...r)).toBeGreaterThanOrEqual(1.05);
    });
  }
});

// MH-E2E-LAYOUT-001..003 (visual fix batch B1, B2, D2, E1; batch 3 R1, N1):
// one-line items and no hidden columns at the two laptop sizes; the drill-down
// signal labels are whole at 1568 too. Default seed is enough.
test.describe("Mailboxes layout at 1568, 1440 and 1280", () => {
  for (const size of DRILL_SIZES) {
    const at = `${size.width}x${size.height}`;
    test(`MH-E2E-LAYOUT-002 drill-down at ${at}: every signal label shows its full text, no ellipsis, no overlap`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.setViewportSize(size);
      await open(page, SCREENS[2]);
      const m = await page.evaluate(() => {
        const out: string[] = [];
        let n = 0;
        for (const row of document.querySelectorAll(".md-comps")) {
          const names = [...row.querySelectorAll(".md-comp-name")] as HTMLElement[];
          names.forEach((el, i) => {
            n++;
            const cs = getComputedStyle(el);
            if (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) out.push("cut: " + el.textContent);
            if (cs.textOverflow === "ellipsis") out.push("ellipsis: " + el.textContent);
            const next = names[i + 1];
            if (next && el.getBoundingClientRect().right > next.getBoundingClientRect().left) out.push("overlap: " + el.textContent);
          });
        }
        return { out, n };
      });
      expect(m.out).toEqual([]);
      expect(m.n).toBeGreaterThanOrEqual(5);
    });
  }

  for (const size of SIZES) {
    const at = `${size.width}x${size.height}`;
    test(`MH-E2E-LAYOUT-001 table at ${at}: strip items and pills are one line, rows ~1 line, BENCH reachable unclipped`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.setViewportSize(size);
      await open(page, SCREENS[1]);
      const m = await page.evaluate(() => {
        const h = (sel: string) => [...document.querySelectorAll(sel)].map((e) => Math.round(e.getBoundingClientRect().height));
        const sc = document.querySelector(".mh-table-scroll")!;
        sc.scrollLeft = sc.scrollWidth;
        const box = sc.getBoundingClientRect();
        const lastPills = [...document.querySelectorAll("tr.mh-row td:last-child .mh-badge")].map((e) => e.getBoundingClientRect().right);
        return { strip: h(".mh-strip-hp, .mh-strip-n, .mh-strip-sweep"), pills: h(".mh-table .mh-badge, .mh-table .mh-pill"),
          rows: h("tr.mh-row"), over: sc.scrollWidth - sc.clientWidth, clipped: lastPills.filter((r) => r > box.right + 0.5).length };
      });
      expect(Math.max(...m.strip)).toBeLessThanOrEqual(40); // one line (the HP number is 22px)
      expect(Math.max(...m.pills)).toBeLessThanOrEqual(24);
      expect(Math.max(...m.rows)).toBeLessThanOrEqual(52);
      expect(m.clipped).toBe(0);
      if (size.width === 1440) expect(m.over).toBeLessThanOrEqual(0); // BENCH visible without scrolling
    });

    test(`MH-E2E-LAYOUT-003 Would-have-acted at ${at}: all seven columns fit, "Not paused (shadow)" is one line`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.setViewportSize(size);
      await open(page, SCREENS[3]);
      const m = await page.evaluate(() => {
        const sc = document.querySelector(".mh-table-scroll")!;
        const what = [...document.querySelectorAll("td.ma-what")].filter((e) => e.textContent === "Not paused (shadow)");
        const lines = (e: Element) => {
          const r = document.createRange();
          r.selectNodeContents(e);
          return new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size;
        };
        // N1: every TYPE badge ("WRONG MAILBOX" is the widest) ends inside its column.
        const type = [...document.querySelectorAll("tr.ma-row .ma-type")].map((e) =>
          Math.round(e.getBoundingClientRect().right - e.closest("td")!.getBoundingClientRect().right));
        const wrong = [...document.querySelectorAll("tr.ma-row .ma-type")].filter((e) => /wrong mailbox/i.test(e.textContent || "")).length;
        return { over: sc.scrollWidth - sc.clientWidth, what: what.map(lines), type, wrong };
      });
      expect(m.over).toBeLessThanOrEqual(0);
      expect(m.what.length).toBeGreaterThan(0);
      expect(Math.max(...m.what)).toBe(1);
      expect(m.wrong).toBeGreaterThan(0);
      expect(Math.max(...m.type)).toBeLessThanOrEqual(0);
    });
  }
});

// Visual fix batch 3: keyboard focus on the Mailboxes screens is a solid
// outline >= 3:1 against what it sits on (WCAG 1.4.11 / 2.4.11), never the
// faint 28% halo (~1.45:1). Keyboard only: Tab through each screen.
const RING = `(() => {
  const el = document.activeElement;
  const root = el && el.closest("#mh-root, #md-root");
  if (!root) return null;
  const parse = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s || ""); if (!m) return null;
    const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const lum = (c) => { const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  let bg = [255, 255, 255];
  const chain = [];
  for (let n = el.parentElement; n; n = n.parentElement) chain.unshift(n);
  for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor);
    if (c && c[3] > 0) bg = [0, 1, 2].map((i) => c[i] * c[3] + bg[i] * (1 - c[3])); }
  const cs = getComputedStyle(el);
  const oc = parse(cs.outlineColor) || [0, 0, 0, 0];
  const col = [0, 1, 2].map((i) => oc[i] * oc[3] + bg[i] * (1 - oc[3]));
  const [x, y] = [lum(col), lum(bg)].sort((p, q) => q - p);
  const name = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + "." + [...el.classList].join(".");
  return { name, style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), ratio: (x + 0.05) / (y + 0.05) };
})()`;

test.describe("Mailboxes keyboard focus ring", () => {
  for (const s of SCREENS.slice(0, 4)) {
    test(`MH-E2E-FOCUS-RING-001 ${s.name}: every focused control has a solid outline >= 3:1`, async ({ page, context }) => {
      await signIn(context, "admin");
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, s);
      const seen: string[] = [];
      const bad: string[] = [];
      for (let i = 0; i < 45; i++) {
        await page.keyboard.press("Tab");
        const r = await page.evaluate(RING) as { name: string; style: string; width: number; ratio: number } | null;
        if (!r) continue;
        seen.push(r.name);
        if (r.style === "none" || r.width < 2 || r.ratio < 3) bad.push(`${r.name} ${r.style} ${r.width}px ${r.ratio.toFixed(2)}:1`);
      }
      expect(bad).toEqual([]);
      expect(seen.length).toBeGreaterThan(s.name === "drill" ? 1 : 4);
      // Refresh, the view toggle, the filters and the links were all reached.
      const want = s.name === "drill" ? ["a."] : s.name === "table" ? ["mh-refresh", "seg-btn", "select#", "mh-th", "btn-link"]
        : ["mh-refresh", "seg-btn", "select#", "a."];
      for (const w of want) expect(seen.some((n) => n.includes(w)), `${w} in ${seen.join(" ")}`).toBe(true);
    });
  }
});
