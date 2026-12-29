#!/usr/bin/env node
// Mailbox Health GAP-1 scope check (Node 22, no deps). READ-ONLY: this
// script issues GET requests only, never prints a key value or a response
// body. For each workspace it uses INSTANTLY_READ_KEY_<WS>, else
// INSTANTLY_KEY_<WS> (the same preference the sweep will use), and probes
// the three endpoints the health bar needs:
//   GET /api/v2/accounts?limit=1                 (accounts:read)
//   GET /api/v2/accounts/analytics/daily?...     (accounts:read, analytics)
//   GET /api/v2/emails?limit=1                   (emails:read)
// Output per workspace/endpoint: ok | 401 | 403 | http_<n> | network_error | no-key.
// Exit 0 when nothing came back 401/403, else 1. INSTANTLY_API_BASE overrides
// the host (stubs). Usage: node scripts/mh-scope-check.mjs

// inlume / bryt are not workspaces (their mailboxes live in westpeak).
const WORKSPACES = ["westpeak", "salescanyon", "pelicaniq"];
const BASE = process.env.INSTANTLY_API_BASE || "https://api.instantly.ai";
const UA = "OutboundDeck/1.0 mh-scope-check";

function pickKey(ws) {
  const up = ws.toUpperCase();
  for (const name of [`INSTANTLY_READ_KEY_${up}`, `INSTANTLY_KEY_${up}`]) {
    const v = process.env[name];
    if (v && v.trim()) return { name, key: v.trim() };
  }
  return null;
}

async function get(key, path) {
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, "User-Agent": UA },
      signal: AbortSignal.timeout(15_000),
    });
    let body = null;
    if (res.ok) body = await res.json().catch(() => null);
    else await res.body?.cancel().catch(() => {});
    const status = res.ok ? "ok" : res.status === 401 || res.status === 403 ? String(res.status) : `http_${res.status}`;
    return { status, body };
  } catch {
    return { status: "network_error", body: null };
  }
}

function day(offset) {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}

async function checkWorkspace(ws) {
  const picked = pickKey(ws);
  if (!picked) return { ws, keyName: "-", accounts: "no-key", analytics: "no-key", emails: "no-key" };
  const { name, key } = picked;
  const acc = await get(key, "/api/v2/accounts?limit=1");
  // Scope the analytics probe to one mailbox when we know one; 2-day range.
  const email = acc.body?.items?.[0]?.email;
  const q = new URLSearchParams({ start_date: day(-2), end_date: day(-1) });
  if (typeof email === "string" && email) q.set("emails", email);
  const ana = await get(key, `/api/v2/accounts/analytics/daily?${q}`);
  const em = await get(key, "/api/v2/emails?limit=1");
  return { ws, keyName: name, accounts: acc.status, analytics: ana.status, emails: em.status };
}

const rows = [];
for (const ws of WORKSPACES) rows.push(await checkWorkspace(ws));

console.log(`mh-scope-check ${new Date().toISOString()} base=${BASE === "https://api.instantly.ai" ? "instantly" : "override"}`);
console.log(["workspace", "key_env", "accounts", "analytics_daily", "emails"].join("\t"));
for (const r of rows) console.log([r.ws, r.keyName, r.accounts, r.analytics, r.emails].join("\t"));

const denied = rows.some((r) => [r.accounts, r.analytics, r.emails].some((s) => s === "401" || s === "403"));
process.exitCode = denied ? 1 : 0;
