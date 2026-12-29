// The JetHatch public API client. Shaped like
// src/pipedrive.ts: one outbound API, a credential from a WORKER SECRET, and
// NOTHING here ever throws -- every failure is a value, because the caller is
// a monitoring page that has to RENDER the failure rather than 500 on it.
//
// THREE RULES THIS FILE IS BUILT AROUND:
//
//   1. READ-ONLY, WITH EXACTLY TWO EXCEPTIONS -- postSessionMessage() AND
//      createBoardCard(). Three callers write through them; nothing else does.
//
//      This module was written to issue GET and nothing else, and said in so
//      many words that no POST helper should be added: the same key that lists
//      agents can start, stop and message them, and a monitor that can act on
//      what it is watching is a much bigger thing than a monitor.
//
//      TASK-004-025 overturned that DELIBERATELY AND NARROWLY. The monitor
//      caught a twelve-hour deadlock and could do nothing about it; clearing
//      it by hand was one message posted into the orchestrator's own session.
//      So postSessionMessage() posts a message into an EXISTING session, with
//      a session id it did not invent.
//
//      AI reply drafts (spec 3.3, GAP-3) overturns it a second time, as
//      narrowly: a reply draft is requested by putting ONE card on ONE board,
//      so createBoardCard() creates a card on a board id it is handed, with a
//      fixed five-field body. Nothing else here can create anything.
//
//      THE WRITE SURFACE, IN FULL -- three callers, two functions:
//        nudge       src/nudge.ts       -> postSessionMessage()
//        directives  src/directives.ts  -> postSessionMessage()
//        AI drafts   src/aidraft.ts     -> createBoardCard()
//
//      Every caller passes the same FOUR GATES. Nudges and directives are
//      admin-gated, confirmed in the UI, rate-limited on the server and
//      recorded in a ledger (sdr_agent_nudges, sdr_directive_deliveries).
//      createBoardCard() meets them like this:
//        ADMIN      cards are created only while the AI Responder switch is
//                   on, and only an admin can turn it on.
//        CONFIRMED  turning it on is confirmed in the UI (the server refuses
//                   an enabling request without `confirm`), and each Redraft
//                   is a click.
//        LIMITS     one automatic card per reply, a 120 s Redraft cooldown,
//                   5 attempts per reply, a daily cap, 5 cards per cron tick.
//        LEDGER     sdr_ai_drafts: the row is CLAIMED BEFORE THE POST and
//                   settled after it.
//
//      THE ONE DELIBERATE DIFFERENCE: a nudge or a directive is one person's
//      click per write. An automatic card is SYSTEM-INITIATED -- no one
//      clicks per card. The confirmation is the admin's, once, when the
//      switch goes on; the limits above are what bound it afterwards.
//
//      There is still NO GENERIC POST HELPER and no function that takes a
//      method (pinned by AID-U-073, which scans this file). This file still
//      may not start, stop, delete or reconfigure anything. Do not add a
//      third write function without the same four gates.
//   2. THE KEY IS A HEADER, NOT A QUERY PARAMETER -- the one way this differs
//      from Pipedrive, and it differs in the safe direction: the URL carries
//      no secret, so it CAN be put in an error detail, which is why the
//      details below are specific. The key itself is never logged or returned.
//   3. `limit` IS CAPPED AT 100 UPSTREAM. Asking for more is a 422, not a
//      clamp. PAGE_LIMIT below is that cap, written once.

import type { Env } from "./types";
import { JETHATCH_API_BASE_DEFAULT } from "./types";

export interface JhOk<T> {
  ok: true;
  data: T;
}

/** `detail` is written to `sdr_agent_fleet_cache.last_error` and RENDERED to
 *  whoever opens the page, so it names what went wrong in words a human can
 *  act on -- a 401 is a rotated key, a 429 is this Worker polling too hard. */
export interface JhErr {
  ok: false;
  detail: string;
}

export type JhResult<T> = JhOk<T> | JhErr;

/** The upstream cap on `limit` for both collections. 101 is a 422. */
export const PAGE_LIMIT = 100;

/** Every list endpoint answers this envelope. */
interface Paginated<T> {
  data?: T[];
  next_cursor?: string | null;
}

/** The subset of `AgentOut` this feature reads. The upstream schema carries
 *  ~30 fields; narrowing here documents the actual dependency surface, so a
 *  field the API drops breaks a type rather than silently becoming undefined
 *  three layers away. */
export interface JhAgent {
  id: string;
  name: string;
  /** 'running' is the only value the health rules branch on; every other
   *  value is rendered as-is rather than mapped, because guessing at a status
   *  this file has never seen is worse than showing it. */
  status: string;
  started_at?: string | null;
  error_message?: string | null;
  last_error_at?: string | null;
  cores?: number | null;
  memory?: number | null;
}

/** The subset of `ChatSessionOut` this feature reads. */
export interface JhSession {
  id: string;
  agent_id: string;
  title: string;
  updated_at: string;
  token_used?: number | null;
  token_max?: number | null;
  tool_call_count?: number | null;
  /** Non-null marks an ORCHESTRATOR session -- the loop that drives the SDR
   *  work, as opposed to somebody's ad-hoc chat with the same agent. The
   *  health rules prefer these; see pickSession() in src/agents.ts. */
  active_orchestrator_skill_id?: string | null;
}

/** `AgentMetrics` -- the live resource reading for one agent.
 *
 *  `cpu_usage` IS THE FIELD THIS FEATURE EXISTS FOR. It is the only signal
 *  upstream that cannot be produced by an orchestrator talking about itself:
 *  during the twelve-hour stall the session reported "mid-generation, last
 *  activity 13s ago" while this read 0.0.
 *
 *  Every field is optional in the schema and nullable here. A metrics response
 *  that omits `cpu_usage` is NOT zero CPU -- see JhMetrics consumers. */
export interface JhMetrics {
  agent_id: string;
  /** Upstream's own clock. Recorded but never used for the streak arithmetic;
   *  src/runstate.ts measures gaps against OUR sample times. */
  timestamp: string;
  /** Percent, 0-100. */
  cpu_usage?: number | null;
  cpu_cores_used?: number | null;
  memory_used?: number | null;
  memory_total?: number | null;
  memory_percent?: number | null;
  disk_percent?: number | null;
}

/** `ChatMessageOut` -- the subset needed to quote what an orchestrator last
 *  said. `content` is nullable: tool rows carry `tool_name`/`tool_result` and
 *  no prose. */
export interface JhMessage {
  id: string;
  role: string;
  content?: string | null;
  /** Monotonic within a session, and the ONLY reliable ordering key -- see
   *  listMessages(). */
  seq?: number | null;
  created_at: string;
}

function endpoint(env: Env, path: string, query: Record<string, string> = {}): string {
  const base = env.JETHATCH_API_BASE || JETHATCH_API_BASE_DEFAULT;
  const url = new URL(`${base}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/** One GET. Never throws: a dead socket, a non-2xx and a non-JSON body all
 *  come back as `JhErr`.
 *
 *  The status codes are named rather than passed through as a bare number
 *  because this string is the sentence the page shows. "Upstream said 401" is
 *  a number to go look up; "the API key was rejected" is an instruction. */
/** F47: THE "is the JetHatch key set" rule, for every caller (this file,
 *  agents.ts, directives.ts). Whitespace-only is unset: a bad secret paste
 *  must fail closed (R-4), not send `Authorization: Bearer ` six times and
 *  fill a ledger with rejected-key failures. */
export function isConfigured(key: string | undefined | null): key is string {
  return typeof key === "string" && key.trim().length > 0;
}

/** F46: the detail string is stored (fleet cache, nudge and directive ledgers)
 *  and returned to the browser, and part of it is upstream's own text. If
 *  JetHatch ever echoes the Authorization header or the key in an error body,
 *  it must not travel on. Applied to the WHOLE upstream text before any slice,
 *  so a key straddling the cut cannot leave a prefix behind. */
export function redactDetail(env: Env, text: string): string {
  const key = env.JETHATCH_API_KEY?.trim();
  const out = key ? text.split(key).join("[redacted]") : text;
  return out.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]");
}

/** `signal` is how the CRON SAMPLER bounds itself. The
 *  scheduled handler shares a subrequest budget and a wall clock with the
 *  fetch drain, which has a hard deadline against expiring S3 signatures;
 *  sampling has none. Racing a timeout would stop the sampler WAITING but
 *  would leave the socket open and the subrequest spent, so the deadline is
 *  handed to fetch() itself and a hung upstream is actually released. */
async function call<T>(
  env: Env,
  path: string,
  query: Record<string, string>,
  signal?: AbortSignal,
): Promise<JhResult<T>> {
  // Fails CLOSED (R-4). An unset key is a deploy step, not a request to make
  // anonymously -- and an anonymous GET here would just 401 anyway.
  if (!isConfigured(env.JETHATCH_API_KEY)) {
    return { ok: false, detail: "jethatch_unconfigured" };
  }

  let res: Response;
  try {
    res = await fetch(endpoint(env, path, query), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${env.JETHATCH_API_KEY}`,
      },
      signal,
    });
  } catch (err) {
    // DNS, TLS, a fetch that never completed, or the sampler's deadline
    // firing. Nothing was read, so the caller keeps whatever it already had.
    return { ok: false, detail: `jethatch_unreachable: ${redactDetail(env, String(err)).slice(0, 120)}` };
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      return { ok: false, detail: "jethatch_key_rejected" };
    }
    if (res.status === 429) {
      return { ok: false, detail: "jethatch_rate_limited" };
    }
    return { ok: false, detail: `jethatch_${res.status}: ${redactDetail(env, raw).slice(0, 160)}` };
  }

  try {
    return { ok: true, data: (await res.json()) as T };
  } catch {
    // A 200 that is not JSON is a proxy or a captive portal, not JetHatch.
    return { ok: false, detail: "jethatch_bad_json" };
  }
}

/** The fleet. One call, and the only one that is made unconditionally. */
export async function listAgents(env: Env, signal?: AbortSignal): Promise<JhResult<JhAgent[]>> {
  const res = await call<Paginated<JhAgent>>(env, "/agents", { limit: String(PAGE_LIMIT) }, signal);
  if (!res.ok) return res;
  // `data` absent is treated as an empty fleet rather than an error: the
  // envelope is what the schema promises, and an org with no agents is a
  // legitimate answer this page must be able to draw.
  return { ok: true, data: res.data?.data ?? [] };
}

/** One agent's sessions, newest activity FIRST.
 *
 *  Sorted here rather than trusted from upstream. The OpenAPI schema promises
 *  an order for neither collection, and the whole feature turns on which
 *  session is the newest -- reading data[0] and hoping would make every
 *  health state on the page depend on an undocumented detail of somebody
 *  else's pagination.
 *
 *  NOTE ON `/skills`: the obvious way to identify an orchestrator session is
 *  to resolve `active_orchestrator_skill_id` against GET /skills?agent_id=.
 *  That filter is IGNORED upstream -- it answers the whole org catalogue -- so
 *  nothing here is built on it. The non-null id alone is the signal. */
export async function listSessions(
  env: Env,
  agentId: string,
  signal?: AbortSignal,
): Promise<JhResult<JhSession[]>> {
  const res = await call<Paginated<JhSession>>(
    env,
    "/chat/sessions",
    { agent_id: agentId, limit: String(PAGE_LIMIT) },
    signal,
  );
  if (!res.ok) return res;
  const rows = res.data?.data ?? [];
  // An unparseable `updated_at` sorts OLDEST rather than producing a NaN
  // comparator, which would leave the array in an arbitrary order and could
  // hand the caller a row it never meant to pick as "newest".
  const at = (iso: string): number => {
    const n = Date.parse(iso);
    return Number.isNaN(n) ? 0 : n;
  };
  return { ok: true, data: [...rows].sort((a, b) => at(b.updated_at) - at(a.updated_at)) };
}

/** One agent's live CPU/memory reading.
 *
 *  NOT paginated -- this endpoint answers a bare `AgentMetrics`, not the
 *  `{data, next_cursor}` envelope the two collections use. Unwrapping it like
 *  the others would read `.data` off an object that has none and quietly
 *  produce undefined CPU forever, which would render as "metrics unreachable"
 *  on a perfectly healthy fleet.
 *
 *  A failure here is deliberately NOT fatal to the fleet read. An agent whose
 *  metrics cannot be fetched still has a name, a status and a session worth
 *  drawing; losing all six because one box would not answer is the behaviour
 *  this whole panel replaces. */
export async function getMetrics(
  env: Env,
  agentId: string,
  signal?: AbortSignal,
): Promise<JhResult<JhMetrics>> {
  return call<JhMetrics>(env, `/agents/${encodeURIComponent(agentId)}/metrics`, {}, signal);
}

/** The tail of a session's messages, NEWEST FIRST.
 *
 *  ── THE ORDER IS NOT DOCUMENTED, SO IT IS NOT TRUSTED ──
 *
 *  The OpenAPI schema promises no ordering for this collection, exactly as it
 *  promises none for the other two. So the rows are sorted here, by `seq`
 *  descending -- monotonic within a session and therefore a stricter key than
 *  `created_at`, which ties whenever two rows land in the same millisecond and
 *  would leave the "newest" pick to sort stability.
 *
 *  This DOES leave one hazard sorting cannot fix: if upstream paginates
 *  oldest-first, `limit` returns the first 100 messages of the session rather
 *  than the last 100, and no amount of local sorting recovers the newest one.
 *  That is handled where it matters rather than here -- src/runstate.ts checks
 *  the candidate quote's age against the session's own `updated_at` and
 *  renders nothing when they disagree. Guessing wrong then costs a missing
 *  line, not a wrong one, which is the only acceptable direction for a field
 *  labelled "last reported". */
export async function listMessages(env: Env, sessionId: string): Promise<JhResult<JhMessage[]>> {
  const res = await call<Paginated<JhMessage>>(
    env,
    `/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    { limit: String(PAGE_LIMIT) },
  );
  if (!res.ok) return res;
  const rows = res.data?.data ?? [];

  // ONE KEY FOR THE WHOLE LIST, chosen up front. `seq` is a small integer and
  // `created_at` is epoch milliseconds, so a per-row fallback between them
  // would compare 42 against 1.7e12 and sort every seq-less row to the end
  // regardless of when it happened. Either every row has a usable `seq` and it
  // is used, or none of them is and the timestamps are.
  const seqOf = (m: JhMessage): number | null =>
    typeof m.seq === "number" && Number.isFinite(m.seq) ? m.seq : null;
  const bySeq = rows.length > 0 && rows.every((m) => seqOf(m) !== null);

  const key = (m: JhMessage): number => {
    if (bySeq) return seqOf(m) as number;
    const n = Date.parse(m.created_at);
    // An unparseable timestamp sorts OLDEST rather than producing a NaN
    // comparator -- the same rule listSessions() follows, and for the same
    // reason: NaN leaves the array in an arbitrary order and could hand the
    // caller a row it never meant to call "newest".
    return Number.isNaN(n) ? 0 : n;
  };
  return { ok: true, data: [...rows].sort((a, b) => key(b) - key(a)) };
}

// ── THE TWO WRITES ──────────────────────────────────────────────────────────

/** Posts a message into an EXISTING chat session.
 *
 *  `POST /chat/sessions/{id}/messages` with `{"content": "..."}` -> 201. This
 *  is the call that cleared the real twelve-hour deadlock by hand, and it is
 *  one of the two non-GETs in this file (createBoardCard() below is the other).
 *  See rule 1 at the top before adding another.
 *
 *  ── IT DOES NOT GO THROUGH call(), AND THE REASON IS A BUG IT WOULD CAUSE ──
 *
 *  call() treats a 2xx whose body will not parse as a failure
 *  (`jethatch_bad_json`), which is right for a read: a reading you cannot
 *  parse is a reading you do not have. It is WRONG here, and expensively so.
 *  The message has already been delivered by the time the body is read. To
 *  report that as a failure would write `ok = 0`, leave the cooldown unset,
 *  and invite an admin looking at a red row to send the identical instruction
 *  to an agent that already has it -- which for the stalled message means
 *  telling an orchestrator to cancel a sub-agent and fail an item TWICE.
 *
 *  So the STATUS is the answer. The body is parsed for the created id and
 *  discarded if it will not parse; success does not depend on it.
 *
 *  Like everything else here it never throws -- an unreachable API, a rejected
 *  key and a refused post all come back as JhErr, because the caller has to
 *  record the failure and render it on the row. */
export async function postSessionMessage(
  env: Env,
  sessionId: string,
  content: string,
): Promise<JhResult<{ id: string | null }>> {
  // Fails CLOSED (R-4), the same as every read. An unset key is a deploy step.
  if (!isConfigured(env.JETHATCH_API_KEY)) {
    return { ok: false, detail: "jethatch_unconfigured" };
  }

  let res: Response;
  try {
    res = await fetch(endpoint(env, `/chat/sessions/${encodeURIComponent(sessionId)}/messages`), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.JETHATCH_API_KEY}`,
      },
      body: JSON.stringify({ content }),
    });
  } catch (err) {
    // NOTHING WAS SENT. A fetch that never completed did not reach upstream,
    // so this is the one failure the caller can retry with a clear conscience.
    return { ok: false, detail: `jethatch_unreachable: ${redactDetail(env, String(err)).slice(0, 120)}` };
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      // Distinct from the read path's identical detail on purpose: the key
      // that reads the fleet may legitimately not be allowed to write to it,
      // and "the API key was rejected" on a nudge after a page full of
      // successful reads means a SCOPE problem, not a rotated secret.
      return { ok: false, detail: "jethatch_key_rejected" };
    }
    if (res.status === 404) {
      // The session is gone, or it never belonged to this org. Named, because
      // the obvious cause is a cached snapshot naming a session upstream has
      // since closed -- which is a stale-page problem, not an outage.
      return { ok: false, detail: "jethatch_session_not_found" };
    }
    if (res.status === 429) {
      return { ok: false, detail: "jethatch_rate_limited" };
    }
    return { ok: false, detail: `jethatch_${res.status}: ${redactDetail(env, raw).slice(0, 160)}` };
  }

  // Delivered. Everything from here is best effort.
  try {
    const body = (await res.json()) as { id?: string | null } | null;
    return { ok: true, data: { id: body?.id ?? null } };
  } catch {
    return { ok: true, data: { id: null } };
  }
}

/** The `CardCreate` subset createBoardCard() sends (spec 6.1). `stages`,
 *  `execution_mode`, `model_id` and the `clone_*` fields are deliberately
 *  absent: the board's defaults apply, and a field that is not in this type
 *  cannot be sent. */
export interface JhCardCreate {
  title: string;
  description: string;
  owner: "agent";
  assignee_agent_id: string;
  priority: number;
}

/** What is kept of `CardOut` after a create. Every field is nullable: the
 *  card exists once upstream answers 2xx, whatever the body looks like. */
export interface JhCardCreated {
  id: string | null;
  org_task_number: number | null;
  chat_session_id: string | null;
  state: string | null;
}

/** One row of listBoardCards(). `title` carries the `LR-<id> a<n>` reference
 *  an ambiguous create is resolved by. */
export interface JhCard {
  id: string;
  title: string;
  org_task_number: number | null;
  chat_session_id: string | null;
  state: string | null;
}

/** Sent on the card POST: the API's edge may refuse a default library agent,
 *  and a named one is findable in upstream's logs. Same string as
 *  src/instantly.ts and src/calendly.ts. */
const CARD_USER_AGENT = "OutboundDeck/1.0";

const strOrNull = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Creates ONE card on ONE board (AI reply drafts, spec 3.3 and 6.1).
 *
 *  `POST /boards/{id}/cards` -> 201 `CardOut`. The second and last non-GET in
 *  this file; rule 1 at the top says what its caller must have done first.
 *
 *  Shaped like postSessionMessage(), for the same reasons: it does not go
 *  through call(), the STATUS is the answer, and a 2xx whose body will not
 *  parse is still a created card (ids null). Reporting that as a failure
 *  would send the drain round again and put a second card for the same reply
 *  in front of the drafting agent.
 *
 *  The body is REBUILT from the five named fields rather than passed through,
 *  so a caller holding a wider object cannot send `stages` or `model_id` by
 *  accident.
 *
 *  ── A THROWN FETCH IS AMBIGUOUS HERE ──
 *
 *  `jethatch_unreachable` covers a request that never left AND one cut off by
 *  `signal` after upstream had already accepted it. The caller must not treat
 *  it as "no card exists": it looks the title's `LR-<id> a<n>` reference up
 *  with listBoardCards() before it creates again.
 *
 *  Never throws. */
export async function createBoardCard(
  env: Env,
  boardId: string | undefined | null,
  body: JhCardCreate,
  signal?: AbortSignal,
): Promise<JhResult<JhCardCreated>> {
  // Fails CLOSED (R-4), and without a request: no key or no board is a deploy
  // step. A blank board id would otherwise POST to `/boards//cards`.
  if (!isConfigured(env.JETHATCH_API_KEY) || !isConfigured(boardId)) {
    return { ok: false, detail: "jethatch_unconfigured" };
  }

  let res: Response;
  try {
    res = await fetch(endpoint(env, `/boards/${encodeURIComponent(boardId)}/cards`), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.JETHATCH_API_KEY}`,
        "User-Agent": CARD_USER_AGENT,
      },
      body: JSON.stringify({
        title: body.title,
        description: body.description,
        owner: "agent",
        assignee_agent_id: body.assignee_agent_id,
        priority: body.priority,
      }),
      signal,
    });
  } catch (err) {
    return { ok: false, detail: `jethatch_unreachable: ${redactDetail(env, String(err)).slice(0, 120)}` };
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      // As on a nudge: after a page of successful reads this means the key
      // may not WRITE (GAP-1), not that it was rotated.
      return { ok: false, detail: "jethatch_key_rejected" };
    }
    if (res.status === 404) {
      // AIDRAFT_BOARD_ID names a board this org does not have.
      return { ok: false, detail: "jethatch_board_not_found" };
    }
    if (res.status === 422) {
      // Upstream refused the card itself. Sending the same card again gets
      // the same answer, so the caller treats this as final for the attempt.
      return { ok: false, detail: "jethatch_card_invalid" };
    }
    if (res.status === 429) {
      return { ok: false, detail: "jethatch_rate_limited" };
    }
    return { ok: false, detail: `jethatch_${res.status}: ${redactDetail(env, raw).slice(0, 160)}` };
  }

  // Created. Everything from here is best effort.
  const none: JhCardCreated = { id: null, org_task_number: null, chat_session_id: null, state: null };
  try {
    const out = (await res.json()) as Record<string, unknown> | null;
    if (!out || typeof out !== "object") return { ok: true, data: none };
    return {
      ok: true,
      data: {
        id: strOrNull(out.id),
        org_task_number: numOrNull(out.org_task_number),
        chat_session_id: strOrNull(out.chat_session_id),
        state: strOrNull(out.state),
      },
    };
  } catch {
    return { ok: true, data: none };
  }
}

/** Start a card that was created into the board's backlog.
 *
 *  WHY THIS EXISTS: JetHatch does not start a card on its own. Verified live
 *  on 2026-12-01 on the "SDR Reply Drafts" board: a card created with
 *  `owner: "agent"` and an `assignee_agent_id` sat in `backlog` with the agent
 *  idle, and the same card started immediately (state `working`, a
 *  `pipeline_run_id` assigned) when its column was set to `ready`.
 *
 *  THE BODY IS FIXED: one column, the only one that starts anything. A caller
 *  cannot choose a column, so this cannot be used to move a card backwards or
 *  to close someone else's card. Same doctrine as createBoardCard: a verb is
 *  never a parameter (AID-U-073).
 *
 *  A card that is already started answers 2xx as well, so calling this twice
 *  is harmless; the caller does not have to know which case it is in.
 *
 *  Never throws. */
export async function startBoardCard(
  env: Env,
  boardId: string | undefined | null,
  cardId: string | null | undefined,
  signal?: AbortSignal,
): Promise<JhResult<{ started: boolean }>> {
  if (!isConfigured(env.JETHATCH_API_KEY) || !isConfigured(boardId)) {
    return { ok: false, detail: "jethatch_unconfigured" };
  }
  // A card whose id the create response did not carry cannot be started; the
  // caller treats that like any other start failure.
  if (!isConfigured(cardId)) return { ok: false, detail: "jethatch_card_invalid" };

  let res: Response;
  try {
    res = await fetch(
      endpoint(env, `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}`),
      {
        method: "PATCH",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.JETHATCH_API_KEY}`,
          "User-Agent": CARD_USER_AGENT,
        },
        body: JSON.stringify({ column_key: "ready" }),
        signal,
      },
    );
  } catch (err) {
    return { ok: false, detail: `jethatch_unreachable: ${redactDetail(env, String(err)).slice(0, 120)}` };
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) return { ok: false, detail: "jethatch_key_rejected" };
    if (res.status === 404) return { ok: false, detail: "jethatch_card_not_found" };
    return { ok: false, detail: `jethatch_${res.status}: ${redactDetail(env, raw).slice(0, 160)}` };
  }
  // The answer's body is not needed: a 2xx means the column was accepted.
  return { ok: true, data: { started: true } };
}

/** How many pages of PAGE_LIMIT listBoardCards() follows before it gives up:
 *  2,000 cards. Bounded because the drain shares a one-minute lease and a
 *  subrequest budget with everything else on the cron tick. */
export const CARD_LIST_MAX_PAGES = 20;

/** The cards on one board: GET, through call() like every other read.
 *
 *  It exists for the ambiguous create (see createBoardCard): the caller finds
 *  its own card by the reference in `title` instead of creating a second one.
 *
 *  The envelope is read both ways. Every other collection answers
 *  `{data, next_cursor}`, but this endpoint has never been called with a real
 *  key (GAP-1), so a bare array is accepted too. Rows without a string `id`
 *  are dropped: they cannot be matched or stored.
 *
 *  ── THE ORDER AND THE PAGING ARE NOT KNOWN, SO NEITHER IS TRUSTED ──
 *
 *  `next_cursor` is followed (sent back as `cursor`) until upstream says the
 *  list has ended. With `reference` the read stops at the first page holding
 *  a title that contains it: the caller has what it came for.
 *
 *  ok means "this is the whole board" (or the page with the reference). When
 *  that cannot be said the answer is `jethatch_list_incomplete`, never a
 *  short list: a caller told "absent" creates a second card. That covers a
 *  list still going after CARD_LIST_MAX_PAGES, a cursor upstream hands out
 *  twice (it ignored ours), and a full page that names no cursor at all (a
 *  bare array, or an envelope without the key), where more may exist and
 *  there is no way to ask. */
export async function listBoardCards(
  env: Env,
  boardId: string | undefined | null,
  reference?: string,
): Promise<JhResult<JhCard[]>> {
  if (!isConfigured(boardId)) return { ok: false, detail: "jethatch_unconfigured" };
  const incomplete: JhErr = { ok: false, detail: "jethatch_list_incomplete" };
  const cards: JhCard[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < CARD_LIST_MAX_PAGES; page++) {
    const res = await call<Paginated<Record<string, unknown>> | Record<string, unknown>[]>(
      env,
      `/boards/${encodeURIComponent(boardId)}/cards`,
      cursor === null ? { limit: String(PAGE_LIMIT) } : { limit: String(PAGE_LIMIT), cursor },
    );
    if (!res.ok) return res;
    const bare = Array.isArray(res.data);
    const envelope = bare ? null : (res.data as Paginated<Record<string, unknown>> | null);
    const rows = bare ? (res.data as Record<string, unknown>[]) : (envelope?.data ?? []);
    let found = false;
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row && typeof row === "object" ? strOrNull(row.id) : null;
      if (!id) continue;
      const title = typeof row.title === "string" ? row.title : "";
      if (reference && title.includes(reference)) found = true;
      cards.push({
        id,
        title,
        org_task_number: numOrNull(row.org_task_number),
        chat_session_id: strOrNull(row.chat_session_id),
        state: strOrNull(row.state),
      });
    }
    if (found) return { ok: true, data: cards };
    const next = strOrNull(envelope?.next_cursor);
    if (next === null) {
      const saidEnd = envelope !== null && envelope.next_cursor === null;
      const full = Array.isArray(rows) && rows.length >= PAGE_LIMIT;
      return saidEnd || !full ? { ok: true, data: cards } : incomplete;
    }
    if (seen.has(next)) return incomplete;
    seen.add(next);
    cursor = next;
  }
  return incomplete;
}
