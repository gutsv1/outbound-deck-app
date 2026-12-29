#!/usr/bin/env python3
"""A local stand-in for the JetHatch public API, for `wrangler dev` only.

WHY THIS EXISTS. The Agents page reads a live fleet through a key that can
also START, STOP and MESSAGE those agents. Pointing a local dev Worker at the
real API means sending that credential from a laptop, on a 60s timer, to read
six agents that are doing Westpeak's actual SDR work. This answers instead,
with the same two endpoints and the same response envelopes.

Shaped like scripts/pipedrive-dev-stub.py: run it, point the Worker at it with
two lines in .dev.vars (which is gitignored), and never reach the real thing.

    python3 scripts/jethatch-dev-stub.py &             # 127.0.0.1:8798

    # .dev.vars
    JETHATCH_API_KEY=local-dev-fake-key
    JETHATCH_API_BASE=http://localhost:8798/api/v1

The fixture is the REAL FLEET as it stood when this feature was written: six
agents, all up ~117 days, and Saleout wedged. That is the whole point of the
shoot -- a healthy agent and a stalled one, on one screen, in the order the
page sorts them.

    python3 scripts/jethatch-dev-stub.py --healthy     # nothing wrong, for the
                                                       # "all clear" rendering
    python3 scripts/jethatch-dev-stub.py --down        # 503s, for the fail-soft
                                                       # banner
    python3 scripts/jethatch-dev-stub.py --unauthorized  # 401s, rotated key --
                                                         # reads AND writes (F127)
    python3 scripts/jethatch-dev-stub.py --forbidden     # the same with 403s

DIRECTIVES. Every agent but one has a session titled
"<Name> SDR orchestrator - ..." so src/directives.ts resolves six targets
locally: five sendable and plqi blocked `no_orchestrator_session` (it has
only a plain chat). Inlu's orchestrator session carries a NULL
active_orchestrator_skill_id, so it is recognised by the TITLE rule alone
(isOrchestratorSession); Saleout keeps its newer plain chat so a send must
land in the OLDER orchestrator session. --healthy gives plqi an orchestrator
session too (six sendable). Write-path knobs, combinable with a mode:

    --refuse-key          every POST .../messages is 401 (jethatch_key_rejected
                          on every chip, no cooldown started)
    --session-404=bry     POSTs to that agent's sessions are 404
                          (jethatch_session_not_found on one chip)

    GET  /_posted         every POST body recorded: session_id, agent,
                          plain_chat, content, raw (the exact bytes)
    POST /_reset          forget them

There is deliberately NO clock knob here: the directive cooldown and the
daily cap are computed by the Worker from sdr_directive_deliveries.sent_at,
so to move them, back-date those rows with `wrangler d1 execute --local`.

BOARD CARDS (AI reply drafts, TASK-004-011, plan A14). The Worker's second
write function creates one card per draft; this stub records them so an E2E
test or a demo never needs a real board, key or agent:

    --port=8798                    listen port (always on 127.0.0.1)
    POST /boards/{id}/cards        201 CardOut, recorded
    GET  /boards/{id}/cards        {data: [the recorded cards of that board],
                                   next_cursor}, OLDEST FIRST, `limit` cards
                                   a page (default and cap 100); `cursor` is
                                   the next_cursor of the page before
    GET  /_cards                   {data: [{card, request, auto}], attempts}
                                   every card with the body that created it
    GET  /_knobs?fail_cards=503    401|404|422|429|500|503 on every card POST,
                                   sticky until fail_cards=ok
    GET  /_knobs?fail_cards=drop   THE LOST ANSWER: every card POST is stored
                                   (and drafted by the stub agent) and then the
                                   connection is closed without a response, so
                                   the Worker sees jethatch_unreachable for a
                                   card that exists. Sticky until fail_cards=ok
    GET  /_knobs?reset=1           forget the cards and clear the knobs

    --auto-draft=<seconds> --callback-token=<token>
        THE STUB AGENT, off unless both are given (E2E leaves it off and plays
        the agent itself; the demo turns it on). After the delay it reads
        `draft_id:`, `draft_token:` and `callback: POST <url>` from the card
        description and posts a canned draft there with the bearer token.
        IT REFUSES ANY CALLBACK HOST OTHER THAN 127.0.0.1 / localhost and
        follows no redirect, so it cannot post anywhere real. Canned answers:
        a short reply naming two of the bracketed knowledge base ids; the
        guard-refused text (an invite promise) when the THREAD section says
        "calendar invite" and the card is not already a redraft after a
        refusal; nothing at all when the lead email contains "no-answer"
        (the draft then times out).
    --drafts=<file>
        The demo's answers (scripts/aidseed/demo-drafts.mjs): the first rule
        whose `match` words appear in the message to answer gives the text and
        the knowledge base ids (only ids that are on the card are reported);
        `again` replaces the text when the lead already had a card (a
        Redraft); {first} is the lead's first name from the address.

NEVER RUN THIS IN PRODUCTION. It is a fixture, it authenticates nobody, and
wrangler.toml does not set JETHATCH_API_BASE -- production uses the real
JETHATCH_API_BASE_DEFAULT.
"""
import json
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ARGS = sys.argv[1:]


def _flag(name):
    """The value of `--name=value`, or None."""
    return next((a.split("=", 1)[1] for a in ARGS if a.startswith(name + "=")), None)


VALUE_FLAGS = ("--session-404=", "--port=", "--auto-draft=", "--callback-token=", "--drafts=")
PORT = int(_flag("--port") or 8798)
# The stub agent (see BOARD CARDS in the docstring). None = off.
AUTO_DRAFT = float(_flag("--auto-draft")) if _flag("--auto-draft") else None
CALLBACK_TOKEN = _flag("--callback-token") or ""
if AUTO_DRAFT is not None and not CALLBACK_TOKEN:
    sys.exit("--auto-draft needs --callback-token=<the AIDRAFT_INGEST_TOKEN of the local Worker>")
# The demo's canned answers ({refused, rules: [{match, kb, text, again?}]}). None = the two fixed texts.
DRAFTS = None
if _flag("--drafts"):
    with open(_flag("--drafts"), encoding="utf-8") as fh:
        DRAFTS = json.load(fh)
MODES = ("--incident", "--healthy", "--down", "--unauthorized", "--forbidden")
MODE = next((a for a in ARGS if a in MODES), "--incident")
# Write-path knobs, see the docstring.
REFUSE_KEY = "--refuse-key" in ARGS
KEY_REFUSED = {"--unauthorized": 401, "--forbidden": 403}
SESSION_404 = {a.split("=", 1)[1].upper() for a in ARGS if a.startswith("--session-404=")}
for _a in ARGS:
    if _a not in MODES and _a != "--refuse-key" and not _a.startswith(VALUE_FLAGS):
        sys.exit(f"unknown flag {_a!r}; see the docstring")


def ago(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat().replace("+00:00", "Z")


# Session timestamps are pinned to BOOT and therefore AGE as the stub runs,
# instead of being regenerated per request.
#
# This matters for TASK-004-024 and is not a detail. A stub that re-answers
# "updated 3 minutes ago" on every call is describing a session that is being
# touched continuously -- which is the STALLED behaviour, not the idle one. An
# agent that is genuinely idle between cycles is not writing to its session at
# all, so its `updated_at` sits still and ages out of RUN_ACTIVE_MINUTES. That
# ageing is precisely what stops a healthy 0% CPU agent from accumulating a
# stall streak, so a stub that hid it would make the rendering prove nothing.
BOOT = datetime.now(timezone.utc)


def since_boot(minutes):
    return (BOOT - timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")


def agent(aid, name, cores, memory, **over):
    row = {
        "id": aid,
        "organization_id": "org-westpeak",
        "name": name,
        "status": "running",
        "cores": cores,
        "memory": memory,
        "error_message": None,
        "last_error_at": None,
        "started_at": ago(days=117),
        "created_at": ago(days=117),
        "updated_at": ago(minutes=1),
    }
    row.update(over)
    return row


def session(aid, title, minutes, used=24_000, calls=88, orchestrator=True, live=False, suffix=""):
    """`live=True` re-stamps `updated_at` on EVERY read -- an orchestrator that
    keeps insisting it is mid-generation. That is the deception the CPU rule
    exists to see through, and Salein below is the agent doing it."""
    return {
        # UNIQUE PER SESSION. Two sessions on one agent shared an id until
        # TASK-004-024, which nothing noticed until the messages endpoint had
        # to look a session up BY id and kept finding Saleout's side-chat
        # instead of its dead orchestrator loop.
        "id": f"sess-{aid}{suffix}",
        "agent_id": aid,
        "user_id": "user-toby",
        "title": title,
        "token_used": used,
        "token_max": 200_000,
        "tool_call_count": calls,
        "is_favorite": False,
        "active_orchestrator_skill_id": "skill-sdr-orchestrator" if orchestrator else None,
        "created_at": ago(days=3),
        "updated_at": ago(seconds=13) if live else since_boot(minutes),
    }


# The real fleet. Saleout is the incident: a sub-agent spawned with a 7200s
# timeout that was never enforced has held its orchestrator for ~12 hours, and
# the orchestrator's "if already running, do nothing" guard means it will never
# intervene. 1144 Phase 2 items are queued behind that one call.
WESTI = "8171164c-3a44-451b-a43c-36001de07dfd"
SALEOUT = "3fe49ab2-1426-4c95-a384-4fca204ef936"
SALEIN = "13be1bb8-5245-4b44-a2bc-fef61449692c"
BRY = "10447c84-0dd8-4473-ac7e-745edd4aaca7"
INLU = "ae75afef-c694-40ab-ab80-986c6ac4a41c"
PLQI = "962b7ae6-7f3a-441e-ad83-772b52c8ab05"

# id -> the key CPU and SAYS are written against, so those two tables stay
# readable as tables instead of walls of UUIDs.
NAME_OF = {
    WESTI: "WESTI",
    SALEOUT: "SALEOUT",
    SALEIN: "SALEIN",
    BRY: "BRY",
    INLU: "INLU",
    PLQI: "PLQI",
}


# ── CPU, which is the whole of TASK-004-024 ──────────────────────────────────
#
# THE THREE CASES THE RENDERING HAS TO SHOW, and they are only distinguishable
# by pairing CPU with what the session claims:
#
#   Westi   47.2% busy                       -> Working
#   plqi     0.0% idle, session 6 min old    -> Idle between cycles. NORMAL.
#                                               The real plqi (962b7ae6) reads
#                                               exactly this, and a panel that
#                                               called it a fault would be
#                                               wrong about most of the fleet.
#   Salein   0.0% idle, session 13s old,     -> Stalled, after N samples. The
#            re-stamped on every read           incident: "mid-generation,
#                                               last activity 13s ago" while
#                                               the box ran nothing.
#
# Saleout stays the ORIGINAL incident -- silent for 12 hours -- which the fleet
# rules already catch as `quiet`. Its CPU is 0.0 too, but its session stopped
# claiming anything, so the run state is `idle` and the two panels say
# different, both-correct things about it.
CPU = {
    # agent id: cpu_usage percent, or None to make the metrics call FAIL
    "WESTI": 47.2,
    "SALEOUT": 0.0,
    "SALEIN": 0.0,
    "BRY": 61.8,
    "INLU": None,  # metrics unreachable -- the degrade-visibly case
    "PLQI": 0.0,
}

# What each orchestrator last SAID. Parsed best-effort and rendered as a dated
# quote; Bry's is deliberately unparseable prose, to show the row drawing the
# quote with no summary rather than inventing one.
SAYS = {
    "WESTI": "Phase 2, claiming 800153 for enrichment",
    "SALEOUT": "Phase 2, claiming 800114 — spawning sub-agent for deal research",
    "SALEIN": "Phase 2: 412/1144 done, failed queue: 1 waiting",
    "BRY": "Still waiting on the enrichment provider to come back to me.",
    "INLU": "395/395 done",
    "PLQI": None,  # nothing to quote -- the row simply has no line
}


# Every message posted at this stub, served back on /_posted so
# a rendering pass can check WHICH text reached WHICH session.
POSTED = []

# The agent whose nudge upstream REFUSES, so the failure path renders too.
# A refused post delivered nothing, so it must show on the row and must not
# start a cooldown -- see src/nudge.ts.
REFUSE_NUDGE_FOR = {"BRY"}


def fleet():
    """(agents, {agent_id: [sessions]}) for the current MODE."""
    agents = [
        agent(WESTI, "Westi", 8, 32),
        agent(SALEOUT, "Saleout", 4, 16),
        agent(SALEIN, "Salein", 4, 16),
        agent(BRY, "Bry", 4, 16),
        agent(INLU, "Inlu", 4, 16),
        agent(PLQI, "plqi", 2, 8),
    ]
    sessions = {
        WESTI: [session(WESTI, "Westi SDR orchestrator - Phase 2 outreach", 2, 61_000, 412)],
        SALEOUT: [
            # TWELVE HOURS. The agent is still `running` and its uptime is still
            # climbing; this timestamp is the only evidence anything is wrong.
            session(SALEOUT, "Saleout SDR orchestrator - Phase 2 queue", 12 * 60 + 14, 38_000, 1),
            # A newer PLAIN chat, deliberately: the page must not report this
            # one as the loop having moved. It is why pickSession() prefers an
            # orchestrator session over a more recent chat.
            session(SALEOUT, "Quick question about the Acme deal", 6, 2_100, 3,
                    orchestrator=False, suffix="-chat"),
        ],
        # THE NOISY STALL. `live=True` keeps re-stamping this session to 13
        # seconds ago on every read, so every timestamp on the page says
        # "working" -- and its CPU is 0.0. Nothing but the CPU can tell.
        SALEIN: [session(SALEIN, "Salein SDR orchestrator - inbound triage", 0, 44_000, 260, live=True)],
        BRY: [session(BRY, "Bry SDR orchestrator - enrichment sweep", 1, 172_400, 903)],
        # NO SKILL ID, orchestrator TITLE. The real fleet has sessions like
        # this (a loop started by hand), and isOrchestratorSession() must
        # accept them on the title alone -- Inlu is that case.
        INLU: [session(INLU, "Inlu SDR orchestrator - invoice follow-ups", 7, 12_500, 51,
                       orchestrator=False)],
        # SIX minutes, not three: past RUN_ACTIVE_MINUTES from the first read,
        # so this genuinely-idle agent never enters the stall arithmetic at
        # all. It is the false positive the N-sample rule must not trip on.
        #
        # And NO ORCHESTRATOR SESSION: a plain chat only, so
        # the Directives page shows one target blocked `no_orchestrator_session`
        # and a send to "all" records FIVE posts. pickSession() still falls
        # back to this chat, so the Agents page reads plqi exactly as before
        # (idle, 6 min).
        PLQI: [session(PLQI, "plqi list hygiene notes", 6, 8_200, 33,
                       orchestrator=False, suffix="-chat")],
    }

    if MODE == "--healthy":
        # Every agent touched in the last few minutes and nothing near a limit.
        sessions[SALEOUT] = [session(SALEOUT, "Saleout SDR orchestrator - Phase 2 queue", 3, 38_000, 744)]
        sessions[BRY] = [session(BRY, "Bry SDR orchestrator - enrichment sweep", 1, 41_000, 903)]
        # Six sendable directive targets in the healthy fleet.
        sessions[PLQI] = [session(PLQI, "plqi SDR orchestrator - list hygiene", 6, 8_200, 33)]

    return agents, sessions


# ── Board cards (AI reply drafts, TASK-004-011, plan A14) ───────────────────
#
# Every card the Worker creates, with the exact body that created it, so a
# test can read what was on the card instead of trusting the page.
CARDS = []  # [{"card": CardOut, "request": body, "auto": what the stub agent did}]
CARD_KNOBS = {"fail_cards": "ok", "attempts": 0}
CARD_FAULTS = {"401": "Invalid API key", "404": "Board not found", "422": "Validation error",
               "429": "Rate limit exceeded", "500": "internal error", "503": "upstream unavailable"}
CARDS_LOCK = threading.Lock()
# The stub agent posts to these hosts and nowhere else (plan risk R12).
LOOPBACK_HOSTS = ("127.0.0.1", "localhost")
# The reply guard refuses an invite promise with no deal behind it (action
# no_invite_promise, proven in TASK-004-007). A thread that asks for a
# "calendar invite" gets that draft, so the refused state can be produced.
REFUSE_MARKER = "calendar invite"
REFUSED_TEXT = "Hi Maya,\n\nThanks for the reply. I will send you a calendar invite shortly.\n\nBest,\nSam"
DEFAULT_TEXT = "Hi,\n\nThanks for the reply. Happy to answer any questions here.\n\nBest,\nSam"
PRIOR_SECTION = "\nPREVIOUS DRAFT WAS REFUSED BECAUSE\n"
REPLY_MARK = "THIS IS THE REPLY TO ANSWER"  # CARD_REPLY_MARK in src/aidraftcore.ts


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def card_out(board_id, body, n):
    at = now_iso()
    return {"id": f"card-{n}", "board_id": board_id, "org_task_number": 100 + n,
            "title": body.get("title"), "description": body.get("description"),
            "column_key": "backlog", "state": "backlog", "owner": body.get("owner") or "agent",
            "priority": body.get("priority") or 0, "chat_session_id": f"sess-card-{n}",
            "created_at": at, "updated_at": at}


def _line(desc, key):
    """The value of the first `key: value` line (headers come before any lead text)."""
    m = re.search(r"^%s:[ \t]*(.*)$" % re.escape(key), desc, re.M)
    return m.group(1).strip() if m else ""


def reply_text(thread):
    """The message marked as the one to answer (not the addresses or our own
    emails, which would match words like "price" in a mailbox name)."""
    if REPLY_MARK not in thread:
        return thread
    return re.split(r"^\[\d+\] ", thread.split(REPLY_MARK, 1)[1], maxsplit=1, flags=re.M)[0]


def card_fields(desc):
    """What the stub agent needs from a card description (src/aidraftcore.ts
    render(): one `key: value` per line, `draft_token` alone on its line)."""
    cb = _line(desc, "callback")
    thread = desc.split("\nTHREAD", 1)[1].split("\nKNOWLEDGE BASE", 1)[0] if "\nTHREAD" in desc else ""
    kb = desc.rsplit("\nKNOWLEDGE BASE", 1)[1] if "\nKNOWLEDGE BASE" in desc else ""
    return {"draft_id": _line(desc, "draft_id"), "draft_token": _line(desc, "draft_token"),
            "callback": cb[5:].strip() if cb.startswith("POST ") else "",
            "lead": _line(desc, "lead"), "reply": reply_text(thread).lower(),
            "kb_ids": [int(x) for x in re.findall(r"^\[(\d+)\] ", kb, re.M)],
            "refuse": REFUSE_MARKER in thread.lower() and PRIOR_SECTION not in desc}


def demo_draft(f, earlier):
    """The --drafts answer: `earlier` = cards this lead already had."""
    first = re.split(r"[._@-]", f["lead"])[0].capitalize() or "there"
    if f["refuse"]:
        text, kb, notes = DRAFTS["refused"], [], "Stand-in agent: promised an invite."
    else:
        rule = next(r for r in DRAFTS["rules"] if not r["match"] or any(w in f["reply"] for w in r["match"]))
        text, kb = (rule.get("again") if earlier else None) or rule["text"], rule["kb"]
        notes = "Stand-in agent: canned answer for this kind of question."
    return {"draft_id": int(f["draft_id"]), "draft_token": f["draft_token"], "status": "drafted",
            "body_text": text.replace("{first}", first), "kb_used": [i for i in kb if i in f["kb_ids"]], "notes": notes}


def canned_draft(f, earlier=0):
    """The callback body for one parsed card."""
    if DRAFTS is not None:
        return demo_draft(f, earlier)
    if f["refuse"]:
        text, used, notes = REFUSED_TEXT, f["kb_ids"][:1], "Stub agent: promised an invite."
    else:
        used = f["kb_ids"][:2]
        text = DEFAULT_TEXT
        notes = "Stub agent: used knowledge base " + (" and ".join("[%d]" % i for i in used) or "nothing")
    return {"draft_id": int(f["draft_id"]), "draft_token": f["draft_token"], "status": "drafted",
            "body_text": text, "kb_used": used, "notes": notes}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):  # a redirect could leave loopback
        return None


def auto_draft(entry):
    """The stub agent: wait, then post the canned draft to the card's
    callback. `entry["auto"]` says what happened. Never raises."""
    f = card_fields(str(entry["request"].get("description") or ""))
    host = urlparse(f["callback"]).hostname
    if host not in LOOPBACK_HOSTS:
        entry["auto"] = "refused_callback_host"
        return
    if not f["draft_id"].isdigit() or not f["draft_token"]:
        entry["auto"] = "unparsed"
        return
    if "no-answer" in f["lead"].lower():
        entry["auto"] = "no_answer"
        return
    with CARDS_LOCK:
        earlier = sum(1 for c in CARDS if c is not entry and _line(str(c["request"].get("description") or ""), "lead") == f["lead"])
    time.sleep(AUTO_DRAFT)
    req = urllib.request.Request(
        f["callback"], data=json.dumps(canned_draft(f, earlier)).encode(), method="POST",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + CALLBACK_TOKEN})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(req, timeout=15) as res:
            entry["auto"] = "posted_%d" % res.status
    except urllib.error.HTTPError as e:
        entry["auto"] = "posted_%d" % e.code
    except Exception as e:  # noqa: BLE001 -- a fixture thread must not die loudly
        entry["auto"] = "error: " + str(e)[:120]


class Handler(BaseHTTPRequestHandler):
    # HTTP/1.1, NOT the BaseHTTPRequestHandler default of 1.0.
    #
    # Under 1.0 every response closes the connection, and the Worker's fetch
    # pool reuses sockets -- so with the 19 concurrent calls one fleet read now
    # makes, a handful of them hit a socket the stub had already closed and
    # failed. The visible symptom was maddening: an agent's "last reported"
    # quote appearing or not appearing at random between refreshes, because
    # listMessages() fails SILENTLY by design (a quote that cannot be read is a
    # line that does not render). The product code was right; the stub was
    # dropping the request.
    #
    # Safe because _json() always sends an accurate Content-Length.
    protocol_version = "HTTP/1.1"

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _create_card(self, board_id, body):
        """POST /boards/{id}/cards -> 201 CardOut, recorded on /_cards."""
        with CARDS_LOCK:
            CARD_KNOBS["attempts"] += 1
            fault = CARD_KNOBS["fail_cards"]
        if fault not in ("ok", "drop"):
            return self._json({"detail": CARD_FAULTS[fault]}, int(fault))
        if MODE in KEY_REFUSED:
            return self._json({"detail": "Invalid API key"}, KEY_REFUSED[MODE])
        if MODE == "--down":
            return self._json({"detail": "upstream unavailable"}, 503)
        title, desc = body.get("title"), body.get("description")
        if not isinstance(title, str) or not title.strip() or not isinstance(desc, str):
            return self._json({"detail": "title and description are required"}, 422)
        with CARDS_LOCK:
            entry = {"card": card_out(board_id, body, len(CARDS) + 1), "request": body, "auto": None}
            CARDS.append(entry)
        if AUTO_DRAFT is not None:
            threading.Thread(target=auto_draft, args=(entry,), daemon=True).start()
        if fault == "drop":
            # The card exists; the caller never hears about it.
            self.close_connection = True
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            return None
        return self._json(entry["card"], 201)

    def _card_knobs(self, query):
        """GET /_knobs[?fail_cards=<status|drop|ok>][&reset=1]."""
        q = parse_qs(query)
        with CARDS_LOCK:
            if q.get("reset"):
                CARDS.clear()
                CARD_KNOBS.update(fail_cards="ok", attempts=0)
            fail = (q.get("fail_cards") or [None])[0]
            if fail is not None:
                if fail not in ("ok", "drop") and fail not in CARD_FAULTS:
                    return self._json({"error": "bad_fail_cards", "allowed": sorted(CARD_FAULTS) + ["drop", "ok"]}, 400)
                CARD_KNOBS["fail_cards"] = fail
            return self._json({"ok": True, "cards": len(CARDS), **CARD_KNOBS})

    def do_POST(self):
        """THE ONE WRITE: POST /chat/sessions/{id}/messages -> 201.

        This is the call TASK-004-025 makes, and the reason this stub exists at
        all is sharper here than it was for the reads. A dev Worker pointed at
        the real API would not merely be reading Westpeak's fleet -- it would
        post into a live orchestrator's session, and for the stalled variant it
        would tell that orchestrator to cancel a running sub-agent and push a
        real deal to the failed queue.

        What was posted is KEPT, and served back on /_posted, so a rendering
        pass can assert which of the two messages actually went into which
        session rather than taking the page's word for it.
        """
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else "{}"
        if path.endswith("/_reset"):
            POSTED.clear()
            return self._json({"ok": True})

        try:
            parsed = json.loads(raw)
            content = parsed.get("content")
        except Exception:
            parsed, content = {}, "<unparseable>"

        m = path.split("/")
        if len(m) >= 3 and m[-1] == "cards" and m[-3] == "boards":
            return self._create_card(m[-2], parsed if isinstance(parsed, dict) else {})
        if len(m) >= 3 and m[-1] == "messages":
            sid = m[-2]
            aid = sid[5:] if sid.startswith("sess-") else sid
            plain_chat = aid.endswith("-chat")
            aid = aid[:-5] if plain_chat else aid
            name = NAME_OF.get(aid, "")
            # The RAW body is kept next to the parsed content (E2E-DIR-009):
            # the Worker sends exactly {"content"} today, and a test that
            # pins the key set needs the bytes, not this stub's reading of
            # them. `plain_chat` names Saleout's side-chat so a directive
            # that lands there is visible as the bug it would be.
            POSTED.append({"session_id": sid, "agent": name, "plain_chat": plain_chat,
                           "content": content, "role": parsed.get("role"), "raw": raw})
            # A rotated key refuses writes as well as reads (F127): the
            # Worker maps both 401 and 403 to jethatch_key_rejected.
            if MODE in KEY_REFUSED:
                return self._json({"detail": "Invalid API key"}, KEY_REFUSED[MODE])
            if REFUSE_KEY:
                return self._json({"detail": "Invalid API key"}, 401)
            if name in SESSION_404:
                return self._json({"detail": "Session not found"}, 404)
            # The upstream-refusal case, on ONE agent, so the failure path can
            # be rendered in the same pass as the success one: the row has to
            # say the work was not started, and it must NOT start a cooldown.
            # NUDGES ONLY: a directive carries the Outbound Deck header, and the
            # directive tests want five clean deliveries by default.
            is_directive = isinstance(content, str) and content.startswith("[Outbound Deck directive")
            if name in REFUSE_NUDGE_FOR and not is_directive:
                return self._json({"detail": "Invalid API key"}, 401)
            return self._json({"id": "msg-new", "session_id": sid, "role": "user"}, 201)

        self._json({"detail": "not found"}, 404)

    def do_GET(self):
        # FIXTURE-ONLY introspection: what has been posted at this stub. Not a
        # real JetHatch endpoint, and nothing in src/ knows it exists.
        if self.path.split("?")[0].endswith("/_posted"):
            return self._json({"data": POSTED})
        if self.path.split("?")[0].endswith("/_cards"):
            with CARDS_LOCK:
                return self._json({"data": CARDS, "attempts": CARD_KNOBS["attempts"]})
        if self.path.split("?")[0].endswith("/_knobs"):
            return self._card_knobs(self.path.split("?")[1] if "?" in self.path else "")

        if MODE == "--down":
            return self._json({"detail": "upstream unavailable"}, 503)
        if MODE in KEY_REFUSED:
            return self._json({"detail": "Invalid API key"}, KEY_REFUSED[MODE])

        path = self.path.split("?")[0]
        query = self.path.split("?")[1] if "?" in self.path else ""
        agents, sessions = fleet()

        # The real API caps `limit` at 100 and answers 422 above it. Asserted
        # here so a client that stops respecting the cap fails locally.
        for part in query.split("&"):
            if part.startswith("limit=") and int(part[6:]) > 100:
                return self._json({"detail": "limit must be <= 100"}, 422)

        # GET /boards/{id}/cards: what listBoardCards() reads to resolve an
        # ambiguous create by its title. Paged like the real collections:
        # `limit` rows, oldest first, and a next_cursor while more remain, so
        # a board with more than 100 cards needs the cursor to be followed.
        parts = path.split("/")
        if len(parts) >= 3 and parts[-1] == "cards" and parts[-3] == "boards":
            with CARDS_LOCK:
                rows = [c["card"] for c in CARDS if c["card"]["board_id"] == parts[-2]]
            q = parse_qs(query)
            try:
                limit = max(1, int((q.get("limit") or ["100"])[0]))
                start = max(0, int((q.get("cursor") or ["0"])[0]))
            except ValueError:
                return self._json({"detail": "limit and cursor must be integers"}, 422)
            end = start + limit
            return self._json({"data": rows[start:end], "next_cursor": str(end) if end < len(rows) else None})

        if path.endswith("/agents"):
            return self._json({"data": agents, "next_cursor": None})

        # GET /agents/{id}/metrics -- a BARE object, NOT the {data,next_cursor}
        # envelope the collections use. Modelled exactly, because a client that
        # unwrapped `.data` here would read undefined CPU forever and report a
        # healthy fleet as unreadable.
        if path.endswith("/metrics"):
            aid = path.split("/")[-2]
            cpu = CPU.get(NAME_OF.get(aid, ""), 0.0)
            if cpu is None:
                return self._json({"detail": "metrics collector unavailable"}, 503)
            return self._json(
                {
                    "agent_id": aid,
                    "timestamp": ago(seconds=2),
                    "cpu_usage": cpu,
                    "cpu_cores_used": round(cpu / 25, 2),
                    "memory_used": 4.1,
                    "memory_total": 16.0,
                    "memory_percent": 25.6,
                    "disk_percent": 41.0,
                    "process_count": 184,
                    "uptime": 117 * 24 * 3600,
                }
            )

        # GET /chat/sessions/{id}/messages
        if path.endswith("/messages"):
            sid = path.split("/")[-2]
            aid = sid[5:] if sid.startswith("sess-") else sid
            text = SAYS.get(NAME_OF.get(aid, ""))
            if not text:
                return self._json({"data": [], "next_cursor": None})

            # THE MESSAGES ARE AS OLD AS THE SESSION THEY ARE IN. A session
            # last touched twelve hours ago cannot have a two-minute-old
            # message in it, and a stub that says otherwise renders a state
            # that cannot happen.
            #
            # It also exercises the rule that matters: Saleout's quote comes
            # out at ~12h, past QUOTE_MAX_AGE_MINUTES, so its row draws NO
            # quote at all -- which is the correct answer for a dead
            # orchestrator and the thing the age guard exists to do.
            touched = ago(minutes=2)
            for row in sessions.get(aid, []):
                if row["id"] == sid:
                    touched = row["updated_at"]
            return self._json(
                {
                    "data": [
                        # A TOOL ROW ON TOP, deliberately: the newest message in
                        # a real session is usually not the prose. The client
                        # has to skip past it to the newest assistant message.
                        {
                            "id": "m-2",
                            "session_id": sid,
                            "role": "tool",
                            "content": None,
                            "tool_name": "board_task",
                            "seq": 402,
                            "created_at": touched,
                        },
                        {
                            "id": "m-1",
                            "session_id": sid,
                            "role": "assistant",
                            "content": text,
                            "seq": 401,
                            "created_at": touched,
                        },
                    ],
                    "next_cursor": None,
                }
            )

        if path.endswith("/chat/sessions"):
            agent_id = ""
            for part in query.split("&"):
                if part.startswith("agent_id="):
                    agent_id = part[9:]
            return self._json({"data": sessions.get(agent_id, []), "next_cursor": None})

        self._json({"detail": "not found"}, 404)

    def log_message(self, fmt, *args):
        sys.stderr.write(f"jh-stub {self.command} {self.path}\n")


if __name__ == "__main__":
    knobs = (" --refuse-key" if REFUSE_KEY else "") + "".join(f" --session-404={n}" for n in sorted(SESSION_404))
    auto = f" --auto-draft={AUTO_DRAFT:g}s" if AUTO_DRAFT is not None else ""
    print(f"jethatch dev stub on 127.0.0.1:{PORT} -- mode {MODE}{knobs}{auto}", flush=True)
    # THREADING, not HTTPServer. As of TASK-004-024 one fleet read fires up to
    # 1 + 3N requests and src/agents.ts issues them CONCURRENTLY. A
    # single-threaded stub serialises them behind one socket and drops
    # connections under the backlog, which surfaces in the page as an agent
    # randomly losing its sessions and falling back to `quiet` -- a fixture
    # artefact that looks exactly like a product bug. It cost half an hour
    # once; do not switch this back.
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
