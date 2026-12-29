#!/usr/bin/env python3
"""Daily "Lead Contacted" ingest for Outbound Deck /reports.

Runs on the leadgen host (cron, run.sh). Queries $BIGQUERY_DATASET (a BigQuery copy of
your Instantly data) with report.sql and POSTs per-company
rows (+ "NEW · <bucket>" sub-rows) to $OUTBOUND_DECK_URL/api/ingest/daily-report.

Usage: dailyreport.py [--day YYYY-MM-DD | --from D0 --to D1] [--dry-run]
Default: yesterday UTC. Env: LEADGEN_INGEST_TOKEN, OUTBOUND_DECK_URL, BIGQUERY_DATASET
(<project>.<dataset>), GOOGLE_APPLICATION_CREDENTIALS (service account file).
Exit: 0 stored and final, 75 retry later (zero day refused, or stored while the
leads sync has not landed yet), 1 error.

New positives are counted from raw_leads, which the sync refreshes in a
nightly pass that can finish after the first cron run (or not run at all). The
default run therefore stores yesterday at once, so the day is never missing,
but only marks it done (state/done_<day>) when the leads pass of every
reported workspace started today UTC and succeeded. Until then each cron retry
stores the day again. Once fresh, the run also re-stores the previous
TRAILING_DAYS days, which corrects any day that was stored from a stale table.
"""
import argparse, datetime, json, os, re, sys
import requests
from google.oauth2 import service_account
from google.auth.transport.requests import Request

HERE = os.path.dirname(os.path.abspath(__file__))
SA = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "/srv/leadgen/delivery/sa.json")
DATASET = os.environ.get("BIGQUERY_DATASET", "")  # <project>.<dataset>
DATASET_RE = re.compile(r"^[a-z][a-z0-9-]*\.[A-Za-z0-9_]+$")
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
LEAD_WORKSPACES = ("westpeak", "pelicaniq")  # workspaces whose positives are reported
TRAILING_DAYS = 7
SYNC_SQL = """SELECT workspace, status, UNIX_SECONDS(last_success_at) - CAST(IFNULL(duration_seconds, 0) AS INT64) started
FROM `@dataset.sync_state` WHERE entity = 'leads'"""


def bq(sql):
    if not DATASET_RE.match(DATASET):
        raise RuntimeError("set BIGQUERY_DATASET to <project>.<dataset>")
    sql = sql.replace("@dataset", DATASET)
    cr = service_account.Credentials.from_service_account_file(SA, scopes=["https://www.googleapis.com/auth/bigquery.readonly"])
    cr.refresh(Request())
    r = requests.post("https://bigquery.googleapis.com/bigquery/v2/projects/%s/queries" % DATASET.split(".")[0], timeout=300,
                      headers={"Authorization": "Bearer " + cr.token},
                      json={"query": sql, "useLegacySql": False, "timeoutMs": 280000, "maxResults": 5000})
    j = r.json()
    if "error" in j:
        raise RuntimeError(json.dumps(j["error"])[:400])
    if not j.get("jobComplete", True):
        raise RuntimeError("bq job not complete")
    names = [f["name"] for f in j["schema"]["fields"]]
    return [dict(zip(names, [c["v"] for c in row["f"]])) for row in j.get("rows", [])]


def stale_workspaces(state, today_start):
    """Workspaces whose last successful leads pass did not start today (UTC)."""
    ok = {r["workspace"] for r in state
          if r.get("status") == "success" and r.get("started") is not None and int(float(r["started"])) >= today_start}
    return [w for w in LEAD_WORKSPACES if w not in ok]


def to_rows(raw):
    num = lambda v: int(v) if v is not None else 0
    out = []
    for r in raw:
        row = {"day": r["date"], "company": r["co"], "contacted": num(r["contacted"]), "replies": num(r["replies"]),
               "old_pos": num(r["oldpos"]), "new_pos": None if r["co"] == "SC" else num(r["newpos"]),
               # raw_campaign_daily.bounced is never populated by the sync (0 on
               # every row since 2026-10-01): send null (n/a), not a false 0.
               "sent": num(r["sent"]), "bounced": None}
        if r["k"] == "sub":
            row["parent"] = r["parent"]
        out.append(row)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--day"); ap.add_argument("--from", dest="d0"); ap.add_argument("--to", dest="d1")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    today = datetime.datetime.utcnow().date()
    y = (today - datetime.timedelta(days=1)).isoformat()
    default_run = not (a.d0 or a.day)
    d0, d1 = (a.d0, a.d1) if a.d0 else (a.day or y, a.day or y)
    stale = []
    if default_run:
        midnight = int(datetime.datetime(today.year, today.month, today.day, tzinfo=datetime.timezone.utc).timestamp())
        stale = stale_workspaces(bq(SYNC_SQL), midnight)
        if not stale:
            d0 = (today - datetime.timedelta(days=TRAILING_DAYS)).isoformat()
    if not (DAY.match(d0) and DAY.match(d1)) or d0 > d1:
        print("bad day range", d0, d1); return 1
    sql = open(os.path.join(HERE, "report.sql")).read().replace("@d0", "'%s'" % d0).replace("@d1", "'%s'" % d1)
    rows = to_rows(bq(sql))
    stamp = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    if a.dry_run:
        for r in rows: print(json.dumps(r))
        return 0
    if not rows:
        print(stamp, d0, d1, "no rows from BQ (sync not landed?)"); return 75
    base = os.environ.get("OUTBOUND_DECK_URL", "http://localhost:8787").rstrip("/")
    hdr = {"Authorization": "Bearer " + os.environ.get("LEADGEN_INGEST_TOKEN", "")}
    r = requests.post(base + "/api/ingest/daily-report", headers=hdr, json={"rows": rows, "source": "bq"}, timeout=60)
    body = r.text[:300]
    print(stamp, d0, d1, "rows", len(rows), "report", r.status_code, body)
    if r.status_code == 409:
        return 75
    if r.status_code != 200:
        return 1
    stored = r.json().get("stored", [])
    if stale:
        print(stamp, d0, d1, "leads sync not landed for", ",".join(stale), "- stored, will refresh on the next run")
        return 75
    os.makedirs(os.path.join(HERE, "state"), exist_ok=True)
    for d in stored:
        open(os.path.join(HERE, "state", "done_" + d), "w").write(stamp + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
