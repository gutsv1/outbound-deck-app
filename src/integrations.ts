// GET /api/integrations (2026-11-08) -- the "Connected services" half of the
// Integrations page. Admin only.
//
// ── INVARIANTS ──────────────────────────────────────────────────────────────
//
//   1. NO SECRET EVER LEAVES. Each service reports `configured` as a boolean
//      from the presence of its Worker secrets -- never a value, prefix or
//      length. Nothing here is editable; keys live in `wrangler secret put`.
//   2. D1 ONLY, NO UPSTREAM CALLS. "Last activity" is read from tables other
//      features already write (quota cache, booking events, fleet cache,
//      mailbox sweeps, MCP call log). A page load can never burn API budget.
//   3. Never 500 on a missing table/row: each probe is isolated and degrades
//      to null.
import type { Env, SdrUser } from "./types";
import { quotaLevel, quotaPercent, readQuota } from "./quota";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const set = (v: string | undefined) => typeof v === "string" && v.trim() !== "";

async function one<T>(env: Env, sql: string, ...binds: unknown[]): Promise<T | null> {
  try {
    return await env.DB.prepare(sql).bind(...binds).first<T>();
  } catch {
    return null;
  }
}

export interface ServiceStatus {
  key: string;
  name: string;
  purpose: string;
  configured: boolean;
  last_activity_at: string | null;
  last_activity_label: string | null;
  details: { label: string; value: string; tone?: "ok" | "warn" | "bad" }[];
}

export async function handleIntegrations(env: Env, user: SdrUser): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "forbidden" }, 403);
  const services: ServiceStatus[] = [];

  // Pipedrive
  let quota = null;
  try { quota = await readQuota(env); } catch { quota = null; }
  const pct = quota ? quotaPercent(quota.daily_remaining, quota.daily_limit) : null;
  const lvl = quota ? quotaLevel(quota.daily_remaining, quota.daily_limit) : "unknown";
  services.push({
    key: "pipedrive", name: "Pipedrive", purpose: "Deals, notes and activities for every SDR lane.",
    configured: set(env.PIPEDRIVE_API_TOKEN),
    last_activity_at: quota?.observed_at ?? null, last_activity_label: "Last API response",
    details: [
      { label: "Daily budget left", value: pct === null ? "Unknown" : `${pct}%`, tone: lvl === "red" ? "bad" : lvl === "amber" ? "warn" : lvl === "ok" ? "ok" : undefined },
      ...(quota?.last_error ? [{ label: "Last error", value: String(quota.last_error).slice(0, 120), tone: "bad" as const }] : []),
    ],
  });

  // Instantly
  const ws: [string, string | undefined, string | undefined][] = [
    ["Westpeak", env.INSTANTLY_KEY_WESTPEAK, env.INSTANTLY_READ_KEY_WESTPEAK],
    ["SalesCanyon", env.INSTANTLY_KEY_SALESCANYON, env.INSTANTLY_READ_KEY_SALESCANYON],
    ["PelicanIQ", env.INSTANTLY_KEY_PELICANIQ, env.INSTANTLY_READ_KEY_PELICANIQ],
    ["Inlume", env.INSTANTLY_KEY_INLUME, undefined],
  ];
  const sweep = await one<{ at: string }>(env, "SELECT MAX(finished_at) AS at FROM sdr_mh_sweeps");
  services.push({
    key: "instantly", name: "Instantly", purpose: "Cold email workspaces: mailbox health, campaigns, replies.",
    configured: ws.some(([, a, b]) => set(a) || set(b)),
    last_activity_at: sweep?.at ?? null, last_activity_label: "Last mailbox sweep",
    details: ws.map(([label, a, b]) => ({ label, value: set(a) || set(b) ? "Connected" : "Not set", tone: set(a) || set(b) ? "ok" as const : undefined })),
  });

  // Calendly
  const pats = [env.CALENDLY_PAT, env.CALENDLY_PAT_DEMOS_EXAMPLE, env.CALENDLY_PAT_INLUME, env.CALENDLY_PAT_SALESCANYON_AI, env.CALENDLY_PAT_PELICANIQ].filter(set).length;
  const hook = await one<{ at: string }>(env, "SELECT MAX(received_at) AS at FROM sdr_booking_events");
  services.push({
    key: "calendly", name: "Calendly", purpose: "Demo bookings: webhook in, AE availability out.",
    configured: pats > 0 || set(env.CALENDLY_WEBHOOK_SIGNING_KEY),
    last_activity_at: hook?.at ?? null, last_activity_label: "Last booking webhook",
    details: [
      { label: "Access tokens", value: String(pats) },
      { label: "Webhook signing", value: set(env.CALENDLY_WEBHOOK_SIGNING_KEY) ? "On" : "Off", tone: set(env.CALENDLY_WEBHOOK_SIGNING_KEY) ? "ok" : "warn" },
    ],
  });

  // JetHatch
  const fleet = await one<{ at: string }>(env, "SELECT observed_at AS at FROM sdr_agent_fleet_cache ORDER BY observed_at DESC LIMIT 1");
  services.push({
    key: "jethatch", name: "JetHatch", purpose: "The Adam Stone SDR agent fleet: monitoring, nudges, directives.",
    configured: set(env.JETHATCH_API_KEY),
    last_activity_at: fleet?.at ?? null, last_activity_label: "Last fleet snapshot", details: [],
  });

  // Slack
  const hooks: [string, string | undefined][] = [
    ["SDR alerts", env.SLACK_WEBHOOK_URL], ["Mailbox health", env.SLACK_WEBHOOK_MAILBOX_HEALTH], ["Lead gate", env.SLACK_WEBHOOK_LEAD_GATE], ["AE reminders", env.SLACK_WEBHOOK_AE_REMINDERS],
    ["Bookings · Outbound", env.SLACK_WEBHOOK_BOOKINGS_OUTBOUND], ["Bookings · PelicanIQ", env.SLACK_WEBHOOK_BOOKINGS_PLQ],
    ["Bookings · Inlume", env.SLACK_WEBHOOK_BOOKINGS_INLUME], ["Bookings · No deal", env.SLACK_WEBHOOK_BOOKINGS_NODEAL],
  ];
  services.push({
    key: "slack", name: "Slack", purpose: "Alert and booking cards posted to team channels.",
    configured: hooks.some(([, v]) => set(v)), last_activity_at: null, last_activity_label: null,
    details: hooks.map(([label, v]) => ({ label, value: set(v) ? "Connected" : "Not set", tone: set(v) ? "ok" as const : undefined })),
  });

  // Google SSO + Mailgun + Ingest
  services.push({
    key: "google", name: "Google sign-in", purpose: "How admins and members sign in to Outbound Deck.",
    configured: set(env.GOOGLE_CLIENT_ID) && set(env.GOOGLE_CLIENT_SECRET),
    last_activity_at: (await one<{ at: string }>(env, "SELECT MAX(last_seen_at) AS at FROM sdr_users"))?.at ?? null,
    last_activity_label: "Last sign-in seen", details: [],
  });
  services.push({
    key: "mailgun", name: "Mailgun", purpose: "Invite emails.",
    configured: set(env.MAILGUN_API_KEY) && set(env.MAILGUN_DOMAIN), last_activity_at: null, last_activity_label: null, details: [],
  });
  services.push({
    key: "ingest", name: "SalesCanyon & leadgen ingest", purpose: "Inbound hooks from the SalesCanyon dashboard, SDR agents and the leadgen host.",
    configured: set(env.OUTBOUND_DECK_INGEST_TOKEN) || set(env.LEADGEN_INGEST_TOKEN), last_activity_at: null, last_activity_label: null,
    details: [
      { label: "SDR / dashboard token", value: set(env.OUTBOUND_DECK_INGEST_TOKEN) ? "Set" : "Not set", tone: set(env.OUTBOUND_DECK_INGEST_TOKEN) ? "ok" : "warn" },
      { label: "Leadgen token", value: set(env.LEADGEN_INGEST_TOKEN) ? "Set" : "Not set", tone: set(env.LEADGEN_INGEST_TOKEN) ? "ok" : "warn" },
    ],
  });

  const nowIso = new Date().toISOString();
  const mcp = await one<{ active: number; calls: number; last: string | null }>(env,
    `SELECT (SELECT COUNT(*) FROM sdr_api_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) AS active,
            (SELECT COUNT(*) FROM sdr_mcp_calls WHERE called_at > ?) AS calls,
            (SELECT MAX(called_at) FROM sdr_mcp_calls) AS last`,
    nowIso, new Date(Date.now() - 86400_000).toISOString());

  return json({
    ok: true,
    mcp: {
      endpoint: new URL("/mcp", env.APP_BASE_URL).toString(),
      active_tokens: mcp?.active ?? 0,
      calls_24h: mcp?.calls ?? 0,
      last_call_at: mcp?.last ?? null,
    },
    services,
  });
}
