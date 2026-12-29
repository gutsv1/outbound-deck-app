#!/usr/bin/env python3
"""Local stand-in for the BuiltWith MCP list-api and the EmailListVerify bulk
API (Lead Automation Phase 2), for `wrangler dev` and the Playwright suite
only. Task 14 = BuiltWith half; task 15 = EmailListVerify half (same port).

WHY THIS EXISTS. The BuiltWith key that lists sites can also BUY (mpp-*,
payment-*, x402-* tools), and every new technology queried takes one of the
account's technology slots (limit 190). A dev Worker or an E2E run must never
reach api.builtwith.com. This process listens on 127.0.0.1 ONLY (it refuses
any other --host) and answers like the real server:

    POST /mcp    JSON-RPC 2.0 tools/call list-api {tech, country, meta:true, offset?}
                 -> result.content[0].text = JSON {NextOffset, Results:[...]}
                 Any other method or tool name is REFUSED (JSON-RPC error,
                 HTTP 400) and recorded on /_posted "refused", so a test can
                 assert the Worker never tried one (ENG-INT-046).

The Bearer key must be `e2e-bw-key` (or --key). Data is generated per
(tech, country): --rows sites (default 6), --page-size per page (default 3),
offsets "p1", "p2", ... then "END". Domains are fictional `.example` names
with on-domain addresses, verticals cycling through --verticals. Countries
come back as BuiltWith codes (GB -> "UK").

Knobs (GET or POST, query string; `GET /_knobs` alone shows them):
    /_knobs?fail=503&times=2      next 2 list calls answer 503, then normal
            fail = 401|403|429|500|503|timeout|techlimit|unknown|bad|ok
    /_knobs?rows=0                every (tech, country) is empty (NextOffset END)
    /_knobs?rows=9&page_size=4
    /_knobs?empty_tech=Shopify    that technology always answers END, no rows
    /_knobs?sse=1                 answer as one SSE frame (text/event-stream)
    /_reset                       knobs back to the defaults, recordings cleared
    GET /_posted                  {"calls": [...list-api args...], "refused": [...]}

EmailListVerify half (src/elv.ts, same three calls as lg_elv.py). The key
must come in the x-api-key header as `e2e-elv-key` (or --elv-key); a key in
the query string is refused (400) and recorded on /_posted "elv_refused".
    POST /api/verifyApiFile              multipart file_contents (+ quality)
                                         -> list id as text, e.g. 9001
    GET  /api/maillists/<id>/progress    {"status": "processing"|"finished", "progress": N}
    GET  /api/maillists/<id>?format=csv  CSV "email,ELV Result"
Results by local part: info@ -> ok_for_all, bad*@ -> email_disabled,
unknown*@ -> unknown, everything else ok. Knobs:
    /_knobs?elv_fail=credits            uploads answer 403 NOT_ENOUGH_CREDIT
            elv_fail = credits|401|503|stuck|partial|bad|ok, elv_times=N as `times`
            stuck   = progress never finishes;  partial = the file drops the
            second half of the list;  bad = the file is an HTML page
    /_knobs?elv_polls=2                  progress reads before a list finishes
    GET /_posted  also {"elv": [{call, list, n}], "elv_refused": [...]}

    python3 scripts/builtwith-dev-stub.py            # 127.0.0.1:8796
    BUILTWITH_MCP_BASE=http://127.0.0.1:8796/mcp BUILTWITH_API_KEY=e2e-bw-key
    ELV_API_BASE=http://127.0.0.1:8796 ELV_API_KEY=e2e-elv-key
"""
import argparse
import json
import sys
import threading
import time
import email
import email.policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

TOOL = "list-api"
LOCK = threading.Lock()
DEFAULTS = {"fail": "ok", "times": 0, "rows": 6, "page_size": 3, "empty_tech": "", "sse": 0,
            "elv_fail": "ok", "elv_times": 0, "elv_polls": 1}
KNOBS = dict(DEFAULTS)
POSTED = {"calls": [], "refused": [], "elv": [], "elv_refused": []}
ELV_LISTS = {}
CFG = {"key": "e2e-bw-key", "elv_key": "e2e-elv-key", "verticals": ["Business And Industrial", "Health And Fitness", "Unknown"]}


def slug(s):
    out = "".join(ch.lower() if ch.isalnum() else "-" for ch in s).strip("-")
    return "-".join(p for p in out.split("-") if p) or "x"


def site(tech, country, i):
    """One Results[] row, deterministic for (tech, country, i)."""
    dom = "%s-%s-site%d.example" % (slug(tech), country.lower(), i + 1)
    vert = CFG["verticals"][i % len(CFG["verticals"])]
    # The Inlume rule keeps only practice-like names under Health And Fitness.
    kind = "Dental Clinic" if vert == "Health And Fitness" else "Site"
    meta = {
        "CompanyName": "%s %s %s %d" % (tech, country, kind, i + 1),
        "Emails": ["info@" + dom, {"Email": "owner@" + dom, "Name": "Sam Owner%d" % (i + 1), "Title": "Owner"}],
        "Social": [], "Telephones": [], "Vertical": vert, "City": "Testville",
    }
    return {"D": dom, "Country": country, "E": 0, "S": 287, "R": 1000 + i, "LD": 1794355200,
            "FD": 1700000000, "META": meta}


def page(tech, country, offset):
    with LOCK:
        rows, size, empty = int(KNOBS["rows"]), max(1, int(KNOBS["page_size"])), KNOBS["empty_tech"]
    if empty and tech.lower() in [t.strip().lower() for t in empty.split(",")]:
        rows = 0
    start = 0
    if offset:
        try:
            start = int(str(offset).lstrip("p")) * size
        except ValueError:
            return None
    results = [site(tech, country, i) for i in range(start, min(rows, start + size))]
    nxt = start // size + 1
    return {"NextOffset": ("p%d" % nxt) if nxt * size < rows else "END", "Results": results}


def rpc_text(obj, is_error=False):
    res = {"content": [{"type": "text", "text": obj if isinstance(obj, str) else json.dumps(obj)}]}
    if is_error:
        res["isError"] = True
    return {"jsonrpc": "2.0", "id": 1, "result": res}


def take_fault(name="fail", times="times"):
    """The current fault, consuming one of `times` (0 = forever)."""
    with LOCK:
        f = KNOBS[name]
        if f != "ok" and int(KNOBS[times]) > 0:
            KNOBS[times] = int(KNOBS[times]) - 1
            if KNOBS[times] == 0:
                KNOBS[name] = "ok"
        return f


def elv_result(email):
    """Deterministic ELV answer by local part (info@ is a catch-all)."""
    local = email.split("@", 1)[0]
    if local == "info":
        return "ok_for_all"
    if local.startswith("bad"):
        return "email_disabled"
    if local.startswith("unknown"):
        return "unknown"
    return "ok"


def multipart_emails(ctype, body):
    """The addresses in the file_contents part (CSV with an `email` header)."""
    msg = BytesParser(policy=email.policy.default).parsebytes(
        b"Content-Type: " + ctype.encode() + b"\r\n\r\n" + body)
    if not msg.is_multipart():
        return None
    for part in msg.iter_parts():
        if part.get_param("name", header="content-disposition") == "file_contents":
            text = part.get_payload(decode=True).decode("utf-8", "replace")
            rows = [r.strip() for r in text.splitlines() if r.strip()]
            return [r.lower() for r in rows if "@" in r]
    return None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, status, obj, ctype="application/json"):
        raw = obj if isinstance(obj, (bytes, str)) else json.dumps(obj)
        raw = raw.encode() if isinstance(raw, str) else raw
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def knobs(self, q):
        with LOCK:
            for k in DEFAULTS:
                if k in q:
                    v = q[k][0]
                    KNOBS[k] = int(v) if isinstance(DEFAULTS[k], int) else v
            return dict(KNOBS)

    def route(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/_knobs":
            return self.send(200, self.knobs(q))
        if u.path == "/_reset":
            with LOCK:
                KNOBS.clear()
                KNOBS.update(DEFAULTS)
                for v in POSTED.values():
                    v.clear()
                ELV_LISTS.clear()
            return self.send(200, {"ok": True})
        if u.path == "/_posted":
            with LOCK:
                return self.send(200, json.loads(json.dumps(POSTED)))
        if u.path == "/mcp" and self.command == "POST":
            return self.mcp()
        if u.path.startswith("/api/"):
            return self.elv(u, q)
        return self.send(404, {"error": "not_found"})

    do_GET = route
    do_POST = route

    def mcp(self):
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self.send(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
        params = body.get("params") if isinstance(body, dict) else None
        name = params.get("name") if isinstance(params, dict) else None
        args = params.get("arguments") if isinstance(params, dict) else None
        if not isinstance(body, dict) or body.get("method") != "tools/call" or name != TOOL or not isinstance(args, dict):
            with LOCK:
                POSTED["refused"].append({"method": body.get("method") if isinstance(body, dict) else None,
                                          "name": name, "at": time.time()})
            return self.send(400, {"jsonrpc": "2.0", "id": 1,
                                   "error": {"code": -32601, "message": "stub: only list-api is allowed"}})
        if self.headers.get("Authorization", "") != "Bearer " + CFG["key"]:
            return self.send(401, {"error": "unauthorized"})
        with LOCK:
            POSTED["calls"].append(dict(args))
        fault = take_fault()
        if fault in ("401", "403", "429", "500", "503"):
            return self.send(int(fault), {"error": "stub fault %s" % fault})
        if fault == "timeout":
            time.sleep(70)
            return self.send(504, {"error": "stub timeout"})
        if fault == "techlimit":
            return self.reply(rpc_text({"Errors": [{"Message": "Over technology limit of 190"}]}))
        if fault == "unknown":
            return self.reply(rpc_text({"Errors": [{"Message": "No technology with that name found"}]}))
        if fault == "bad":
            return self.reply(rpc_text("<html>not the list</html>"))
        if args.get("meta") is not True or not args.get("tech") or not args.get("country"):
            return self.reply(rpc_text({"Errors": [{"Message": "stub: tech, country and meta:true required"}]}))
        data = page(str(args["tech"]), str(args["country"]).upper(), args.get("offset"))
        if data is None:
            return self.reply(rpc_text({"Errors": [{"Message": "Invalid offset"}]}))
        return self.reply(rpc_text(data))

    # -- EmailListVerify half ---------------------------------------------
    def elv(self, u, q):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        if any(k.lower() in ("secret", "key", "api_key", "x-api-key") for k in q):
            with LOCK:
                POSTED["elv_refused"].append({"path": u.path, "why": "key_in_url", "at": time.time()})
            return self.send(400, {"error": "stub: the key must not be in the URL"})
        if self.headers.get("x-api-key", "") != CFG["elv_key"]:
            return self.send(401, {"error": "INVALID_API_KEY"})
        parts = [p for p in u.path.split("/") if p]
        if self.command == "POST" and parts == ["api", "verifyApiFile"]:
            return self.elv_upload(body)
        if self.command == "GET" and len(parts) in (3, 4) and parts[:2] == ["api", "maillists"]:
            with LOCK:
                lst = ELV_LISTS.get(parts[2])
            if lst is None:
                return self.send(404, {"error": "list not found"})
            if len(parts) == 4 and parts[3] == "progress":
                return self.elv_progress(parts[2], lst)
            if len(parts) == 3:
                return self.elv_download(parts[2], lst)
        with LOCK:
            POSTED["elv_refused"].append({"path": u.path, "why": "unknown_call", "at": time.time()})
        return self.send(404, {"error": "not_found"})

    def elv_fault(self, call, list_id, count):
        with LOCK:
            POSTED["elv"].append({"call": call, "list": list_id, "n": count})
        return take_fault("elv_fail", "elv_times")

    def elv_upload(self, body):
        emails = multipart_emails(self.headers.get("Content-Type", ""), body)
        fault = self.elv_fault("upload", None, len(emails or []))
        if fault == "credits":
            return self.send(403, {"error": "NOT_ENOUGH_CREDIT"})
        if fault in ("401", "503"):
            return self.send(int(fault), {"error": "stub fault %s" % fault})
        if not emails:
            return self.send(400, {"error": "file_contents with an email column required"})
        with LOCK:
            list_id = str(9000 + len(ELV_LISTS) + 1)
            ELV_LISTS[list_id] = {"emails": emails, "polls": 0, "stuck": fault == "stuck"}
        return self.send(200, list_id, "text/plain")

    def elv_progress(self, list_id, lst):
        fault = self.elv_fault("progress", list_id, len(lst["emails"]))
        if fault in ("401", "503"):
            return self.send(int(fault), {"error": "stub fault %s" % fault})
        with LOCK:
            lst["polls"] += 1
            stuck = lst["stuck"] or fault == "stuck"
            done = not stuck and lst["polls"] > int(KNOBS["elv_polls"])
        if done:
            return self.send(200, {"status": "finished", "progress": 100})
        return self.send(200, {"status": "processing", "progress": 0 if stuck else 50})

    def elv_download(self, list_id, lst):
        fault = self.elv_fault("download", list_id, len(lst["emails"]))
        if fault in ("401", "503"):
            return self.send(int(fault), {"error": "stub fault %s" % fault})
        if fault == "bad":
            return self.send(200, "<html><body>maintenance</body></html>", "text/html")
        emails = lst["emails"]
        if fault == "partial":
            emails = emails[: (len(emails) + 1) // 2]
        rows = ["email,ELV Result"] + ["%s,%s" % (e, elv_result(e)) for e in emails]
        return self.send(200, "\r\n".join(rows) + "\r\n", "text/csv")

    def reply(self, env):
        with LOCK:
            sse = int(KNOBS["sse"])
        if sse:
            return self.send(200, "event: message\ndata: %s\n\n" % json.dumps(env), "text/event-stream")
        return self.send(200, env)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", type=int, default=8796)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--key", default=CFG["key"])
    ap.add_argument("--verticals", help="comma list of META.Vertical values to cycle")
    ap.add_argument("--elv-key", default=CFG["elv_key"])
    a = ap.parse_args()
    if a.host not in ("127.0.0.1", "localhost", "::1"):
        print("builtwith-dev-stub: loopback only, refusing --host %s" % a.host, file=sys.stderr)
        return 2
    CFG["key"] = a.key
    CFG["elv_key"] = a.elv_key
    if a.verticals:
        CFG["verticals"] = [v.strip() for v in a.verticals.split(",") if v.strip()]
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    print("builtwith-dev-stub on http://%s:%d/mcp (ELV: /api/...)" % (a.host, a.port), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
