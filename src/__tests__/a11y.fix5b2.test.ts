// Fix round 5b-2 -- app-wide a11y and the client half of F109.
// Each case failed on origin/master 991a40e and passes with the fix:
//   F126 a solid >= 3:1 focus ring on every quiet control (was a 28%-alpha
//        glow, ~1.45:1); a skip link as the first Tab stop on every screen.
//   Shared helper (app.js): focusKeyOf / focusSnapshot / focusRestore /
//        renderKeepFocus -- exported for F101/F117 (directives.js) later;
//        (its conversations-pager use went with that page, 2026-11-03).
//   F109 a lost session goes to /signin?next=<path+query>; Sign out does not.
// Harness: helpers/spa.ts, helpers/contrast.ts.

import { describe, expect, it } from "vitest";
import { bootSpa } from "./helpers/spa";
import { contrast, hex, ruleValue, token } from "./helpers/contrast";

describe("F126 focus indicators", () => {
  const CONTROLS = [".btn-ghost:focus-visible", ".seg-btn:focus-visible", ".sla-tabs .seg-btn:focus-visible", ".dl-chip:focus-visible", ".btn-nudge:focus-visible"];

  it("F126: every quiet control draws a solid 2px outline, not the translucent glow", () => {
    for (const sel of CONTROLS) {
      expect(ruleValue(sel, "outline"), sel).toBe("2px solid var(--accent)");
      expect(ruleValue(sel, "outline-offset"), sel).toBe("2px");
      expect(ruleValue(sel, "box-shadow"), sel).toBe("none");
    }
  });

  it("F126: the ring is >= 3:1 against the page, the canvas and every notice fill (WCAG 2.4.11 / 1.4.11)", () => {
    const ring = hex(token("accent"));
    for (const bg of [token("surface"), token("canvas"), token("warn-bg"), token("ok-bg"), token("dead-bg"), token("accent-wash")]) {
      expect(contrast(ring, hex(bg)), bg).toBeGreaterThanOrEqual(3);
    }
  });

  it("F126: a skip link is the first thing in the shell, visible on focus, and moves focus to <main> without a navigation", async () => {
    const s = await bootSpa("/sla", ["sla.js"], () => ({ status: 503, body: { ok: false, error: "sla_unavailable" } }));
    expect(s.dom.app.innerHTML.startsWith('<a class="skip-link" href="#main">Skip to main content</a>')).toBe(true);
    expect(ruleValue(".skip-link:focus", "transform")).toBe("none");
    const skip = s.dom.one(".skip-link")!;
    let prevented = false;
    skip.fire("click", { preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    const main = s.dom.one("main.content")!;
    expect(s.active()).toBe(main);
    expect(main.attrs.tabindex).toBe("-1");
    expect(s.location.pathname + s.location.search).toBe("/sla");
  });
});

describe("shared re-render-and-keep-focus helper (app.js)", () => {
  it("helper: renderKeepFocus puts focus on the control that replaced the focused one (id, data-*, class minus is-*)", async () => {
    const s = await bootSpa("/sla", ["sla.js"], () => ({ status: 503, body: { ok: false, error: "x" } }));
    const host = s.dom.one("main.content")!;
    const cases: [string, string, string][] = [
      ['<button id="a">A</button>', '<button id="a">A2</button>', "a"],
      ['<button data-x="1" class="b">B</button>', '<button data-x="1" class="b is-on">B2</button>', "B2"],
      ['<button class="btn-ghost x-refresh">R</button>', '<button class="btn-ghost x-refresh is-on">R2</button>', "R2"],
      ['<button data-focus-key="k" data-page="2">N</button>', '<button data-focus-key="k" data-page="3">N2</button>', "N2"],
    ];
    for (const [before, after, want] of cases) {
      host.innerHTML = before;
      host.querySelectorAll("button")[0].focus();
      const moved = s.run(`renderKeepFocus($("main.content"), () => { $("main.content").innerHTML = ${JSON.stringify(after)}; })`);
      expect(moved, before).toBe(true);
      expect(s.active().isConnected).toBe(true);
      expect(s.active().id || s.active().textContent).toBe(want);
    }
    // Focus outside the root, or a disabled stand-in: nothing is moved.
    host.innerHTML = '<button id="z">Z</button>';
    s.dom.one(".skip-link")!.focus();
    expect(s.run(`renderKeepFocus($("main.content"), () => { $("main.content").innerHTML = '<button id="z">Z2</button>'; })`)).toBe(false);
    host.innerHTML = '<button id="d">D</button>';
    s.dom.one("#d")!.focus();
    expect(s.run(`renderKeepFocus($("main.content"), () => { $("main.content").innerHTML = '<button id="d" disabled>D2</button>'; })`)).toBe(false);
  });
});

describe("F109 (client) the deep link goes to /signin", () => {
  it("F109: a 401 on a filtered /audit replaces to /signin?next=<path+query>", async () => {
    const s = await bootSpa("/sla?days=7&tab=breaching", ["sla.js"], () => ({ status: 401, body: { ok: false, error: "unauthenticated" } }));
    expect(s.replaced).toEqual(["/signin?next=%2Fsla%3Fdays%3D7%26tab%3Dbreaching"]);
  });

  it("F109: '/' and /signin carry no next; Sign out never does", async () => {
    const s = await bootSpa("/sla", ["sla.js"], () => ({ status: 503, body: { ok: false } }));
    for (const [path, want] of [["/", "/signin"], ["/signin", "/signin"], ["/deals/7?x=1", "/signin?next=%2Fdeals%2F7%3Fx%3D1"]]) {
      const u = new URL(path, "https://outbound-deck.test");
      s.location.pathname = u.pathname; s.location.search = u.search;
      expect(s.run("signInHref()"), path).toBe(want);
    }
    s.location.pathname = "/audit"; s.location.search = "?lane=bry";
    await s.run("signOut()");
    expect(s.replaced.at(-1)).toBe("/signin");
  });
});
