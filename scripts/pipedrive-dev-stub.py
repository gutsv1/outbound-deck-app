#!/usr/bin/env python3
"""A local stand-in for the Pipedrive v1 API, for `wrangler dev` only.

WHY THIS EXISTS. The Status page reads the daily token budget from the response
headers of a real Pipedrive call, and since TASK-004-015 the intent audit pages
GET /notes every ten minutes and (in active mode) CREATES tasks. Pointing a
local dev Worker at the real API means sending Westpeak's PRODUCTION CRM token
from a laptop, on a timer, to an account whose daily budget is already ~75%
consumed -- and, in active mode, writing real tasks onto real deals. This
answers instead, with the same four headers and the same envelopes.

Shaped like scripts/mailsink.py: run it, point the Worker at it with two lines
in .dev.vars (which is gitignored), and never reach the real thing.

    python3 scripts/pipedrive-dev-stub.py &            # :8799

    # .dev.vars
    PIPEDRIVE_API_TOKEN=local-dev-fake-token
    PIPEDRIVE_API_BASE=http://localhost:8799/api/v1

Pass a remaining-token count to render the other two threshold bands:

    python3 scripts/pipedrive-dev-stub.py 700000       # 13% -> amber
    python3 scripts/pipedrive-dev-stub.py 380000       #  7% -> red

THE AUDIT FIXTURE. GET /notes serves the 71 redacted real notes
of src/__tests__/fixtures/ac-notes.json, re-stamped so the newest is ten
minutes before boot and the rest keep their real spacing (~3 days back).
The stamps are pinned at BOOT and age as the stub runs, like the JetHatch
stub's sessions: a note that is "9 minutes old" on one read is "11 minutes
old" two minutes later, which is what lets the 30-minute grace pass without
restarting anything. Deals resolve to a pipeline per seeded lane (12 westi,
63 saleout, 66 salein, 59 plqi, 37 inlu, 45 bry) with ONE deal on pipeline
73 (BigShelf, no lane -> `unmapped`), one deal `lost`, and one deal that
already carries a "Call to Book" task by Ken -- so every audit action
(pending, would_create/created, exists, skipped_closed, skipped_stale,
failed) is reachable from the page.

Fixture-only knobs (NOT real Pipedrive endpoints; nothing in src/ knows them):

    GET  /_knobs                       current knobs
    GET  /_knobs?clock=31              every note is now 31 min OLDER than at
                                       boot ("the world moved 31 min forward");
                                       clock=+10 adds ten more
    GET  /_knobs?fail=429&fail_path=notes&fail_count=3
                                       the next 3 /notes answers are 429;
                                       fail_path is notes|activities|deals|me|all,
                                       fail_count omitted = until fail=0
    GET  /_knobs?deal=800946&status=open
                                       flip a deal in place (open|won|lost|
                                       deleted, or null = v1 `data: null`):
                                       a late close or a re-open (F78)
    GET  /_notes                       what is seeded (id, deal, lane, stamp)
    GET  /_activities                  every POST /activities body recorded
    POST /_reset                       clear knobs and recorded activities

NEVER RUN THIS IN PRODUCTION. It is a fixture, it authenticates nobody, and
wrangler.toml does not set PIPEDRIVE_API_BASE -- production uses the real
PIPEDRIVE_API_BASE_DEFAULT.
"""
import json
import re
import sys
import threading
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

PORT = 8799

# The real reading from the last live check: 1.28M remaining of 5.09M. 25%,
# which the stated thresholds (amber under 20, red under 10) render GREEN.
DAILY_LIMIT = 5_090_000
DAILY_REMAINING = int(sys.argv[1]) if len(sys.argv) > 1 else 1_280_000

# What GET /deals?user_id=1000107 answers: the SDR owner's deals, in the v1
# envelope shape (user_id as an object). Ids match scripts/seed-demo.mjs.
SDR_OWNER = {"id": 1000107, "name": "SDR Bot", "value": 1000107}
SWEEP_DEALS = [
    {"id": 800257, "user_id": SDR_OWNER, "pipeline_id": 12, "stage_id": 55,
     "status": "open", "title": "Westi / Acme Co", "update_time": "2026-09-24 10:00:00"},
    {"id": 800245, "user_id": SDR_OWNER, "pipeline_id": 12, "stage_id": 55,
     "status": "open", "title": "Westi / Globex", "update_time": "2026-09-10 10:00:00"},
]


# ── Audit fixture ─────────────────────────────────────────────
#
# The notes are the test suite's redacted fixture, loaded at boot, so the stub
# and INTENT-U-016 classify the same 71 rows. No note text lives in this file.
HERE = Path(__file__).resolve().parent
FIXTURE_DIR = HERE.parent / "src" / "__tests__" / "fixtures"
AC_USER_ID = 1000107          # Adam Stone, the bots' Pipedrive user (SDR_OWNER_ID)
HUMAN_SDR_USER_ID = 10000121  # Kip Carlson, who the audit assigns tasks to
NEWEST_NOTE_AGE_MIN = 10      # the newest note is this old at boot: INSIDE the
                              # 30-minute grace, so the first tick shows `pending`
BOOT = datetime.now(timezone.utc)

# sdr_lanes.pipeline_id after migration 0015. 73 is BigShelf: no lane claims
# it, so the Worker stores lane 'unmapped' and never changes its mind.
LANE_PIPELINE = {"westi": 12, "saleout": 63, "salein": 66, "plqi": 59, "inlu": 37, "bry": 45}
UNMAPPED_PIPELINE = 73
# Deals whose notes carry no campaign prefix, placed by hand so the three
# attribution paths all appear: 800907 stays unmapped for good (pipeline 73);
# 800699 is unmapped until its lookup lands pipeline 66 -> salein
# (E2E-AUD-012); everything else without a campaign sits on Westi's 12.
DEAL_PIPELINE_OVERRIDE = {800907: UNMAPPED_PIPELINE, 800699: 66}
# The closed deal (E2E-AUD-007): an AVAILABILITY inbound whose deal is lost,
# so the row settles skipped_closed without an activities call.
CLOSED_DEALS = {800946: "lost"}
# Deals flipped to `data: null` by the deal/status knob (a purge after lookup).
PURGED_DEALS = set()
# The deal Ken already handled (E2E-AUD-006): a "Call to Book" task two
# minutes after the inbound, so the row reads `exists` and nothing is created.
EXISTING_TASKS = {800790: "Call to Book"}


def stamp(dt):
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def parse_stamp(s):
    return datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)


def load_fixture():
    """(notes sorted by add_time, {deal_id: pipeline_id}, {deal_id: person_id}).
    Notes keep their fixture ids and real spacing; only the anchor moves."""
    notes = json.loads((FIXTURE_DIR / "ac-notes.json").read_text())
    expected = json.loads((FIXTURE_DIR / "ac-notes.expected.json").read_text())
    notes.sort(key=lambda n: (n["add_time"], n["id"]))
    newest = parse_stamp(notes[-1]["add_time"])
    shift = (BOOT - timedelta(minutes=NEWEST_NOTE_AGE_MIN)) - newest
    pipelines, persons = {}, {}
    for n in notes:
        n["_at"] = parse_stamp(n["add_time"]) + shift   # anchored; knobs apply on read
        lane = (expected.get(str(n["id"])) or {}).get("campaign_lane")
        if n["deal_id"] in DEAL_PIPELINE_OVERRIDE:
            pipelines[n["deal_id"]] = DEAL_PIPELINE_OVERRIDE[n["deal_id"]]
        elif lane in LANE_PIPELINE:
            pipelines[n["deal_id"]] = LANE_PIPELINE[lane]
        else:
            pipelines.setdefault(n["deal_id"], LANE_PIPELINE["westi"])
        if n.get("person_id"):
            persons.setdefault(n["deal_id"], n["person_id"])
    return notes, pipelines, persons


NOTES, DEAL_PIPELINE, DEAL_PERSON = load_fixture()


# ── Knobs and recorded writes ────────────────────────────────────────────────
LOCK = threading.Lock()
KNOBS = {"clock": 0, "fail": 0, "fail_path": "all", "fail_count": -1}
ACTIVITIES = []          # every POST /activities body, with the id it got
NEXT_ACTIVITY_ID = 7_000_001
SEEDED_ACTIVITY_BASE = 6_900_001


def now_offset():
    """Notes are `clock` minutes older than their anchor: the stub pretends
    the world moved forward without the Worker's clock having to."""
    return timedelta(minutes=KNOBS["clock"])


def note_view(n):
    at = stamp(n["_at"] - now_offset())
    row = {k: v for k, v in n.items() if not k.startswith("_")}
    row["add_time"] = at
    row["update_time"] = at
    return row


def seeded_activities(deal_id):
    subject = EXISTING_TASKS.get(deal_id)
    if not subject:
        return []
    inbound = next((n for n in NOTES if n["deal_id"] == deal_id), None)
    at = (inbound["_at"] if inbound else BOOT) - now_offset() + timedelta(minutes=2)
    return [{
        "id": SEEDED_ACTIVITY_BASE + (deal_id % 1000), "subject": subject, "type": "task",
        "due_date": at.strftime("%Y-%m-%d"), "user_id": HUMAN_SDR_USER_ID,
        "deal_id": deal_id, "add_time": stamp(at), "done": False,
    }]


def deal_view(deal_id):
    for d in SWEEP_DEALS:
        if d["id"] == deal_id:
            return d
    if deal_id not in DEAL_PIPELINE or deal_id in PURGED_DEALS:
        return None   # v1 answers `data: null` for a deleted id -- terminal
    person = DEAL_PERSON.get(deal_id)
    return {
        "id": deal_id, "user_id": SDR_OWNER, "pipeline_id": DEAL_PIPELINE[deal_id],
        "stage_id": None, "status": CLOSED_DEALS.get(deal_id, "open"),
        "person_id": {"value": person, "name": "redacted"} if person else None,
        "title": f"Fixture deal {deal_id}",
    }


def set_knobs(q):
    """`clock=31` sets, `clock=+10` adds. `fail=0` clears the fault."""
    with LOCK:
        if "clock" in q:
            # parse_qs decodes a literal `+` as a space, so `clock=+10` arrives
            # as " 10"; read that as the relative form (as is `%2B10`).
            raw = q["clock"][0]
            raw = "+" + raw[1:] if raw.startswith(" ") else raw
            KNOBS["clock"] = KNOBS["clock"] + int(raw) if raw.startswith(("+", "-")) else int(raw)
        if "fail" in q:
            KNOBS["fail"] = int(q["fail"][0])
            KNOBS["fail_path"] = q.get("fail_path", ["all"])[0]
            KNOBS["fail_count"] = int(q.get("fail_count", ["-1"])[0])
        if "deal" in q and "status" in q:
            deal_id, status = int(q["deal"][0]), q["status"][0]
            PURGED_DEALS.discard(deal_id)
            CLOSED_DEALS.pop(deal_id, None)
            if status == "null":
                PURGED_DEALS.add(deal_id)
            elif status != "open":
                CLOSED_DEALS[deal_id] = status
        return dict(KNOBS, closed=dict(CLOSED_DEALS), purged=sorted(PURGED_DEALS))


def take_failure(kind):
    """Status to answer instead of the real route, or 0. Counts down."""
    with LOCK:
        if not KNOBS["fail"] or KNOBS["fail_path"] not in ("all", kind):
            return 0
        status = KNOBS["fail"]
        if KNOBS["fail_count"] > 0:
            KNOBS["fail_count"] -= 1
            if KNOBS["fail_count"] == 0:
                KNOBS["fail"] = 0
        return status



class Handler(BaseHTTPRequestHandler):
    # HTTP/1.1 with an exact Content-Length, for the same reason as the
    # JetHatch stub: the Worker reuses sockets and the audit tick issues up
    # to 5 + 25 + 20 sequential calls per run.
    protocol_version = "HTTP/1.1"

    def _send(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        # The four headers the quota feature is built on. On EVERY answer,
        # including /notes pages and failures: src/pipedrive.ts records them
        # before it branches on status, so the audit's budget gate reads a
        # cache its own paging keeps warm (PDN-U-001b).
        self.send_header("x-daily-ratelimit-token-limit", str(DAILY_LIMIT))
        self.send_header("x-daily-ratelimit-token-remaining", str(DAILY_REMAINING))
        self.send_header("x-ratelimit-limit", "100")
        self.send_header("x-ratelimit-remaining", "98")
        self.end_headers()
        self.wfile.write(body)

    def _answer(self, data):
        self._send({"success": True, "data": data})

    def _answer_page(self, rows, start, limit):
        more = start + limit < len(rows)
        page = rows[start:start + limit]
        pagination = {"start": start, "limit": limit, "more_items_in_collection": more}
        if more:
            pagination["next_start"] = start + limit
        self._send({"success": True, "data": page or None,
                    "additional_data": {"pagination": pagination}})

    def _fail(self, kind):
        status = take_failure(kind)
        if status:
            self._send({"success": False, "error": f"stub fail knob ({kind})"}, status)
        return bool(status)

    def _route(self):
        """(tail path without the /api/v1 prefix, query dict)."""
        parts = urlsplit(self.path)
        tail = re.sub(r"^(/api)?(/v1)?", "", parts.path) or "/"
        return tail, parse_qs(parts.query)

    def do_GET(self):
        path, q = self._route()
        # FIXTURE-ONLY introspection and knobs. Not Pipedrive.
        if path == "/_knobs":
            return self._send(set_knobs(q))
        if path == "/_activities":
            return self._send({"data": ACTIVITIES})
        if path == "/_notes":
            return self._send({"data": [
                {"id": n["id"], "deal_id": n["deal_id"], "pipeline_id": DEAL_PIPELINE[n["deal_id"]],
                 "add_time": note_view(n)["add_time"]} for n in NOTES]})

        if path.endswith("/users/me"):
            if self._fail("me"):
                return
            return self._answer({"id": 10000107, "email": "toby@westpeak.example"})
        if path.endswith("/persons/search"):
            return self._answer({"items": []})
        if path == "/notes":
            if self._fail("notes"):
                return
            return self._notes(q)
        m = re.fullmatch(r"/deals/(\d+)/activities", path)
        if m:
            if self._fail("activities"):
                return
            deal_id = int(m.group(1))
            rows = seeded_activities(deal_id) + [a for a in ACTIVITIES if a.get("deal_id") == deal_id]
            return self._answer(rows or None)
        m = re.fullmatch(r"/deals/(\d+)", path)
        if m:
            if self._fail("deals"):
                return
            return self._answer(deal_view(int(m.group(1))))
        if path == "/deals":
            # The owner sweep the nightly reconcile pages over (src/reconcile.ts).
            return self._answer_page(SWEEP_DEALS, 0, 500)
        self._answer({})

    def _notes(self, q):
        """GET /notes exactly as src/acnotes.ts asks: user_id, start_date =
        end_date = one UTC day, sort=add_time ASC, start, limit. A user other
        than Adam Stone has no notes here; a request WITHOUT a date filter is
        answered too (the real API would sweep the account), so a client that
        drops the filter is visible in the log, not hidden by a 400."""
        user = q.get("user_id", [str(AC_USER_ID)])[0]
        start = int(q.get("start", ["0"])[0])
        limit = max(1, min(int(q.get("limit", ["100"])[0]), 500))
        since, until = q.get("start_date", [None])[0], q.get("end_date", [None])[0]
        rows = []
        for n in NOTES:
            view = note_view(n)
            day = view["add_time"][:10]
            if (since and day < since) or (until and day > until):
                continue
            rows.append(view)
        if user != str(AC_USER_ID):
            rows = []
        if "desc" in q.get("sort", [""])[0].lower():
            rows.reverse()
        self._answer_page(rows, start, limit)

    def do_POST(self):
        global NEXT_ACTIVITY_ID
        path, q = self._route()
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else "{}"
        if path == "/_knobs":
            return self._send(set_knobs(q))
        if path == "/_reset":
            with LOCK:
                ACTIVITIES.clear()
                KNOBS.update({"clock": 0, "fail": 0, "fail_path": "all", "fail_count": -1})
            return self._send({"ok": True})
        if path == "/activities":
            # THE AUDIT'S ONE WRITE (active mode). Recorded verbatim and echoed
            # back with an id, so /_activities shows the exact body the Worker
            # sent -- due_date is the Vancouver date, the note carries the
            # deal URL -- and the next GET /deals/{id}/activities finds it,
            # which is how a second tick reads `exists` instead of creating
            # a duplicate. Nothing here dedupes; the dedupe is in D1.
            if self._fail("activities"):
                return
            try:
                body = json.loads(raw)
            except Exception:
                return self._send({"success": False, "error": "bad json"}, 400)
            with LOCK:
                row = dict(body)
                row["id"] = NEXT_ACTIVITY_ID
                NEXT_ACTIVITY_ID += 1
                row.setdefault("add_time", stamp(datetime.now(timezone.utc)))
                row.setdefault("done", False)
                ACTIVITIES.append(row)
            return self._send({"success": True, "data": row}, 201)
        # Deal / note creation from the drain. A plausible new id. Nothing
        # here dedupes -- the drain's dedupe is in D1, and a stub that faked
        # one would hide a real bug.
        self._answer({"id": 99001})

    def log_message(self, fmt, *args):
        sys.stderr.write(f"pd-stub {self.command} {self.path}\n")


if __name__ == "__main__":
    pct = DAILY_REMAINING * 100 // DAILY_LIMIT
    days = sorted({note_view(n)["add_time"][:10] for n in NOTES})
    print(f"pipedrive dev stub on :{PORT} -- {DAILY_REMAINING}/{DAILY_LIMIT} ({pct}%)")
    print(f"  {len(NOTES)} fixture notes over {days[0]}..{days[-1]} (newest {NEWEST_NOTE_AGE_MIN} min ago)")
    # THREADING: the audit tick, the reconcile and the Status page can all be
    # in flight at once from one Worker; a single-threaded server drops
    # connections under that backlog and the failure looks like a product bug.
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
