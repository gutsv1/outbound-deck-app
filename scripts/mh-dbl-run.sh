#!/bin/bash
# Spamhaus DBL check for Outbound Deck Mailbox Health (cron, daily 04:20 UTC).
# Installed on the leadgen host as /srv/leadgen/delivery/dbl/run.sh beside mh-dbl-check.py.
cd /srv/leadgen/delivery/dbl || exit 1
set -a; . ../loader/report.env; set +a
PY=/srv/leadgen/delivery/.venv/bin/python
flock -n /tmp/mh-dbl.lock $PY mh-dbl-check.py >> /srv/leadgen/delivery/dbl.log 2>&1
