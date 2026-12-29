#!/bin/bash
# Lead quality gate for every Instantly "NEW · *" campaign (cron, every 30 min).
#   run.sh bounce  -> bounce stop-rule (pause only, never resume) + safe-settings guard
#   run.sh sweep   -> ELV-verify never-emailed leads; non-ok -> bucket HOLD
# Separate flocks so a long ELV bulk wait never delays the stop-rule.
cd /srv/leadgen/delivery/leadgate || exit 1
case "$1" in bounce|sweep) ;; *) echo "usage: run.sh bounce|sweep" >&2; exit 2;; esac
set -a; . ./gate.env; . ../loader/report.env; set +a
PY=/srv/leadgen/delivery/.venv/bin/python
flock -n /tmp/leadgate-$1.lock $PY gate.py "$1" >> /srv/leadgen/delivery/leadgate/gate-$1.log 2>&1
