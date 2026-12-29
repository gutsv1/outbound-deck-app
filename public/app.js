/* Outbound Deck SPA — the shell and the routing.
 *
 * Deliberately dependency-free and un-built: this ships as a static asset
 * through the Worker's [assets] binding, and a build step would put a
 * toolchain between a one-line fix and production for no gain at this size.
 *
 * Screens here: only the refusal and not-found pages. Every other screen is
 * its own plain script (invites.js, status.js, deals.js, ...) sharing this
 * one global scope, loaded after this file.
 *
 * The sign-in and invite-accept screens are NOT here. They are rendered by
 * the Worker (src/authpage.ts), because both depend on state the browser does
 * not have: an invite token has to be resolved before anything is drawn. This
 * file's only job at the door is to notice a 401 and step aside. */

"use strict";

// ── Tiny helpers ───────────────────────────────────────────────────────────

/** Everything interpolated into markup goes through this. Lead names, emails
 *  and company strings arrive from an external dashboard over ingest — this
 *  is the only thing standing between that and an HTML context. */
function esc(v) {
  if (v === null || v === undefined) return "";
  return String(v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const $ = (sel, root) => (root || document).querySelector(sel);

/** Tab cycle for a Cancel + confirm dialog (F69/F72a): Tab wraps between the
 *  two, focus that escaped the pair is pulled back to CANCEL (never to the
 *  write), and a disabled confirm leaves Cancel as the only stop. Calls
 *  preventDefault only when it moves focus itself. */
function dialogTrapTab(ev, cancel, confirm) {
  const stops = [cancel, confirm].filter((b) => b && !b.disabled);
  if (!stops.length) return;
  const i = stops.indexOf(document.activeElement);
  const next = i < 0 ? 0 : i + (ev.shiftKey ? -1 : 1);
  if (i >= 0 && next >= 0 && next < stops.length) return;
  ev.preventDefault();
  stops[(next + stops.length) % stops.length].focus();
}

/** F74: the page behind an open .nudge-scrim dialog does not scroll. Every
 *  close path releases it; renderShell() does too, since a route change
 *  drops whatever dialog was mounted. */
function dialogScrollLock(on) {
  const body = document.body;
  if (body && body.classList) body.classList.toggle("dialog-open", !!on);
}

/* Re-render and keep focus (F113 / F119a; shared so the Directives fixes
 * F101 / F117 can reuse it). A repaint by innerHTML drops keyboard focus to
 * <body>; these put it back on the control that now stands in the old one's
 * place. A control is known by `data-focus-key`, else its id, else its
 * data-* attributes, else its classes minus the is-* state ones (is-on
 * flips as the very control is pressed). */
function focusKeyOf(el) {
  if (!el || !el.getAttribute) return null;
  const own = el.getAttribute("data-focus-key");
  if (own) return "k:" + own;
  if (el.id) return "#" + el.id;
  const data = el.dataset ? Object.keys(el.dataset).sort() : [];
  if (data.length) return el.tagName + "|" + data.map((k) => k + "=" + el.dataset[k]).join("&");
  const cls = String(el.className || "").split(/\s+/).filter((c) => c && !c.startsWith("is-")).sort();
  return cls.length ? el.tagName + "." + cls.join(".") : null;
}

/** The focused control's key, or null when focus is outside `root`. */
function focusSnapshot(root) {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  if (root && root.contains && !root.contains(el)) return null;
  return focusKeyOf(el);
}

/** Focus the enabled control under `root` whose key is `key`. */
function focusRestore(root, key) {
  if (!key) return false;
  const scope = root || document;
  const list = scope.querySelectorAll ? scope.querySelectorAll("[data-focus-key], [id], button, select, input, textarea, a") : [];
  for (const el of Array.from(list)) {
    if (!el.disabled && focusKeyOf(el) === key && el.focus) { el.focus(); return true; }
  }
  return false;
}

/** paint() replaces markup under `root`; focus survives if it was inside. */
function renderKeepFocus(root, paint) {
  const key = focusSnapshot(root);
  paint();
  return focusRestore(root, key);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Sep 21, 2026, 2:14 PM` — the shape mockup D draws. */
function formatDateTime(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  let h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  const mins = String(d.getMinutes()).padStart(2, "0");
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}, ${h}:${mins} ${ampm}`;
}

/** `2026-10-02 14:31Z` -- UTC to the minute. The SDR Ops screens quote
 *  Pipedrive and cron times, which must read the same in every viewer's
 *  timezone and never shift the calendar day (F41, EC-025, mockups A/C/D).
 *  Pipedrive stamps without a zone ("2026-10-02 14:31:05") are UTC. */
function formatUtc(iso) {
  if (!iso) return null;
  const raw = String(iso);
  const d = new Date(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 16).replace("T", " ") + "Z";
}

function initials(name, email) {
  const src = (name || "").trim();
  if (src) {
    const parts = src.split(/\s+/);
    return ((parts[0][0] || "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
  }
  return (email || "?").slice(0, 2).toUpperCase();
}

const nfmt = (n) => n.toLocaleString("en-US");

// ── Icons ──────────────────────────────────────────────────────────────────

const ICONS = {
  aiResponder: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 4l1.6 4.4L16 10l-4.4 1.6L10 16l-1.6-4.4L4 10l4.4-1.6L10 4zM18 14l.8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8L18 14z"/></svg>`,
  integrations: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0V7zM12 17v4"/></svg>`,
  invites: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`,
  people: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 20v-2a4 4 0 0 0-3-3.9"/></svg>`,
  signout: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>`,
  search: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  chevron: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
  // A pulse line. Deliberately not a gauge or a warning triangle: the Status
  // screen is a place you go to find out, not a notification that something is
  // wrong, and an icon that implies an alarm would make a healthy nav item read
  // as a permanent one.
  status: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3.5l2.2-6 3.4 12 2.6-7.5 1.7 3.5H21"/></svg>`,
  // A server/stack glyph. Same restraint as `status` above: these are machines
  // to go and look at, not an alarm — the page's own chips carry the alarm when
  // there is one, and a nav icon that always implied trouble would say nothing.
  agents: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>`,
  // A tag. The Deals screen is about what happened to each Pipedrive deal; a
  // price tag says "a deal" without implying an alarm, for the same reason
  // `status` and `agents` above are not warning glyphs.
  deals: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><path d="M7.5 7.5h.01"/></svg>`,
  audit: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v14H4z"/><path d="M8 9h8M8 13h5"/><path d="m16 16 2 2 3-4"/></svg>`,
  customizer: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><circle cx="12" cy="12" r="3"/></svg>`,
  // A calendar page: the Bookings screen is the Calendly booking ledger.
  bookings: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>`,
  // A heart: mockup A draws Mailboxes with one -- the screen's metaphor is HP.
  outbound: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h12"/><path d="M12 6l6 6-6 6"/><path d="M20 5v14"/></svg>`,
  coldcalling: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>`,
  coldcampaigns: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`,
  abtests: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v6.5L4.6 18.2A2 2 0 0 0 6.3 21h11.4a2 2 0 0 0 1.7-2.8L14 9.5V3"/><path d="M7.5 15h9"/></svg>`,
  pipedrive: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18l-7 8.2V19l-4 2v-7.8L3 5z"/></svg>`,
  reports: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 17v-3"/><path d="M12 17v-6"/><path d="M16 17v-2"/></svg>`,
  aeload: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/></svg>`,
  mailboxes: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.2 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/></svg>`,
  sla: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/></svg>`,
  leaddashboard: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M7 9h6M7 13h10"/><path d="M8 21h8"/></svg>`,
  directives: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 4 16 8-16 8 3-8z"/><path d="M7 12h7"/></svg>`,
  bubble: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" width="100%" height="100%"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l2-4.9A8.4 8.4 0 0 1 12 3a8.4 8.4 0 0 1 9 8.5z"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01"/></svg>`,
};

// ── State ──────────────────────────────────────────────────────────────────

const state = {
  me: null,
  /** Effective role + page levels from GET /api/users/me (roles v2). */
  appRole: null,
  perms: null,
  mounted: null,
  /** The tenants this session may see, from GET /api/clients — `[{id, name}]`,
   *  name-sorted. The invite form's client picker reads it. Loaded once at boot,
   *  because `sdr_clients` changes when a client is onboarded, which is a
   *  config edit and not something that happens during a session. */
  clients: [],
};

// ── API ────────────────────────────────────────────────────────────────────

/** A 401 anywhere means the session is gone — expired, signed out in another
 *  tab, or the user was disabled. There is nothing useful to render in that
 *  case, so it is handled in ONE place rather than at every call site
 *  (E2E-011: the page's own API calls start refusing). */
async function api(path, opts) {
  const res = await fetch(path, Object.assign({ headers: { Accept: "application/json" } }, opts));
  if (res.status === 401) {
    toSignIn();
    throw new Error("unauthenticated");
  }
  return res;
}

/** `signedOut`: the visitor chose to leave, so no way back is offered
 *  (F109 keeps the deep link only when the session was lost under them). */
function toSignIn(signedOut) {
  clearSession();
  // replace(), not assign(): a signed-out visitor pressing Back should not
  // land on a dead app shell that immediately bounces them again.
  window.location.replace(signedOut ? "/signin" : signInHref());
}

/** /signin carrying where the visitor was (F109), so an expired session on a
 *  filtered /audit lands back on it. Path + query only, same origin; the
 *  Worker validates it again at /auth/google/start and at the callback. */
function signInHref() {
  const here = window.location.pathname + window.location.search;
  if (here === "/" || !here.startsWith("/") || here.startsWith("//") || here.startsWith("/signin")) return "/signin";
  return "/signin?next=" + encodeURIComponent(here);
}

/** Forget everything the signed-in session loaded and blank the screen
 *  (F125): a document the browser keeps in its back/forward cache must not
 *  hold deal ids or reply excerpts once the session is gone. */
function clearSession() {
  state.me = null;
  state.clients = [];
  state.mounted = null;
  const app = $("#app");
  if (app) {
    app.className = "boot";
    app.innerHTML = "";
  }
}

/** Back/Forward restored this document from the bfcache (F125): its screen
 *  is a memory snapshot that no request re-checked. Hide it, then either the
 *  session is gone (straight to /signin, nothing rendered) or reload so every
 *  number on screen is fetched fresh. */
async function onPageShow(event) {
  if (!event.persisted) return;
  clearSession();
  let res = null;
  try {
    res = await fetch("/api/me", { headers: { Accept: "application/json" } });
  } catch (err) {
    // Unreachable: reload and let boot() say so.
  }
  if (res && res.status === 401) return toSignIn();
  window.location.reload();
}

// ── The shell ──────────────────────────────────────────────────────────────

/** How the rail's footer describes the session: role, then scope. An admin is
 *  "Admin · All clients"; a member is "Member · Westpeak", which is the whole
 *  reason /api/me now returns client_name. */
function scopeText(me) {
  const role = me.role === "admin" ? "Admin" : "Member";
  if (me.role === "admin") return `${role} · All clients`;
  return `${role} · ${me.client_name || "Unknown client"}`;
}

/** The tenant chip in the page header. Mockups A/D draw `Westpeak (583)`,
 *  which is exactly client_name + client_id. A label, not a control: the one
 *  screen whose content narrowed by client (the conversations list) was
 *  removed on 2026-11-03. */
function scopeChip(me) {
  const label = me.role === "admin"
    ? "All clients"
    : `${me.client_name || "Unknown client"}${me.client_id !== null ? ` (${me.client_id})` : ""}`;
  return `<div class="scope-chip"><span class="dot"></span>
    <span class="scope-label">Viewing</span><span>${esc(label)}</span></div>`;
}

// ── Roles + page permissions (2026-11-30) ─────────────────────────────────
// state.appRole / state.perms come from GET /api/users/me. A Super Admin sees
// everything; every other role is limited to its page levels, and the nav item
// disappears rather than 403s the click.
const NAV_PAGE = {
  agents: "agents", deals: "deals", audit: "audit", sla: "sla", directives: "directives",
  customizer: "customizer", bookings: "bookings", mailboxes: "mailboxes", "mailbox-performance": "mailboxes", outbound: "campaign_performance",
  reports: "campaign_performance", "cold-campaigns": "campaign_performance", "cold-calling": "campaign_performance",
  "ab-tests": "campaign_performance", "ae-load": "campaign_performance", "ae-reminders": "campaign_performance", "lead-sources": "leadsources",
  "lead-automation": "lead_automation",
  leaddashboard: "leaddashboard", invites: "invites", integrations: "mailboxes", users: "users",
  "ai-responder": "ai_responder",
};

function canView(page) {
  if (!page) return true;
  if (state.appRole === "super_admin") return true;
  // Permissions have not loaded yet (first paint): do NOT block. The backend
  // enforces every request, and loadMyPermissions re-routes once it knows.
  if (!state.perms) return true;
  return (state.perms[page] || "none") !== "none";
}

/** Screens opened by page level alone. Every other gated screen also needs the
 *  administrator role on the server, so offering it to anyone else would be a
 *  link to a refusal. */
const PERMISSION_ONLY_NAV = ["leaddashboard", "lead-automation", "users", "invites", "ai-responder"];

function canOpen(key) {
  const page = NAV_PAGE[key];
  if (!page) return true;
  if (!canView(page)) return false;
  return PERMISSION_ONLY_NAV.includes(key) || state.me.role === "admin";
}

/** Pull the caller's role + page levels once per boot; the nav and the router
 *  both read state.perms. Failure leaves perms null → nothing is hidden (the
 *  backend still enforces), so a hiccup never locks anyone out of their nav. */
async function loadMyPermissions() {
  try {
    const res = await fetch("/api/users/me");
    if (!res.ok) return;
    const j = await res.json();
    if (!j || !j.ok) return;
    state.appRole = j.role;
    state.perms = j.perms || {};
    const railEl = document.querySelector(".rail");
    if (railEl) { const active = state.mounted; railEl.outerHTML = rail(active); }
    // Now that the real levels are known, re-route if this page is not theirs
    // (a direct URL that painted before the answer arrived).
    const page = NAV_PAGE[state.mounted];
    if (page && !canView(page)) route();
  } catch (e) { /* nav stays unfiltered; API still enforces */ }
}

/** Route guard: refuse a page the caller cannot view (direct URL included). */
function guardPage(page, label) {
  if (canView(page)) return false;
  viewForbidden(label || page, "Your role does not include this page. Ask a Super Admin or Admin for access.");
  return true;
}

function railItem(opts) {
  if (!canOpen(opts.key)) return "";
  return `<a class="rail-item${opts.active ? " is-active" : ""}" href="${esc(opts.href)}"
     data-nav="${esc(opts.key)}"${opts.active ? ' aria-current="page"' : ""}>
     ${opts.icon}<span class="lbl">${esc(opts.label)}</span></a>`;
}

function rail(active) {
  const me = state.me;
  // "Administration" is admin-only: §4.8 refuses the invites API to a member,
  // and a nav group whose every item 403s is not navigation.
  // Admin-only too, but it does NOT take its group with it:
  // Status is still there for a member, so "Monitoring" keeps its label and
  // its item, and only loses the row it may not read.
  const agents =
    me.role === "admin"
      ? railItem({ key: "agents", label: "Agents", href: "/agents", icon: ICONS.agents, active: active === "agents" })
      : "";
  // DEALS: admin-only by the same rule as Agents. It shows what
  // Westpeak's SDR bots did to each Pipedrive deal, which is internal
  // operations; GET /api/deals answers a member 403 admin_required.
  const deals =
    me.role === "admin"
      ? railItem({ key: "deals", label: "Deals", href: "/deals", icon: ICONS.deals, active: active === "deals" })
      : "";

  // SDR Ops is gated by PERMISSION: a Team Member with the Lead Dashboard
  // granted sees the group (and only the screens they were given). The legacy
  // `role` column hid the whole group from invited users.
  // Before /api/users/me answers, only an admin gets the group: a member must
  // not see it appear and then vanish.
  const permsKnown = !!(state.perms && Object.keys(state.perms).length) || state.appRole === "super_admin";
  const sdropsAny = !permsKnown ? me.role === "admin" :
    ["leaddashboard", "lead-sources", "lead-automation", "mailboxes", "reports", "customizer"].some(canOpen);
  // RAIL TRIMMED 2026-12-04: Intent Audit, Reply SLA, Directives, Bookings and
  // Outbound no longer appear in the nav (Customizer was restored the same day:
  // it is where lists are uploaded and where the list ledger lives). Their pages, routes and
  // permission keys are untouched -- a deep link still renders -- this only
  // stops the rail from offering them. The group gate above is pruned to match,
  // so a teammate holding only one of the retired pages is not shown an SDR Ops
  // label with nothing under it.
  const sdrops =
    sdropsAny
      ? `<div class="rail-group">
      <div class="rail-label">SDR Ops</div>
      ${railItem({ key: "mailboxes", label: "Mailboxes", href: "/mailboxes", icon: ICONS.mailboxes, active: active === "mailboxes" })}
      ${railItem({ key: "mailbox-performance", label: "Mailbox Performance", href: "/mailbox-performance", icon: ICONS.reports, active: active === "mailbox-performance" })}
      ${railItem({ key: "ae-load", label: "AE Load", href: "/ae-load", icon: ICONS.aeload, active: active === "ae-load" })}
      ${railItem({ key: "ae-reminders", label: "AE Reminders", href: "/ae-reminders", icon: ICONS.bookings, active: active === "ae-reminders" })}
      ${railItem({ key: "reports", label: "Reports", href: "/reports", icon: ICONS.reports, active: active === "reports" })}
      ${railItem({ key: "ab-tests", label: "A/B Tests", href: "/ab-tests", icon: ICONS.abtests, active: active === "ab-tests" })}
      ${railItem({ key: "cold-calling", label: "SDR Cold Calling", href: "/cold-calling", icon: ICONS.coldcalling, active: active === "cold-calling" })}
      ${railItem({ key: "cold-campaigns", label: "Cold Emailing Campaigns", href: "/cold-campaigns", icon: ICONS.coldcampaigns, active: active === "cold-campaigns" })}
      ${railItem({ key: "customizer", label: "Customizer", href: "/customizer", icon: ICONS.customizer, active: active === "customizer" })}
      ${railItem({ key: "lead-sources", label: "Lead Sources", href: "/lead-sources", icon: ICONS.coldcampaigns, active: active === "lead-sources" })}
      ${railItem({ key: "lead-automation", label: "Lead Automation", href: "/lead-automation", icon: ICONS.coldcampaigns, active: active === "lead-automation" })}
      ${railItem({ key: "leaddashboard", label: "Lead Dashboard", href: "/lead-dashboard", icon: ICONS.leaddashboard, active: active === "leaddashboard" })}
    </div>`
      : "";

  // Administration by PERMISSION, not by the legacy `role` column.
  // An account whose role is 'member' but whose app_role is Admin is refused
  // nothing by the server and must still see the group; a legacy member gets
  // all three at `none` and loses it, as before. Before /api/users/me answers,
  // canView() does not block — the router re-routes once it does.
  // Until /api/users/me answers, keep the old answer rather than showing a
  // member an Administration group that vanishes a moment later.
  const can = (k) => (permsKnown ? canView(k) : me.role === "admin");
  const canUsers = can("users"), canInvites = can("invites"), canAi = can("ai_responder");
  // Integrations is gated by the `mailboxes` page, as NAV_PAGE says: there is
  // no page key of its own.
  const canIntegrations = can("mailboxes");
  const treatingAsAdmin = me.role === "admin";
  const adminAny = canUsers || canInvites || canAi || (treatingAsAdmin && canIntegrations);
  const admin =
    adminAny
      ? `<div class="rail-group">
      <div class="rail-label">Administration</div>
      ${canUsers || treatingAsAdmin ? railItem({ key: "users", label: "User Management", href: "/users", icon: ICONS.invites, active: active === "users" }) : ""}
      ${canInvites || treatingAsAdmin ? railItem({ key: "invites", label: "Invites", href: "/invites", icon: ICONS.invites, active: active === "invites" }) : ""}
      ${canIntegrations || treatingAsAdmin ? railItem({ key: "integrations", label: "Integrations", href: "/integrations", icon: ICONS.integrations, active: active === "integrations" }) : ""}
      ${canAi || treatingAsAdmin ? railItem({ key: "ai-responder", label: "AI Responder", href: "/ai-responder", icon: ICONS.aiResponder, active: active === "ai-responder" }) : ""}
      <!-- PEOPLE IS INERT BY DESIGN. It is drawn in five mockups, but §4
           defines no endpoint behind it and no People screen was ever
           designed. A <span> rather than an <a>: there is no href to give it
           that would not be a lie, and it must read as deliberately
           unavailable rather than as a broken link (UX-SHELL-003, E2E-032). -->
      <span class="rail-item is-inert" data-nav="people" aria-disabled="true"
            title="Not available in this release">
        ${ICONS.people}<span class="lbl">People</span><span class="rail-soon">Soon</span>
      </span>
    </div>`
      : "";

  return `<nav class="rail">
    <div class="rail-brand">
      <span class="rail-logo">OD</span>
      <span class="rail-wordmark">Outbound Deck<small>SALES OPERATIONS</small></span>
    </div>
    <!-- Scrollable middle: the nav groups outgrow short screens, so they
         scroll between the pinned brand and the pinned user block. -->
    <div class="rail-scroll">
    <!-- MONITORING. Its own group, not a third item under "Calls" and no
         longer inside "Administration": nothing on the Status screen is about
         one call, and as of TASK-004-022 nothing on it requires being an
         admin either. GET /api/status answers any session, so this item is
         drawn for any session — a nav item whose screen refuses the person
         who clicked it is not navigation, and that rule cuts both ways.

         One item today. The group still earns its label: "Status" under a
         heading that says what it is monitoring reads as a place, where a
         lone item between Calls and Administration would read as a stray. -->
    <div class="rail-group">
      <div class="rail-label">Monitoring</div>
      ${railItem({ key: "status", label: "Status", href: "/status", icon: ICONS.status, active: active === "status" })}
      <!-- AGENTS, ADMIN ONLY as of TASK-004-024. Status watches
           this product; Agents watches the JetHatch fleet that feeds it — and
           it does so by naming agents, their runtime errors and what their
           orchestrators last said they were doing, which is Westpeak's
           internal operations rather than anything a client member needs.
           GET /api/agents now answers a member 403, so the item is hidden by
           the same rule that hides Administration: a nav item whose screen
           refuses the person who clicked it is not navigation.

           HIDDEN, NOT DISABLED. "People" is drawn inert because it is a
           promised screen that does not exist yet; this one exists and is
           simply not theirs, and advertising it would only tell a member what
           they are missing. /agents typed directly still answers — see
           route(). -->
      ${agents}
      ${deals}
    </div>
    ${sdrops}
    ${admin}
    </div>
    <div class="rail-foot">
      <div class="user-block">
        <span class="avatar">${esc(initials(me.name, me.email))}</span>
        <span class="user-meta">
          <span class="user-name">${esc(me.name || me.email)}</span>
          <span class="user-scope">${esc(scopeText(me))}</span>
        </span>
        <!-- No mockup draws this. The spec defines the logout endpoint and
             UX-SHELL-002 puts the control here, on the user block, on every
             screen, reachable by keyboard. A real <button>, so it is. -->
        <button class="btn-signout" id="signout" type="button" title="Sign out"
                aria-label="Sign out">${ICONS.signout}</button>
      </div>
    </div>
  </nav>`;
}

function renderShell(active, content) {
  dialogScrollLock(false);
  $("#app").className = "app";
  // F126: a skip link first, so a keyboard user is one Tab from the screen
  // instead of the whole rail (11 Tabs on /directives).
  $("#app").innerHTML = '<a class="skip-link" href="#main">Skip to main content</a>' + rail(active) +
    `<main class="content">${content}</main>`;
  $("#signout").addEventListener("click", signOut);
  const skip = $(".skip-link");
  if (skip) skip.addEventListener("click", skipToMain);
  // The rail is taller than a 900px window once the SDR Ops group is there, so
  // the item you are ON could be drawn below the fold (finding f).
  // Scroll the rail only, never the page, and only when it is out of view.
  const railEl = $(".rail"), activeItem = $(".rail-item.is-active");
  if (railEl && activeItem && activeItem.scrollIntoView && railEl.scrollHeight > railEl.clientHeight) {
    activeItem.scrollIntoView({ block: "nearest" });
  }
}

/** Not a hash navigation: that would push a history entry, and popstate
 *  re-routes (and re-renders) the screen. Focus moves; the URL stays. */
function skipToMain(ev) {
  ev.preventDefault();
  const main = $("main.content");
  if (!main || !main.focus) return;
  // Focusable by script only: not a Tab stop of its own.
  main.setAttribute("tabindex", "-1");
  main.focus();
}

async function signOut() {
  const btn = $("#signout");
  if (btn) btn.disabled = true;
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch (err) {
    // The cookie is the session; a failed round trip should still get the
    // visitor off this screen rather than trapping them signed in.
  }
  toSignIn(true);
}

// ── Routing ────────────────────────────────────────────────────────────────

/** History-API routing, so every screen has a real, shareable URL and the
 *  search term survives a reload (E2E-002). */
function navigate(href, replace) {
  const url = new URL(href, window.location.origin);
  if (url.pathname + url.search === window.location.pathname + window.location.search) return;
  window.history[replace ? "replaceState" : "pushState"]({}, "", url);
  route();
}

function onClick(ev) {
  const a = ev.target.closest && ev.target.closest("a[href^='/']");
  if (!a || ev.defaultPrevented || a.hasAttribute("download") || a.target === "_blank") return;
  if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
  // /signin, /invite/:token, /auth/* and /api/* (file downloads) are the Worker's, not the router's.
  const path = new URL(a.href).pathname;
  if (path.startsWith("/auth/") || path.startsWith("/invite/") || path.startsWith("/api/") || path === "/signin") return;
  ev.preventDefault();
  navigate(a.getAttribute("href"));
}

/** True once DOMContentLoaded has fired: every deferred screen script ran. */
let domLoaded = false;
let routeRetried = false;

/** typeof is safe on a name whose script has not run yet. */
function screensMissing() {
  return [typeof viewInvites, typeof viewStatus, typeof viewAgents, typeof viewDeals,
    typeof viewDealDetail, typeof viewAudit, typeof viewSla, typeof viewDirectives, typeof viewCustomizer, typeof viewBookings, typeof viewMailboxes, typeof viewOutbound, typeof obCampView,
    typeof viewMailboxDomain, typeof mhActionsView, typeof viewAeLoad, typeof viewAeReminders, typeof viewReports, typeof viewAbTests, typeof viewIntegrations, typeof viewAiResponder, typeof viewLeadAutomation].some((t) => t !== "function");
}

/** F121 backstop for the boot gate below: a viewX whose screen script has
 *  not run yet is a ReferenceError and a blank page. Retry ONCE, after
 *  DOMContentLoaded (or a tick, if it already fired), instead of throwing. */
function route() {
  try {
    return routeNow();
  } catch (err) {
    if (routeRetried || !(err instanceof ReferenceError) || !screensMissing()) throw err;
    routeRetried = true;
    if (domLoaded) setTimeout(route, 0);
    else document.addEventListener("DOMContentLoaded", () => { route(); }, { once: true });
  }
}

function routeNow() {
  const path = window.location.pathname;
  // The Bookings poll stops on the way out, not on its next tick (UX-D-008).
  if (path !== "/bookings" && typeof stopBookingsPoll === "function") stopBookingsPoll();
  if (path !== "/lead-automation" && typeof stopLeadAutomationPoll === "function") stopLeadAutomationPoll();

  // The landing (2026-11-03): the Conversations page was removed, so `/` goes
  // to Deals for an admin and to Status, the one screen a member can read,
  // for a member. Old /conversations links (bookmarks, the Pipedrive notes
  // the call drain wrote) land there too instead of on "Not found".
  if (path === "/" || path === "/conversations" || path.startsWith("/conversations/")) {
    return navigate(homePath(), true);
  }
  if (path === "/integrations" || path === "/integrations/") {
    if (state.me.role !== "admin") return viewForbidden("Integrations", "Only an administrator can manage Outbound Deck integrations and API tokens.");
    return viewIntegrations();
  }
  if (path === "/ai-responder" || path === "/ai-responder/") {
    // Admin level only. A role that has not loaded yet (first paint) does not
    // block, as in canView(): the API refuses, and loadMyPermissions re-routes.
    const adminRole = !state.appRole || state.appRole === "super_admin" || state.appRole === "admin";
    if (!canView("ai_responder") || !adminRole) return viewForbidden("AI Responder", "Only a Super Admin or Admin can configure AI reply drafts.");
    return viewAiResponder();
  }
  if (path === "/users") {
    if (!canView("users")) return viewForbidden("User Management", "Only a Super Admin or Admin can manage users.");
    return viewUsers();
  }
  if (path === "/invites") {
    // NOT a silent redirect to the list. A member who follows a shared /invites
    // link needs to be told the screen is not theirs, or the app looks like it
    // lost their click (E2E-006). The API refuses them too; this is the page
    // that says so.
    if (!canView("invites") && state.me.role !== "admin") return viewForbidden("Invites", INVITES_WHY);
    return viewInvites();
  }
  // NO ROLE CHECK. Status is for anyone with a session; the
  // API agrees, so there is no refusal to draw here.
  if (path === "/status") return viewStatus();
  if (path === "/audit") {
    if (state.me.role !== "admin") return viewForbidden("Intent Audit", SDROPS_WHY);
    return viewAudit();
  }
  if (path === "/sla") {
    if (state.me.role !== "admin") return viewForbidden("Reply SLA", SDROPS_WHY);
    return viewSla();
  }
  // Lead Dashboard (2026-11-26): the inbound-reply ledger. Admin only, like
  // /sla — the rows carry lead emails and message previews.
  if (path === "/lead-dashboard" || path === "/lead-dashboard/") {
    if (!canView("leaddashboard")) return viewForbidden("Lead Dashboard", SDROPS_WHY);
    return viewLeadDashboard();
  }
  if (path === "/customizer") {
    if (state.me.role !== "admin") return viewForbidden("Customizer", SDROPS_WHY);
    return viewCustomizer();
  }
  const czJob = path.match(/^\/customizer\/(cz_[0-9A-HJKMNP-TV-Z]{26})$/);
  if (czJob) {
    if (state.me.role !== "admin") return viewForbidden("Customizer", SDROPS_WHY);
    return viewCustomizerJob(czJob[1]);
  }
  if (path === "/bookings") {
    if (state.me.role !== "admin") return viewForbidden("Bookings", SDROPS_WHY);
    return viewBookings();
  }
  // Mailbox Health (MH-11): the list (cards / table / ?tab=actions) and the
  // domain drill-down (TASK-004-017; mixed case and a trailing slash are
  // made canonical by the screen). Members get the refusal for both, also
  // on a shared link (DRILL-E2E-023).
  const mbxDomain = path.match(/^\/mailboxes\/([^/]+)\/?$/);
  if (path === "/mailboxes" || path === "/mailboxes/" || mbxDomain) {
    if (state.me.role !== "admin") return viewForbidden("Mailboxes", SDROPS_WHY);
    if (mbxDomain) return viewMailboxDomain(mbxDomain[1]);
    return viewMailboxes();
  }
  // Outbound control center (slice 1): keyword bank, block lists, campaign board.
  if (path === "/outbound" || path === "/outbound/") {
    if (state.me.role !== "admin") return viewForbidden("Outbound", SDROPS_WHY);
    return viewOutbound();
  }
  // AE Load (2026-11-02): who can take more demos. Admin only, as /outbound.
  if (path === "/ae-load" || path === "/ae-load/") {
    if (state.me.role !== "admin") return viewForbidden("AE Load", SDROPS_WHY);
    return viewAeLoad();
  }
  // AE Reminders (2026-12-11): the reminder audit log. Admin only, as /ae-load.
  if (path === "/ae-reminders" || path === "/ae-reminders/") {
    if (state.me.role !== "admin") return viewForbidden("AE Reminders", SDROPS_WHY);
    return viewAeReminders();
  }
  // Reports (2026-11-03): Lead Contacted + bookings. Admin only, as /ae-load.
  // A/B Tests (sc-00001): its own rail item since 2026-11-04 (was a Reports
  // tab). Admin only. Old /reports?tab=abtests links land here.
  // Cold Emailing Campaigns (2026-11-06): NEW + LEGACY per-campaign funnel. Admin only.
  // Lead Sources (2026-11-20): per-source scoreboard + loading criteria. Admin only.
  if (path === "/lead-sources" || path === "/lead-sources/") {
    if (state.me.role !== "admin") return viewForbidden("Lead Sources", SDROPS_WHY);
    return viewLeadSources();
  }
  // Lead Automation (2026-12-04): run log, stock and BuiltWith meter. Gated by
  // the lead_automation page key (admin-only by default, grantable per user).
  if (path === "/lead-automation" || path === "/lead-automation/") {
    if (!canView("lead_automation")) return viewForbidden("Lead Automation", SDROPS_WHY);
    return viewLeadAutomation();
  }
  // SDR Cold Calling (2026-11-26): per-SDR dialer stats. Admin only.
  if (path === "/cold-calling" || path === "/cold-calling/") {
    if (state.me.role !== "admin") return viewForbidden("SDR Cold Calling", SDROPS_WHY);
    return viewColdCalling();
  }
  if (path === "/mailbox-performance" || path === "/mailbox-performance/") {
    if (state.me.role !== "admin") return viewForbidden("Mailbox Performance", SDROPS_WHY);
    return viewMailboxPerformance();
  }
  if (path === "/cold-campaigns" || path === "/cold-campaigns/") {
    if (state.me.role !== "admin") return viewForbidden("Cold Emailing Campaigns", SDROPS_WHY);
    return viewColdCampaigns();
  }
  if (path === "/ab-tests" || path === "/ab-tests/") {
    if (state.me.role !== "admin") return viewForbidden("A/B Tests", SDROPS_WHY);
    return viewAbTests();
  }
  if (path === "/reports" || path === "/reports/") {
    if (state.me.role !== "admin") return viewForbidden("Reports", SDROPS_WHY);
    if (new URLSearchParams(window.location.search).get("tab") === "abtests") {
      history.replaceState(null, "", "/ab-tests");
      return viewAbTests();
    }
    return viewReports();
  }
  if (path === "/directives") {
    if (state.me.role !== "admin") return viewForbidden("Directives", SDROPS_WHY);
    return viewDirectives();
  }
  // ADMIN ONLY. Same shape as /invites and for the same reason:
  // the rail no longer offers this to a member, but a shared link still can,
  // and a member who follows one has to be TOLD the screen is not theirs
  // rather than watch their click vanish. The API refuses them 403
  // admin_required; this is that answer, drawn.
  if (path === "/agents") {
    if (state.me.role !== "admin") return viewForbidden("Agents", AGENTS_WHY);
    return viewAgents();
  }
  // ADMIN ONLY, same shape as /agents. Four screens in one
  // file: the overview, the drift list, the cycle history and one deal.
  const deal = path.match(/^\/deals\/(\d{1,12})$/);
  if (path === "/deals" || path === "/deals/drift" || path === "/deals/cycles" || deal) {
    if (state.me.role !== "admin") return viewForbidden("Deals", DEALS_WHY);
    if (deal) return viewDealDetail(deal[1]);
    return viewDeals(path === "/deals" ? "overview" : path.slice("/deals/".length));
  }
  return viewNotFound();
}

/** Where `/` lands: Deals for an admin, Status for a member (the only screen
 *  a member's session can read). */
function homePath() {
  return state.me && state.me.role === "admin" ? "/deals" : "/status";
}

function homeLabel() {
  return homePath() === "/deals" ? "Deals" : "Status";
}

const INVITES_WHY = "Only an administrator can invite people to Outbound Deck.";

/** Says what the screen IS, not just that it is refused. A member told only
 *  "not authorized" is left wondering whether something about their own calls
 *  is being withheld; this names it as Westpeak's own machinery, which is the
 *  true and more reassuring answer. */
const AGENTS_WHY =
  "The Agents screen shows Westpeak’s internal automation fleet, so it’s for administrators.";

const DEALS_WHY =
  "The Deals screen shows what Westpeak’s internal SDR automation did to each deal, so it’s for administrators.";

const SDROPS_WHY =
  "SDR Ops shows Westpeak’s internal intent and fleet operations, so it’s for administrators.";

/** §4.8 answers a member `403 admin_required`; this is that answer, drawn — and
 *  it carries no part of the screen it is refusing, not even a disabled one
 *  (E2E-006).
 *
 *  TWO callers again as of TASK-004-024, which is why the parameters were kept
 *  when TASK-004-022 opened Status and left this with only one. Screens move
 *  across this line in both directions; a function that takes the screen and
 *  the reason absorbs that, and one with the wording inlined would have had to
 *  be un-inlined today. */
function viewForbidden(screen, why) {
  state.mounted = "forbidden";
  renderShell(
    "",
    `<div class="page-head"><div><h1 class="page-title">Not authorized</h1>
       <div class="page-sub">This screen is for administrators.</div></div>
       ${scopeChip(state.me)}</div>
     <div class="panel"><div class="stub"><h3>You don’t have access to ${esc(screen)}</h3>
       <p>${esc(why)} <a href="${homePath()}">Back to ${homeLabel()}</a>.</p></div></div>`,
  );
}

function viewNotFound() {
  // Every view that replaces the shell must clear this, or the next visit to
  // the list skips its remount and wires controls that are no longer there.
  state.mounted = "notfound";
  renderShell(
    "",
    `<div class="page-head"><div><h1 class="page-title">Not found</h1></div></div>
     <div class="panel"><div class="stub"><h3>No such page</h3>
     <p><a href="${homePath()}">Back to ${homeLabel()}</a></p></div></div>`,
  );
}

// ── Boot ───────────────────────────────────────────────────────────────────

/** Fills state.clients before the first screen is drawn, so the scope chip and
 *  the invite picker are never rendered from a list that is about to change
 *  under them.
 *
 *  A FAILURE HERE IS NOT FATAL. Every reader falls back to the bare client id,
 *  which is what they all did before this endpoint existed — an app that
 *  refuses to start because it could not look up a display name would be a
 *  worse outage than the one it is reporting. */
async function loadClients() {
  try {
    const res = await api("/api/clients");
    if (!res.ok) return;
    const body = await res.json();
    state.clients = Array.isArray(body.clients) ? body.clients : [];
  } catch (err) {
    // `api()` has already redirected on a 401. Anything else: keep the
    // fallbacks.
  }
}

async function boot() {
  let res;
  try {
    res = await fetch("/api/me", { headers: { Accept: "application/json" } });
  } catch (err) {
    $("#app").className = "boot";
    $("#app").textContent = "Outbound Deck is unreachable.";
    return;
  }

  // Not signed in, signed out elsewhere, expired, or disabled — all one
  // answer, and the sign-in card is the Worker's to render.
  if (res.status === 401) return toSignIn();

  const body = await res.json();
  state.me = body.user;
  loadMyPermissions();
  await loadClients();

  document.addEventListener("click", onClick);
  window.addEventListener("popstate", route);
  route();
}

// Registered at load, not in boot(): a page bfcached before /api/me answered
// must still re-check when it comes back (F125).
window.addEventListener("pageshow", onPageShow);

// Not a bare boot(): the screen scripts (directives.js last) are deferred
// behind app.js, and /api/me can answer before they have run, so route()
// would call a viewX that is not defined yet. Deferred scripts are guaranteed
// to have executed before DOMContentLoaded, so wait for it. NOT `readyState
// === "loading"` (F121): deferred scripts run once parsing is over, while
// readyState is already "interactive", so that test was always false and
// boot() raced the later scripts. Only "complete" means the event is past.
if (document.readyState === "complete") {
  domLoaded = true;
  boot();
} else {
  document.addEventListener("DOMContentLoaded", () => { domLoaded = true; boot(); }, { once: true });
}
