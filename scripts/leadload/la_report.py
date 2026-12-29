"""Reference reporter for Outbound Deck Lead Automation (spec 4.1, plan task 8).

WHY: lead loaders on the leadgen host (refill, BuiltWith top-up, recycled
feed) must show up on /lead-automation, and a loader that dies must turn
into a "stalled" then "failed" run. This module is the one way they report:
POST /api/ingest/lead-load-run with the bearer LEADGEN_INGEST_TOKEN.

Contract: stdlib only, never raises, never prints the token. A failed report
logs one warning and returns None, so the calling loader carries on.

    import la_report
    run = la_report.start("bw-topup", reporter="leadgen-host/bw_topup.py",
                          campaign_id=cid, source="builtwith",
                          technologies=["Shopify"], countries=["US"])
    run.progress(stage="filtering", counts={"pulled": 4200})
    run.finish("done", counts={...}, filter_breakdown={...},
               verify_breakdown={"ok": 1012}, load_breakdown={"duplicated_leads": 31})

Env: LEADGEN_INGEST_TOKEN (required, else no request), OUTBOUND_DECK_URL
(default http://localhost:8787), LA_REPORT_TIMEOUT (s, default 15).
"""
import datetime
import json
import os
import re
import secrets
import socket
import sys
import time
import urllib.error
import urllib.request

PATH = "/api/ingest/lead-load-run"
DEFAULT_URL = "http://localhost:8787"
RETRIES = 3          # attempts per report
BACKOFF = (1, 3)     # seconds slept before attempt 2 and 3
TERMINAL = ("done", "partial", "failed", "skipped")
KEY_BAD = re.compile(r"[^A-Za-z0-9._:-]+")
_sleep = time.sleep  # patched by tests


def _la_redact(t):
    """Strip URLs and credential-looking values from free text (exception
    messages often carry the request URL, and BuiltWith/ELV take the key as
    a query parameter). Mirrors the server-side redaction in lacore.ts."""
    t = re.sub(r"https?://\S+", "<url>", str(t))
    t = re.sub(r"(?i)\bbearer\s+\S+", "Bearer <redacted>", t)
    t = re.sub(r"(?i)\b(api[_-]?key|key|token|secret|password|passwd|auth|authorization|bearer)\b"
               r"([\"']?\s*[:=]\s*|\s+)[\"']?[^\s&\"',;]+", r"\1=<redacted>", t)
    return t


def _now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make_run_key(prefix, at=None):
    """`<prefix>-<UTC ISO>-<6 hex>`, restricted to [A-Za-z0-9._:-], <= 128 chars and
    never starting `la_` (reserved for the engine)."""
    p = KEY_BAD.sub("-", str(prefix or "run")).strip("-") or "run"
    if p.startswith("la_"):
        p = "x" + p
    # The random suffix keeps two runs started in the same second apart.
    return (p[:100] + "-" + (at or _now()) + "-" + secrets.token_hex(3))[:128]


def _warn(msg):
    # stderr, which the host loaders already capture. Never contains the token.
    print("la_report: " + msg, file=sys.stderr, flush=True)


def post(body):
    """POST one body. Returns the parsed response dict, or None on any
    failure. Retries network errors, timeouts, 429 and 5xx (incl. 503
    lead_automation_unavailable). 4xx other than 429 is not retried."""
    token = os.environ.get("LEADGEN_INGEST_TOKEN", "").strip()
    if not token:
        _warn("LEADGEN_INGEST_TOKEN unset, run not reported")
        return None
    url = os.environ.get("OUTBOUND_DECK_URL", DEFAULT_URL).rstrip("/") + PATH
    try:
        timeout = float(os.environ.get("LA_REPORT_TIMEOUT", "15"))
        data = json.dumps(body).encode("utf-8")
    except Exception as x:  # bad timeout env or unserialisable body
        _warn("report not sent: %s" % type(x).__name__)
        return None
    last = "?"
    for attempt in range(RETRIES):
        if attempt:
            _sleep(BACKOFF[min(attempt - 1, len(BACKOFF) - 1)])
        req = urllib.request.Request(url, data=data, method="POST", headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
            "User-Agent": "la_report/1"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as e:
            last = "HTTP %s" % e.code
            if e.code != 429 and e.code < 500:
                try:
                    err = json.loads(e.read().decode("utf-8"))
                    last += " %s %s" % (err.get("error", ""), err.get("field", ""))
                except Exception:
                    pass
                break
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as e:
            last = type(e).__name__
        except Exception as e:  # unreadable response etc.
            last = type(e).__name__
            break
    _warn("report failed (%s) run_key=%s status=%s" % (last, body.get("run_key"), body.get("status")))
    return None


class Run:
    """One reported run. Counts and breakdowns are merged across calls
    (ingest replaces them with each report), so `progress(counts={"pulled":
    10})` never blanks a counter sent earlier. After finish() it is inert."""

    def __init__(self, run_key, **fields):
        self.run_key = run_key
        self.fields = {k: v for k, v in fields.items() if v is not None}
        self.fields.setdefault("origin", "script")
        self.fields.setdefault("started_at", _now())
        self.counts = {}
        self.breakdowns = {}
        self.finished = False
        self.last = None

    def _send(self, status, stage, counts, extra):
        if self.finished:
            return None
        try:
            self.counts.update({k: v for k, v in (counts or {}).items() if v is not None})
            for name in ("filter_breakdown", "verify_breakdown", "load_breakdown"):
                if extra.get(name):
                    self.breakdowns.setdefault(name, {}).update(extra.pop(name))
                extra.pop(name, None)
            if stage:
                self.fields["stage"] = stage
            body = dict(self.fields, run_key=self.run_key, status=status, **self.breakdowns)
            if self.counts:
                body["counts"] = dict(self.counts)
            body.update({k: v for k, v in extra.items() if v is not None})
        except Exception as x:
            _warn("report not built: %s" % type(x).__name__)
            return None
        self.last = post(body)
        return self.last

    def progress(self, stage=None, counts=None, **breakdowns):
        """Heartbeat + live counts (status running). Call at least every
        30 min while working, or the run shows as stalled."""
        return self._send("running", stage, counts, breakdowns)

    def finish(self, status="done", counts=None, failure_code=None, failure_reason=None, stage=None, **breakdowns):
        """Final report: done | partial | failed | skipped."""
        if status not in TERMINAL:
            _warn("finish status %r is not terminal, sent as failed" % (status,))
            status = "failed"
        extra = dict(breakdowns, failure_code=failure_code,
                     failure_reason=(_la_redact(failure_reason)[:500] if failure_reason else None),
                     finished_at=_now())
        r = self._send(status, stage, counts, extra)
        self.finished = True
        return r

    def fail(self, failure_code="reported", failure_reason=None, **kw):
        return self.finish("failed", failure_code=failure_code, failure_reason=failure_reason, **kw)

    def __enter__(self):
        return self

    def __exit__(self, et, ev, tb):
        if not self.finished:
            if et is None:
                self.finish("done")
            else:
                self.fail("loader_exception", "%s: %s" % (et.__name__, ev))
        return False  # never swallow the loader's own exception


def start(prefix, run_key=None, stage="pulling", **fields):
    """Create the run (status running) and return its Run. `fields` are
    any spec 4.1 descriptors: reporter, campaign_id, campaign_name,
    workspace, brand, source, technologies, countries, origin."""
    run = Run(run_key or make_run_key(prefix), **fields)
    run.progress(stage=stage)
    return run


def _jarg(v):
    try:
        return json.loads(v) if v else None
    except ValueError:
        _warn("ignored a malformed JSON argument")
        return None


def main(argv=None):
    """CLI for shell loaders. Always exits 0. `start` prints the run_key.
    Each CLI call is its own process: pass the FULL counts every time."""
    import argparse
    ap = argparse.ArgumentParser(prog="la_report.py")
    ap.add_argument("action", choices=("start", "progress", "finish"))
    ap.add_argument("--run-key")
    ap.add_argument("--prefix", default="run")
    ap.add_argument("--status", default="done")
    ap.add_argument("--stage")
    for f in ("reporter", "campaign-id", "campaign-name", "workspace", "brand", "source",
              "failure-code", "failure-reason", "started-at"):
        ap.add_argument("--" + f)
    ap.add_argument("--technologies", help="comma list")
    ap.add_argument("--countries", help="comma list")
    for f in ("counts", "filter-breakdown", "verify-breakdown", "load-breakdown"):
        ap.add_argument("--" + f, help="JSON object")
    try:
        a = ap.parse_args(argv)
    except SystemExit:
        return 0
    split = lambda v: [x.strip() for x in v.split(",") if x.strip()] if v else None
    key = a.run_key or make_run_key(a.prefix)
    run = Run(key, reporter=a.reporter, campaign_id=a.campaign_id, campaign_name=a.campaign_name,
              workspace=a.workspace, brand=a.brand, source=a.source, started_at=a.started_at,
              technologies=split(a.technologies), countries=split(a.countries))
    bd = {k: _jarg(getattr(a, k)) for k in ("filter_breakdown", "verify_breakdown", "load_breakdown")}
    counts = _jarg(a.counts)
    if a.action == "start":
        run.progress(stage=a.stage or "pulling", counts=counts, **bd)
        print(key)
    elif a.action == "progress":
        run.progress(stage=a.stage, counts=counts, **bd)
    else:
        run.finish(a.status, counts=counts, failure_code=a.failure_code,
                   failure_reason=a.failure_reason, stage=a.stage, **bd)
    return 0


if __name__ == "__main__":
    try:
        main()
    except Exception as x:  # the CLI never fails a shell loader
        _warn("cli error: %s" % type(x).__name__)
    sys.exit(0)
