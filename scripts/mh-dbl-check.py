#!/usr/bin/env python3
"""Daily Spamhaus DBL check for Outbound Deck Mailbox Health (2026-11-02).

Runs on the leadgen host (cron). Spamhaus refuses public
resolvers and a Worker cannot send raw DNS, so this digs the DBL's
authoritative servers directly and posts the RAW answers; the Worker decides
what they mean (src/mhdns.ts parseDblAnswer).

  1. GET  $OUTBOUND_DECK_URL/api/ingest/mh-dbl -> the domains to check
  2. dig @<x>.gns.spamhaus.org <domain>.dbl.spamhaus.org A, <= 10 in parallel,
     each worker pausing between queries (polite: ~10 queries/s at most)
  3. POST the answers in chunks of batch_max

Env: LEADGEN_INGEST_TOKEN, OUTBOUND_DECK_URL. Flags: --dry-run (no POST, print
answers), --domain X (check only X, repeatable; implies no GET).
"""
import argparse, concurrent.futures as cf, json, os, re, subprocess, sys, time
import requests

SERVERS = ["a.gns.spamhaus.org", "b.gns.spamhaus.org", "c.gns.spamhaus.org", "d.gns.spamhaus.org", "e.gns.spamhaus.org"]
WORKERS = 10
PAUSE_S = 1.0
MAX_DOMAINS = 3300
STATUS_RE = re.compile(r"status: ([A-Z]+)")
A_RE = re.compile(r"\sIN\s+A\s+(\S+)\s*$")


def dig(name, server):
    try:
        p = subprocess.run(["dig", "+time=3", "+tries=1", "+noall", "+comments", "+answer", "@" + server, name, "A"],
                           capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired:
        return {"error": "timeout"}
    m = STATUS_RE.search(p.stdout)
    if p.returncode != 0 or not m:
        return {"error": "timeout" if "timed out" in p.stdout else "dig_rc_%d" % p.returncode}
    answers = [a.group(1) for a in (A_RE.search(l) for l in p.stdout.splitlines()) if a]
    return {"status": m.group(1), "answers": answers}


def check(i, domain):
    name = domain + ".dbl.spamhaus.org"
    r = {}
    for k in range(2):  # one retry on another server after a transport error
        r = dig(name, SERVERS[(i + k) % len(SERVERS)])
        if "error" not in r:
            break
    time.sleep(PAUSE_S)
    return dict(domain=domain, **r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--domain", action="append", default=[])
    a = ap.parse_args()
    base = os.environ.get("OUTBOUND_DECK_URL", "http://localhost:8787").rstrip("/")
    url = base + "/api/ingest/mh-dbl"
    hdr = {"Authorization": "Bearer " + os.environ.get("LEADGEN_INGEST_TOKEN", "")}
    t0 = time.time()
    batch = 500
    if a.domain:
        domains = [d.strip().lower() for d in a.domain if d.strip()]
    else:
        r = requests.get(url, headers=hdr, timeout=60)
        r.raise_for_status()
        body = r.json()
        domains, batch = body["domains"], int(body.get("batch_max") or 500)
    if len(domains) > MAX_DOMAINS:
        print("mh-dbl: %d domains, checking the first %d (daily cap)" % (len(domains), MAX_DOMAINS), file=sys.stderr)
        domains = domains[:MAX_DOMAINS]
    with cf.ThreadPoolExecutor(max_workers=WORKERS) as ex:
        results = list(ex.map(check, range(len(domains)), domains))
    if a.dry_run:
        for x in results:
            print(json.dumps(x))
        return 0
    totals = {}
    for i in range(0, len(results), batch):
        r = requests.post(url, headers=hdr, json={"results": results[i:i + batch]}, timeout=60)
        r.raise_for_status()
        for k, v in r.json().items():
            if isinstance(v, int) and not isinstance(v, bool):
                totals[k] = totals.get(k, 0) + v
    totals["seconds"] = round(time.time() - t0)
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + " mh-dbl " + json.dumps(totals))
    return 0


if __name__ == "__main__":
    sys.exit(main())
