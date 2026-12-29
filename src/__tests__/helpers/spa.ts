// A small fake DOM for the SPA (fix round 5b-2). Unlike the string-only fakes
// in the older UI suites it models what F113/F119a are about: an element
// lives in the container whose innerHTML created it, replacing that container
// disconnects it (and drops focus to <body>, and -- as Chrome does -- fires
// `change` on a focused input whose value was edited), and focus()/blur move
// document.activeElement. Markup is still read with regexes; only elements
// that carry an id, a class or a data-* attribute are modelled.

import fs from "node:fs";
import vm from "node:vm";

export type El = {
  tagName: string; id: string; className: string; dataset: Record<string, string>; attrs: Record<string, string>;
  value: string; initial: string; disabled: boolean; hidden: boolean; parent: El | null; isConnected: boolean;
  textContent: string; _html: string; innerHTML: string; handlers: Record<string, ((ev?: unknown) => unknown)[]>;
  addEventListener(t: string, f: (ev?: unknown) => unknown): void; removeEventListener(): void;
  getAttribute(n: string): string | null; setAttribute(n: string, v: string): void;
  focus(): void; contains(el: El | null): boolean; closest(sel: string): El | null;
  querySelector(sel: string): El | null; querySelectorAll(sel: string): El[];
  fire(t: string, ev?: Record<string, unknown>): void;
  classList: { toggle(): void; contains(c: string): boolean; add(c: string): void; remove(c: string): void };
};

export type Resp = { status: number; body: unknown };
export type Call = { url: string; method: string; body?: unknown };

const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export function createDom() {
  const all: El[] = [];
  const doc = { activeElement: null as El | null, body: null as unknown as El };

  function make(tag: string, attrs: Record<string, string>, parent: El | null): El {
    const dataset: Record<string, string> = {};
    for (const k of Object.keys(attrs)) if (k.startsWith("data-")) dataset[camel(k.slice(5))] = attrs[k];
    const el: El = {
      tagName: tag.toUpperCase(), id: attrs.id || "", className: attrs.class || "", dataset, attrs,
      value: attrs.value ?? "", initial: attrs.value ?? "", disabled: "disabled" in attrs, hidden: "hidden" in attrs,
      parent, isConnected: true, textContent: "", _html: "", handlers: {},
      get innerHTML() { return el._html; },
      set innerHTML(v: string) { setHtml(el, v); },
      addEventListener(t, f) { (el.handlers[t] ||= []).push(f); },
      removeEventListener() {},
      getAttribute: (n) => (n in el.attrs ? el.attrs[n] : null),
      setAttribute: (n, v) => { el.attrs[n] = v; },
      focus() { if (!el.isConnected || el.disabled) return; const prev = doc.activeElement; if (prev === el) return; doc.activeElement = el; if (prev && prev !== doc.body) prev.fire("blur"); },
      contains(o) { for (let p = o; p; p = p.parent) if (p === el) return true; return false; },
      closest(sel) { for (let p: El | null = el; p; p = p.parent) if (matches(p, sel)) return p; return null; },
      querySelector: (sel) => query(el, sel)[0] || null,
      querySelectorAll: (sel) => query(el, sel),
      fire(t, ev = {}) { for (const f of [...(el.handlers[t] || [])]) f({ preventDefault() {}, target: el, ...ev }); },
      classList: {
        toggle() {}, contains: (c) => el.className.split(/\s+/).includes(c),
        add: (c) => { if (!el.className.split(/\s+/).includes(c)) el.className = (el.className + " " + c).trim(); },
        remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
      },
    };
    all.push(el);
    return el;
  }
  doc.body = make("body", {}, null);

  function matches(el: El, sel: string): boolean {
    return sel.split(",").map((s) => s.trim()).some((s) => {
      if (s.startsWith("#")) return el.id === s.slice(1);
      if (s.startsWith(".")) return s.slice(1).split(".").every((c) => el.className.split(/\s+/).includes(c));
      const tb = /^(\w+)\[([\w-]+)\]$/.exec(s);
      if (tb) return el.tagName === tb[1].toUpperCase() && tb[2] in el.attrs;
      const a = /^\[([\w-]+)\]$/.exec(s);
      if (a) return a[1] === "id" ? !!el.id : a[1] in el.attrs;
      const tc = /^(\w+)\.([\w-]+)$/.exec(s);
      if (tc) return el.tagName === tc[1].toUpperCase() && el.className.split(/\s+/).includes(tc[2]);
      return el.tagName === s.toUpperCase();
    });
  }
  function query(scope: El | null, sel: string): El[] {
    return all.filter((e) => e.isConnected && e !== scope && e !== doc.body && (!scope || scope.contains(e)) && matches(e, sel));
  }

  const VOID = new Set(["input", "br", "img", "meta", "link", "hr", "path"]);
  function setHtml(container: El, v: string) {
    const active = doc.activeElement;
    for (const e of all) if (e !== container && e.isConnected && container.contains(e)) e.isConnected = false;
    if (active && !active.isConnected) {
      doc.activeElement = doc.body;
      // Chrome fires `change` on a focused, edited input as it is removed (F113).
      if (active.tagName === "INPUT" && active.value !== active.initial) active.fire("change");
    }
    for (let i = all.length - 1; i >= 0; i--) if (!all[i].isConnected && all[i] !== doc.body) all.splice(i, 1);
    container._html = v;
    const stack: { el: El; start: number }[] = [];
    for (const m of v.matchAll(/<(\/?)([a-zA-Z][\w-]*)\b([^>]*?)(\/?)>/g)) {
      const tag = m[2].toLowerCase();
      if (m[1]) {
        const i = stack.map((s) => s.el.tagName).lastIndexOf(tag.toUpperCase());
        if (i >= 0) { const s = stack[i]; s.el._html = v.slice(s.start, m.index); stack.length = i; }
        continue;
      }
      const attrs: Record<string, string> = {};
      for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = unesc(a[2] ?? "");
      const parent = stack.length ? stack[stack.length - 1].el : container;
      const el = make(tag, attrs, parent);
      const end = m.index! + m[0].length;
      el.textContent = unesc(/^[^<]*/.exec(v.slice(end))![0]);
      if (!VOID.has(tag) && !m[4]) stack.push({ el, start: end });
    }
  }

  const app = make("div", { id: "app" }, doc.body);
  return { doc, app, all, query: (sel: string) => query(null, sel), one: (sel: string) => query(null, sel)[0] || null };
}

/** A fake clock: setInterval/setTimeout are recorded; advance() fires them. */
export function createClock() {
  let now = 0, nextId = 0;
  const timers = new Map<number, { fn: () => unknown; ms: number; due: number; repeat: boolean }>();
  const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  return {
    flush,
    setInterval: (fn: () => unknown, ms: number) => { const id = ++nextId; timers.set(id, { fn, ms, due: now + ms, repeat: true }); return id; },
    setTimeout: (fn: () => unknown, ms = 0) => { const id = ++nextId; timers.set(id, { fn, ms, due: now + ms, repeat: false }); return id; },
    clear: (id: number) => { timers.delete(id); },
    live: () => [...timers.values()].filter((t) => t.repeat).length,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let pick: [number, { fn: () => unknown; ms: number; due: number; repeat: boolean }] | null = null;
        for (const e of timers) if (e[1].due <= end && (!pick || e[1].due < pick[1].due)) pick = e;
        if (!pick) break;
        now = pick[1].due;
        if (pick[1].repeat) pick[1].due += pick[1].ms; else timers.delete(pick[0]);
        pick[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

/** app.js + `scripts` in a vm on `url`, signed in as an admin, routed. */
export async function bootSpa(url: string, scripts: string[], respond: (c: Call) => Resp | Promise<Resp>) {
  const dom = createDom();
  const clock = createClock();
  const calls: Call[] = [];
  const replaced: string[] = [];
  let responder = respond;
  const u0 = new URL(url, "https://outbound-deck.test");
  const location = {
    pathname: u0.pathname, search: u0.search, origin: "https://outbound-deck.test",
    replace: (href: string) => { replaced.push(href); },
  };
  const setUrl = (u: URL | string) => { const x = new URL(String(u), location.origin); location.pathname = x.pathname; location.search = x.search; };
  const document = {
    get activeElement() { return dom.doc.activeElement || dom.doc.body; },
    get body() { return dom.doc.body; },
    readyState: "complete",
    querySelector: (sel: string) => dom.one(sel),
    querySelectorAll: (sel: string) => dom.query(sel),
    addEventListener() {}, removeEventListener() {},
  };
  const ctx = vm.createContext({
    console, TextEncoder, URL, URLSearchParams, document,
    setInterval: clock.setInterval, clearInterval: clock.clear, setTimeout: clock.setTimeout, clearTimeout: clock.clear,
    fetch: (href: string, opts?: { method?: string; body?: string }) => {
      if (href === "/api/me") return new Promise(() => {}); // boot() parks; route() is driven below
      const c: Call = { url: href, method: opts?.method || "GET" };
      if (opts?.body !== undefined) c.body = JSON.parse(opts.body);
      calls.push(c);
      return Promise.resolve(responder(c)).then((r) => ({
        ok: r.status >= 200 && r.status < 300, status: r.status,
        json: () => Promise.resolve(JSON.parse(JSON.stringify(r.body))),
      }));
    },
    window: {
      addEventListener() {}, location, scrollTo() {},
      history: { pushState: (_s: unknown, _t: string, x: URL) => setUrl(x), replaceState: (_s: unknown, _t: string, x: URL | string) => setUrl(x) },
    },
  });
  for (const f of ["app.js", ...scripts]) {
    vm.runInContext(fs.readFileSync(new URL(`../../../public/${f}`, import.meta.url), "utf8"), ctx, { filename: f });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  run(`state.me = { id: 1, email: "pedro@westpeak.example", role: "admin", name: "Pedro", client_id: null }`);
  run("route()");
  await clock.flush();
  return {
    dom, clock, calls, replaced, location, run,
    respond: (f: typeof respond) => { responder = f; },
    gets: (prefix: string) => calls.filter((c) => c.method === "GET" && c.url.startsWith(prefix)),
    active: () => document.activeElement as El,
  };
}
