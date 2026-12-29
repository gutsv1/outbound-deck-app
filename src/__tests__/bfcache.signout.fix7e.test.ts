// BFCACHE-* for fix round 7e (F125): Back from /signin after Sign out or
// session expiry restored the signed-in page from the back/forward cache
// (pageshow.persisted) and nothing re-checked the session. The restored page
// must now drop what it shows and go to /signin on a 401 without rendering.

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

/** A signed-in page at `path`, fully booted. `signedIn` flips the session
 *  off later: from then on every /api call answers 401, like the Worker. */
async function bootedPage(path: string) {
  const session = { signedIn: true };
  const fetches: string[] = [];
  const nav: string[] = [];
  /** #app's markup at the moment of each location.replace(). */
  const atReplace: string[] = [];
  const winListeners: Record<string, Array<(e: unknown) => unknown>> = {};
  const elements: Record<string, Record<string, unknown>> = {};
  const document = {
    readyState: "complete", activeElement: null, body: el(),
    querySelector: (sel: string) => (elements[sel] ??= el()),
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
  };
  const reply = (url: string) => {
    const p = url.split("?")[0];
    if (!session.signedIn && p.startsWith("/api/")) {
      const body = { ok: false, error: "unauthenticated" };
      return { ok: false, status: 401, json: async () => body, text: async () => JSON.stringify(body) };
    }
    const body = p === "/api/me" ? { ok: true, user: ADMIN } : p === "/api/clients" ? { ok: true, clients: [{ id: 583, name: "Westpeak" }] } : { ok: false };
    const status = body.ok ? 200 : 503;
    return { ok: body.ok, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams, Intl, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    fetch: async (url: string) => { fetches.push(String(url).split("?")[0]); return reply(String(url)); },
    document,
    window: {
      addEventListener: (name: string, fn: (e: unknown) => unknown) => { (winListeners[name] ??= []).push(fn); },
      removeEventListener() {},
      location: {
        pathname: path, search: "", origin: "https://outbound-deck.test",
        replace: (to: string) => { nav.push(`replace ${to}`); atReplace.push(String(elements["#app"]?.innerHTML ?? "")); },
        reload: () => { nav.push("reload"); },
      },
      history: { pushState() {}, replaceState() {} },
    },
  });
  for (const file of SCRIPTS) vm.runInContext(src(file), ctx, { filename: file });
  await drain();
  return {
    session, fetches, nav, elements, atReplace,
    run: (expr: string) => vm.runInContext(expr, ctx),
    /** The browser restored (persisted) or freshly showed the document. */
    pageshow: async (persisted: boolean) => {
      for (const fn of winListeners.pageshow ?? []) await fn({ type: "pageshow", persisted });
      await drain();
    },
  };
}

const errors: unknown[] = [];
const onReject = (err: unknown) => { errors.push(err); };
beforeEach(() => { errors.length = 0; process.on("unhandledRejection", onReject); });
afterEach(() => { process.off("unhandledRejection", onReject); });

describe("BFCACHE: a page restored after the session is gone shows nothing (F125)", () => {
  it("BFCACHE-001: pageshow{persisted} with /api/me -> 401 -> /signin, no view rendered, nothing in memory", async () => {
    const p = await bootedPage("/sla");
    expect(p.run("state.mounted")).toBe("sla");
    expect(p.run("state.me.email")).toBe(ADMIN.email);
    expect(String(p.elements["#app"].innerHTML)).not.toBe("");

    p.session.signedIn = false; // expired, or signed out, while on /signin
    p.fetches.length = 0;
    await p.pageshow(true);

    expect(errors).toEqual([]);
    expect(p.fetches).toEqual(["/api/me"]); // no screen asked for data
    expect(p.nav).toEqual(["replace /signin?next=%2Fsla"]); /* F109 (fix round 5b-2): the deep link rides along */
    expect(p.atReplace).toEqual([""]);
    expect(p.elements["#app"].innerHTML).toBe("");
    expect(p.run("state.mounted")).toBeNull();
    expect(p.run("state.me")).toBeNull();
    expect(p.run("state.clients")).toEqual([]);
  });

  it("BFCACHE-002: pageshow{persisted} with the session still valid reloads instead of trusting the snapshot", async () => {
    const p = await bootedPage("/sla");
    p.fetches.length = 0;
    await p.pageshow(true);
    expect(errors).toEqual([]);
    expect(p.fetches).toEqual(["/api/me"]);
    expect(p.nav).toEqual(["reload"]);
  });

  it("BFCACHE-003: an ordinary pageshow (persisted: false) does nothing", async () => {
    const p = await bootedPage("/sla");
    p.fetches.length = 0;
    await p.pageshow(false);
    expect(p.fetches).toEqual([]);
    expect(p.nav).toEqual([]);
    expect(p.run("state.mounted")).toBe("sla");
  });

  it("BFCACHE-004: Sign out clears in-memory state and the screen before navigating to /signin", async () => {
    const p = await bootedPage("/conversations");
    await p.run("signOut()");
    expect(p.fetches).toContain("/api/auth/logout");
    expect(p.nav).toEqual(["replace /signin"]);
    expect(p.atReplace).toEqual([""]);
    expect(p.run("state.me")).toBeNull();
    expect(p.run("state.clients")).toEqual([]);
  });
});
