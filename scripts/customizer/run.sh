#!/bin/bash
# Outbound Deck Customizer agent (root crontab, every minute).
# Env: LEADGEN_INGEST_TOKEN (+ optional OUTBOUND_DECK_URL) from the loader's report.env.
# flock -n: a slow pass (big row upload) just skips the next minute.
cd /srv/leadgen/delivery/customizer || exit 1
set -a; . ../loader/report.env; set +a
flock -n /tmp/cz-agent.lock /srv/leadgen/delivery/.venv/bin/python cz_agent.py >> /srv/leadgen/delivery/customizer.log 2>&1
