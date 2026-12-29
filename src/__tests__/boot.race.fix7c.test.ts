// BOOT-RACE-* for fix round 7c (F121) -- the SPA boot race, in index.html's
// deferred order. Deferred scripts run AFTER parsing, while readyState is
// "interactive" (not "loading"), and DOMContentLoaded fires only after the
// last one. Here /api/me answers instantly and the event loop is drained
// between scripts, so a boot() that starts during app.js reaches route()
// before directives.js has defined viewDirectives (seen live: blank page).

import fs from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCRIPTS } from "./helpers/scripts";

const ADMIN = { id: 1, email: "pedro@westpeak.example", name: "Pedro Admin", role: "admin", client_id: null, client_name: null };
const src = (file: string) => fs.readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8");
const tick = () => new Promise((r) => setTimeout(r, 0));
const drain = async () => { for (let i = 0; i < 5; i += 1) await tick(); };

function el(): Record<string, unknown> {
  return {
    className: "", textContent: "", innerHTML: "", value: "", disabled: false, dataset: {}, style: {},
    addEventListener() {}, removeEventListener() {}, focus() {}, getAttribute: () => null, setAttribute() {}, removeAttribute() {},
    querySelector: () => el(), querySelectorAll: () => [], closest: () => null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
}

/** A page mid-load at `path`: document.readyState is `ready`, fetch answers
 *  at once, timers that poll are recorded and never armed. */
function page(path: string, ready: "interactive" | "complete") {
  const fetches: string[] = [];
  const dcl: Array<() => void> = [];
  const elements: Record<string, Record<string, unknown>> = {};
  const document = {
    readyState: ready, activeElement: null, body: el(),
    querySelector: (sel: string) => (elements[sel] ??= el()),
    querySelectorAll: () => [],
    addEventListener: (name: string, fn: () => void) => { if (name === "DOMContentLoaded") dcl.push(fn); },
    removeEventListener() {},
  };
  const reply = (url: string) => {
    const p = url.split("?")[0];
    const body = p === "/api/me" ? { ok: true, user: ADMIN } : p === "/api/clients" ? { ok: true, clients: [] } : { ok: false };
    const status = body.ok ? 200 : 503;
    return { ok: body.ok, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams, Intl, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    fetch: async (url: string) => { fetches.push(String(url).split("?")[0]); return reply(String(url)); },
    document,
    window: {
      addEventListener() {}, location: { pathname: path, search: "", origin: "https://outbound-deck.test" },
      history: { pushState() {}, replaceState() {} },
    },
  });
  return {
    fetches, elements,
    load: (file: string) => vm.runInContext(src(file), ctx, { filename: file }),
    run: (expr: string) => vm.runInContext(expr, ctx),
    /** Parsing done and every deferred script ran: the browser fires the event. */
    domContentLoaded: () => { for (const fn of dcl.splice(0)) fn(); },
  };
}

// Async throws inside boot() surface as unhandled rejections, not as a throw
// from load(); collect them so a blank page is an assertion, not noise.
const errors: unknown[] = [];
const onReject = (err: unknown) => { errors.push(err); };
beforeEach(() => { errors.length = 0; process.on("unhandledRejection", onReject); });
afterEach(() => { process.off("unhandledRejection", onReject); });

describe("BOOT-RACE: boot() cannot route before the last deferred script ran (F121)", () => {
  it("BOOT-RACE-001: /api/me answering between deferred scripts -> no throw; /directives renders after DOMContentLoaded", async () => {
    const p = page("/directives", "interactive");
    for (const file of SCRIPTS) {
      p.load(file);
      await drain(); // the network wins the race against the next script
    }
    // Nothing booted while the screen scripts were still arriving.
    expect(p.fetches).toEqual([]);
    p.domContentLoaded();
    await drain();
    expect(errors).toEqual([]);
    expect(p.fetches.slice(0, 3)).toEqual(["/api/me", "/api/users/me", "/api/clients"]);
    expect(p.run("state.mounted")).toBe("directives");
    expect(p.fetches).toContain("/api/directives");
  });

  it("BOOT-RACE-002: route() before directives.js ran defers to DOMContentLoaded instead of throwing", async () => {
    const p = page("/directives", "interactive");
    p.load("app.js");
    p.run(`state.me = ${JSON.stringify(ADMIN)}`);
    expect(() => p.run("route()")).not.toThrow();
    expect(p.run("state.mounted")).not.toBe("directives");
    for (const file of SCRIPTS.slice(1)) p.load(file);
    p.domContentLoaded();
    await drain();
    expect(errors).toEqual([]);
    expect(p.run("state.mounted")).toBe("directives");
  });

  it("BOOT-RACE-003: normal order (scripts, then DOMContentLoaded, then /api/me) renders once", async () => {
    const p = page("/directives", "interactive");
    for (const file of SCRIPTS) p.load(file);
    p.domContentLoaded();
    await drain();
    expect(errors).toEqual([]);
    expect(p.fetches.filter((f) => f === "/api/me")).toHaveLength(1);
    expect(p.run("state.mounted")).toBe("directives");
  });

  it("BOOT-RACE-004: a document already \"complete\" boots at once (DOMContentLoaded will not fire again)", async () => {
    const p = page("/directives", "complete");
    for (const file of SCRIPTS) p.load(file);
    await drain();
    expect(errors).toEqual([]);
    expect(p.run("state.mounted")).toBe("directives");
  });

  it("BOOT-RACE-005: a ReferenceError with every screen script present is a real bug and still throws", async () => {
    const p = page("/directives", "complete");
    for (const file of SCRIPTS) p.load(file);
    await drain(); // let the shipped boot() finish first
    p.run("viewDirectives = function () { return notDefinedAnywhere; }");
    expect(() => p.run("route()")).toThrow(/notDefinedAnywhere/);
  });
});
