export interface Env {
  DB: D1Database;
  /** Transcript overflow (bodies above the D1 inline cap) and call recordings. */
  MEDIA: R2Bucket;
  ASSETS: Fetcher;
  APP_BASE_URL: string;
  MAILGUN_FROM: string;
  /** Admin invites only go to this email domain. Blank or unset = any. */
  ADMIN_EMAIL_DOMAIN?: string;
  /** Worker SECRETS, supplied at deploy time and absent in CI. Optional so an
   *  unset credential fails the send CLOSED at runtime (R-4) rather than
   *  being a type error. */
  MAILGUN_API_KEY?: string;
  MAILGUN_DOMAIN?: string;
  /** Endpoint override for the sink stub in `e2e/stubs/mailgun.ts`. UNSET in
   *  production, where the real Mailgun API is used. */
  MAILGUN_API_BASE?: string;
  GOOGLE_CLIENT_ID?: string;
  /** Doubles as the HMAC key for the signed OAuth `state` cookie -- see
   *  `stateCookie()` in src/auth.ts. Optional so an UNSET secret fails the
   *  sign-in CLOSED at runtime (R-4) instead of being a type error. */
  GOOGLE_CLIENT_SECRET?: string;
  /** Endpoint overrides for the fake IdP in `e2e/stubs/` (spec 12, R-9).
   *  UNSET in production, where the real Google endpoints are used. The
   *  ISSUER is deliberately NOT overridable: an `iss` the deployment could
   *  configure would not be a check (AUTH-U-020). */
  GOOGLE_AUTH_URL?: string;
  GOOGLE_TOKEN_URL?: string;
  GOOGLE_JWKS_URL?: string;
  /** Bearer secret for POST /api/ingest/*, the dashboard -> Outbound Deck hop.
   *  Its own principal, never shared with another service. Optional here so an UNSET secret is a runtime condition the handler fails CLOSED on
   *  (R-4), not a type error. */
  OUTBOUND_DECK_INGEST_TOKEN?: string;
  /** Bearer secret for POST /api/ingest/leadgen, the leadgen processing host's
   *  loader snapshots. Its own principal, so it is not OUTBOUND_DECK_INGEST_TOKEN. */
  LEADGEN_INGEST_TOKEN?: string;
  /** Bearer for /api/ingest/leads/* (the Leads API service). Separate from
   *  LEADGEN_INGEST_TOKEN on purpose: that one reaches far more than a queue. */
  LEADS_API_INGEST_TOKEN?: string;
  /** Bearer secret for POST /api/ingest/call-stats (Rue's Cold Calling
   *  dialer pushes daily dial aggregates, src/callstats.ts). Fail closed. */
  CALL_STATS_TOKEN?: string;
  /** Pipedrive API token, passed as `?api_token=`. A WORKER SECRET, never a
   *  literal in this repo: it is a live credential against Westpeak's
   *  production CRM and a leaked one can write deals. Optional so an UNSET
   *  token is a runtime condition the drain fails CLOSED on (R-4) rather than
   *  a type error -- and so CI, which has no token, simply never calls out. */
  PIPEDRIVE_API_TOKEN?: string;
  /** Calendly Personal Access Tokens, one per Calendly organisation the
   *  agents send links for (calendly.com/<org>/...): the org slug upper-cased
   *  with dashes as underscores. Unset => booking answers calendly_not_configured. */
  CALENDLY_PAT?: string;
  /** Instantly API v2 keys that can SEND (emails:create), one per workspace:
   *  INSTANTLY_KEY_<WORKSPACE>, e.g. INSTANTLY_KEY_WESTPEAK. Only Outbound Deck
   *  holds these; the agents get read-only keys (2026-10-08). */
  INSTANTLY_KEY_WESTPEAK?: string;
  INSTANTLY_KEY_SALESCANYON?: string;
  INSTANTLY_KEY_PELICANIQ?: string;
  INSTANTLY_KEY_INLUME?: string;
  INSTANTLY_KEY_SALESCANYON_WS2?: string;
  /** Mailbox health read keys (accounts:read, analytics, emails:read), one
   *  per MH_WORKSPACES entry. Preferred over INSTANTLY_KEY_<WS> by the
   *  readers; mint as `outbound-deck-mh-reader` (KEY_KEEP). Never logged. */
  INSTANTLY_READ_KEY_WESTPEAK?: string;
  INSTANTLY_READ_KEY_SALESCANYON?: string;
  INSTANTLY_READ_KEY_PELICANIQ?: string;
  INSTANTLY_READ_KEY_INLUME?: string;
  /** NOT an MH key (ws2 is not watched): only the send-reply mailbox guard
   *  reads it, for its salescanyon 404 retry (mailboxguard.ts), mirroring
   *  the send path's ws2 retry. Falls back to INSTANTLY_KEY_SALESCANYON_WS2. */
  INSTANTLY_READ_KEY_SALESCANYON_WS2?: string;
  INSTANTLY_API_BASE?: string;
  /** Slack incoming webhook for mailbox-health digests (mhalerts.ts). Unset
   *  or blank => alert rows go 'unconfigured'. The URL is never logged. */
  SLACK_WEBHOOK_MAILBOX_HEALTH?: string;
  /** "active" (exactly) turns the send-reply mailbox guards into refusals;
   *  anything else, unset included, is shadow (G3). [vars] = "shadow". */
  MH_GUARD_MODE?: string;
  /** Instantly key guard (keyguard.ts): exactly "active" deletes keys that
   *  look agent-made; anything else, unset included, only logs them. */
  KEY_GUARD_MODE?: string;
  /** Comma list of Instantly key names the key guard must leave alone. */
  KEY_GUARD_KEEP?: string;
  /** Bench mode. v1 is shadow only: "active" logs bench_mode_unsupported. */
  MH_BENCH_MODE?: string;
  /** DNS-over-HTTPS endpoint override for stubs. UNSET in production, where
   *  DOH_API_BASE_DEFAULT is used. */
  DOH_API_BASE?: string;
  /** Homepage-probe override for stubs (sitelang.ts): when set, the probe
   *  GETs `<base>/<domain>/` instead of `https://<domain>/`. UNSET in
   *  production. Redirects that leave the base still pass the SSRF check. */
  SITE_PROBE_BASE?: string;
  CALENDLY_PAT_DEMOS_EXAMPLE?: string;
  CALENDLY_PAT_INLUME?: string;
  CALENDLY_PAT_SALESCANYON_AI?: string;
  CALENDLY_PAT_PELICANIQ?: string;
  CALENDLY_API_BASE?: string;
  /** Slack incoming webhook for reply-SLA breach alerts (replysla.ts). The
   *  same sink pattern as the status page's SLACK_WEBHOOK_URL. Unset =>
   *  alerts are logged only, never a crash. */
  SLACK_WEBHOOK_URL?: string;
  /** Slack webhook for lead-quality-gate alerts (obgate.ts). Unset =>
   *  SLACK_WEBHOOK_URL, then log only. */
  SLACK_WEBHOOK_LEAD_GATE?: string;
  /** Slack webhook for Lead Automation run alerts (laruns.ts). Unset =>
   *  SLACK_WEBHOOK_LEAD_GATE, then SLACK_WEBHOOK_URL, then log only. */
  SLACK_WEBHOOK_LEAD_AUTOMATION?: string;
  /** AE demo reminders (aereminders.ts): the Google service account that
   *  holds westpeak.example domain-wide delegation for gmail.send ONLY. Both are
   *  WORKER SECRETS. Unset => live mode sends nothing (fail closed). */
  GSA_CLIENT_EMAIL?: string;
  /** PEM (PKCS#8) private key of that service account. Literal "\n" is
   *  accepted, as copied out of the JSON key file. */
  GSA_PRIVATE_KEY?: string;
  /** Slack webhook for AE reminder failures. Unset => SLACK_WEBHOOK_URL,
   *  then log only. */
  SLACK_WEBHOOK_AE_REMINDERS?: string;
  /** Bearer key for the BuiltWith MCP list-api tool (Lead Automation engine,
   *  builtwith.ts). A WORKER SECRET. Unset => the engine reports
   *  not_configured and never calls BuiltWith (fail closed, R-4). */
  BUILTWITH_API_KEY?: string;
  /** BuiltWith MCP endpoint override for the loopback stub. UNSET in
   *  production, where BUILTWITH_MCP_BASE_DEFAULT is used. */
  BUILTWITH_MCP_BASE?: string;
  /** EmailListVerify key shared with the leadgen host (AD-8, elv.ts). A
   *  WORKER SECRET. Unset => the engine reports not_configured (R-4). */
  ELV_API_KEY?: string;
  /** EmailListVerify API override for the loopback stub. UNSET in
   *  production, where ELV_API_BASE_DEFAULT is used. */
  ELV_API_BASE?: string;
  /** Lead Automation Phase 2 kill switch (AD-10, laEngineAvailable). A
   *  WORKER SECRET set to exactly "1" to make the engine available; unset or
   *  any other value => dark (rules routes 503, cron does nothing). Never in
   *  wrangler.toml [vars]. */
  LA_ENGINE_AVAILABLE?: string;
  /** Comma list of workspaces whose reply-SLA breaches page Slack. Unset =>
   *  salescanyon,salescanyon_ws2 (Abe's scope). */
  SLA_ALERT_WORKSPACES?: string;
  /** Comma list of Instantly workspaces whose AI replies are paused (sendpause.ts). */
  SEND_PAUSED_WORKSPACES?: string;
  /** Signing key of the Calendly organization webhook subscription
   *  (calendlyhook.ts). Unset => POST /api/webhooks/calendly answers 403 to
   *  every request (R-4). Never logged. */
  CALENDLY_WEBHOOK_SIGNING_KEY?: string;
  /** Slack incoming webhooks of the "Outbound Deck Bookings" app, one per channel
   *  (bookingcards.ts). Named by CALENDLY_BOOKING_ROUTES[*].slack_secret and
   *  BOOKING_NODEAL_SLACK_SECRET. Unset => that channel's card is skipped
   *  (slack_result 'unconfigured'); the Pipedrive steps still run. */
  SLACK_WEBHOOK_BOOKINGS_OUTBOUND?: string;
  SLACK_WEBHOOK_BOOKINGS_PLQ?: string;
  SLACK_WEBHOOK_BOOKINGS_INLUME?: string;
  SLACK_WEBHOOK_BOOKINGS_NODEAL?: string;
  /** "off" stops the orphan check from creating deals (alerts only). */
  ORPHAN_CREATE_DEALS?: string;
  /** Duplicate-deal merge sweep (dupmerge.ts): "off" disables it, "shadow"
   *  logs what it would merge without writing, anything else (default) = on. */
  DUP_MERGE?: string;
  /** Guard: refuse a 2nd send to a deal within this many ms (default 10 min; "0" disables, tests). */
  SDR_RECENT_SEND_MS?: string;
  /** Draft language check: only the literal "active" refuses; anything else logs only (default). */
  SDR_LANG_GUARD_MODE?: string;
  /** send-reply lead_email: only the literal "strict" refuses a send without it; default derives it from the thread. */
  SDR_REQUIRE_LEAD_EMAIL?: string;
  /** Endpoint override, the same wiring MAILGUN_API_BASE uses. UNSET in
   *  production, where PIPEDRIVE_API_BASE_DEFAULT is used. */
  PIPEDRIVE_API_BASE?: string;
  /** JetHatch API key for the Agents view, sent as
   *  `Authorization: Bearer`. A WORKER SECRET. Optional so an UNSET key is a
   *  runtime condition the fleet read fails CLOSED on (R-4) rather than a type
   *  error -- and so CI, which has no key, never calls out.
   *
   *  NEARLY READ-ONLY. Through TASK-004-024 this was GETs only, and this
   *  comment said nothing in the repo could use the credential to start, stop
   *  or MESSAGE an agent. TASK-004-025 permits exactly one write: posting a
   *  message into an agent's existing orchestrator session, to recover a
   *  stalled one (src/jethatch.ts postSessionMessage, src/nudge.ts). Starting,
   *  stopping, creating and deleting agents remain forbidden, and the one
   *  write is admin-gated, confirmed in the UI, on a per-agent cooldown, and
   *  recorded in sdr_agent_nudges with the email of whoever caused it. */
  JETHATCH_API_KEY?: string;
  /** Endpoint override, the same wiring PIPEDRIVE_API_BASE uses. UNSET in
   *  production, where JETHATCH_API_BASE_DEFAULT is used. */
  JETHATCH_API_BASE?: string;
  /** AI reply drafts (migration 0061). Bearer secret for POST
   *  /api/ingest/ai-draft ONLY: the drafting agent's own principal, never
   *  OUTBOUND_DECK_INGEST_TOKEN, so the agent that writes a draft cannot reach the
   *  routes that send mail. Unset => the callback rejects (fails closed, R-4)
   *  and the drain creates no card. */
  AIDRAFT_INGEST_TOKEN?: string;
  /** The JetHatch board draft cards are created on, and the agent every card
   *  is assigned to. Plain vars. Blank or unset = unconfigured = no card. */
  AIDRAFT_BOARD_ID?: string;
  AIDRAFT_AGENT_ID?: string;
}

// ── Auth ────────────────────────────────────────────────────────────────────

export type Role = "admin" | "member";
export type UserStatus = "active" | "disabled";
export type InviteStatus = "pending" | "consumed" | "revoked";

export interface SdrClient {
  id: number;
  name: string;
  created_at: string;
}

export interface SdrUser {
  id: number;
  email: string;
  name: string | null;
  role: Role;
  /** NULL for admins -- they are not scoped to one client. Required for members. */
  client_id: number | null;
  status: UserStatus;
  google_sub: string | null;
  invited_by: string | null;
  created_at: string;
  last_seen_at: string | null;
}

export interface SdrInvite {
  id: number;
  email: string;
  /** SHA-256 of the token. The raw token exists only in the email. */
  token_hash: string;
  role: Role;
  client_id: number | null;
  invited_by: string;
  status: InviteStatus;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export interface SdrSession {
  token_hash: string;
  user_id: number;
  expires_at: string;
  user_agent: string | null;
  created_at: string;
}

// ── Pipedrive ───────────────────────────────────────────────────────────────

/** A row of the AE roster (0006). Lives in D1 so adding or removing an AE is
 *  an INSERT/UPDATE against the live database, never a redeploy. */
export interface SdrPipedriveUser {
  email: string;
  pipedrive_user_id: number;
  /** 0 removes the AE from the round-robin AND from owner matching, without
   *  deleting the row that explains an older deal's owner. */
  active: number;
  rr_order: number;
  created_at: string;
}

// ── Constants ───────────────────────────────────────────────────────────────

export const SESSION_COOKIE = "sdr_session";
/** Short-lived signed cookie carrying the OAuth `state` nonce + invite token. */
export const OAUTH_STATE_COOKIE = "sdr_oauth_state";

export const SESSION_TTL_DAYS = 30;
export const INVITE_TTL_DAYS = 7;
export const OAUTH_STATE_TTL_MIN = 10;

/** Queue backoff ladder, in minutes: 1m, 5m, 15m, 1h, 6h, 24h. A job that
 *  runs off the end of the ladder is `failed`, not retried forever. */
export const FETCH_BACKOFF_MINUTES = [1, 5, 15, 60, 360, 1440] as const;

/** §14: at most 20 due jobs a tick, so an overlapping tick has rows left to
 *  claim and one huge backlog cannot blow the Worker's CPU budget. */
export const CLAIM_LIMIT = 20;

/** A claimed job's `next_attempt_at` is pushed this far out BEFORE the work
 *  starts (§14). Two things fall out of it: a concurrent tick sees the row as
 *  not-due and picks different ones, and a job whose isolate dies mid-flight
 *  (a deploy) is reclaimed a minute later rather than being stranded -- the
 *  queue is a D1 table, not memory (§18, INGEST-FETCH-U-015). The lease costs
 *  no attempt: only a recorded failure moves `attempts`. */
export const CLAIM_LEASE_MINUTES = 1;

/** Pipedrive's v1 REST base for the Westpeak tenant. Overridable per-Env via
 *  PIPEDRIVE_API_BASE for the stub in e2e; unset in production. */
export const PIPEDRIVE_API_BASE_DEFAULT = "https://example-co.pipedrive.com/api/v1";

/** Every Pipedrive request is aborted after this long (F98) and reads as a
 *  retryable `pipedrive_timeout`: no fetch can outlive the audit's lease. */
export const PIPEDRIVE_FETCH_TIMEOUT_MS = 20_000;
/** GET /deals/{id}/activities pages (100 each) read before the audit stops
 *  and treats the answer as unknown -- never as "no task yet" (CR-2). */
export const PIPEDRIVE_ACTIVITY_PAGES_MAX = 10;

/** The JetHatch public API. Documented at /api/v1/docs, OpenAPI at
 *  /api/v1/openapi.json -- the response shapes in src/jethatch.ts were read
 *  off that schema rather than guessed. */
export const JETHATCH_API_BASE_DEFAULT = "https://app.jethatch.example/api/v1";

// ── AI reply drafts (migration 0061) ─────────────────────────────────────────
/** A card that has not called back after this long is failed (`timeout`). */
export const AIDRAFT_TIMEOUT_MINUTES = 15;
/** Queued drafts one minute tick claims. Each one is a JetHatch card, so this
 *  is far below the drains' CLAIM_LIMIT. */
export const AIDRAFT_CLAIM_LIMIT = 5;
/** Attempts per reply row: one automatic, the rest redrafts. */
export const AIDRAFT_MAX_ATTEMPTS = 5;
/** Minimum gap between two redrafts of the same reply row. */
export const AIDRAFT_REDRAFT_COOLDOWN_SECONDS = 120;
/** Card-creation retry ladder, then `failed`. */
export const AIDRAFT_CREATE_BACKOFF_MINUTES: readonly number[] = [1, 5, 15];
/** Knowledge base text one card may carry, and one entry may hold. */
export const AIDRAFT_KB_MAX_CHARS = 24000;
export const AIDRAFT_KB_ENTRY_MAX_CHARS = 4000;
/** Cards per UTC day when ai_responder.daily_cap is missing or unreadable. */
export const AIDRAFT_DAILY_CAP_DEFAULT = 200;
/** The reply guard gets this long on a draft callback, then `unchecked`. */
export const AIDRAFT_GUARD_CAP_MS = 5000;

// ── SDR process state ─────────────────────────────────────────
// Shared between src/sdrevents.ts, src/sdrdeals.ts, src/reconcile.ts and
// src/index.ts. Here rather than in a feature module because this file
// imports nothing, so nothing here can close a cycle.

export type EventKind = "deal" | "cycle";
export type DealStatus = "open" | "lost" | "won" | "handoff";
export type DriftKind = "status" | "stage" | "untouched" | "orphan";
/** `running` is the row between INSERT and the final flip (0013, plan A8);
 *  it never surfaces from runSdrReconcile(), only from a read mid-sweep. */
export type ReconcileOutcome = "running" | "done" | "skipped" | "failed";

export interface SdrLane {
  key: string;
  label: string;
  brand: string | null;
  pipeline_id: number | null;
  stage_id: number | null;
  active: number;
  sort_order: number;
}

export interface SdrDealEvent {
  id: number;
  event_id: string;
  agent: string;
  kind: EventKind;
  deal_id: number | null;
  action: string | null;
  phase: string | null;
  fu_count: number | null;
  status: DealStatus | null;
  hold_reason: string | null;
  lost_reason: string | null;
  instantly_send_id: string | null;
  person_email: string | null;
  note: string | null;
  summary: string | null;
  cycle_json: string | null;
  session_id: string | null;
  run_id: string | null;
  occurred_at: string;
  received_at: string;
  applied: number;
  raw: string | null;
}

/** Derived, one row per Pipedrive deal (0011). `pd_*` is what the last
 *  reconcile saw; NULL until a sweep has seen the deal. */
export interface SdrDeal {
  deal_id: number;
  lane: string;
  lane_changed_at: string | null;
  phase: string | null;
  fu_count: number;
  status: DealStatus;
  last_action: string | null;
  hold_reason: string | null;
  raised_at: string | null;
  lost_reason: string | null;
  failed_at: string | null;
  person_email: string | null;
  event_count: number;
  first_seen_at: string | null;
  last_event_at: string | null;
  last_event_id: string | null;
  updated_at: string | null;
  pd_status: string | null;
  pd_stage_id: number | null;
  pd_pipeline_id: number | null;
  pd_owner_id: number | null;
  pd_title: string | null;
  pd_updated_at: string | null;
  pd_seen_at: string | null;
}

export interface SdrDealDrift {
  deal_id: number;
  run_id: number;
  kind: DriftKind;
  lane: string | null;
  bot_value: string | null;
  pipedrive_value: string | null;
  pd_title: string | null;
  pd_stage_id: number | null;
  detected_at: string;
}

export interface SdrReconcileRun {
  id: number;
  started_at: string;
  finished_at: string | null;
  outcome: ReconcileOutcome;
  skip_reason: string | null;
  quota_level: string | null;
  quota_percent: number | null;
  pages: number | null;
  deals_scanned: number | null;
  in_scope: number | null;
  drift_status: number | null;
  drift_stage: number | null;
  untouched: number | null;
  /** NULL when the scan was truncated (0012): never 0 on a capped sweep. */
  orphans: number | null;
  last_error: string | null;
  /** 1 complete, 0 truncated (page_cap / failed page), NULL no sweep (0012). */
  scan_complete: number | null;
}

/** The follow-up counter's ceiling ("counter N/5"). Clamped on ingest. */
export const FU_MAX = 5;

export const DEAL_STATUSES: readonly DealStatus[] = ["open", "lost", "won", "handoff"];

/** The Pipedrive user every SDR bot works under. The nightly reconcile sweeps
 *  ALL of this owner's deals across every pipeline (clarifications.md, GAP-A);
 *  lane attribution then comes from sdr_lanes.pipeline_id where it is known. */
export const SDR_OWNER_ID = 1000107;

/** The nightly reconcile slot, 03:00 UTC. index.ts dispatches on it and
 *  reconcile.ts computes `next_due_at` from it -- one string, two readers. */
export const RECONCILE_CRON = "0 3 * * *";


// ── SDR Ops: intent audit, reply SLA, fleet directives (0015) ───────────────
// Shared between src/intent.ts, src/acnotes.ts, src/audit.ts, src/sla.ts,
// src/directives.ts and src/index.ts. Here for the same reason as the block
// above: this file imports nothing, so nothing here can close a cycle.

/** The audit slot, every ten minutes. index.ts dispatches on it the way it
 *  does RECONCILE_CRON: its own waitUntil, early return, so the minute jobs
 *  never run on this slot and the audit never runs on the minute one. */
export const AUDIT_CRON = "*/10 * * * *";

/** Kip Carlson, the human SDR every created task is assigned to. The bots
 *  themselves work under SDR_OWNER_ID (Adam Stone). */
export const HUMAN_SDR_USER_ID = 10000121;

/** How long after an inbound note the audit waits before checking whether
 *  the agent created the expected activity on its own. */
/** 120, not 30 (2026-10-07): Rue's hourly job files most of these tasks a
 *  median 60 min after the reply; checking first would duplicate them. */
export const INTENT_GRACE_MINUTES = 120;

/** Note indexer paging: the Pipedrive page size, pages per cron tick (1 when
 *  the quota is amber, 0 when red), the one-page overlap re-read on every
 *  tick (PK dedupe makes it harmless), and how long past UTC midnight the
 *  day rollover waits for late-arriving notes. */
export const ACNOTES_PAGE_SIZE = 100;
export const ACNOTES_MAX_PAGES_PER_RUN = 5;
export const ACNOTES_OVERLAP_PAGES = 1;
export const ACNOTES_DAY_ROLLOVER_HOURS = 2;
/** GET /deals/{id} lookups per run, for lane attribution. Deals over the cap
 *  are picked up by the next run (rollup rows with pd_pipeline_id NULL). */
export const ACNOTES_DEAL_LOOKUPS_PER_RUN = 25;
/** Lookups a deal gets before the indexer stops asking (pd_lookup_attempts
 *  < this is the work queue). A terminal answer (404, deleted) jumps straight
 *  to the ceiling. */
export const ACNOTES_DEAL_LOOKUP_ATTEMPTS = 3;
export const ACNOTES_RETENTION_DAYS = 45;
export const ROLLUP_RETENTION_DAYS = 90;

/** Verification: pending rows checked per tick, creation attempts before a
 *  row is `failed`, the retry gap, the active-mode stale guard (a flagged
 *  note older than this closes as skipped_stale rather than becoming a
 *  task), and the slack allowed when matching an existing activity. */
export const AUDIT_VERIFY_BATCH = 20;
export const AUDIT_CREATE_MAX_ATTEMPTS = 3;
export const AUDIT_RETRY_MINUTES = 10;
export const AUDIT_ACTIVE_BACKFILL_HOURS = 24;
export const AUDIT_MATCH_SLACK_MINUTES = 5;
/** The audit's own claim lease, NOT the drains' CLAIM_LEASE_MINUTES (CR-1):
 *  at least the cron's wall-time limit, so the next ten-minute tick cannot re-claim
 *  a row whose tick is still inside POST /activities. The claim also stamps
 *  a per-tick token (claimed_by) that every later write of the row requires. */
export const AUDIT_CLAIM_LEASE_MINUTES = 15;

/** "Due today" on a created activity is the business date in this zone
 *  (clarifications.md decision 2); detected_at stays UTC. */
export const DUE_DATE_TIMEZONE = "America/Vancouver";

/** The one-time manual backfill (decision 4): its window, and how many note
 *  pages one POST /api/admin/audit/backfill advances it by. Never on cron. */
export const BACKFILL_DAYS = 14;
export const BACKFILL_PAGES_PER_CALL = 8;
/** GET /api/audit reports `indexer.backfill.running` while a backfill call is
 *  in flight or the cursor moved this recently and is not done (F52/F55): the
 *  SPA drives the loop, so between calls nothing is "in flight", yet a poll
 *  must not redraw an enabled button mid-run. An abandoned run reads not
 *  running once this has passed, so it can be resumed. */
export const BACKFILL_RUNNING_SECONDS = 120;

/** Reply SLA: a first reply later than this is a breach. The two lists on
 *  the page are capped server-side. */
export const SLA_BREACH_HOURS = 4;
export const SLA_BREACH_CAP = 200;
export const SLA_CAPLOCKED_CAP = 100;

/** Directives (decision 3): body cap in UTF-8 bytes, per-agent cooldown,
 *  org-wide daily cap, the gap between sequential sends (JetHatch answers
 *  intermittent 403s under load), history depth, and the excerpt length
 *  shown in the history. */
export const DIRECTIVE_MAX_BYTES = 4096;
export const DIRECTIVE_COOLDOWN_MINUTES = 10;
export const DIRECTIVE_DAILY_CAP = 20;
export const DIRECTIVE_SEND_GAP_MS = 300;
export const DIRECTIVE_HISTORY_CAP = 50;
export const DIRECTIVE_EXCERPT_CHARS = 160;
/** `error` of a claim row (ok = 1) until the post's outcome is written over
 *  it (CR-6). Left in place when that write fails: the row still holds the
 *  cooldown and the cap slot, and says the delivery is unconfirmed. */
export const DIRECTIVE_UNCONFIRMED = "unconfirmed";

/** The fleet snapshot (sdr_agent_fleet_cache) is stale past this; the
 *  directives page then falls back to the newest sdr_agent_run_samples row
 *  per agent for the session id, and says so. */
export const SNAPSHOT_STALE_MINUTES = 15;

/** The explicit lane for a deal no rule can attribute (decision 1). A value,
 *  never NULL: the UI filters on it and the lane columns default to it. */
export const UNMAPPED_LANE = "unmapped";

export type Intent = "PHONE_REQUEST" | "AVAILABILITY" | "OTHER";
/** Spec 7.1 plus `skipped_stale`, the active-mode stale guard. */
export type AuditAction =
  | "pending"
  | "exists"
  | "would_create"
  | "created"
  | "skipped_closed"
  | "skipped_stale"
  | "failed";
export type AuditMode = "shadow" | "active";
/** How a rollup row's lane was decided, in precedence order. */
export type LaneSource = "pipeline" | "bot" | "campaign" | "unmapped";
export type CursorStatus = "paging" | "caught_up" | "done";

export interface SdrSetting {
  key: string;
  value: string;
  /** NULL for the migration's seed. */
  updated_by: string | null;
  updated_at: string;
}

/** One row per cursor: `ac_notes` (live, cron) and `ac_backfill` (admin
 *  route). The status / seed_day / end_day / started_* / pages_total columns
 *  are the plan's deltas over spec 5.2. */
export interface SdrAcNoteCursor {
  name: string;
  /** UTC date being paged, YYYY-MM-DD. */
  day: string;
  /** Next `start` for that day. */
  offset: number;
  status: CursorStatus;
  seed_day: string | null;
  end_day: string | null;
  started_by: string | null;
  started_at: string | null;
  pages_total: number;
  last_note_id: number | null;
  last_add_time: string | null;
  last_run_at: string | null;
  pages_last_run: number | null;
  /** Never a URL (token). */
  last_error: string | null;
}

export interface SdrAcNote {
  note_id: number;
  deal_id: number | null;
  person_id: number | null;
  add_time: string;
  inbound: number;
  reply: number;
  cap: number;
  intent: Intent | null;
  lane: string;
  campaign: string | null;
  head: string;
  fetched_at: string;
}

export interface SdrAcDealRollup {
  deal_id: number;
  lane: string;
  lane_source: LaneSource | null;
  campaign: string | null;
  first_inbound_at: string | null;
  first_inbound_head: string | null;
  first_reply_at: string | null;
  first_reply_head: string | null;
  cap_at: string | null;
  cap_head: string | null;
  inbound_after_cap_at: string | null;
  reply_after_cap_at: string | null;
  reply_after_cap_head: string | null;
  /** From GET /deals/{id}; NULL until looked up. */
  pd_pipeline_id: number | null;
  pd_status: string | null;
  pd_person_id: number | null;
  pd_lookup_attempts: number;
  pd_looked_up_at: string | null;
  updated_at: string;
}

export interface SdrIntentAudit {
  deal_id: number;
  intent: Exclude<Intent, "OTHER">;
  note_id: number;
  person_id: number | null;
  lane: string;
  note_add_time: string;
  detected_at: string;
  check_after: string;
  checked_at: string | null;
  action: AuditAction;
  created_activity_id: number | null;
  existing_activity_id: number | null;
  ac_reply_status: "sent" | "none" | null;
  verbatim: string;
  attempts: number;
  last_error: string | null;
}

export interface SdrLaneCampaignRule {
  prefix: string;
  lane: string;
  note: string | null;
}

export interface SdrDirective {
  id: number;
  author: string;
  created_at: string;
  target_mode: "all" | "selected";
  /** JSON array of lane keys as requested. */
  targets_json: string;
  body: string;
  /** What was actually sent: header + body. */
  message: string;
  delivered: number;
  failed: number;
  skipped: number;
}

export interface SdrDirectiveDelivery {
  directive_id: number;
  agent_id: string;
  agent_name: string | null;
  lane: string | null;
  session_id: string | null;
  /** 1 delivered (2xx) or claimed and in flight, 0 failed or skipped. */
  ok: number;
  /** 1 when not attempted (cooldown / no session). */
  skipped: number;
  /** DIRECTIVE_UNCONFIRMED on a claim whose outcome was never written. */
  error: string | null;
  message_id: string | null;
  sent_at: string;
}

/** A ledger row as the API reports it: plus the directive's author (F96). */
export type SdrDirectiveDeliveryBy = SdrDirectiveDelivery & { by: string | null };

/** AE working hours for the agents' reply guard: Toby, 2026-10-08, "AE
 *  availability is 8-5 PST. Those are the hours we have coverage" (replaces
 *  Rue's 8-3 of 10-07). A meeting time in a draft must
 *  start and finish (30 min) inside these, Monday-Friday, in this zone. */
export const AE_HOURS_TZ = "America/Los_Angeles";
export const AE_HOURS_START_MINUTES = 8 * 60;
export const AE_HOURS_END_MINUTES = 17 * 60;
export const AE_HOURS_DAYS: readonly number[] = [1, 2, 3, 4, 5];

// ── Calendly booking webhook (replaces the Zapier booking zaps) ─────────────
// Shared by calendlyhook.ts, bookingflow.ts, bookingcards.ts and
// bookingsadmin.ts. Here, not in a feature module, because types.ts imports
// nothing (the import-cycle rule).

/** The Env key of a "Outbound Deck Bookings" Slack incoming webhook. */
export type BookingSlackSecret =
  | "SLACK_WEBHOOK_BOOKINGS_OUTBOUND"
  | "SLACK_WEBHOOK_BOOKINGS_PLQ"
  | "SLACK_WEBHOOK_BOOKINGS_INLUME"
  | "SLACK_WEBHOOK_BOOKINGS_NODEAL";

/** One company route: where a booking on that Calendly team page lands. */
export interface BookingRoute {
  /** Stored in sdr_booking_events.route_key. */
  key: "outbound" | "plq" | "inlume";
  /** Admin screen label. */
  label: string;
  /** Line 2 of the Slack card. OUTBOUND for all three: Zapier's PLQ and
   *  Inlume cards read OUTBOUND too, and "identical to Zapier" wins. */
  card_label: string;
  pipeline_id: number;
  /** "Qualified" (Inlume: "Qualified 20%"). */
  booked_stage_id: number;
  /** Stages a booking may move the deal FROM. Stages only move forward
   *  (Gate A Q2): a deal anywhere else keeps its stage. */
  pre_stage_ids: readonly number[];
  /** Other pipelines whose OPEN deals the matcher also accepts (2026-11-05):
   *  the Cold Calling pipelines, where a deal sits once an SDR booked the demo
   *  by phone. The stage is never moved there (only route.pipeline_id's
   *  pre_stage_ids move). */
  extra_pipeline_ids?: readonly number[];
  /** Slack channel id the card goes to. */
  channel: string;
  slack_secret: BookingSlackSecret;
}

/** Calendly team slug (the scheduling_url's first path segment) -> company
 *  route. A slug not listed here (a personal calendar, salescanyon-ai) is
 *  `ignored` by the drain. Ids verified live against Pipedrive 2026-10-29. */
export const CALENDLY_BOOKING_ROUTES: Readonly<Record<string, BookingRoute>> = {
  "demos-example": {
    key: "outbound", label: "Outbound", card_label: "OUTBOUND",
    pipeline_id: 12, booked_stage_id: 54, pre_stage_ids: [52, 55], extra_pipeline_ids: [72],
    channel: "C0EXAMPL013", slack_secret: "SLACK_WEBHOOK_BOOKINGS_OUTBOUND",
  },
  "pelicaniq": {
    key: "plq", label: "PLQ Outbound", card_label: "OUTBOUND",
    pipeline_id: 59, booked_stage_id: 372, pre_stage_ids: [370, 371],
    channel: "C0EXAMPL016", slack_secret: "SLACK_WEBHOOK_BOOKINGS_PLQ",
  },
  "inlume": {
    key: "inlume", label: "Inlume Outbound", card_label: "OUTBOUND",
    pipeline_id: 37, booked_stage_id: 184, pre_stage_ids: [182, 183], extra_pipeline_ids: [75],
    channel: "C0EXAMPL015", slack_secret: "SLACK_WEBHOOK_BOOKINGS_INLUME",
  },
};

/** A booking is processed no sooner than this after it is received, so an
 *  agent booking's sdr_calendly_bookings row lands first (GAP-5). */
export const BOOKING_EVENT_SETTLE_SECONDS = 60;
/** Calendly-Webhook-Signature `t` may be this far in the past... */
export const CALENDLY_SIGNATURE_TOLERANCE_SECONDS = 180;
/** ...and this far in the future (clock skew). */
export const CALENDLY_SIGNATURE_FUTURE_SECONDS = 60;
/** Webhook body cap, checked before the HMAC. */
export const CALENDLY_WEBHOOK_MAX_BYTES = 65536;
/** The org webhook subscription that feeds POST /api/webhooks/calendly,
 *  managed by /api/ingest/calendly-subscription (calendlysub.ts). */
export const calendlyWebhookCallbackUrl = (env: Pick<Env, "APP_BASE_URL">): string =>
  new URL("/api/webhooks/calendly", env.APP_BASE_URL).toString();
export const CALENDLY_ORGANIZATION_URI = "https://api.calendly.com/organizations/EXAMPLEORG000001";
export const CALENDLY_WEBHOOK_EVENTS: readonly string[] = ["invitee.created", "invitee.canceled"];
/** No matching deal: Zapier's "Attention" card goes here. */
export const BOOKING_NODEAL_CHANNEL = "C0EXAMPL014";
export const BOOKING_NODEAL_SLACK_SECRET: BookingSlackSecret = "SLACK_WEBHOOK_BOOKINGS_NODEAL";
/** Pipedrive activity type key (id 8, "VIP DEMO") and the subject we write. */
export const VIP_DEMO_ACTIVITY_TYPE = "vip_demo";
export const VIP_DEMO_SUBJECT = "VIP DEMO";
/** pruneBookingEvents() deletes rows received longer ago than this. */
export const BOOKING_EVENTS_RETENTION_DAYS = 180;
/** Cap on the stored normalised payload_json. */
export const BOOKING_PAYLOAD_MAX_BYTES = 16384;
/** VIP DEMO length when Calendly sends no end time and the event type has no
 *  duration either (GAP-PROC-4). */
export const BOOKING_DEFAULT_DURATION_MINUTES = 30;
/** An open vip_demo due within this many minutes of the booking start is the
 *  same demo and is reused, never duplicated (GAP-PROC-3). */
export const BOOKING_ACTIVITY_MATCH_MINUTES = 5;
/** Domain match (R13): `limit` on the fuzzy /persons/search, then at most
 *  this many persons whose email really ends `@domain` are checked. */
export const BOOKING_DOMAIN_SEARCH_LIMIT = 10;
export const BOOKING_DOMAIN_PERSONS_MAX = 5;
/** Deal links on the booking cards point at the Pipedrive web app, never at
 *  PIPEDRIVE_API_BASE (a stub in tests, and the API host has the token). */
export const PIPEDRIVE_WEB_BASE = "https://example-co.pipedrive.com";
/** postSlackCard() gives up on Slack after this long, so a hung incoming
 *  webhook cannot hold a drained row (DEV-NOTE, clarifications). */
export const SLACK_FETCH_TIMEOUT_MS = 10_000;
/** The booking drain aborts each Calendly and Pipedrive request after this
 *  long (DEV-NOTE), so a hung upstream cannot hold a row past its lease.
 *  Stricter than PIPEDRIVE_FETCH_TIMEOUT_MS, which the other drains keep. */
export const BOOKING_FETCH_TIMEOUT_MS = 10_000;
/** A booking's sixth retryable failure is `failed`. Attempts 1-5 wait
 *  FETCH_BACKOFF_MINUTES[0..4] (1, 5, 15, 60, 360 min), ~7.4 h in all. */
export const BOOKING_MAX_ATTEMPTS = 6;
/** pruneBookingEvents() runs at most this often per isolate. */
export const BOOKING_PRUNE_INTERVAL_MINUTES = 60;
/** Booked stage id -> its Pipedrive name, for the /bookings steps text
 *  (GAP-ADM-3: the server sends the label, the SPA keeps no stage names). */
export const BOOKING_STAGE_LABELS: Readonly<Record<number, string>> = {
  54: "Qualified",
  372: "Qualified",
  184: "Qualified 20%",
};
/** /bookings list window choices (days) and the default. */
export const BOOKINGS_WINDOW_DAYS: readonly number[] = [1, 7, 30];
export const BOOKINGS_DEFAULT_DAYS = 7;
/** /bookings row cap: default and the most a `limit` may ask for. */
export const BOOKINGS_DEFAULT_LIMIT = 100;
export const BOOKINGS_MAX_LIMIT = 200;
/** Channel id -> label for the /bookings Slack column. */
export const BOOKING_SLACK_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  C0EXAMPL013: "#sdr-westpeak-client-demo-bookings",
  C0EXAMPL016: "PLQ",
  C0EXAMPL015: "Inlume",
  C0EXAMPL014: "#sdr-client-demo-booking",
};

// ── Mailbox Health Bar (spec section 7) ───────────────────────
// Thresholds live here, server-side; the SPA never repeats them (MH-UI-U-007).

/** First-scan bar per workspace (QA fix batch 3, mockup C), computed by the
 *  summary route, never in the browser. The accounts list has no total, so a
 *  workspace reading accounts shows a fixed share; analytics fills the rest by
 *  addresses read / accounts listed, below 100 until the workspace is done. */
export const MH_BAR_ACCOUNTS_PCT = 25;
export const MH_BAR_ANALYTICS_FROM_PCT = 50;

/** Every Instantly workspace mailbox health watches. A literal list because
 *  types.ts imports nothing. inlume and bryt are NOT workspaces (2026-11-02,
 *  Pedro): their mailboxes live in westpeak and get the inlu / bry lane by
 *  domain (mhlane.ts). salescanyon_ws2 is NOT watched (2026-11-02, Pedro:
 *  "forget about salescanyon ws2"); it stays a send workspace
 *  (INSTANTLY_WORKSPACES, the send-reply 404 retry). Any sweep cursor / D1
 *  row naming a workspace outside this list is ignored. */
export const MH_WORKSPACES = [
  "westpeak",
  "salescanyon",
  "pelicaniq",
] as const;
export type MhWorkspace = (typeof MH_WORKSPACES)[number];
/** MH_WORKSPACES as an SQL list literal, e.g. ('westpeak', ...), for the MH
 *  read filters: a leftover sdr_mh_* row of any other workspace is never
 *  shown. Built from the constant above, never from a request. */
export const MH_WORKSPACES_SQL = `(${MH_WORKSPACES.map((w) => `'${w}'`).join(", ")})`;

export interface MhWeights {
  bounces: number;
  spam: number;
  warmup: number;
  dns: number;
  dead_threads: number;
}
/** Must equal the mailbox_health.weights seed in migration 0029. */
export const MH_DEFAULT_WEIGHTS: Readonly<MhWeights> = Object.freeze({
  bounces: 30,
  spam: 25,
  warmup: 20,
  dns: 15,
  dead_threads: 10,
});
/** sdr_settings keys seeded by 0029. */
export const MH_WEIGHTS_SETTING = "mailbox_health.weights";
export const MH_NAME_ALIASES_SETTING = "mailbox_health.name_aliases";

/** Public DoH JSON endpoint (application/dns-json, GET only). */
export const DOH_API_BASE_DEFAULT = "https://cloudflare-dns.com/dns-query";

/** A new sweep starts at most this often. */
export const MH_SWEEP_MINUTES = 15;
/** A running sweep older than this is abandoned and a new one starts. */
export const MH_ABANDON_MINUTES = 30;
/** Tick lease on a running sweep (inside cursor_json): an overlapping tick
 *  sees it and stays out; a tick killed by a deploy frees it on expiry.
 *  > 25 calls x INSTANTLY_READ_TIMEOUT_MS, < MH_ABANDON_MINUTES. */
export const MH_SWEEP_LEASE_MINUTES = 5;
/** Complete sweeps of a workspace without a mailbox before it is removed (S1). */
export const MH_REMOVED_SWEEPS = 2;
/** Instantly calls per minute tick, all workspaces together (DoH excluded, S6). */
export const MH_CALLS_PER_TICK = 25;
/** Instantly calls per workspace per UTC day. */
export const MH_DAILY_CALLS_PER_WORKSPACE = 3000;
/** S1 (II3, code review): each workspace is read at a cadence (a multiple
 *  of MH_SWEEP_MINUTES) chosen so its projected daily calls stay at or below
 *  this share of MH_DAILY_CALLS_PER_WORKSPACE. The rest is headroom for spam
 *  lookups, batch halving and a fleet that grew since the last read. */
export const MH_BUDGET_TARGET_FRACTION = 0.8;
/** Analytics batch limits of /accounts/analytics/daily. */
export const MH_ANALYTICS_BATCH = 200;
export const MH_ANALYTICS_MAX_DAYS = 31;
/** Longest analytics request URL the reader sends (R8): 200 addresses can
 *  reach ~8 KB, past common proxy limits, so batches are packed under this. */
export const MH_ANALYTICS_URL_MAX = 6000;
/** DNS checks per tick, the DoH lookup cap behind it (R7), and record TTL. */
export const MH_DNS_PER_TICK = 20;
export const MH_DOH_LOOKUPS_PER_TICK = 60;
export const MH_DNS_TTL_HOURS = 24;
/** Per-lookup DoH timeout, and the retry delay when a DoH lookup failed
 *  (5xx, network, timeout, SERVFAIL, lookup budget spent): spec section 10. */
export const MH_DOH_TIMEOUT_MS = 3000;
export const MH_DNS_RETRY_MINUTES = 60;
/** Unresolved spam reports looked up per tick (inside the 25-call budget),
 *  and the attempts before a report is attributed without its mailbox. */
export const MH_SPAM_RESOLVE_PER_TICK = 10;
export const MH_SPAM_RESOLVE_ATTEMPTS = 3;
/** Sends in 7 days before a mailbox is rated (else unrated). */
export const MH_MIN_SENDS = 20;
/** Level thresholds: green >= 70, red < 40, yellow between. */
export const MH_GREEN_MIN = 70;
export const MH_RED_BELOW = 40;
/** A workspace not read for this long marks its cards stale. */
export const MH_STALE_MINUTES = 45;
/** History, events, guard events and alerts are pruned after this. */
export const MH_HISTORY_DAYS = 30;
/** Scored sweeps in red before the shadow bench rule fires, and the minimum
 *  gap between two would_bench events for one mailbox. */
export const MH_BENCH_RED_SWEEPS = 2;
export const MH_BENCH_EVENT_HOURS = 24;
/** Send-failure spike detector. */
export const MH_SPIKE_WINDOW_MIN = 60;
export const MH_SPIKE_MIN_ATTEMPTS = 10;
export const MH_SPIKE_FAIL_RATE = 0.3;
/** Send-stall detector. */
export const MH_STALL_HOURS = 6;
export const MH_STALL_MIN_OPEN = 3;
/** Slack digest batching. 403/404/410 are terminal after one try (A1). */
export const MH_ALERT_FLUSH_MINUTES = 15;
export const MH_ALERT_MAX_ITEMS = 10;
export const MH_ALERT_MAX_ATTEMPTS = 3;
/** Code review S5: a retried row waits min(BASE x 2^(attempt-1), MAX) min
 *  (5, 10, ...) before the next try, held in claimed_until (no migration),
 *  so the 3 attempts span a ~15 min Slack outage instead of ~3 min. */
export const MH_ALERT_RETRY_BASE_MINUTES = 5;
export const MH_ALERT_RETRY_MAX_MINUTES = 30;
/** A flush claims its rows (migration 0029) for this long. Must outlast one
 *  Slack post (SLACK_FETCH_TIMEOUT_MS) plus the settle write by a wide margin,
 *  so an overlapping tick never re-posts a row still in flight. */
export const MH_ALERT_CLAIM_LEASE_MINUTES = 5;
/** Rows one flush takes. All of them go into ONE message (10 lines shown,
 *  the rest folded into "...and N more") and are all settled together. */
export const MH_ALERT_CLAIM_LIMIT = 200;
/** Send-reply guard: the /emails/{id} fallback lookup gives up after this. */
export const MH_GUARD_LOOKUP_TIMEOUT_MS = 2500;
/** Every Instantly read aborts after this long. */
export const INSTANTLY_READ_TIMEOUT_MS = 10_000;
/** POST /api/v2/leads/add: maxItems per call (Instantly v2 OpenAPI) and the
 *  idempotency_key length cap. addLeads refuses more without calling. */
export const INSTANTLY_ADD_LEADS_MAX = 1000;
export const INSTANTLY_IDEMPOTENCY_KEY_MAX = 128;
/** D1 write shape: rows per json_each statement, statements per tick. */
export const MH_UPSERT_BATCH = 100;
export const MH_D1_STATEMENTS_PER_TICK = 150;
/** Stored text caps (PII, R16). */
export const MH_EVENT_DETAIL_MAX = 300;
export const MH_SPAM_PHRASE_MAX = 120;
/** detectSpamReport guard window (spec 5): chars looked at
 *  before a candidate phrase, words of that clause the instruction guard
 *  reads, and words right before the phrase the negation guard reads. A
 *  bounded window is what keeps the detector linear on a 100 KB body. */
export const MH_SPAM_GUARD_CHARS = 80;
export const MH_SPAM_CLAUSE_WORDS = 8;
export const MH_SPAM_NEGATION_WORDS = 3;
/** Scoring curve inputs (spec 5). Bounce health is 1.0 at or under GOOD,
 *  0.0 at or over BAD, linear between. */
export const MH_BOUNCE_GOOD_RATE = 0.01;
export const MH_BOUNCE_BAD_RATE = 0.05;
/** Days of analytics in the bounce rate, spam reports and gone threads. */
export const MH_BOUNCE_WINDOW_DAYS = 7;
export const MH_SPAM_WINDOW_DAYS = 14;
export const MH_THREADS_WINDOW_DAYS = 7;
/** Spam component: health at exactly one report (two or more = 0), and the
 *  cap on every other mailbox of a domain where one mailbox was reported. */
export const MH_SPAM_ONE_REPORT_HEALTH = 0.4;
export const MH_SPAM_SIBLING_CAP = 0.7;
/** Warmup component cap while warmup_status = -2. */
export const MH_WARMUP_STATUS_ERROR_CAP = 0.5;
/** Dead mailbox (status / warmup_status -1 or -3) and SPF+DMARC-fail domain
 *  score cap: one below MH_RED_BELOW, so always red. */
export const MH_HARD_FAIL_CAP = 39;
/** Spamhaus DBL (2026-11-02): a listed domain and every mailbox on it is
 *  capped at this HP (always red) and is a shadow-bench trigger. */
export const MH_DBL_CAP = 20;
/** DBL answer -> listing category. Only these are "listed"; 127.255.255.x is
 *  a refused / failed query (never listed), anything else is unknown. */
export const MH_DBL_CODES: Readonly<Record<string, string>> = {
  "127.0.1.2": "spam", "127.0.1.4": "phish", "127.0.1.5": "malware", "127.0.1.6": "botnet",
  "127.0.1.102": "abused legit spam", "127.0.1.103": "abused legit redirector",
  "127.0.1.104": "abused legit phish", "127.0.1.105": "abused legit malware",
  "127.0.1.106": "abused legit botnet",
};
/** Results per POST /api/ingest/mh-dbl (the host chunks a full run). */
export const MH_DBL_BATCH_MAX = 500;
/** A component falling by at least this much between sweeps is damage. */
export const MH_COMPONENT_DROP = 0.25;
/** Instantly account status of a mailbox a human paused (bench "paused"). */
export const MH_STATUS_PAUSED = 2;

// Mailbox Health read routes (src/mailboxes.ts). Paging
// defaults and caps; a bad or out-of-range query value falls back or is
// clamped, never a 400 (spec 6).
/** Domain cards per page (summary + "Show 60 more"). */
export const MH_CARDS_LIMIT = 60;
export const MH_CARDS_MAX = 200;
/** Table rows per page. */
export const MH_TABLE_LIMIT = 100;
export const MH_TABLE_MAX = 500;
/** Damage feed / actions page size. */
export const MH_EVENTS_LIMIT = 50;
export const MH_EVENTS_MAX = 200;
/** Summary feed and drill-down feed window (mockups A, D "Last 24 h"). */
export const MH_FEED_HOURS = 24;
/** Drill-down shows at most this many mailboxes (GAP-D9). */
export const MH_DRILL_MAX_MAILBOXES = 500;
/** Card sparkline length in days. */
export const MH_TREND_DAYS = 7;
/** Would-have-acted windows (days); the first default is 7. */
export const MH_ACTIONS_DAYS = [1, 7, 30] as const;
export const MH_ACTIONS_DEFAULT_DAYS = 7;
/** Sweeps scanned for a workspace's last clean read (~2 days of sweeps). */
export const MH_LAST_OK_SWEEPS = 200;

// Outbound Deck Customizer (2026-11-12, migration 0048). Limits of the upload,
// the host protocol and the load drain. The stage order follows the real
// legacy pipeline (crawl, ELV, customization, personalization), not the
// spec's draft order (implementation plan A4a).
export const CZ_MAX_ROWS = 20000;
export const CZ_MAX_RUNNING = 4;
export const CZ_HEARTBEAT_STALE_MINUTES = 30;
/** Rows per host POST /rows chunk. */
export const CZ_ROW_CHUNK = 500;
/** Leads per Instantly add call, and calls per minute tick. */
export const CZ_LOAD_CHUNK = 500;
export const CZ_LOAD_CHUNKS_PER_TICK = 4;
export const CZ_LOAD_MAX_ATTEMPTS = 6;
export const CZ_RETENTION_DAYS = 30;
export const CZ_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** The host's personalized CSV carries more columns than the input. */
export const CZ_MAX_RESULT_BYTES = 95 * 1024 * 1024;
/** A host JSON body (one rows chunk at most). */
export const CZ_MAX_HOST_JSON_BYTES = 8 * 1024 * 1024;
export const CZ_STAGES = ["crawling", "verifying", "customizing", "personalizing", "importing"] as const;
export type CzStage = (typeof CZ_STAGES)[number];

// Lead Automation, Phase 1 monitoring (2026-12-04, migration 0068, spec 5.4).
// Policy thresholds live here so the server computes every level and the SPA
// never duplicates them. Phase 2 engine constants land with 0069.
/** No heartbeat for this long => a running run is shown as stalled. */
export const LA_STALL_MINUTES = 30;
/** A stalled external run is settled failed / reporter_silent after this. */
export const LA_SILENT_FAIL_HOURS = 6;
/** Campaign leads_left older than this is shown as unknown stock. */
export const LA_STOCK_STALE_MINUTES = 120;
/** Runs and their events are pruned after this many days (never running). */
export const LA_RUN_RETENTION_DAYS = 180;
/** BuiltWith Pro primary technologies per period (verified probe, AD-7).
 *  sdr_settings lead_automation.bw_tech_limit overrides it. */
export const LA_TECH_SLOT_LIMIT = 190;
/** Phase flag (AD-10): the Phase 2 engine is available only when the Worker
 *  secret LA_ENGINE_AVAILABLE is exactly "1". Default false everywhere, so
 *  enabling / disabling needs no code deploy. */
export function laEngineAvailable(env: Pick<Env, "LA_ENGINE_AVAILABLE"> | null | undefined): boolean {
  return env?.LA_ENGINE_AVAILABLE === "1";
}
/** Slack alert attempts before alert_state goes dead. */
export const LA_ALERT_MAX_ATTEMPTS = 5;
/** Largest accepted POST /api/ingest/lead-load-run body. */
export const LA_INGEST_MAX_BYTES = 65536;
/** Largest counter an ingest report may carry (spec 4.1 counts.*). */
export const LA_COUNT_MAX = 10_000_000;
/** Bounce rate (percent) at or above which a campaign is flagged / its rule
 *  auto-disables (spec 5.4). */
export const LA_BOUNCE_DISABLE_PCT = 8;
/** The 24h bounce rate is judged only from this many sends (AD-2, replaces
 *  the spec's LA_BOUNCE_MIN_CONTACTED). */
export const LA_BOUNCE_MIN_SENT_24H = 300;

// Lead Automation, Phase 2 engine (2026-12-04, migration 0069, spec 5.4 with
// the plan's AD-2/AD-5 changes). Dark until the LA_ENGINE_AVAILABLE secret is "1" and the
// engine is switched on in sdr_settings.
/** The 18 demo countries a rule may target (ISO codes, GB not UK). */
export const LA_DEMO_COUNTRIES = [
  "US", "CA", "GB", "IE", "FR", "DE", "NL", "BE", "LU",
  "AT", "CH", "DK", "SE", "NO", "FI", "ES", "PT", "IT",
] as const;
/** Leads from these countries skip the English-site check (AD-5). */
export const LA_ENGLISH_COUNTRIES = ["US", "CA", "GB", "IE"] as const;
/** Instantly campaign statuses that mean auto-paused: Unhealthy, Bounce
 *  protect, Suspended. Such a campaign auto-disables its rule. */
export const LA_AUTO_PAUSED_STATUSES: readonly number[] = [-1, -2, -99];
/** Most leads one run may load. */
export const LA_RUN_MAX_LEADS = 2000;
/** Minimum gap between two automatic runs of one rule. */
export const LA_RULE_COOLDOWN_MIN = 60;
/** Failed runs in a row before a rule auto-disables. */
export const LA_MAX_CONSECUTIVE_FAILURES = 3;
/** ELV bulk wait wall, same as the leadgen host's BULK_WAIT_S. */
export const LA_ELV_WAIT_MINUTES = 25;
/** M1: addresses one rule may send to ELV per Pacific day =
 *  daily_cap x this. The sdr_settings key below overrides the multiplier. */
export const LA_ELV_CEILING_X = 3;
export const LA_ELV_CEILING_KEY = "lead_automation.elv_ceiling_x";
/** M2: wall clock of one run's pulling stage. Past it the run
 *  moves on with what it pulled, or fails source_exhausted. */
export const LA_PULL_MAX_MINUTES = 45;
/** m3: deadline of one leads/add chunk (up to LA_LOAD_CHUNK
 *  leads); well under the lease, which is renewed before each chunk. */
export const LA_LOAD_TIMEOUT_MS = 60_000;
/** Retries of one retryable upstream call before the stage fails. */
export const LA_STAGE_MAX_ATTEMPTS = 5;
/** Non-uploaded lg_la_leads rows are pruned after this (uploaded kept). */
export const LA_CANDIDATE_RETENTION_DAYS = 90;
/** ENG-INT-039 (task 25): a run adopts its rule's leftover `verified` leads
 *  from earlier finished runs when ELV verified them at most this many days
 *  ago. Older leftovers wait for the LA_CANDIDATE_RETENTION_DAYS prune. */
export const LA_ADOPT_MAX_AGE_DAYS = 7;
/** Most leftover leads one run reads (and re-checks) for adoption. */
export const LA_ADOPT_SCAN_MAX = 4000;
/** MX lookups per minute tick (DoH). Below MH_DOH_LOOKUPS_PER_TICK because
 *  both share the minute cron's subrequest budget (R-9). */
export const LA_DNS_LOOKUPS_PER_TICK = 40;
/** Homepage language probes per minute tick (AD-5, 5 s each, R-5). */
export const LA_SITE_PROBES_PER_TICK = 10;
/** One homepage probe's whole deadline, redirects included (AD-5). */
export const LA_SITE_PROBE_TIMEOUT_MS = 5000;
/** Bytes of the homepage body read before the probe stops (AD-5). */
export const LA_SITE_PROBE_MAX_BYTES = 65536;
/** Redirect hops a homepage probe follows (each one re-checked, SSRF). */
export const LA_SITE_PROBE_MAX_REDIRECTS = 3;
/** Generic User-Agent of the homepage probe: no product, host or contact. */
export const LA_SITE_PROBE_USER_AGENT = "Mozilla/5.0 (compatible; site-language-check/1.0)";
/** Leads per Instantly addLeads() chunk. */
export const LA_LOAD_CHUNK = 500;
/** addLeads() chunks one run sends per minute tick at most (task 21): each
 *  call can take up to the Instantly timeout, inside the tick's lease. */
export const LA_LOAD_CHUNKS_PER_TICK = 2;
/** Non-uploaded lg_la_leads rows deleted per prune pass (task 21). */
export const LA_PRUNE_BATCH = 500;
/** UTC minute of the hour the prune pass runs on (once an hour is enough
 *  for a 90-day retention, and keeps the other 59 ticks query-free). */
export const LA_PRUNE_MINUTE = 17;
/** Engine run lease (task 18): a tick holds a run this long and renews it
 *  after each upstream call; an expired lease is reclaimed by a later tick. */
export const LA_ENGINE_LEASE_MS = 120_000;
/** Engine runs advanced per minute tick at most (one stage step each). */
export const LA_ENGINE_RUNS_PER_TICK = 3;
/** No new run step starts this long after the tick began (lease headroom). */
export const LA_ENGINE_TICK_BUDGET_MS = 25_000;
/** Enabled rules evaluated per minute tick at most (oldest check first). */
export const LA_EVAL_RULES_PER_TICK = 50;
/** The 24h bounce figure is re-read from Instantly at most this often. */
export const LA_BOUNCE_REFRESH_MIN = 30;
/** A stored 24h bounce figure older than this is unknown (no trigger). */
export const LA_BOUNCE_STALE_MIN = 90;
/** BuiltWith pages pulled per run per tick at most (task 19). Each page
 *  renews the lease first, so 2 x the 45 s page deadline fits the lease. */
export const LA_PULL_PAGES_PER_TICK = 2;
/** Pulling stops once the run holds this % of its goal as candidates:
 *  MX / language / ELV reject many later. Measured strict-ok yield on our
 *  leads is 36-50% (Pelican Lead411 2,781/7,715; BuiltWith 452/909), so
 *  125% left most runs partial. Worst case goal 2,000 -> 5,000 + one page
 *  (<= BUILTWITH_PAGE_MAX_ROWS) = 7,000 <= ELV_UPLOAD_MAX_EMAILS. */
export const LA_PULL_TARGET_PCT = 250;
/** Verifying (task 20): a tick's MX lookups / site probes count as an
 *  outage (stage retry) only when > half failed AND at least this many did,
 *  so one broken domain at the tail cannot retry the whole run to death. */
export const LA_VERIFY_MASS_FAIL_MIN = 3;
/** Probes of one site that failed in transit (timeout / network / 5xx)
 *  before the lead is excluded language_unknown; earlier ones retry it. */
export const LA_SITE_PROBE_TRIES = 3;
/** Candidate rows per json_each INSERT (D1 statement / row size headroom). */
export const LA_CANDIDATE_INSERT_CHUNK = 250;
/** Production BuiltWith MCP endpoint (BUILTWITH_MCP_BASE overrides). */
export const BUILTWITH_MCP_BASE_DEFAULT = "https://api.builtwith.com/mcp";
/** One list-api page. A META page of a big technology can take tens of
 *  seconds; the deadline is handed to fetch() so a hung socket is released. */
export const BUILTWITH_FETCH_TIMEOUT_MS = 45_000;
/** Rows read from one list-api page (a page is ~ a few hundred). */
export const BUILTWITH_PAGE_MAX_ROWS = 2000;
/** Production EmailListVerify API (ELV_API_BASE overrides). */
export const ELV_API_BASE_DEFAULT = "https://api.emaillistverify.com";
/** Deadline of one ELV call (upload, progress or download). A bulk upload
 *  of a full run is a few hundred KB; the host uses 300 s with no Worker cap. */
export const ELV_FETCH_TIMEOUT_MS = 60_000;
/** Most addresses in one ELV bulk upload (a run loads <= LA_RUN_MAX_LEADS;
 *  the headroom covers leads ELV will reject: LA_PULL_TARGET_PCT of the
 *  largest goal + one BuiltWith page). */
export const ELV_UPLOAD_MAX_EMAILS = 7500;
/** Largest result file read; anything bigger is elv_bad_response. */
export const ELV_RESULT_MAX_BYTES = 5_000_000;
