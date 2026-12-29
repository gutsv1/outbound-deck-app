import { handleActivityGuard, handleReplyGuard } from "./replyguard";
import { runColdCallSync } from "./coldcalldeals";
import { handleDemosTrend, handleDemosTrendSync, runDemoSync } from "./demotrend";
import { handleReplySlaIngest, runSendNowTick, runSlaTick, closeOrphanedAnswered, settleStaleAndNegative, reconcileOverdue, reconcileFreshNow, writeResyncCursor, clearResyncCursor } from "./replysla";
import { handleBookDemo } from "./bookdemo";
import { handleCalendlyWebhook } from "./calendlyhook";
import { handleCalendlySubscription } from "./calendlysub";
import { probeMailgun } from "./mailgun";
import { handleSendReply } from "./sendreply";
import { runCallTaskReassign } from "./reassign";
import { runEarlyHeldFix } from "./earlyheld";
import { runFunnelSync } from "./funnelsync";
import { handleAbArmMessages, handleAbTestCreate, handleAbTestEnd, handleAbTestGet, handleAbTestsList, runAbSnapshots } from "./abtests";
import { handleMailboxPerformance, runEaccountFill } from "./mbxperf";
import { COLD_CRON, handleColdCampaigns, handleColdSample, handleColdSync, runColdSync } from "./coldcampaigns";
import { runCallRule } from "./callrule";
import { runKeyGuard } from "./keyguard";
import { runMailboxHealthSweep } from "./mhsweep";
import type { Env, SdrUser } from "./types";
import { handleRetiredCallIngest, pruneRejections } from "./ingest";
import { handleSdrEventIngest } from "./sdrevents";
import {
  handleDealDetail,
  handleDealsCycles,
  handleDealsDrift,
  handleDealsOverview,
} from "./sdrdeals";
import { handleReconcileRun, runSdrReconcile } from "./reconcile";
import { LD_AUDIT_CRON, runDailyLeadAudit, handleLeadAuditReport } from "./ldaudit";
import { handleAuditBackfill, handleAuditList, handleAuditMode, handleAuditRetryFailed, runIntentAudit } from "./audit";
import { handleSla } from "./sla";
import { handleAiKbCreate, handleAiKbDelete, handleAiKbUpdate, handleAiResponderGet, handleAiResponderSettings } from "./airesponder";
import { handleUsersList, handleUserSetRole, handleUserSetPerm, handlePermAudit, handleMyPermissions, handleUserRemove, can, pageForApi } from "./users";
import { handleScheduleCreate, handleScheduleList, handleScheduleUpdate, dispatchScheduledReplies, handleLeadDashboardState, handleLeadDashboard, handleLeadDashboardType, handleLeadDashboardTag, handleLeadThread, handleLeadDashboardReply, handleLeadDraftGet, handleLeadDraftsPoll, handleLeadDraftRedraft, handleLeadDashboardPd, handleLeadDashboardPdSync, handleLeadAttachUpload, handleLeadAttachDownload, handleLeadAttachInit, handleLeadAttachPart, handleLeadAttachComplete, handleLeadAttachAbort, handleLeadSenders } from "./leaddashboard";
import { handleMhDblIngest } from "./mhdbl";
import { handleLeadGateIngest } from "./obgate";
import { handleLeadSourcesIngest } from "./leadsources";
import { handleLeadSourceScoreboard } from "./leadsourcescore";
import { handleLeadAutomationRun, handleLeadAutomationRuns, handleLeadAutomationSummary } from "./laapi";
import {
  handleEngineSwitch, handleRuleCreate, handleRuleDelete, handleRuleDisable, handleRuleEnable, handleRuleRun,
  handleRuleUpdate,
} from "./larules";
import { API_PREFIX, handleLeadsApiIngest } from "./czapi";
import { handleCustomizerIngest } from "./czingest";
import { handleLeadLoadRunIngest, runLeadAutomationSweep } from "./laruns";
import { runLeadAutomationEngine } from "./laengine";
import {
  handleCustomizerCancel, handleCustomizerDownload, handleCustomizerJob, handleCustomizerList, handleCustomizerRequeue,
  handleCustomizerUpload,
} from "./customizer";
import { handleCustomizerApprove, handleCustomizerRowEdit, handleCustomizerRows } from "./czreview";
import { pruneCustomizer, runCustomizerLoad } from "./czload";
import { handleCustomizerCampaigns, handleCustomizerLoad, handleCustomizerStep1 } from "./czloadapi";
import { handleLeadgenIngest, handleLeadgenSettingsIngest } from "./leadgen";
import { handleDirectiveSend, handleDirectivesList } from "./directives";
import { AUDIT_CRON, RECONCILE_CRON } from "./types";
import { runBookingDrain } from "./bookingflow";
import { runAeReminders } from "./aereminders";
import { handleAeRemindersList } from "./aeremindersadmin";
import { handleAiDraftIngest, runAiDraftDrain } from "./aidraft";
import { handleBookingRetry, handleBookingsList } from "./bookingsadmin";
import { handleBookingsAudit } from "./bookingsaudit";
import { runOrphanCheck } from "./orphancheck";
import { runDupMerge } from "./dupmerge";
import {
  bearerOk, handleDailyReportIngest, handleLeadContactedClaim, handleLeadContactedText,
  handleReportsBookings, handleReportsDaily, handleReportsTrend,
} from "./reports";
import { handleFunnel, handleFunnelOverride, handleFunnelSync } from "./funnelroutes";
import { handleColdCallWeek } from "./callweek";
import { handleCallStatsIngest } from "./callstats";
import { handleColdCalling, handleCallsBySdrIngest } from "./callsbysdr";
import {
  handleMailboxActions, handleMailboxDomain, handleMailboxDomains, handleMailboxes, handleMailboxEvents, handleMailboxTable,
} from "./mailboxes";
import { blocklistExport, exportBearerOk, handleBlocklistAdd, handleBlocklistDelete, handleBlocklistExport, handleBlocklistList } from "./obblock";
import { handleCampaigns } from "./obcampaigns";
import { handleKeywordCreate, handleKeywordUpdate, handleKeywordsList } from "./obkeywords";
import { getSessionUser, handleLogout } from "./auth";
import { handleHealth } from "./health";
import { handleStatus } from "./status";
import { handleAgents, handleNudge, runFleetSampling } from "./agents";
import { handleListClients } from "./clients";
import { renderSignIn } from "./authpage";
import { securityHeaders } from "./security";
import { handleGoogleCallback, handleGoogleStart, safeNext } from "./google";
import {
  handleCreateInvite,
  handleInvitePage,
  handleListInvites,
  handleRevokeInvite,
} from "./invites";

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(init.headers || {}),
    },
  });
}

/** Methods that change nothing; every other method on a session route is
 *  a write (CR-7). */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** CR-7: a state-changing request carrying a session cookie must come from
 *  this Worker's own pages. SameSite=Lax alone is not enough: every other
 *  host on the same parent domain is SAME-SITE to this one, so a page there
 *  (an XSS on a sibling app, a landing page) can auto-submit a text/plain
 *  form to POST /api/directives with the admin's cookie attached.
 *  - `Origin` present: it must be this request's own origin (the host the
 *    browser addressed) or APP_BASE_URL's. `null` (sandboxed frames,
 *    privacy redirects) is refused.
 *  - no `Origin` but `Sec-Fetch-Site`: it must say `same-origin`.
 *  - neither: not a browser (curl, the DEPLOY.md runbook calls), which
 *    holds its own cookie on purpose -- allowed. Every current browser
 *    sends Origin on a cross-origin POST/PUT/DELETE, form posts included,
 *    so this is not a hole a forging page can use. */
function sameOriginWrite(request: Request, url: URL, env: Env): boolean {
  if (SAFE_METHODS.has(request.method)) return true;
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    if (origin === url.origin) return true;
    try {
      return origin === new URL(env.APP_BASE_URL).origin;
    } catch {
      return false;
    }
  }
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null || site === "same-origin";
}

/** F125: the SPA shell is never stored, so Back after Sign out or expiry
 *  cannot paint a signed-in screen from cache (no-store also keeps the page
 *  out of most browsers' back/forward cache; app.js's pageshow handler
 *  covers the rest). Only HTML: JS, CSS and other assets keep the Workers
 *  Assets headers. A 304 has no Content-Type, so a navigation revalidating a
 *  shell cached before this change is judged by its Accept header. */
function shellNoStore(request: Request, res: Response): Response {
  const html = res.status === 304
    ? (request.headers.get("Accept") ?? "").includes("text/html")
    : (res.headers.get("Content-Type") ?? "").startsWith("text/html");
  if (!html) return res;
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  return out;
}

function crossOrigin(): Response {
  return json({ ok: false, error: "cross_origin" }, { status: 403 });
}

// The scaffold's `notImplemented()` is gone: /api/health was the last route
// still answering 501, so the helper had no caller left. Every route in this
// file now resolves to a real handler.

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // ── Dashboard → Outbound Deck ingest ──────────────────────────────────────
      // Bearer-gated on OUTBOUND_DECK_INGEST_TOKEN, NOT session-gated -- the
      // caller is the Laravel dashboard, not a browser.
      //
      // THESE THREE ROUTES MUST STAY ABOVE THE /api/ SESSION GATE BELOW.
      // Registered after it, every ingest POST answers 401, the whole feature
      // silently never works, and the symptom reads as an auth
      // misconfiguration rather than a routing bug (R-3). Pinned by
      // INGEST-U-001. Matched on PATH ALONE, not path+method, so a non-POST
      // gets the handler's own 405 instead of falling through to the gate's
      // 401 -- which would misreport the problem in exactly the same way.
      // The call ingest (conversion + transcript) was retired 2026-11-03 and
      // answers 410 Gone, still above the gate so a stray sender is told why.
      if (path === "/api/ingest/conversion") {
        return await handleRetiredCallIngest("conversion", env);
      }
      if (path === "/api/ingest/transcript") {
        return await handleRetiredCallIngest("transcript", env);
      }
      // The SDR agents' hop. Same bearer, same placement, same
      // path-only match, for the same reasons (SDR-U-001/002).
      if (path === "/api/ingest/sdr-event") {
        return await handleSdrEventIngest(request, env);
      }
      // The agents' pre-send check: same bearer, same placement.
      if (path === "/api/ingest/reply-guard") {
        return await handleReplyGuard(request, env);
      }
      if (path === "/api/ingest/activity-guard") {
        return await handleActivityGuard(request, env);
      }
      if (path === "/api/ingest/book-demo") {
        return await handleBookDemo(request, env);
      }
      if (path === "/api/ingest/send-reply") {
        return await handleSendReply(request, env);
      }
      // The webhook listener's reply hop (2026-10-28): the listener posts each
      // Instantly reply here for warm classification + a deadline + an
      // immediate lane ping. Same bearer, same placement above the gate.
      if (path === "/api/ingest/reply-sla") {
        return await handleReplySlaIngest(request, env);
      }
      // The JetHatch drafting agent's callback (AI reply drafts): its OWN
      // bearer (AIDRAFT_INGEST_TOKEN), which opens this route and no other.
      if (path === "/api/ingest/ai-draft") return await handleAiDraftIngest(request, env);
      // The leadgen processing host's loader snapshots: its own bearer
      // (LEADGEN_INGEST_TOKEN), same placement above the session gate.
      if (path === "/api/ingest/leadgen") {
        return await handleLeadgenIngest(request, env);
      }
      // Outbound Deck Customizer host pull protocol (2026-11-12): claim, input,
      // progress, rows, result, complete. Same bearer (LEADGEN_INGEST_TOKEN),
      // matched by PREFIX, above the session gate.
      if (path.startsWith("/api/ingest/customizer/")) {
        return await handleCustomizerIngest(request, env);
      }
      // Outbound Deck Customizer machine queue (2026-12-04): create, status,
      // result and cancel for the Leads API service. Its OWN bearer
      // (LEADS_API_INGEST_TOKEN) so an external-facing service never holds
      // LEADGEN_INGEST_TOKEN, which can also push leadgen snapshots and touch
      // any running job. Same placement above the session gate, matched on
      // PREFIX alone so a wrong method gets the handler's 405, not a 401.
      if (path.startsWith(API_PREFIX)) {
        return await handleLeadsApiIngest(request, env);
      }
      // Outbound block list export for the sourcing jobs (slice 1): a GET
      // carrying a Bearer is judged on LEADGEN_INGEST_TOKEN alone (fails
      // closed, 401); without one it falls through to the session gate.
      if (path === "/api/outbound/blocklist/export" && request.method === "GET" && request.headers.has("Authorization")) {
        if (!exportBearerOk(request, env)) return json({ ok: false, error: "unauthorized" }, { status: 401 });
        return await blocklistExport(env, url);
      }
      // Spamhaus DBL lookups from the leadgen host (2026-11-02): GET = the
      // domains to check, POST = one chunk of answers. Same bearer
      // (LEADGEN_INGEST_TOKEN), same placement above the session gate.
      if (path === "/api/ingest/mh-dbl") {
        return await handleMhDblIngest(request, env);
      }
      // Lead quality gate state from the leadgen host (2026-11-02):
      // POST only, same bearer (LEADGEN_INGEST_TOKEN), above the gate.
      if (path === "/api/ingest/lead-gate") {
        return await handleLeadGateIngest(request, env);
      }
      // Lead source mix (Store Leads vs BuiltWith) from the leadgen host
      // (2026-11-03). Same bearer (LEADGEN_INGEST_TOKEN), above the gate.
      if (path === "/api/ingest/lead-sources") {
        return await handleLeadSourcesIngest(request, env);
      }
      // Lead Automation run ledger (2026-12-04, spec 4.1): every lead-load
      // run reported by the leadgen host. Same bearer (LEADGEN_INGEST_TOKEN).
      if (path === "/api/ingest/lead-load-run") return await handleLeadLoadRunIngest(request, env);
      // Reports center (2026-11-03): the daily Lead Contacted
      // numbers from the leadgen host, and the once-only Slack claim. Same
      // bearer (LEADGEN_INGEST_TOKEN). A GET of the text WITH a bearer is
      // judged on it alone; without one it falls through to the session gate.
      // Dialer stats (2026-11-13): machine push, bearer CALL_STATS_TOKEN.
      // SDR Cold Calling report (2026-11-26): per-SDR push, same bearer.
      if (path === "/api/ingest/sdr-call-stats") {
        return await handleCallsBySdrIngest(request, env);
      }
      if (path === "/api/ingest/call-stats") {
        return await handleCallStatsIngest(request, env);
      }
      if (path === "/api/ingest/daily-report") {
        return await handleDailyReportIngest(request, env);
      }
      if (path === "/api/reports/lead-contacted/claim") {
        return await handleLeadContactedClaim(request, env, url);
      }
      if (path === "/api/reports/lead-contacted" && request.method === "GET" && request.headers.has("Authorization")) {
        if (!bearerOk(request, env)) return json({ ok: false, error: "unauthorized" }, { status: 403 });
        return await handleLeadContactedText(env, url);
      }
      if (path === "/api/ingest/leadgen/settings") {
        return await handleLeadgenSettingsIngest(request, env);
      }
      // The Calendly org webhook subscription (go-live 2026-10-29): GET lists,
      // POST ensures ours exists, DELETE is the rollback. The PAT lives only in
      // the Worker, so this is the only place it can be managed. Same bearer,
      // same placement above the session gate.
      if (path === "/api/ingest/calendly-subscription") {
        return await handleCalendlySubscription(request, env);
      }
      // Calendly booking webhook (2026-10-29): authenticated by the Calendly
      // signature alone, no session and no bearer. Above the session gate
      // (else 401, CALHOOK-U-010) and above the CR-7 cross-origin check
      // (Calendly is a server; HOOK-RT-018). Path-only match, so a GET gets
      // the handler's 405. A D1 throw falls to the 500 below, so Calendly
      // retries.
      if (path === "/api/webhooks/calendly") {
        return await handleCalendlyWebhook(request, env);
      }

      // MCP server (2026-11-08): bearer = a personal obd_ token (src/mcptokens.ts),
      // not a session, so it sits above the session gate and its cross-origin
      // check. Tools are GETs dispatched through apiRouter below as the token's
      // owner -- read-only by construction (src/mcp.ts).
      if (path === "/mcp" || path === "/mcp/") {
        return await handleMcp(request, env, (req, u, who) => apiRouter(req, env, ctx, u, who));
      }

      // ── Public: Google SSO ────────────────────────────────────────────────
      // Above the gate by necessity -- these routes are how a session is
      // obtained in the first place (§4.10).
      if (path === "/auth/google/start") {
        return await handleGoogleStart(request, env);
      }
      if (path === "/auth/google/callback") {
        return await handleGoogleCallback(request, env);
      }

      // Logout is self-authenticating: it carries the cookie it destroys, so
      // it sits above the gate and is idempotent for an already-dead session.
      if (path === "/api/auth/logout" && request.method === "POST") {
        // CR-7: a forged logout is a nuisance, not a breach -- refused all the same.
        if (!sameOriginWrite(request, url, env)) return crossOrigin();
        return await handleLogout(request, env);
      }

      // ── Public: invite accept page ────────────────────────────────────────
      // Server-rendered because the token must be resolved BEFORE anything is
      // shown: a valid token names the inviter and client, an
      // invalid/expired/consumed one renders "This invite is no longer valid"
      // with no Google button at all (E2E-010). A static asset could not make
      // that distinction.
      const inviteMatch = path.match(/^\/invite\/([A-Za-z0-9_-]+)$/);
      if (inviteMatch) {
        return await handleInvitePage(env, inviteMatch[1]);
      }

      // ── Public: the sign-in page ────────────────────────────────────────
      // Server-rendered from the same template refuse() uses, so there is ONE
      // sign-in card in the product rather than a server copy and a
      // JavaScript copy that drift. The SPA sends an unauthenticated visitor
      // here; a refused one is already looking at it.
      if (path === "/signin" && request.method === "GET") {
        // F109: where the expired session was, if it is a safe local path.
        return renderSignIn(url.searchParams.get("error"), safeNext(url.searchParams.get("next")));
      }

      // ── Public: health ────────────────────────────────────────────────────
      // Deliberately NOT session-gated. §4.3-§4.6 each say "session-gated" in
      // so many words and §4.8 says "admin only"; §4.11 says neither, and the
      // deploy smoke check (DEPLOY.md) has to read it before any human can
      // sign in.
      //
      // Task 11 CONFIRMED the placement and split the PAYLOAD instead: the
      // queue depths ARE too revealing to serve anonymously, so an anonymous
      // caller gets liveness only and every number requires a session. The
      // reasoning is in src/health.ts. getSessionUser() is resolved here, and
      // a null result is a QUIETER payload, never a 401 -- a smoke check
      // cannot tell a 401 from a dead Worker.
      // ── Public: shared-file download links ──────────────────────────────
      // The Lead Responses composer shares files as unguessable capability
      // URLs because Instantly's reply API cannot attach them. The recipient
      // opens this from their inbox with no Outbound Deck session, so it must sit
      // BEFORE the /api session gate — the 36-hex token IS the credential.
      if (path.startsWith("/f/") && request.method === "GET") {
        const fparts = path.split("/").filter(Boolean);
        if (fparts.length >= 2 && /^[a-f0-9]{36}$/.test(fparts[1])) {
          return await handleLeadAttachDownload(env, fparts[1], fparts.length > 2 ? decodeURIComponent(fparts.slice(2).join("/")) : "");
        }
        return new Response("Not found", { status: 404 });
      }

      if (path === "/api/health" && request.method === "GET") {
        return await handleHealth(env, await getSessionUser(request, env));
      }

      // ── Everything else under /api requires a session ─────────────────────
      if (path.startsWith("/api/")) {
        // CR-7: before the session is even read. Covers every write below --
        // directives, the audit mode switch and backfill, the reconcile run,
        // the nudge, invite create/revoke -- and any route added later. The
        // bearer-gated ingest routes above are not browser routes.
        if (!sameOriginWrite(request, url, env)) return crossOrigin();
        const user = await getSessionUser(request, env);
        if (!user) return json({ ok: false, error: "unauthenticated" }, { status: 401 });
        // `return await`, here and on every handler above (F73): a bare
        // `return promise` leaves the try before the handler settles, so an
        // async throw would skip the JSON 500 below and reject fetch().
        return await apiRouter(request, env, ctx, url, user);
      }

      // ── Static SPA shell (the app) ───────────────────────────────────
      // A real asset wins. Anything else a BROWSER asked for is a deep link
      // into the SPA -- /deals, /deals/:id, /invites -- and
      // must be answered with the shell, which then routes client-side.
      // Without this, opening the app anywhere but "/" 404s, and so does
      // every reload of a filtered list (E2E-002 reloads a ?q= URL).
      //
      // Narrow on purpose: GET only, and only when the caller accepts HTML.
      // A missing .png or a mistyped /api path still 404s as itself rather
      // than being handed an HTML page it cannot parse.
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404 || request.method !== "GET") return shellNoStore(request, asset);
      if (!(request.headers.get("Accept") ?? "").includes("text/html")) return asset;
      return shellNoStore(request, await env.ASSETS.fetch(new Request(new URL("/", url).toString())));
    } catch (err) {
      return json(
        { ok: false, error: "server_error", detail: String(err).slice(0, 200) },
        { status: 500 },
      );
    }
  },

  // Cron ticks (wrangler.toml [triggers]). The minute tick used to drain
  // sdr_fetch_queue (call transcripts/recordings) and the Pipedrive Demo Held
  // queue; both went with the call ingest on 2026-11-03.
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    // ── Nightly reconcile ──────────────────────────────────
    // Dispatched on the CRON STRING: the minute cron keeps its three jobs
    // below untouched, and only the 03:00 slot reconciles. Its own waitUntil
    // and its own try/catch, for the reasons the fleet-sampling comment
    // gives -- nothing here may slow or kill the minute jobs. Returns early
    // so the nightly tick does not also run the minute jobs; those get their
    // own tick sixty seconds later either way.
    if (controller.cron === RECONCILE_CRON) {
      ctx.waitUntil(
        (async () => {
          try {
            await runSdrReconcile(env);
          } catch (err) {
            console.warn("sdr reconcile failed:", String(err).slice(0, 200));
          }
        })(),
      );
      // Customizer 30-day prune (2026-11-12): its own waitUntil and
      // try/catch, so it can neither slow nor kill the reconcile.
      ctx.waitUntil(
        (async () => {
          try {
            await pruneCustomizer(env, new Date(controller.scheduledTime));
          } catch (err) {
            console.warn("sdr customizer prune failed:", String(err).slice(0, 200));
          }
        })(),
      );
      return;
    }

    // ── Intent audit ──────────────────────────────────────
    // The same shape as the reconcile above, for the same reasons:
    // dispatched on the cron string, its own waitUntil, its own try/catch,
    // and an early return. The */10 slot fires alongside a minute tick at
    // :00/:10/..., as a SEPARATE invocation with its own cron string -- so
    // returning here loses nothing, and the audit never rides the minute
    // tick, where it would share the minute jobs' subrequest budget.
    // runIntentAudit() is written never to throw; this is the belt.
    // ── Cold Emailing Campaigns (2026-11-06) ─────────────────────────────
    // Its OWN cron string and invocation: the first run inside the */10
    // audit slot was cut off (that slot already carries the audit, funnel
    // and A/B work). Same shape: own waitUntil, own try/catch, early return.
    // ── Daily Lead Responses audit (2026-12-24) ──────────────────────────
    // 14:00 UTC = 06:00 America/Vancouver. Its own cron string and waitUntil;
    // walks every row of sdr_reply_deadlines, corrects only safe cases, stores
    // the run in sdr_ld_audit and pings Slack when it fails or finishes.
    if (controller.cron === LD_AUDIT_CRON) {
      ctx.waitUntil(
        (async () => {
          try {
            await runDailyLeadAudit(env);
          } catch (err) {
            console.warn("daily lead audit failed:", String(err).slice(0, 200));
          }
        })(),
      );
      return;
    }

    if (controller.cron === COLD_CRON) {
      ctx.waitUntil(
        (async () => {
          try {
            await runColdSync(env);
          } catch (err) {
            console.warn("cold campaigns sync failed:", String(err).slice(0, 200));
          }
        })(),
      );
      // 2026-11-10 Demos over time: Pipedrive VIP DEMO mirror, its own
      // waitUntil in this slot (gated inside demotrend.ts). Never throws.
      ctx.waitUntil(
        (async () => {
          try {
            await runDemoSync(env, new Date(controller.scheduledTime));
          } catch (err) {
            console.warn("demo trend sync failed:", String(err).slice(0, 200));
          }
        })(),
      );
      return;
    }

    if (controller.cron === AUDIT_CRON) {
      ctx.waitUntil(
        (async () => {
          try {
            await runIntentAudit(env);
          } catch (err) {
            console.warn("intent audit failed:", String(err).slice(0, 200));
          }
          try {
            await runCallTaskReassign(env);
          } catch (err) {
            console.warn("call-task reassign failed:", String(err).slice(0, 200));
          }
          try {
            await runEarlyHeldFix(env);
          } catch (err) {
            console.warn("early-held fix failed:", String(err).slice(0, 200));
          }
          // 2026-11-03 Full Funnel: Demos Held / Won Deals from Pipedrive,
          // at most hourly, budget-gated, GET-only. Never throws; belt anyway.
          try {
            await runFunnelSync(env);
          } catch (err) {
            console.warn("funnel sync failed:", String(err).slice(0, 200));
          }
          // 2026-11-04 A/B Tests (sc-00001): today's snapshot per arm, at
          // most hourly, budget-claimed, Instantly read-only. Never throws.
          try {
            await runAbSnapshots(env);
          } catch (err) {
            console.warn("ab-tests snapshots failed:", String(err).slice(0, 200));
          }
          // 2026-10-28 reply-SLA tick: flip past-deadline open rows to
          // overdue + alert Slack. Own try/catch, same belt as the audit.
          try {
            // Schedule Send: dispatch anything due, through the same send
            // pipeline the Send button uses (claim-then-send, so overlapping
            // cron runs cannot double-send).
            try {
              await dispatchScheduledReplies(env, new Date());
            } catch (err) {
              console.warn('schedule dispatch failed:', String(err).slice(0, 200));
            }
            await runSlaTick(env);
            // Overdue accuracy (2026-11-30): orphans from recorded sends,
            // negatives/stale buckets, then reconcile against Instantly so a
            // reply sent outside Outbound Deck closes its row. Each is bounded and
            // never throws into the tick.
            await closeOrphanedAnswered(env);
            await settleStaleAndNegative(env);
            await reconcileOverdue(env);
          } catch (err) {
            console.warn("reply-sla tick failed:", String(err).slice(0, 200));
          }
          // 2026-11-05 orphan check: Interested replies / no_deal bookings
          // with no open Pipedrive deal -> the no-deal channel, once. Runs
          // only in the :00 and :30 slots (orphanSlot). Never throws.
          try {
            await runOrphanCheck(env, new Date(controller.scheduledTime));
          } catch (err) {
            console.warn("orphan check failed:", String(err).slice(0, 200));
          }
          // 2026-11-16 duplicate-deal merge: Adam's repeat-reply duplicates
          // (same email, same pipeline, both open) merged into one deal. Same
          // :00/:30 slot, its own try/catch so it can never break the orphan
          // check. DUP_MERGE=off|shadow. Never throws.
          try {
            await runDupMerge(env, new Date(controller.scheduledTime));
          } catch (err) {
            console.warn("dup merge failed:", String(err).slice(0, 200));
          }
          // 2026-11-09 Cold Calling sync (pipelines 72/75), gated to every
          // 15 min per pipeline inside coldcalldeals.ts. Never throws.
          try {
            await runColdCallSync(env, new Date(controller.scheduledTime));
          } catch (err) {
            console.warn("cold_call sync failed:", String(err).slice(0, 200));
          }
          // 2026-10-20: the 24h call rule is superseded by the link sequence's
          // SDR calls (linkseq.ts) for the same two pipelines.
          void runCallRule;
        })(),
      );
      return;
    }


    ctx.waitUntil(
      (async () => {
        try {
          // The fetch drain that used to prune these went with the call
          // ingest (2026-11-03); the counters still need their 48h window.
          await pruneRejections(env);
        } catch (err) {
          // Must never throw out of scheduled() -- an unhandled rejection
          // here kills the tick, and the next one is a full minute away.
          console.warn("rejection prune failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Reply-SLA "send now" re-ping (2026-11-25): SalesCanyon replies that
    // reached minute 15 unanswered. Own waitUntil; never throws.
    ctx.waitUntil(
      (async () => {
        try {
          await runSendNowTick(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("reply-sla send-now failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Mailbox Performance (2026-12-04): resolve the mailbox (eaccount) on
    // recent reply rows from their Instantly email id, <= FILL_PER_TICK a
    // tick. Own waitUntil; never throws out of scheduled().
    ctx.waitUntil(
      (async () => {
        try {
          await runEaccountFill(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("eaccount fill failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Instantly key guard (2026-10-09): delete agent-minted Instantly keys
    // within a minute. Own waitUntil; never throws out of scheduled().
    ctx.waitUntil(
      (async () => {
        try {
          await runKeyGuard(env);
        } catch (err) {
          console.warn("key guard failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // The Calendly booking drain (run af4b2396): route, deal, AE, VIP DEMO
    // and the Slack card for each settled invitee.created row. Its own
    // waitUntil and try/catch for the same reason as the other minute jobs: a
    // slow Calendly or Slack must not cost the other jobs their minute.
    // Registered BEFORE fleet sampling, which stays last.
    ctx.waitUntil(
      (async () => {
        try {
          await runBookingDrain(env);
        } catch (err) {
          console.warn("booking drain failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // AE demo reminders (2026-12-10): 24h and 1h reminders sent from the
    // assigned AE's own Gmail (domain-wide delegation, gmail.send only).
    // Off unless sdr_settings ae_reminders.mode is shadow or live. Own
    // waitUntil and try/catch, like every minute job.
    ctx.waitUntil(
      (async () => {
        try {
          await runAeReminders(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("ae reminders failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // AI reply drafts card drain (2026-12-01): turns queued draft requests
    // into one JetHatch card each, <= AIDRAFT_CLAIM_LIMIT per tick. Own
    // waitUntil and try/catch: a slow JetHatch or Instantly must not cost the
    // other jobs their minute. Registered BEFORE fleet sampling, which stays
    // last.
    ctx.waitUntil(
      (async () => {
        try {
          await runAiDraftDrain(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("ai draft drain failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Mailbox Health sweep (Mailbox Health Bar): resumable
    // GET-only Instantly reads, <= MH_CALLS_PER_TICK per tick. Minute cron
    // only (the RECONCILE/AUDIT slots returned above). Its own waitUntil and
    // try/catch: a slow Instantly or a throw must not cost the drains their
    // minute. Registered BEFORE fleet sampling, which stays last.
    ctx.waitUntil(
      (async () => {
        try {
          await runMailboxHealthSweep(env);
        } catch (err) {
          console.warn("mailbox health sweep failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Customizer load drain (2026-11-12): sends rows an admin's Load click
    // queued, <= CZ_LOAD_CHUNKS_PER_TICK leads/add calls, leased per job.
    // Own waitUntil and try/catch; registered before fleet sampling.
    ctx.waitUntil(
      (async () => {
        try {
          await runCustomizerLoad(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("customizer load drain failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Lead Automation sweep (2026-12-04, run a629f256 task 4): silent loader
    // runs -> failed / reporter_silent, Slack alert retry (<= 5 per tick),
    // 180-day prune. Own waitUntil and try/catch; before fleet sampling.
    ctx.waitUntil(
      (async () => {
        try {
          await runLeadAutomationSweep(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("lead automation sweep failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // Lead Automation engine (2026-12-04, run a629f256 task 18): evaluate the
    // rules (24h bounce, auto-disable, stock-low queue), then advance <= 3
    // leased runs by one stage step. Dark unless the LA_ENGINE_AVAILABLE secret is "1";
    // off unless lead_automation.engine is the literal "on". Never throws;
    // own waitUntil and try/catch so it can neither slow nor break the sweep.
    ctx.waitUntil(
      (async () => {
        try {
          await runLeadAutomationEngine(env, new Date(controller.scheduledTime));
        } catch (err) {
          console.warn("lead automation engine failed:", String(err).slice(0, 200));
        }
      })(),
    );

    // ── Fleet sampling ────────────────────────────────────
    //
    // Takes a CPU reading of each agent on a schedule, so a stall that begins
    // at 3am has a streak behind it by the time somebody opens the Agents
    // page -- instead of being invisible until a human looks and then taking
    // three more refreshes to confirm.
    //
    // ── HOW THE OTHER MINUTE JOBS ARE PROTECTED FROM IT ──
    //
    // Agent sampling has no deadline of any kind and is worth exactly nothing
    // if it is skipped for a minute, so the jobs above (booking drain, key
    // guard, ...) must be incapable of being made slower or less reliable by
    // it. Four things, and all four are needed:
    //
    //   1. ITS OWN waitUntil, REGISTERED LAST. Sharing one would make the jobs
    //      serial and let a slow JetHatch eat their minute. Separate promises
    //      run concurrently.
    //   2. try/catch AROUND EVERYTHING. An unhandled rejection out of
    //      scheduled() kills the whole tick, and the next tick is a full
    //      minute away. runFleetSampling() is written never to throw; this is
    //      the belt to that braces.
    //   3. A HARD DEADLINE INSIDE, handed to fetch() as an AbortSignal
    //      (SAMPLE_DEADLINE_MS). A hung upstream releases its socket and its
    //      subrequest rather than holding the invocation open.
    //   4. A DATA GATE THAT USUALLY SKIPS. It samples at most once every
    //      SAMPLE_MIN_INTERVAL_MINUTES, decided by one indexed MAX() before
    //      any outbound call, so the shared subrequest budget is left alone.
    //
    // Its result is deliberately discarded. Nothing on the request path waits
    // on this, and a sampling pass that found nothing to do is not news.
    ctx.waitUntil(
      (async () => {
        try {
          await runFleetSampling(env);
        } catch (err) {
          console.warn("fleet sampling failed:", String(err).slice(0, 200));
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;

// F93: every answer the router gives -- API JSON, assets, redirects, the
// sign-in card, the JSON 500 -- leaves through securityHeaders().
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return securityHeaders(request, await worker.fetch(request, env, ctx));
  },
  scheduled: worker.scheduled,
} satisfies ExportedHandler<Env>;

// ── Authenticated API ───────────────────────────────────────────────────────
// Everything below this line has a session. Tenant scope is a SEPARATE
// concern and is enforced in SQL inside each handler, never here: every
// list/detail/media query carries `client_id = ?` for members, a `?client_id=`
// query param is IGNORED for members rather than honoured or errored
// (SCOPE-U-003), and a cross-tenant read returns 404, NEVER 403 -- a 403
// confirms the row exists.

async function apiRouter(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  user: SdrUser,
): Promise<Response> {
  const path = url.pathname;
  // ── Page-level enforcement (2026-11-30) ────────────────────────────────
  // Every gated page's APIs require at least `view`. Super Admins bypass —
  // the 0060 migration promoted every existing user, so nothing changes for
  // them; only new (member/viewer) accounts feel this. The /api/users routes
  // and the token list carry their own admin checks and are exempt here.
  const EXEMPT = ["/api/me", "/api/health", "/api/users", "/api/users/me", "/api/users/role", "/api/users/perms", "/api/users/audit", "/api/integrations/tokens"];
  if (!EXEMPT.some((p) => path === p || path.startsWith(p + "/"))) {
    const pageKey = pageForApi(path);
    // Reads need view; every write (POST/PUT/PATCH/DELETE) needs edit.
    const need = request.method === "GET" ? "view" : "edit";
    if (pageKey && !(await can(env, user, pageKey, need))) {
      return json({ ok: false, error: "forbidden_page", page: pageKey, need }, { status: 403 });
    }
  }
  // `env` is used by every handler below; `ctx`
  // is not -- no authenticated route defers work yet.
  void ctx;

  // Who the session belongs to. Reaching this line at all means the gate
  // above resolved a live session for an active user, so there is no second
  // auth check here. Deliberately NOT the raw row: `google_sub` is an
  // identifier for an external account and the browser has no use for it.
  // `client_name` is resolved here rather than carried on SdrUser: 4.7 is the
  // only consumer, and joining it into getSessionUser() would pay for the
  // lookup on EVERY authenticated request to serve one route. NULL for an
  // admin (no scope) and also NULL for a member whose client row is missing --
  // the UI renders the scope label from this and must not invent one.
  if (path === "/api/me" && request.method === "GET") {
    const client =
      user.client_id === null
        ? null
        : await env.DB.prepare("SELECT name FROM sdr_clients WHERE id = ?")
            .bind(user.client_id)
            .first<{ name: string }>();
    return json({
      ok: true,
      user: {
        email: user.email,
        name: user.name,
        role: user.role,
        client_id: user.client_id,
        client_name: client?.name ?? null,
      },
    });
  }

  // ── Clients ──────────────────────────────────────────────────────────────
  // NOT admin-gated at the router. §4 has no 403 to quote here, and a member
  // is answered with their own client rather than refused -- the scope rule is
  // in the handler, next to the reasoning for it (src/clients.ts).
  if (path === "/api/clients" && request.method === "GET") {
    return handleListClients(env, user);
  }

  // ── Invites (admin only) ──────────────────────────────────────────────────
  // The admin check lives in the handlers (task 7), not here: §4.8 needs it to
  // answer 403 {"error":"admin_required"} specifically, which is a different
  // response from the gate's 401 above.
  //
  // There is no resend route by design. The reissue path IS POST /api/invites
  // for the same address: it revokes the outstanding invite and issues a fresh
  // one, 200 {"reissued":true} (AUTH-U-007). The mockup's "Resend" button
  // wires to this. Do not add an endpoint for it.
  if (path === "/api/invites" && request.method === "POST") {
    const res = await handleCreateInvite(request, env, user);
    // 2026-10-27: invites failed in production with nothing recorded. Every
    // refusal now leaves one line (status + error code + mail detail; the
    // body carries no token) in Workers Logs.
    if (res.status >= 400) {
      const detail = await res.clone().text().catch(() => "");
      console.warn("sdr_invite_create_failed", res.status, user.email, detail.slice(0, 300));
    } else {
      // A send failure is no longer a refusal (the invite stands), but it is
      // still the only server-side trace that mail is broken -- worth a line
      // until someone fixes the key.
      const body = (await res.clone().json().catch(() => null)) as
        | { email_sent?: boolean; email_detail?: string }
        | null;
      if (body && body.email_sent === false) {
        console.warn("sdr_invite_email_not_sent", user.email, body.email_detail ?? "unknown");
      }
    }
    return res;
  }
  if (path === "/api/invites" && request.method === "GET") {
    return handleListInvites(env, user, url);
  }

  // ── Status (any signed-in user) ────────────────────────────────────────────────
  // A SEPARATE ROUTE from /api/health, not an extension of it: health is the
  // deploy smoke check and must never depend on Pipedrive's API being up, and
  // its anonymous body is pinned byte for byte. Reasoning in src/status.ts.
  //
  // NOT under /api/admin/ any more, and the path was RENAMED rather than left
  // alone: a URL that says `admin` while answering members is a
  // sign on the door contradicting the lock, and the next person to add a
  // path-prefix admin rule would silently break this route. Safe to rename --
  // its only caller is this app's own public/status.js, and DEPLOY.md polls
  // /api/health, not this.
  //
  // Tenant scope is applied INSIDE the handler, like every other read route.
  if (path === "/api/status" && request.method === "GET") {
    return handleStatus(env, user);
  }

  // ── The agent fleet (ADMIN ONLY) ─────────────────────────────────────────
  // NOT the same gate as /api/status any more. Both answer "is
  // the pipeline moving", but this one answers it by naming the machinery --
  // agent names, runtime errors, session titles, and the orchestrator's own
  // prose about what it is working on. That is Westpeak's internal operational
  // detail, not an infrastructure fact a client member needs.
  //
  // The 403 lives in handleAgents(), like src/invites.ts and for the same
  // reason: `admin_required` is a different answer from the gate's 401 above,
  // and the handler is the only place that can tell them apart.
  //
  // Still not tenant-scoped, and now it needs no scope at all: an admin has
  // none to apply.
  //
  // A SEPARATE ROUTE from /api/status rather than another block inside it.
  // This is the only route in the app that depends on a third party being
  // reachable, and folding it in would let a JetHatch outage degrade the page
  // that reports on THIS product. Reasoning in src/agents.ts.
  if (path === "/api/agents" && request.method === "GET") {
    // ?fresh=1: the Directives Refresh skips the TTL (F116, throttled there).
    return handleAgents(env, user, { force: url.searchParams.get("fresh") === "1" });
  }

  // ── "Run orchestrator" ────────────────────────────────────
  // The only route in this product that acts on a third party rather than
  // reading one. POST because it is neither safe nor idempotent -- a second
  // one really would send a second message, which is what the cooldown inside
  // the handler exists to stop.
  //
  // Admin-gated in handleNudge(), like handleAgents() and src/invites.ts, so
  // `admin_required` stays distinguishable from the gate's 401 above.
  //
  // The id pattern is DELIBERATELY NOT a strict UUID regex: an agent id is
  // JetHatch's, and pinning somebody else's
  // identifier format into our router is how a perfectly valid id starts
  // 404ing after an upstream change. Bounded and character-restricted so it
  // cannot smuggle a path segment, and no more opinionated than that -- an id
  // this Worker does not recognise is answered `agent_unknown` by the handler,
  // which is the truthful answer rather than a routing miss.
  const nudgeMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_-]{1,64})\/nudge$/);
  if (nudgeMatch && request.method === "POST") {
    return handleNudge(env, user, nudgeMatch[1]);
  }

  // ── SDR deals (ADMIN ONLY) ──────────────────────────────────
  // Admin-gated in src/sdrdeals.ts, like handleAgents(). Literal paths first
  // so the numeric item route cannot shadow them. The item id is Pipedrive's, bounded to 12 digits.
  if (path === "/api/deals" && request.method === "GET") {
    return handleDealsOverview(env, user);
  }
  if (path === "/api/deals/drift" && request.method === "GET") {
    return handleDealsDrift(env, user, url);
  }
  if (path === "/api/deals/cycles" && request.method === "GET") {
    return handleDealsCycles(env, user, url);
  }
  const dealMatch = path.match(/^\/api\/deals\/(\d{1,12})$/);
  if (dealMatch && request.method === "GET") {
    return handleDealDetail(env, user, Number(dealMatch[1]));
  }
  // The manual reconcile trigger. POST: it spends Pipedrive budget. Admin
  // gate and the budget gate both live in the handler.
  if (path === "/api/admin/reconcile/run" && request.method === "POST") {
    return handleReconcileRun(env, user);
  }

  // ── Intent audit (ADMIN ONLY) ──────────────────────────────
  // Admin-gated in src/audit.ts, like the deals routes. The list and the
  // mode switch read and write D1 only. The backfill is a POST because it
  // spends Pipedrive budget, and it is the ONLY code that creates or
  // advances the `ac_backfill` cursor (clarifications decision 4):
  // scheduled() above never names it, so a backfill can start or move only
  // when an admin asks. Its budget gate lives in the handler, as the
  // reconcile's does.
  if (path === "/api/audit" && request.method === "GET") {
    return handleAuditList(env, user, url);
  }
  if (path === "/api/audit/mode" && request.method === "PUT") {
    return handleAuditMode(env, user, request);
  }
  if (path === "/api/admin/audit/backfill" && request.method === "POST") {
    return handleAuditBackfill(env, user);
  }
  // F84 (fix round 5b-3): failed rows back to pending. D1 only; the next
  // tick re-checks each under the claim lease, so nothing is POSTed here.
  if (path === "/api/admin/audit/retry-failed" && request.method === "POST") {
    return handleAuditRetryFailed(env, user);
  }
  if (path === "/api/sla" && request.method === "GET") {
    return handleSla(env, user, url);
  }
  // AI Responder (2026-12-01): the configuration page for AI reply drafts.
  // Admin-gated in src/airesponder.ts on top of the page gate; D1 and env
  // only, no outbound call. Collection routes before the id regex.
  if (path === "/api/airesponder" && request.method === "GET") {
    return handleAiResponderGet(env, user);
  }
  if (path === "/api/airesponder/settings" && request.method === "PUT") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleAiResponderSettings(env, user, request);
  }
  if (path === "/api/airesponder/kb" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleAiKbCreate(env, user, request);
  }
  const aiKbMatch = path.match(/^\/api\/airesponder\/kb\/(\d{1,12})$/);
  if (aiKbMatch && (request.method === "PUT" || request.method === "DELETE")) {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return request.method === "PUT"
      ? handleAiKbUpdate(env, user, request, Number(aiKbMatch[1]))
      : handleAiKbDelete(env, user, Number(aiKbMatch[1]));
  }
  // Lead Dashboard (2026-11-26): every inbound reply with its state and the
  // team's answer. Admin-gated in the module, like /api/sla.
  if (path === "/api/leaddashboard" && request.method === "GET") {
    return handleLeadDashboard(env, user, url);
  }
  if (path === "/api/leaddashboard/audit" && request.method === "GET") return handleLeadAuditReport(env, user);
  if (path === "/api/leaddashboard/audit/run" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    const r = await runDailyLeadAudit(env);
    return json({ ok: true, report: r });
  }
  if (path === "/api/leaddashboard/senders" && request.method === "GET") return handleLeadSenders(env, user, url);
  if (path === "/api/leaddashboard/refresh" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    const r = await reconcileFreshNow(env, 25);
    return json({ ok: true, ...r, at: new Date().toISOString() });
  }
  // Resync (conversation header): batched reconcile across every fresh overdue
  // lead, with a cursor so the client can show real progress and a real finish.
  if (path === "/api/leaddashboard/resync" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    let b: Record<string, unknown> = {};
    try { const raw: unknown = await request.json(); b = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>; } catch { /* empty body */ }
    const afterId = Number(b.after_id || 0) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(Math.max(Number(b.limit || 25), 1), 40);
    // Resync walks the whole overdue set, not just the last 24h: that is where
    // the missed team replies actually sit.
    const scope = b.scope === "fresh" ? "fresh" : "all";
    const r = await reconcileFreshNow(env, limit, afterId, scope);
    // Gentle cool-down: when Instantly is throttling (a big share of reads
    // failing), park the cursor and let the next cron tick resume from here
    // instead of the click looping and adding more 429s.
    const throttled = r.checked > 0 && r.failed / r.checked > 0.4;
    let paused = false;
    if (throttled && r.remaining > 0 && r.last_id) {
      await writeResyncCursor(env, r.last_id);
      paused = true;
    } else if (r.remaining === 0) {
      await clearResyncCursor(env);
    }
    return json({ ok: true, ...r, paused, at: new Date().toISOString() });
  }
  // Lead Dashboard: set one reply's Response Type (the team's classification).
  if (path === "/api/leaddashboard/type" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDashboardType(request, env, user);
  }
  // Lead Dashboard: Pipedrive status for the visible rows (read-only cache).
  if (path === "/api/leaddashboard/pd" && request.method === "GET") {
    return handleLeadDashboardPd(env, user, url);
  }
  if (path === "/api/leaddashboard/pd/sync" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDashboardPdSync(request, env, user);
  }
  if (path === "/api/leaddashboard/attach/multipart/init" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadAttachInit(request, env, user);
  }
  if (path === "/api/leaddashboard/attach/multipart/part" && request.method === "PUT") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadAttachPart(request, env, user, url);
  }
  if (path === "/api/leaddashboard/attach/multipart/complete" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadAttachComplete(request, env, user);
  }
  if (path === "/api/leaddashboard/attach/multipart/abort" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadAttachAbort(request, env, user);
  }
  if (path === "/api/leaddashboard/attach" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadAttachUpload(request, env, user);
  }
  // Lead Dashboard: set one reply's TAG (positive / neutral / negative).
  // Roles + page permissions (2026-11-30): user management, the caller's own
  // levels (drives the nav) and the permission audit trail.
  if (path === "/api/users/me" && request.method === "GET") return handleMyPermissions(env, user);
  if (path === "/api/users" && request.method === "GET") return handleUsersList(env, user);
  if (path === "/api/users/role" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleUserSetRole(request, env, user);
  }
  if (path === "/api/users/perms" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleUserSetPerm(request, env, user);
  }
  if (path === "/api/users/remove" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleUserRemove(request, env, user);
  }
  if (path === "/api/leaddashboard/schedule" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleScheduleCreate(request, env, user);
  }
  if (path === "/api/leaddashboard/schedule" && request.method === "GET") return handleScheduleList(env, user, url);
  if (path === "/api/leaddashboard/schedule/update" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleScheduleUpdate(request, env, user);
  }
  if (path === "/api/leaddashboard/state" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDashboardState(request, env, user);
  }
  if (path === "/api/users/audit" && request.method === "GET") return handlePermAudit(env, user);
  // Admin diagnostic for invite mail: which Mailgun region authenticates.
  if (path === "/api/integrations/mailgun-probe" && request.method === "GET") {
    if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, { status: 403 });
    return json({ ok: true, ...(await probeMailgun(env)) });
  }

  if (path === "/api/leaddashboard/tag" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDashboardTag(request, env, user);
  }
  // Lead Dashboard: full conversation context for one reply (original outbound,
  // the reply, and the rest of the thread) — fetched on demand, read-only.
  if (path === "/api/leaddashboard/thread" && request.method === "GET") {
    return handleLeadThread(env, user, url);
  }
  // Lead Dashboard: send a reply to the lead from the page. Session-gated and
  // CSRF-guarded; delegates to the same guarded send pipeline as the ingest
  // route (sendreply.processSendReply).
  if (path === "/api/leaddashboard/reply" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDashboardReply(request, env, user);
  }
  // Lead Dashboard, AI reply drafts: the newest draft of one row, the status
  // poll for the visible rows, and Redraft. D1 only; same gate as the reply.
  if (path === "/api/leaddashboard/draft" && request.method === "GET") {
    return handleLeadDraftGet(env, user, url);
  }
  if (path === "/api/leaddashboard/drafts" && request.method === "GET") {
    return handleLeadDraftsPoll(env, user, url);
  }
  if (path === "/api/leaddashboard/draft/redraft" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleLeadDraftRedraft(request, env, user);
  }
  // Outbound Deck Customizer (2026-11-12): admin-gated in src/customizer.ts.
  if (path === "/api/customizer/jobs" && request.method === "POST") {
    return handleCustomizerUpload(request, env, user, url);
  }
  if (path === "/api/customizer/jobs" && request.method === "GET") {
    return handleCustomizerList(env, user);
  }
  // Customizer <- BuiltWith (2026-12-07, MCP self-serve): admin-gated in src/czbuiltwith.ts.
  if (path === "/api/customizer/builtwith" && request.method === "GET") {
    return handleBuiltWithSearch(env, user, url);
  }
  if (path === "/api/customizer/builtwith/jobs" && request.method === "POST") {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    return handleBuiltWithJob(request, env, user, url);
  }
  // Collection routes above, :id routes here. A malformed id falls through
  // to the 404 below.
  const czJob = path.match(/^\/api\/customizer\/jobs\/(cz_[0-9A-HJKMNP-TV-Z]{26})(?:\/(cancel|requeue|download|rows|approve|campaigns|load))?$/);
  if (czJob) {
    const [, czId, czAction] = czJob;
    if (!czAction && request.method === "GET") return handleCustomizerJob(env, user, czId);
    if (czAction === "cancel" && request.method === "POST") return handleCustomizerCancel(env, user, czId);
    if (czAction === "requeue" && request.method === "POST") return handleCustomizerRequeue(env, user, czId);
    if (czAction === "download" && request.method === "GET") return handleCustomizerDownload(env, user, czId, url);
    if (czAction === "rows" && request.method === "GET") return handleCustomizerRows(env, user, czId, url);
    if (czAction === "approve" && request.method === "POST") return handleCustomizerApprove(request, env, user, czId);
    if (czAction === "campaigns" && request.method === "GET") return handleCustomizerCampaigns(env, user, czId, url);
    if (czAction === "load" && request.method === "POST") return handleCustomizerLoad(request, env, user, czId);
  }
  const czStep = path.match(/^\/api\/customizer\/jobs\/(cz_[0-9A-HJKMNP-TV-Z]{26})\/campaigns\/([A-Za-z0-9-]{1,64})\/step1$/);
  if (czStep && request.method === "GET") return handleCustomizerStep1(env, user, czStep[1], czStep[2]);
  const czRow = path.match(/^\/api\/customizer\/jobs\/(cz_[0-9A-HJKMNP-TV-Z]{26})\/rows\/(\d{1,12})$/);
  if (czRow && request.method === "PATCH") return handleCustomizerRowEdit(request, env, user, czRow[1], Number(czRow[2]));
  if (path === "/api/directives" && request.method === "GET") {
    return handleDirectivesList(env, user);
  }
  if (path === "/api/directives" && request.method === "POST") {
    return handleDirectiveSend(env, user, request);
  }
  // Calendly bookings audit. Admin-gated in
  // src/bookingsadmin.ts; both read/write D1 only. The retry is a POST, so
  // sameOriginWrite() above has already refused a cross-origin one. A
  // malformed id falls through to the 404 below.
  if (path === "/api/bookings" && request.method === "GET") {
    return handleBookingsList(env, user, url);
  }
  // Booking audit (2026-12-02): the ledger read back as a verdict, for the
  // MCP tool `audit_booking_events`. Admin-gated in src/bookingsaudit.ts,
  // D1 only, no outbound call -- it has to answer while Calendly, Pipedrive
  // and Slack are broken, which is when it is read.
  if (path === "/api/bookings/audit" && request.method === "GET") {
    return handleBookingsAudit(env, user, url);
  }
  const bookingRetryMatch = path.match(/^\/api\/admin\/bookings\/(\d{1,12})\/retry$/);
  if (bookingRetryMatch && request.method === "POST") {
    return handleBookingRetry(env, user, Number(bookingRetryMatch[1]));
  }
  // Mailbox Health. Six admin GETs, admin-gated in
  // src/mailboxes.ts, D1 only. Collection routes first, the /domains/:domain
  // regex last, so "domains", "table", "events" and "actions" are never
  // read as a domain. Other methods and deeper paths fall through to 404.
  if (request.method === "GET" && path === "/api/mailboxes") {
    return handleMailboxes(env, user, url);
  }
  if (request.method === "GET" && (path === "/api/mailboxes/domains" || path === "/api/mailboxes/domains/")) {
    return handleMailboxDomains(env, user, url);
  }
  if (request.method === "GET" && path === "/api/mailboxes/performance") {
    return handleMailboxPerformance(env, user, url);
  }
  if (request.method === "GET" && path === "/api/mailboxes/table") {
    return handleMailboxTable(env, user, url);
  }
  if (request.method === "GET" && path === "/api/mailboxes/events") {
    return handleMailboxEvents(env, user, url);
  }
  if (request.method === "GET" && path === "/api/mailboxes/actions") {
    return handleMailboxActions(env, user, url);
  }
  const mailboxDomainMatch = path.match(/^\/api\/mailboxes\/domains\/([^/]+)\/?$/);
  if (mailboxDomainMatch && request.method === "GET") {
    return handleMailboxDomain(env, user, mailboxDomainMatch[1]);
  }

  // Outbound control center (slice 1). Admin-gated in src/ob*.ts. Keywords
  // and block lists are D1 only; /campaigns is the GET-only Instantly read
  // (10-min D1 cache). Collection routes before the :id regexes.
  if (path === "/api/outbound/keywords" && request.method === "GET") return handleKeywordsList(env, user);
  if (path === "/api/outbound/keywords" && request.method === "POST") return handleKeywordCreate(request, env, user);
  if (path === "/api/outbound/keywords" && request.method === "PATCH") return handleKeywordUpdate(request, env, user, null);
  const kwIdMatch = path.match(/^\/api\/outbound\/keywords\/(\d{1,12})$/);
  if (kwIdMatch && request.method === "PATCH") return handleKeywordUpdate(request, env, user, Number(kwIdMatch[1]));
  if (path === "/api/outbound/blocklist/export" && request.method === "GET") return handleBlocklistExport(env, user, url);
  if (path === "/api/outbound/blocklist" && request.method === "GET") return handleBlocklistList(env, user, url);
  if (path === "/api/outbound/blocklist" && request.method === "POST") return handleBlocklistAdd(request, env, user);
  if (path === "/api/outbound/blocklist" && request.method === "DELETE") return handleBlocklistDelete(request, env, user, null);
  const blIdMatch = path.match(/^\/api\/outbound\/blocklist\/(\d{1,12})$/);
  if (blIdMatch && request.method === "DELETE") return handleBlocklistDelete(request, env, user, Number(blIdMatch[1]));
  if (path === "/api/outbound/campaigns" && request.method === "GET") return handleCampaigns(env, user);

  // AE Load board (2026-11-02). Admin-gated in src/aeroster.ts (aeGuarded).
  // /api/ae-load and the roster are D1 only; /busy is the Calendly read.
  if (path === "/api/ae-load" && request.method === "GET") return handleAeLoad(env, user, url);
  if (path === "/api/ae-load/busy" && request.method === "GET") return handleAeBusy(env, user);
  // AE Reminders audit (2026-12-11). Admin-gated in src/aeremindersadmin.ts, D1 only.
  if (path === "/api/ae-reminders" && request.method === "GET") return handleAeRemindersList(env, user, url);
  // Reports center (2026-11-03): admin only, D1 only.
  if (path === "/api/reports/daily" && request.method === "GET") return handleReportsDaily(env, user, url);
  if (path === "/api/reports/trend" && request.method === "GET") return handleReportsTrend(env, user, url);
  if (path === "/api/reports/bookings" && request.method === "GET") return handleReportsBookings(env, user, url);
  // Campaign steps (2026-12-04): sent / replies per campaign and sequence step. Westpeak + PelicanIQ only.
  if (path === "/api/reports/campaign-steps" && request.method === "GET") return handleCampaignSteps(env, user, url);
  // Full Funnel (2026-11-03): admin only; GET is D1 only, sync is budget-gated GETs.
  if (path === "/api/reports/funnel" && request.method === "GET") return handleFunnel(env, user, url);
  if (path === "/api/reports/cold-calling" && request.method === "GET") return handleColdCalling(env, user, url);
  if (path === "/api/reports/cold-calling-week" && request.method === "GET") return handleColdCallWeek(env, user, url);
  if (path === "/api/reports/demos-trend" && request.method === "GET") return handleDemosTrend(env, user, url);
  if (path === "/api/reports/demos-trend/sync" && request.method === "POST") return handleDemosTrendSync(env, user);
  if (path === "/api/reports/funnel/override" && request.method === "PUT") return handleFunnelOverride(request, env, user);
  if (path === "/api/reports/funnel/sync" && request.method === "POST") return handleFunnelSync(env, user);
  if (path === "/api/reports/lead-contacted" && request.method === "GET") {
    if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, { status: 403 });
    return handleLeadContactedText(env, url);
  }
  // A/B Tests (sc-00001): admin only; GETs are D1 only, create reads Instantly.
  if (path === "/api/lead-sources/scoreboard" && request.method === "GET") return handleLeadSourceScoreboard(user);
  // Lead Automation rules + engine switch (Phase 2, task 17): D1 only, in
  // src/larules.ts. The page gate above required lead_automation >= edit for
  // every write; enable / disable / run / the switch check `action` in the
  // handler. Dark (503 engine_unavailable) unless the LA_ENGINE_AVAILABLE secret is "1".
  if (path === "/api/lead-automation/engine" || path === "/api/lead-automation/rules"
    || path.startsWith("/api/lead-automation/rules/")) {
    if (!sameOriginWrite(request, url, env)) return crossOrigin();
    const m = request.method;
    const notAllowed = () => json({ ok: false, error: "method_not_allowed" }, { status: 405 });
    if (path === "/api/lead-automation/engine") return m === "PUT" ? handleEngineSwitch(env, user, request) : notAllowed();
    if (path === "/api/lead-automation/rules") return m === "POST" ? handleRuleCreate(env, user, request) : notAllowed();
    const ruleMatch = path.match(/^\/api\/lead-automation\/rules\/([1-9]\d{0,11})(?:\/(enable|disable|run))?$/);
    if (!ruleMatch) return json({ ok: false, error: "not_found" }, { status: 404 });
    const ruleId = Number(ruleMatch[1]);
    const act = ruleMatch[2];
    if (!act) {
      if (m === "PUT") return handleRuleUpdate(env, user, request, ruleId);
      if (m === "DELETE") return handleRuleDelete(env, user, ruleId);
      return notAllowed();
    }
    if (m !== "POST") return notAllowed();
    if (act === "enable") return handleRuleEnable(env, user, request, ruleId);
    if (act === "disable") return handleRuleDisable(env, user, ruleId);
    return handleRuleRun(env, user, request, ruleId);
  }
  // Lead Automation read routes (Phase 1): D1 only; the page gate above
  // already required lead_automation >= view. Read-only: writes live under
  // /rules and /engine above.
  if (path === "/api/lead-automation" || path.startsWith("/api/lead-automation/runs")) {
    if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, { status: 405 });
    if (path === "/api/lead-automation") return handleLeadAutomationSummary(env, user, url);
    if (path === "/api/lead-automation/runs") return handleLeadAutomationRuns(env, url);
    const laRun = path.match(/^\/api\/lead-automation\/runs\/([^/]+)$/);
    if (laRun) return handleLeadAutomationRun(env, laRun[1]);
  }
  if (path === "/api/cold-campaigns" && request.method === "GET") return handleColdCampaigns(env, user, url);
  if (path === "/api/cold-campaigns/sync" && request.method === "POST") return handleColdSync(env, user);
  const coldMatch = path.match(/^\/api\/cold-campaigns\/([0-9a-f-]{36})\/sample$/i);
  if (coldMatch && request.method === "GET") return handleColdSample(env, user, coldMatch[1].toLowerCase());
  if (path === "/api/ab-tests" && request.method === "GET") return handleAbTestsList(env, user);
  if (path === "/api/ab-tests" && request.method === "POST") return handleAbTestCreate(request, env, user);
  const abMatch = path.match(/^\/api\/ab-tests\/(\d{1,12})(\/end)?$/);
  if (abMatch && !abMatch[2] && request.method === "GET") return handleAbTestGet(env, user, Number(abMatch[1]));
  if (abMatch && abMatch[2] && request.method === "POST") return handleAbTestEnd(env, user, Number(abMatch[1]));
  const abMsg = path.match(/^\/api\/ab-tests\/(\d{1,12})\/arms\/(\d{1,2})\/messages$/);
  if (abMsg && request.method === "GET") return handleAbArmMessages(env, user, Number(abMsg[1]), Number(abMsg[2]), url.searchParams.get("kind") ?? "");
  if (path === "/api/ae-roster" && request.method === "GET") return handleRosterList(env, user);
  if (path === "/api/ae-roster" && request.method === "POST") return handleRosterCreate(request, env, user);
  if (path === "/api/ae-roster/seed" && request.method === "POST") return handleRosterSeed(env, user);
  const aeMatch = path.match(/^\/api\/ae-roster\/([^/]{3,300})$/);
  if (aeMatch && aeMatch[1] !== "seed" && request.method === "PATCH") return handleRosterUpdate(request, env, user, aeMatch[1]);

  // Integrations page (2026-11-08): connected services + MCP tokens. Admin only (in the handlers).
  if (path === "/api/integrations" && request.method === "GET") return handleIntegrations(env, user);
  if (path === "/api/integrations/tokens" && request.method === "GET") return handleTokensList(env, user);
  if (path === "/api/integrations/tokens" && request.method === "POST") return handleTokenCreate(request, env, user);
  const tokenIdMatch = path.match(/^\/api\/integrations\/tokens\/(\d{1,12})$/);
  if (tokenIdMatch && request.method === "DELETE") return handleTokenRevoke(env, user, Number(tokenIdMatch[1]));

  const inviteIdMatch = path.match(/^\/api\/invites\/(\d+)$/);
  if (inviteIdMatch && request.method === "DELETE") {
    return handleRevokeInvite(env, user, Number(inviteIdMatch[1]));
  }

  return json({ ok: false, error: "not_found" }, { status: 404 });
}
import { handleAeLoad } from "./aeload";
import { handleAeBusy } from "./aebusy";
import { handleRosterCreate, handleRosterList, handleRosterSeed, handleRosterUpdate } from "./aeroster";
import { handleMcp } from "./mcp";
import { handleIntegrations } from "./integrations";
import { handleBuiltWithJob, handleBuiltWithSearch } from "./czbuiltwith";
import { handleCampaignSteps } from "./campaignsteps";
import { handleTokenCreate, handleTokenRevoke, handleTokensList } from "./mcptokens";
