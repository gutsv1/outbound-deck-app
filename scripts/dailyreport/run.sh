#!/bin/bash
# Daily "Lead Contacted" ingest for Outbound Deck /reports.
# Installed on the leadgen host as /srv/leadgen/delivery/dailyreport/run.sh.
# Cron (UTC): 45 6 * * * and 15,45 7-11 * * * -- the first run stores
# yesterday; later runs store it again until the sync's nightly leads pass has
# landed for every reported workspace (then the previous 7 days are refreshed
# too and state/done_<day> is written), and exit at once after that.
cd /srv/leadgen/delivery/dailyreport || exit 1
D=$(date -u -d yesterday +%F)
if [ $# -eq 0 ] && [ -f "state/done_$D" ]; then exit 0; fi
set -a; . ../loader/report.env; set +a
PY=/srv/leadgen/delivery/.venv/bin/python
flock -n /tmp/dailyreport.lock $PY dailyreport.py "$@" >> /srv/leadgen/delivery/dailyreport.log 2>&1
