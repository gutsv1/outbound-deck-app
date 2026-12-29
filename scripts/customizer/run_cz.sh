#!/bin/bash
# One Customizer pipeline run, launched by cz_agent.py as root system unit cz-<id>:
#   systemd-run --unit=cz-<id> --collect bash run_cz.sh /abs/<n>.CZ-<id>_<cust>_<src>_<company>_<tpl>_<n>.csv
# Body = ab_20261104/run_ab.sh (recon §1): pipeline env from ROOT's crontab, so it must run as root.
# Optional CZ_ROWS=N caps the rows (--rows) for the DEPLOY smoke test.
eval "$(crontab -l | grep -E '^[A-Z_]+=' | sed 's/^/export /')"
export DEDUP_CACHE_DIR=/srv/leadgen/leadcustomization_data/database_cache EMAIL_VERIFIER=elv
cd /srv/leadgen/projects/leadcustomization/scripts && source .venv/bin/activate
python AutomaticPipelineV2.py "$1" --provider "${AI_PROVIDER:-openai}" ${CZ_ROWS:+--rows "$CZ_ROWS"} >> "$1.log" 2>&1
echo "EXIT $? $(date -u +%FT%TZ)" >> "$1.log"
