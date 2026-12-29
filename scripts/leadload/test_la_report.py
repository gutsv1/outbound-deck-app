"""la_report.py tests: LA-PY-001 / LA-PY-002 (MON-UNIT-068/069) + MON-INT-008.

WHY: the reporter is the frozen client of spec 4.1. A stub HTTP server on
127.0.0.1 records bodies; no real network is used. MON-INT-008 runs only
when LA_INT_URL points at a local `wrangler dev` (see DEPLOY.md)."""
import http.server
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request

import pytest

sys.path.insert(0, os.path.dirname(__file__))
import la_report  # noqa: E402

TOKEN = "s3cr3t-token-value"


class Stub:
    def __init__(self):
        self.calls, self.codes, self.delay = [], [], 0
        stub = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length", 0))
                stub.calls.append({"path": self.path, "auth": self.headers.get("Authorization"),
                                   "body": json.loads(self.rfile.read(n))})
                if stub.delay:
                    time.sleep(stub.delay)
                code = stub.codes.pop(0) if stub.codes else 200
                out = json.dumps({"ok": code == 200, "run_id": 1, "state": "created",
                                  "error": "invalid_run", "field": "status"}).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]


@pytest.fixture
def stub(monkeypatch):
    s = Stub()
    monkeypatch.setenv("LEADGEN_INGEST_TOKEN", TOKEN)
    monkeypatch.setenv("OUTBOUND_DECK_URL", s.url + "/")
    monkeypatch.setenv("LA_REPORT_TIMEOUT", "2")
    monkeypatch.setattr(la_report, "_sleep", lambda s: None)
    yield s
    s.srv.shutdown()


def test_la_py_001_bodies_for_start_progress_finish(stub):
    """LA-PY-001: same run_key, bearer from env, running/running/<final>."""
    run = la_report.start("bw-topup cloudpeak", reporter="leadgen-host/bw_topup.py",
                          campaign_id="3a0cfbcd-4dc2-4d23-a5c9-9e48cdaf3424", source="builtwith",
                          technologies=["Shopify"], countries=["US", "GB"])
    run.progress(stage="filtering", counts={"pulled": 4200}, filter_breakdown={"country": 610})
    run.finish("partial", counts={"loaded": 968}, failure_code="instantly_partial",
               failure_reason="x" * 900, verify_breakdown={"ok": 1012},
               load_breakdown={"duplicated_leads": 31})
    run.finish("done")  # inert after finish
    assert len(stub.calls) == 3
    b = [c["body"] for c in stub.calls]
    assert {c["path"] for c in stub.calls} == {"/api/ingest/lead-load-run"}
    assert {c["auth"] for c in stub.calls} == {"Bearer " + TOKEN}
    assert len({x["run_key"] for x in b}) == 1
    assert b[0]["run_key"].startswith("bw-topup-cloudpeak-")
    assert [x["status"] for x in b] == ["running", "running", "partial"]
    assert b[0]["stage"] == "pulling" and b[0]["origin"] == "script" and "counts" not in b[0]
    assert b[0]["technologies"] == ["Shopify"] and b[0]["source"] == "builtwith"
    assert b[2]["counts"] == {"pulled": 4200, "loaded": 968}  # merged, never blanked
    assert b[2]["filter_breakdown"] == {"country": 610}
    assert b[2]["verify_breakdown"] == {"ok": 1012}
    assert b[2]["load_breakdown"] == {"duplicated_leads": 31}
    assert b[2]["failure_code"] == "instantly_partial" and len(b[2]["failure_reason"]) == 500
    assert b[2]["finished_at"].endswith("Z") and b[0]["started_at"] == b[2]["started_at"]


def test_la_py_002_failures_swallowed_token_never_printed(stub, capsys):
    """LA-PY-002: 5xx retried then swallowed, 4xx not retried, no raise."""
    stub.codes = [503, 503, 503]
    run = la_report.start("refill")
    assert run.last is None and len(stub.calls) == 3
    stub.codes = [400]
    assert run.progress(counts={"pulled": 1}) is None and len(stub.calls) == 4
    stub.codes = [500]
    assert run.progress()["ok"] is True  # retry succeeds
    err = capsys.readouterr()
    assert "report failed (HTTP 503)" in err.err and "invalid_run status" in err.err
    assert TOKEN not in err.out + err.err


def test_la_py_002_network_error_and_timeout(stub, monkeypatch, capsys):
    monkeypatch.setenv("LA_REPORT_TIMEOUT", "0.3")
    stub.delay = 1
    assert la_report.start("slow").last is None
    stub.delay = 0
    monkeypatch.setenv("OUTBOUND_DECK_URL", "http://127.0.0.1:1")
    assert la_report.post({"run_key": "k", "status": "running"}) is None
    assert TOKEN not in "".join(capsys.readouterr())


def test_la_py_002_token_unset_no_request(stub, monkeypatch, capsys):
    monkeypatch.delenv("LEADGEN_INGEST_TOKEN")
    la_report.start("x").finish("done")
    assert stub.calls == []
    assert capsys.readouterr().err.count("LEADGEN_INGEST_TOKEN unset") == 2


def test_run_key_rules():
    k = la_report.make_run_key("la_engine/../a b" * 20, at="2026-12-03T21:00:07Z")
    assert len(k) <= 128 and not k.startswith("la_")
    assert all(c.isalnum() or c in "._:-" for c in k)
    assert la_report.make_run_key("", at="T").startswith("run-")


def test_context_manager_reports_crash_then_reraises(stub):
    with pytest.raises(ValueError):
        with la_report.start("crash") as run:
            raise ValueError("boom")
    last = stub.calls[-1]["body"]
    assert last["status"] == "failed" and last["failure_code"] == "loader_exception"
    assert "boom" in last["failure_reason"]
    with la_report.start("ok"):
        pass
    assert stub.calls[-1]["body"]["status"] == "done"



def test_run_key_has_random_suffix():
    """Two runs with the same prefix in the same second get different keys."""
    a = la_report.make_run_key("bw", at="2026-12-03T21:00:07Z")
    b = la_report.make_run_key("bw", at="2026-12-03T21:00:07Z")
    assert a != b and a.startswith("bw-2026-12-03T21:00:07Z-") and len(a) == len(b)


def test_crash_reason_is_redacted(stub):
    """Major #1: URLs and credential values never leave the reporter."""
    msg = ("Max retries exceeded with url: https://api.builtwith.com/lists11/api.json?KEY=bwsecret1&TECH=x"
           " /x?api_key=elvsecret2 token=tok3 password: pw4 Authorization: Bearer bear5 secret='s6'")
    with pytest.raises(RuntimeError):
        with la_report.start("crash"):
            raise RuntimeError(msg)
    r = stub.calls[-1]["body"]["failure_reason"]
    for leak in ("bwsecret1", "elvsecret2", "tok3", "pw4", "bear5", "s6", "builtwith.com"):
        assert leak not in r
    assert r.startswith("RuntimeError: Max retries exceeded") and "<url>" in r
    assert la_report._la_redact("plain failure 42") == "plain failure 42"

def test_cli_start_prints_key_and_always_exits_0(stub):
    py = [sys.executable, os.path.join(os.path.dirname(__file__), "la_report.py")]
    env = dict(os.environ)
    p = subprocess.run(py + ["start", "--prefix", "lg-refill", "--source", "storeleads",
                             "--countries", "US,CA"], env=env, capture_output=True, text=True)
    assert p.returncode == 0 and p.stdout.strip().startswith("lg-refill-")
    key = p.stdout.strip()
    p = subprocess.run(py + ["finish", "--run-key", key, "--status", "failed", "--failure-code",
                             "pull_failed", "--counts", '{"pulled": 3}',
                             "--verify-breakdown", '{"invalid": 2}'], env=env,
                       capture_output=True, text=True)
    assert p.returncode == 0
    b = stub.calls[-1]["body"]
    assert b["run_key"] == key and b["status"] == "failed" and b["counts"] == {"pulled": 3}
    assert b["verify_breakdown"] == {"invalid": 2}
    assert subprocess.run(py + ["bogus"], env=env, capture_output=True).returncode == 0
    assert TOKEN not in p.stdout + p.stderr


@pytest.mark.skipif(not os.environ.get("LA_INT_URL"), reason="MON-INT-008 needs LA_INT_URL (local wrangler dev)")
def test_mon_int_008_reports_land_in_a_running_worker(monkeypatch, capsys):
    """MON-INT-008: start/progress/finish against `wrangler dev` with
    LEADGEN_INGEST_TOKEN=e2e-token. A wrong token creates nothing: the next
    good report for the same key is still `created`."""
    monkeypatch.setenv("OUTBOUND_DECK_URL", os.environ["LA_INT_URL"])
    monkeypatch.setattr(la_report, "_sleep", lambda s: None)
    monkeypatch.setenv("LEADGEN_INGEST_TOKEN", "wrong-token")
    bad = la_report.start("mon-int-008-bad")
    assert bad.last is None and bad.finish("done") is None
    monkeypatch.setenv("LEADGEN_INGEST_TOKEN", os.environ.get("LA_INT_TOKEN", "e2e-token"))
    run = la_report.Run(bad.run_key)
    assert run.progress(stage="pulling")["state"] == "created"
    run.finish("done")
    good = la_report.start("mon-int-008", reporter="pytest/mon-int-008", source="builtwith",
                           technologies=["Shopify"], countries=["US"])
    assert good.last["state"] == "created" and good.last["status"] == "running"
    assert good.progress(stage="filtering", counts={"pulled": 50},
                         filter_breakdown={"country": 10})["state"] == "updated"
    fin = good.finish("done", counts={"eligible": 40, "verified": 35, "loaded": 30},
                      verify_breakdown={"ok": 35, "invalid": 5}, load_breakdown={"duplicated_leads": 5})
    assert fin["state"] == "updated" and fin["status"] == "done" and fin["run_id"] == good.last["run_id"]
    again = la_report.Run(good.run_key).finish("failed")
    assert again["state"] == "ignored_terminal" and again["status"] == "done"
    assert "e2e-token" not in "".join(capsys.readouterr())
