#!/usr/bin/env python3
"""Local stand-in for Instantly v2, DNS-over-HTTPS and the Slack
incoming webhook, for `wrangler dev` and the Playwright suite only
(Mailbox Health, TASK-004-018, GAP-4).

WHY THIS EXISTS. Mailbox health reads every sending mailbox through keys that
can also SEND mail. A dev Worker or an E2E run must never put those keys, or
a single request, on the real Instantly, the real DNS resolver or the real
#mailbox-health channel. One process on 127.0.0.1:8799 answers all three:

    GET  /api/v2/accounts                  paged (limit, starting_after)
    GET  /api/v2/accounts/analytics/daily  emails=a,b&start_date&end_date
    GET  /api/v2/emails/{id}               eaccount of a lead's reply, else 404
    GET  /api/v2/emails?lead=<email>       {items: [...]}: that lead's thread from
                                           --threads (AI reply drafts, plan A15);
                                           an unknown lead is {items: []}
    GET  /api/v2/api-keys                  {items: []} so the key guard deletes nothing
    POST /api/v2/emails/reply              a write allowed: recorded, {id}
    POST /api/v2/leads/add                 Customizer load (2026-11-12): honours
                                           skip_if_in_workspace, idempotency_key
                                           replay; recorded on /_posted leads
    GET  /api/v2/campaigns[?search=]       only after /_knobs?campaigns=on (else
    GET  /api/v2/campaigns/{id}            404 as before): built-in campaigns
    any other non-GET under /api/          405, recorded as refused
    GET  /dns-query?name=&type=TXT         DoH JSON (application/dns-json)
    POST /slack/<name>                     webhook sink, recorded

The Bearer key names the workspace: `e2e-key-<workspace>` (run.sh sets
INSTANTLY_KEY_<WS> to exactly that). Any other key is 401.

The fleet comes from --fleet (JSON written by scripts/seed-mailboxes.mjs:
{accounts: {ws: [...]}, daily: {email: [sent_7d, bounced_7d]},
emails: {id: eaccount}, dns: {domain: {spf, dmarc}}}). It is re-read when the
file changes. Without it a tiny built-in fleet answers.

Threads come from --threads (JSON written by scripts/seed-aidrafts.mjs:
{lead email: [Instantly email objects]}), also re-read when the file changes.
The items carry what handleLeadThread (src/leaddashboard.ts) and the draft
drain read: id, ue_type (2 = from the lead), from_address_email,
to_address_email, subject, timestamp_email, campaign_id, body {text, html}.

Knobs (GET or POST, query string; `GET /_knobs` alone shows them):
    /_knobs?ws=pelicaniq&status=403        401|403|429|500|503|timeout|ok
    /_knobs?ws=pelicaniq&status=429&path=analytics  only accounts|analytics|emails|thread
    /_knobs?doh=down                       down (503) | servfail | ok
    /_knobs?slack=403                      403|404|410|500|503|ok
    /_knobs?email_id=X&eaccount=a@b.com    add one /emails/{id} answer
    /_knobs?in_workspace=a@x.com,b@y.com   emails already in a workspace (leads/add
                                           skips them); &in_ws=pelicaniq, default all
    /_knobs?leads_fail=503,ok,lost         per leads/add call, in order: a status
                                           (400|401|402|403|404|422|429|500|502|503|
                                           timeout), ok, or lost (applied, then 504)
    /_knobs?ws=pelicaniq&status=400&path=leads_add   sticky fault (also path=campaigns)
    /_knobs?campaigns=on                   serve GET /api/v2/campaigns(/{id})
    Lead Automation engine: GET /api/v2/campaigns/1a5eed00-*
    (copy), GET /api/v2/campaigns/analytics?ids=.. (24h bounce), POST
    /api/v2/leads/list (stock recount), GET /dns-query?type=MX, GET /site/<domain>/
    (SITE_PROBE_BASE homepages).
    /_knobs?la_bounce=<campaign_id>:<sent>:<bounced>   24h analytics of one campaign
    /_knobs?uncontacted=N                  leads/list stock (default 0)
    /_knobs?mx=google|microsoft|none       MX answers;  /_knobs?site=en|fr|fail
    /_knobs?page_max=5                     accounts pages hold at most N (1-100),
                                           so a sweep needs more than one tick
    /_knobs?reset=1                        clear every knob
    GET  /_posted   {slack: [...], replies: [...], leads: [...], refused: [...]}
    GET  /_calls    every Instantly/DoH request: method, path, ws, status
    POST /_reset    forget posted + calls + created leads (knobs stay)

There is deliberately NO clock knob: the Worker has none either (decisions
S5/C1). Move time by back-dating D1 rows (e2e/playwright/d1.mjs).

NEVER RUN THIS IN PRODUCTION. It authenticates nobody.
"""
import argparse
import json
import os
import sys
import threading
import time
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

KEY_PREFIX = "e2e-key-"
# inlume stays for send-reply (INSTANTLY_WORKSPACES); mailbox health reads its
# mailboxes through westpeak. bryt is not a workspace at all.
WORKSPACES = ("westpeak", "salescanyon", "pelicaniq", "inlume", "salescanyon_ws2")
FAULT_CODES = {"400", "401", "402", "403", "404", "422", "429", "500", "502", "503", "timeout"}
FAULT_PATHS = (None, "accounts", "analytics", "emails", "leads_add", "campaigns", "thread",
               "leads_list", "la_campaign", "camp_analytics")
LEAD_KEYS = {"email", "first_name", "last_name", "company_name", "website", "personalization", "phone",
             "custom_variables"}
TIMEOUT_SLEEP_S = 12  # > INSTANTLY_READ_TIMEOUT_MS (10 s) and > the DoH 3 s

LOCK = threading.Lock()
STATE = {"faults": {}, "doh": "ok", "slack": "ok", "emails": {}, "page_max": None,
         "in_workspace": {}, "leads_fail": [], "campaigns": False,
         "la_bounce": {}, "uncontacted": 0, "mx": "google", "site": "en"}
POSTED = {"slack": [], "replies": [], "leads": [], "refused": []}
# leads/add ledger: ws -> created emails, (ws, idempotency_key) -> (leads json, answer)
LEDGER = {"created": {}, "replays": {}, "ids": 0}
CALLS = []
FLEET = {"path": None, "mtime": None, "data": None}
# --threads: {lead email (lower case): [email objects]}, see the docstring.
THREADS = {"path": None, "mtime": None, "data": {}}

BUILTIN = {
    "accounts": {
        "westpeak": [
            {"email": "ava.chen@trywestpeaknow.example", "first_name": "Ava", "last_name": "Chen",
             "status": 1, "warmup_status": 1, "stat_warmup_score": 96},
            {"email": "sara.n@westpeakgrowth.example", "first_name": "Sara", "last_name": "N",
             "status": 1, "warmup_status": 1, "stat_warmup_score": 92},
            {"email": "olivia.hart@inlumereach.example", "first_name": "Olivia", "last_name": "Hart",
             "status": -3, "warmup_status": 1, "stat_warmup_score": 70},
        ],
    },
    "daily": {"ava.chen@trywestpeaknow.example": [140, 1], "sara.n@westpeakgrowth.example": [120, 1],
              "olivia.hart@inlumereach.example": [90, 6]},
    "emails": {},
    "dns": {},
}


def fleet():
    """The fleet file, re-read when its mtime changes; else BUILTIN."""
    p = FLEET["path"]
    if not p:
        return BUILTIN
    try:
        m = os.path.getmtime(p)
    except OSError:
        return FLEET["data"] or BUILTIN
    if m != FLEET["mtime"]:
        with open(p, encoding="utf-8") as f:
            FLEET["data"] = json.load(f)
        FLEET["mtime"] = m
    return FLEET["data"]


def threads():
    """The threads file, re-read when its mtime changes; else no thread."""
    p = THREADS["path"]
    if not p:
        return {}
    try:
        m = os.path.getmtime(p)
    except OSError:
        return THREADS["data"]
    if m != THREADS["mtime"]:
        with open(p, encoding="utf-8") as f:
            THREADS["data"] = {k.lower(): v for k, v in json.load(f).items()}
        THREADS["mtime"] = m
    return THREADS["data"]


def thread_page(q):
    lead = (q.get("lead") or [""])[0].strip().lower()
    limit = max(1, min(100, int((q.get("limit") or ["100"])[0] or 100)))
    return {"items": threads().get(lead, [])[:limit], "next_starting_after": None}


def account_body(a):
    out = {k: a.get(k) for k in ("email", "first_name", "last_name", "status", "warmup_status",
                                  "stat_warmup_score", "provider_code", "daily_limit")}
    out["timestamp_created"] = a.get("timestamp_created", "2026-06-01T00:00:00.000Z")
    out["setup_pending"] = False
    return out


def accounts_page(ws, q):
    rows = sorted(fleet().get("accounts", {}).get(ws, []), key=lambda a: a["email"])
    limit = max(1, min(100, int((q.get("limit") or ["100"])[0] or 100), STATE["page_max"] or 100))
    after = (q.get("starting_after") or [""])[0]
    if after:
        rows = [a for a in rows if a["email"] > after]
    page = rows[:limit]
    nxt = page[-1]["email"] if len(rows) > limit else None
    return {"items": [account_body(a) for a in page], "next_starting_after": nxt}


def one_account(ws, email):
    """One mailbox: from the fleet, or a connected one for a mailbox the seeded threads use."""
    email = email.lower()
    for a in fleet().get("accounts", {}).get(ws, []):
        if a["email"].lower() == email:
            return account_body(a)
    if any(m.get("eaccount") == email for t in threads().values() for m in t):
        return account_body({"email": email, "first_name": "Alex", "last_name": "Reed", "status": 1})
    return None


def daily_rows(q):
    """Each mailbox's 7-day totals spread over the last 7 days of the window."""
    emails = [e for e in unquote((q.get("emails") or [""])[0]).split(",") if e]
    end = date.fromisoformat((q.get("end_date") or [date.today().isoformat()])[0])
    totals = fleet().get("daily", {})
    out = []
    for e in emails:
        sent, bounced = totals.get(e.lower(), [0, 0])
        for i in range(7):
            s = sent // 7 + (1 if i < sent % 7 else 0)
            b = bounced // 7 + (1 if i < bounced % 7 else 0)
            out.append({"email_account": e, "date": (end - timedelta(days=i)).isoformat(),
                        "sent": s, "bounced": b, "contacted": s, "replies": 0, "opened": 0})
    return out


def doh_answer(name):
    """SPF/DMARC from the fleet's dns map (default pass); DKIM never found
    (GAP-5: selector unknown -> the Worker reads 'unknown')."""
    name = name.lower().rstrip(".")
    dns = fleet().get("dns", {})
    if name.startswith("_dmarc."):
        rec = dns.get(name[len("_dmarc."):], {})
        txt = None if rec.get("dmarc") == "fail" else "v=DMARC1; p=quarantine; rua=mailto:d@" + name[7:]
    elif "._domainkey." in name:
        txt = None
    else:
        rec = dns.get(name, {})
        txt = None if rec.get("spf") == "fail" else "v=spf1 include:_spf.google.com ~all"
    if txt is None:
        return {"Status": 3, "Question": [{"name": name, "type": 16}]}
    return {"Status": 0, "Question": [{"name": name, "type": 16}],
            "Answer": [{"name": name, "type": 16, "TTL": 300, "data": '"' + txt + '"'}]}


def mx_answer(name):
    """Lead Automation MX (type 15): /_knobs?mx=google|microsoft|none."""
    name = name.lower().rstrip(".")
    q = [{"name": name, "type": 15}]
    if STATE["mx"] == "none":
        return {"Status": 0, "Question": q}
    host = "%s.mail.protection.outlook.com." % name.replace(".", "-") if STATE["mx"] == "microsoft" \
        else "aspmx.l.google.com."
    return {"Status": 0, "Question": q, "Answer": [{"name": name, "type": 15, "TTL": 300, "data": "10 " + host}]}


def fault_for(ws, kind):
    f = STATE["faults"].get(ws)
    if not f:
        return None
    return f["status"] if f.get("path") in (None, kind) else None


def _camp(n, name, status):
    return {"id": "c0ffee00-0000-4000-8000-%012d" % n, "name": name, "status": status}


# Built-in campaigns (only served after /_knobs?campaigns=on). Bryt campaigns
# live in westpeak; status 1 = Active, 0 = Draft.
CAMPAIGNS = {
    "westpeak": [_camp(1, "Bryt - Roofers Q4", 1), _camp(2, "Bryt - Draft copy test", 0),
                 _camp(3, "Westpeak - Retail Nov", 1)],
    "pelicaniq": [_camp(11, "PLQ - Agencies Nov", 1), _camp(12, "PLQ - Draft", 0)],
    "salescanyon": [_camp(21, "SalesCanyon - HVAC", 1)],
    "inlume": [], "salescanyon_ws2": [],
}


def campaign_list(ws, q):
    search = (q.get("search") or [""])[0].lower()
    rows = [c for c in CAMPAIGNS.get(ws, []) if search in c["name"].lower()]
    return {"items": [dict(c, timestamp_created="2026-11-01T00:00:00.000Z") for c in rows],
            "next_starting_after": None}


def campaign_detail(ws, cid):
    for c in CAMPAIGNS.get(ws, []):
        if c["id"] == cid:
            step = {"type": "email", "delay": 0, "variants": [{
                "subject": "Quick question, {{firstName}}",
                "body": "Hi {{firstName}},<br>saw {{companyName}} and thought of you."}]}
            return dict(c, sequences=[{"steps": [step]}])
    return None


# Lead Automation engine: the LEGACY campaigns the E2E seeds
# (ids 1a5eed00-*, e2e/playwright/la.mjs campId) are always served, with
# copy every brand covers. /_knobs?la_bounce=<id>:<sent>:<bounced> sets the
# 24h figure /api/v2/campaigns/analytics answers (default 0 / 0);
# /_knobs?uncontacted=N is the stock POST /api/v2/leads/list counts.
LA_CAMP_PREFIX = "1a5eed00-"
LA_COPY = {"subject": "Quick question, {{firstName|there}}",
           "body": "Hi {{firstName|there}},<br>saw {{companyName}} and thought of you."}


def la_campaign(cid):
    step = {"type": "email", "delay": 0, "variants": [dict(LA_COPY)]}
    return {"id": cid, "name": "E2E " + cid[-4:], "status": 1, "sequences": [{"steps": [step]}]}


def la_analytics(q):
    out = []
    for cid in q.get("ids") or []:
        sent, bounced = STATE["la_bounce"].get(cid, (0, 0))
        out.append({"campaign_id": cid, "campaign_name": "E2E " + cid[-4:], "campaign_status": 1,
                    "leads_count": 0, "contacted_count": sent, "emails_sent_count": sent,
                    "bounced_count": bounced, "reply_count": 0, "completed_count": 0})
    return out


def la_leads_list(body):
    try:
        b = json.loads(body or "{}")
    except ValueError:
        b = {}
    limit = max(1, min(100, int(b.get("limit") or 100)))
    start = int(str(b.get("starting_after") or "u0")[1:] or 0)
    n = min(STATE["uncontacted"], start + limit)
    items = [{"id": "u%d" % i, "email": "uncontacted%d@stock.example" % i} for i in range(start, n)]
    nxt = ("u%d" % n) if n < STATE["uncontacted"] else None
    return {"items": items, "next_starting_after": nxt}


def site_html(domain):
    """SITE_PROBE_BASE homepage: /_knobs?site=en|fr|fail (default en)."""
    lang = "fr" if STATE["site"] == "fr" else "en"
    return ('<!doctype html><html lang="%s"><head><title>%s</title></head>'
            '<body><p>Welcome to %s.</p></body></html>' % (lang, domain, domain)).encode()


def is_campaign_path(p):
    """/api/v2/campaigns or /api/v2/campaigns/{id} (not the analytics paths)."""
    if p == "/api/v2/campaigns":
        return True
    rest = p[len("/api/v2/campaigns/"):] if p.startswith("/api/v2/campaigns/") else ""
    return bool(rest) and "/" not in rest and rest != "analytics"


def leads_invalid(b):
    """A 400 message for a body the real endpoint rejects, else None."""
    if not isinstance(b, dict) or not isinstance(b.get("campaign_id"), str) or not b["campaign_id"]:
        return "campaign_id required"
    k = b.get("idempotency_key")
    if k is not None and (not isinstance(k, str) or not 1 <= len(k) <= 128):
        return "idempotency_key 1..128"
    leads = b.get("leads")
    if not isinstance(leads, list) or not 1 <= len(leads) <= 1000:
        return "leads 1..1000"
    for l in leads:
        if not isinstance(l, dict) or not isinstance(l.get("email"), str):
            return "lead.email required"
        extra = set(l) - LEAD_KEYS
        if extra:
            return "lead.%s not allowed" % sorted(extra)[0]
    return None


def leads_apply(ws, b):
    """Creates the chunk's new leads (caller holds LOCK). -> (answer, created emails)."""
    known = LEDGER["created"].setdefault(ws, set())
    pre = set(STATE["in_workspace"].get(ws, [])) | set(STATE["in_workspace"].get("*", []))
    seen, created = set(), []
    n = {"invalid": 0, "dup": 0, "skip": 0, "camp": 0}
    for i, l in enumerate(b["leads"]):
        e = l["email"].strip().lower()
        if "@" not in e or "." not in e.split("@")[-1]:
            n["invalid"] += 1
        elif e in seen:
            n["dup"] += 1
        elif e in known or e in pre:
            seen.add(e)
            n["skip" if b.get("skip_if_in_workspace") is True else "camp"] += 1
        else:
            seen.add(e)
            known.add(e)
            LEDGER["ids"] += 1
            created.append({"index": i, "id": "stub-lead-%d" % LEDGER["ids"], "email": e,
                            "first_name": l.get("first_name"), "last_name": l.get("last_name"),
                            "phone": l.get("phone")})
    answer = {"status": "success", "total_sent": len(b["leads"]), "leads_uploaded": len(created),
              "in_blocklist": 0, "blocklist_used": None, "duplicated_leads": n["camp"],
              "skipped_count": n["skip"], "invalid_email_count": n["invalid"], "incomplete_count": 0,
              "duplicate_email_count": n["dup"], "remaining_in_plan": 100000 - LEDGER["ids"],
              "created_leads": created}
    return answer, [c["email"] for c in created]


class Handler(BaseHTTPRequestHandler):
    server_version = "instantly-dev-stub/1"
    # HTTP/1.1 keep-alive: workerd pools connections, and an HTTP/1.0 server
    # closing each one makes a reused socket fail as a "network" read error
    # now and then. Every response here carries Content-Length.
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quiet; /_calls is the log
        pass

    def send(self, code, body=None):
        raw = b"" if body is None else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def body_text(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n).decode("utf-8", "replace") if n else ""

    def ws(self):
        auth = self.headers.get("Authorization", "")
        key = auth[7:] if auth.startswith("Bearer ") else ""
        ws = key[len(KEY_PREFIX):] if key.startswith(KEY_PREFIX) else ""
        return ws if ws in WORKSPACES else None

    def record(self, path, ws, code):
        with LOCK:
            CALLS.append({"method": self.command, "path": path, "ws": ws, "status": code,
                          "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def do_PATCH(self):
        self.route("PATCH")

    def do_DELETE(self):
        self.route("DELETE")

    def route(self, method):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        p = u.path
        if p == "/_knobs":
            return self.knobs(q)
        if p == "/_posted":
            with LOCK:
                return self.send(200, POSTED)
        if p == "/_calls":
            with LOCK:
                return self.send(200, {"calls": CALLS})
        if p == "/_reset" and method == "POST":
            with LOCK:
                for v in POSTED.values():
                    v.clear()
                CALLS.clear()
                LEDGER.update(created={}, replays={}, ids=0)
            return self.send(200, {"ok": True})
        if p == "/dns-query" and method == "GET":
            return self.doh(q)
        if p.startswith("/slack/") and method == "POST":
            return self.slack(p)
        if p.startswith("/site/") and method == "GET":
            return self.site(p)
        if p.startswith("/api/"):
            return self.instantly(method, p, q)
        return self.send(404, {"error": "not_found"})

    def instantly(self, method, p, q):
        ws = self.ws()
        if method != "GET":
            body = self.body_text()
            if method == "POST" and p == "/api/v2/emails/reply" and not ws:
                self.record(p, None, 401)
                return self.send(401, {"error": "invalid_key"})
            if method == "POST" and p == "/api/v2/emails/reply" and ws:
                with LOCK:
                    POSTED["replies"].append({"ws": ws, "body": body})
                    rid = "stub-reply-%d" % len(POSTED["replies"])
                self.record(p, ws, 200)
                return self.send(200, {"id": rid})
            if method == "POST" and p == "/api/v2/leads/add":
                return self.leads_add(p, ws, body)
            if method == "POST" and p == "/api/v2/leads/list" and ws:
                fault = fault_for(ws, "leads_list")
                self.record(p, ws, int(fault) if fault and fault != "timeout" else 200)
                if fault and fault != "timeout":
                    return self.send(int(fault), {"error": "stub_fault"})
                return self.send(200, la_leads_list(body))
            with LOCK:
                POSTED["refused"].append({"method": method, "path": p, "ws": ws})
            self.record(p, ws, 405)
            return self.send(405, {"error": "stub_refuses_writes"})
        if not ws:
            self.record(p, None, 401)
            return self.send(401, {"error": "invalid_key"})
        kind = ("analytics" if p == "/api/v2/accounts/analytics/daily" else
                "accounts" if p == "/api/v2/accounts" else
                "account" if p.startswith("/api/v2/accounts/") else
                "emails" if p.startswith("/api/v2/emails/") else
                "thread" if p == "/api/v2/emails" and q.get("lead") else
                "camp_analytics" if p == "/api/v2/campaigns/analytics" else
                "la_campaign" if p.startswith("/api/v2/campaigns/" + LA_CAMP_PREFIX) else
                "campaigns" if STATE["campaigns"] and is_campaign_path(p) else "other")
        fault = fault_for(ws, kind) if kind != "other" else None
        if fault == "timeout":
            self.record(p, ws, "timeout")
            time.sleep(TIMEOUT_SLEEP_S)
            return self.send(504, {"error": "stub_timeout"})
        if fault:
            self.record(p, ws, int(fault))
            return self.send(int(fault), {"error": "stub_fault"})
        if kind == "accounts":
            body = accounts_page(ws, q)
        elif kind == "account":
            body = one_account(ws, unquote(p[len("/api/v2/accounts/"):]))
            if body is None:
                self.record(p, ws, 404)
                return self.send(404, {"error": "not_found"})
        elif kind == "analytics":
            body = daily_rows(q)
        elif kind == "emails":
            eid = unquote(p[len("/api/v2/emails/"):])
            acct = STATE["emails"].get(eid) or fleet().get("emails", {}).get(eid)
            if not acct:
                self.record(p, ws, 404)
                return self.send(404, {"error": "not_found"})
            body = {"id": eid, "eaccount": acct, "ue_type": 2, "lead": "lead@example.com"}
        elif kind == "thread":
            body = thread_page(q)
        elif kind == "camp_analytics":
            body = la_analytics(q)
        elif kind == "la_campaign":
            body = la_campaign(unquote(p[len("/api/v2/campaigns/"):]))
        elif kind == "campaigns" and p == "/api/v2/campaigns":
            body = campaign_list(ws, q)
        elif kind == "campaigns":
            body = campaign_detail(ws, unquote(p[len("/api/v2/campaigns/"):]))
            if body is None:
                self.record(p, ws, 404)
                return self.send(404, {"error": "not_found"})
        elif p == "/api/v2/api-keys":
            body = {"items": []}
        else:
            self.record(p, ws, 404)
            return self.send(404, {"error": "not_found"})
        self.record(p, ws, 200)
        return self.send(200, body)

    def leads_add(self, p, ws, raw):
        """POST /api/v2/leads/add: fault sequence, then validation, then replay or apply."""
        if not ws:
            self.record(p, None, 401)
            return self.send(401, {"statusCode": 401, "error": "Unauthorized", "message": "invalid_key"})
        with LOCK:
            step = STATE["leads_fail"].pop(0) if STATE["leads_fail"] else None
        fault = None if step == "ok" else (step or fault_for(ws, "leads_add"))
        if fault == "timeout":
            self.record(p, ws, "timeout")
            time.sleep(TIMEOUT_SLEEP_S)
            return self.send(504, {"error": "stub_timeout"})
        if fault and fault != "lost":
            with LOCK:
                POSTED["leads"].append({"ws": ws, "status": int(fault), "created": [], "replay": False})
            self.record(p, ws, int(fault))
            return self.send(int(fault), {"statusCode": int(fault), "error": "stub_fault", "message": "stub_fault"})
        try:
            b = json.loads(raw or "")
        except ValueError:
            b = None
        bad = leads_invalid(b)
        if bad:
            self.record(p, ws, 400)
            return self.send(400, {"statusCode": 400, "error": "Bad Request", "message": bad})
        with LOCK:
            key = b.get("idempotency_key")
            rk = (ws, key) if key else None
            leads_json = json.dumps(b["leads"], sort_keys=True)
            prior = LEDGER["replays"].get(rk) if rk else None
            status, created, replay = 200, [], prior is not None
            if prior and prior[0] != leads_json:
                status, answer = 422, {"statusCode": 422, "error": "Unprocessable", "message": "idempotency_key reused"}
            elif prior:
                answer = prior[1]
            else:
                answer, created = leads_apply(ws, b)
                if rk:
                    LEDGER["replays"][rk] = (leads_json, answer)
            if fault == "lost" and status == 200:
                status, answer = 504, {"error": "stub_lost"}
            POSTED["leads"].append({"ws": ws, "status": status, "campaign_id": b["campaign_id"],
                                    "idempotency_key": key, "total_sent": len(b["leads"]),
                                    "skip_if_in_workspace": b.get("skip_if_in_workspace"),
                                    "created": created, "replay": replay, "leads": b["leads"]})
        self.record(p, ws, status)
        return self.send(status, answer)

    def doh(self, q):
        name = (q.get("name") or [""])[0]
        mode = STATE["doh"]
        self.record("/dns-query", None, 503 if mode == "down" else 200)
        if mode == "down":
            return self.send(503, {"error": "stub_doh_down"})
        if mode == "servfail":
            return self.send(200, {"Status": 2, "Question": [{"name": name, "type": 16}]})
        qtype = ((q.get("type") or ["TXT"])[0] or "TXT").upper()
        raw = json.dumps(mx_answer(name) if qtype == "MX" else doh_answer(name)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/dns-json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def site(self, p):
        domain = unquote(p[len("/site/"):]).strip("/").split("/")[0]
        self.record("/site", None, 503 if STATE["site"] == "fail" else 200)
        if STATE["site"] == "fail":
            return self.send(503, {"error": "stub_site_down"})
        raw = site_html(domain)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def slack(self, p):
        text = self.body_text()
        mode = STATE["slack"]
        code = 200 if mode == "ok" else int(mode)
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        with LOCK:
            POSTED["slack"].append({"path": p, "status": code, "body": parsed, "raw": text})
        raw = b"ok" if code == 200 else b"invalid_token"
        self.send_response(code)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def knobs(self, q):
        one = lambda k: (q.get(k) or [None])[0]
        with LOCK:
            if one("reset"):
                STATE.update(faults={}, doh="ok", slack="ok", emails={}, page_max=None,
                             in_workspace={}, leads_fail=[], campaigns=False,
                             la_bounce={}, uncontacted=0, mx="google", site="en")
            lb = one("la_bounce")
            if lb:
                parts = lb.split(":")
                if len(parts) != 3 or not parts[1].isdigit() or not parts[2].isdigit():
                    return self.send(400, {"error": "bad_la_bounce", "want": "<campaign_id>:<sent>:<bounced>"})
                STATE["la_bounce"][parts[0]] = (int(parts[1]), int(parts[2]))
            unc = one("uncontacted")
            if unc:
                if not unc.isdigit():
                    return self.send(400, {"error": "bad_uncontacted"})
                STATE["uncontacted"] = int(unc)
            for k, allowed in (("mx", ("google", "microsoft", "none")), ("site", ("en", "fr", "fail"))):
                v = one(k)
                if v:
                    if v not in allowed:
                        return self.send(400, {"error": "bad_" + k})
                    STATE[k] = v
            ws, status = one("ws"), one("status")
            if ws:
                if ws not in WORKSPACES:
                    return self.send(400, {"error": "unknown_workspace", "workspaces": WORKSPACES})
                if status in (None, "ok"):
                    STATE["faults"].pop(ws, None)
                elif status in FAULT_CODES:
                    path = one("path")
                    if path not in FAULT_PATHS:
                        return self.send(400, {"error": "bad_path"})
                    STATE["faults"][ws] = {"status": status, "path": path}
                else:
                    return self.send(400, {"error": "bad_status", "allowed": sorted(FAULT_CODES)})
            doh = one("doh")
            if doh:
                if doh not in ("ok", "down", "servfail"):
                    return self.send(400, {"error": "bad_doh"})
                STATE["doh"] = doh
            slack = one("slack")
            if slack:
                if slack not in ("ok", "403", "404", "410", "500", "503"):
                    return self.send(400, {"error": "bad_slack"})
                STATE["slack"] = slack
            page_max = one("page_max")
            if page_max:
                if not page_max.isdigit() or not 1 <= int(page_max) <= 100:
                    return self.send(400, {"error": "bad_page_max"})
                STATE["page_max"] = int(page_max)
            iw = one("in_workspace")
            if iw:
                bucket = STATE["in_workspace"].setdefault(one("in_ws") or "*", [])
                bucket.extend(e.strip().lower() for e in iw.split(",") if e.strip())
            lf = one("leads_fail")
            if lf:
                seq = [x.strip() for x in lf.split(",") if x.strip()]
                if any(x not in FAULT_CODES and x not in ("ok", "lost") for x in seq):
                    return self.send(400, {"error": "bad_leads_fail"})
                STATE["leads_fail"] = seq
            camps = one("campaigns")
            if camps:
                if camps not in ("on", "off"):
                    return self.send(400, {"error": "bad_campaigns"})
                STATE["campaigns"] = camps == "on"
            if one("email_id") and one("eaccount"):
                STATE["emails"][one("email_id")] = one("eaccount").lower()
            return self.send(200, {"ok": True, **STATE})


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", type=int, default=8799)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--fleet", help="fleet JSON from scripts/seed-mailboxes.mjs")
    ap.add_argument("--threads", help="threads JSON from scripts/seed-aidrafts.mjs")
    a = ap.parse_args()
    if a.threads:
        THREADS["path"] = a.threads
        threads()  # fail fast on a bad file
    if a.fleet:
        FLEET["path"] = a.fleet
        fleet()  # fail fast on a bad file
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    print("instantly-dev-stub on http://%s:%d (fleet: %s)" % (a.host, a.port, a.fleet or "built-in"),
          flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
