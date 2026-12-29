#!/usr/bin/env bash
# Mailboxes E2E runner -- `npm run test:e2e:ui` (GAP-4).
#
#   npm run test:e2e:ui                         # whole suite
#   npm run test:e2e:ui -- -g MH-E2E-SMOKE      # --grep / -g and any other
#   bash e2e/playwright/run.sh --grep "MH-E2E-00[1-3]" --headed   # Playwright flag passes through
#   MH_GUARD_MODE=active npm run test:e2e:ui    # active-mode specs only (GUARD-E2E-007)
#   MH_GUARD_MODE=Active npm run test:e2e:ui    # "Active" = shadow (GUARD-E2E-009)
#   Unset / shadow runs every other spec (the CI default). Each mode is its
#   own server start: the Worker reads MH_GUARD_MODE once, from --env-file.
#
# 1. Node 22 or later.
# 2. A throwaway local D1 under $E2E_STATE (default e2e/playwright/.state):
#    migrations, scripts/seed-mailboxes.mjs ($E2E_SEED_ARGS, e.g. --stale=pelicaniq),
#    the admin + member sessions of session.mjs.
# 3. scripts/instantly-dev-stub.py on 127.0.0.1:$E2E_STUB_PORT (8799) serving
#    the seeded fleet, and `wrangler dev --test-scheduled` on $E2E_PORT (8787)
#    with --env-file pointing INSTANTLY_API_BASE, DOH_API_BASE and the Slack
#    webhook at the stub. --env-file means the repo's .dev.vars is NOT read:
#    no real key, no Pipedrive/JetHatch/Mailgun config, so nothing in a
#    triggered tick can leave 127.0.0.1.
# 4. AI reply drafts: scripts/jethatch-dev-stub.py on
#    127.0.0.1:$E2E_JH_STUB_PORT (8798) records the draft cards, the Instantly
#    stub serves the seeded threads, scripts/seed-aidrafts.mjs
#    ($E2E_AID_SEED_ARGS, e.g. --on) is applied after the mailbox seed. The
#    run REFUSES TO START unless INSTANTLY_API_BASE and JETHATCH_API_BASE in
#    the --env-file are http://127.0.0.1:<port>.
# 5. npx playwright test with every argument passed through; its exit code.
#    E2E_SERVE=1 skips Playwright and keeps the instance up for a person or
#    a recording until this script is stopped (kill "$(cat e2e/playwright/.state/run.pid)");
#    E2E_AUTO_DRAFT=<seconds> then also turns on the stub agent.
# 6. Lead Automation (GAP-MON-6): run alerts go to the stub's
#    own /slack/lead-automation path (SLACK_WEBHOOK_LEAD_AUTOMATION), so
#    leadautomation.monitor.spec.ts counts them apart from other Slack posts.
#    LA_ENGINE_AVAILABLE=1 makes the Phase 2 engine available
#    (prod: a Worker secret); the engine stays OFF until a
#    spec switches it on through PUT /api/lead-automation/engine.
# 7. Lead Automation engine E2E (leadautomation.engine.spec.ts):
#    scripts/builtwith-dev-stub.py on 127.0.0.1:$E2E_BW_STUB_PORT (8796) is
#    BuiltWith list-api (BUILTWITH_MCP_BASE=<stub>/mcp, key e2e-bw-key) AND
#    EmailListVerify (ELV_API_BASE=<stub>, key e2e-elv-key); the Instantly stub
#    also answers MX (DOH_API_BASE) and fake homepages (SITE_PROBE_BASE=<stub>/site).
# Every server is stopped on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [ -x /opt/node22/bin/node ]; then export PATH="/opt/node22/bin:$PATH"; fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "run.sh: needs Node >= 22 for wrangler (found $(node -v))" >&2
  exit 2
fi

export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="$NO_PROXY"
export WRANGLER_SEND_METRICS=false

PORT="${E2E_PORT:-8787}"
STUB_PORT="${E2E_STUB_PORT:-8799}"
STATE="${E2E_STATE:-$ROOT/e2e/playwright/.state}"
JH_PORT="${E2E_JH_STUB_PORT:-8798}"
BW_PORT="${E2E_BW_STUB_PORT:-8796}"
for p in "$PORT" "$STUB_PORT" "$JH_PORT" "$BW_PORT"; do
  if ! [[ "$p" =~ ^[0-9]{2,5}$ ]]; then echo "run.sh: E2E_PORT / E2E_STUB_PORT / E2E_JH_STUB_PORT / E2E_BW_STUB_PORT must be port numbers" >&2; exit 2; fi
done
STUB="http://127.0.0.1:$STUB_PORT"
JH_STUB="http://127.0.0.1:$JH_PORT"
BW_STUB="http://127.0.0.1:$BW_PORT"
export E2E_BASE_URL="http://127.0.0.1:$PORT" E2E_STATE="$STATE/d1" E2E_STUB_URL="$STUB" E2E_JH_STUB_URL="$JH_STUB"
export E2E_BW_STUB_URL="$BW_STUB"

# MH_GUARD_MODE from the environment reaches the Worker verbatim (default
# shadow; G3: only the exact "active" acts, "Active" stays shadow) and picks
# the spec set in playwright.config.ts via E2E_GUARD_MODE. Letters, digits,
# space, _ and - only: the value goes into the --env-file below.
GUARD_MODE="${MH_GUARD_MODE:-shadow}"
if ! [[ "$GUARD_MODE" =~ ^[A-Za-z0-9\ _-]{1,32}$ ]]; then
  echo "run.sh: MH_GUARD_MODE may hold only letters, digits, space, _ and - (max 32)" >&2
  exit 2
fi
export E2E_GUARD_MODE="$GUARD_MODE"

for p in "$PORT" "$STUB_PORT" "$JH_PORT" "$BW_PORT"; do
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$p/"; then
    echo "run.sh: port $p is already in use; stop that server or set E2E_PORT / E2E_STUB_PORT / E2E_JH_STUB_PORT / E2E_BW_STUB_PORT" >&2
    exit 2
  fi
done

rm -rf "$STATE"
mkdir -p "$STATE"
PIDS=()
# Each server runs in its own process group (setsid), so stopping it also
# stops what it spawned (wrangler -> workerd); killing only the first PID
# leaves workerd holding the port.
cleanup() {
  # ENG-E2E-024 may have restarted wrangler (laeng.mjs restartWorker): stop
  # the process group recorded in wrangler.pid as well.
  if [ -f "$STATE/wrangler.pid" ]; then PIDS+=("$(cat "$STATE/wrangler.pid")"); fi
  for pid in "${PIDS[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
  sleep 1
  for pid in "${PIDS[@]}"; do kill -KILL -- "-$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "== seed (local D1 at $E2E_STATE)"
# shellcheck disable=SC2086 # E2E_SEED_ARGS is a flag list on purpose
node scripts/seed-mailboxes.mjs --out="$STATE" ${E2E_SEED_ARGS:-}
node e2e/playwright/session.mjs > "$STATE/sessions.sql"
# shellcheck disable=SC2086 # E2E_AID_SEED_ARGS is a flag list on purpose
node scripts/seed-aidrafts.mjs --out="$STATE" ${E2E_AID_SEED_ARGS:-}
npx wrangler d1 migrations apply outbound-deck --local --persist-to "$E2E_STATE" > "$STATE/migrate.log" 2>&1 \
  || { tail -20 "$STATE/migrate.log" >&2; exit 1; }
for f in seed-mailboxes.sql sessions.sql seed-aidrafts.sql; do
  npx wrangler d1 execute outbound-deck --local --persist-to "$E2E_STATE" --file "$STATE/$f" > "$STATE/seed.log" 2>&1 \
    || { tail -20 "$STATE/seed.log" >&2; exit 1; }
done

# Fake, local-only values. Keys are what the stub maps to a workspace;
# inlume / bryt are not MH workspaces (their mailboxes are in westpeak).
cat > "$STATE/e2e.env" <<EOF
APP_BASE_URL=$E2E_BASE_URL
INSTANTLY_API_BASE=$STUB
DOH_API_BASE=$STUB/dns-query
SLACK_WEBHOOK_MAILBOX_HEALTH=$STUB/slack/mailbox-health
SLACK_WEBHOOK_URL=$STUB/slack/reply-sla
SLACK_WEBHOOK_LEAD_AUTOMATION=$STUB/slack/lead-automation
LA_ENGINE_AVAILABLE=1
BUILTWITH_API_KEY=e2e-bw-key
BUILTWITH_MCP_BASE=$BW_STUB/mcp
ELV_API_KEY=e2e-elv-key
ELV_API_BASE=$BW_STUB
SITE_PROBE_BASE=$STUB/site
OUTBOUND_DECK_INGEST_TOKEN=e2e-ingest-token
LEADGEN_INGEST_TOKEN=e2e-token
MH_GUARD_MODE="$GUARD_MODE"
MH_BENCH_MODE=shadow
INSTANTLY_KEY_WESTPEAK=e2e-key-westpeak
INSTANTLY_KEY_SALESCANYON=e2e-key-salescanyon
INSTANTLY_KEY_PELICANIQ=e2e-key-pelicaniq
INSTANTLY_KEY_INLUME=e2e-key-inlume
INSTANTLY_KEY_SALESCANYON_WS2=e2e-key-salescanyon_ws2
JETHATCH_API_BASE=$JH_STUB
JETHATCH_API_KEY=e2e-jh-key
AIDRAFT_BOARD_ID=e2e-board
AIDRAFT_AGENT_ID=e2e-agent
AIDRAFT_INGEST_TOKEN=e2e-aidraft-token
EOF

# Loopback or nothing: the upstreams that can send mail, wake a real agent,
# spend BuiltWith slots / ELV credits or fetch a real site must point at
# this machine. Read back from the file wrangler will
# load, so a later edit of the lines above cannot slip a real host through.
for k in INSTANTLY_API_BASE JETHATCH_API_BASE BUILTWITH_MCP_BASE ELV_API_BASE SITE_PROBE_BASE DOH_API_BASE; do
  v="$(grep -E "^$k=" "$STATE/e2e.env" | tail -1 | cut -d= -f2-)"
  if ! [[ "$v" =~ ^http://127\.0\.0\.1:[0-9]+(/[A-Za-z0-9/_-]*)?$ ]]; then
    echo "run.sh: refusing to start, $k must be http://127.0.0.1:<port> (found '${v}')" >&2
    exit 2
  fi
done
# The two ingest secrets must differ: the draft callback token must not open
# the other ingest routes (handoff).
if [ "$(grep -E '^AIDRAFT_INGEST_TOKEN=' "$STATE/e2e.env" | cut -d= -f2-)" = "$(grep -E '^OUTBOUND_DECK_INGEST_TOKEN=' "$STATE/e2e.env" | cut -d= -f2-)" ]; then
  echo "run.sh: refusing to start, AIDRAFT_INGEST_TOKEN must differ from OUTBOUND_DECK_INGEST_TOKEN" >&2
  exit 2
fi


echo "== stub on $STUB"
setsid python3 scripts/instantly-dev-stub.py --port "$STUB_PORT" --fleet "$STATE/seed-mailboxes.json" \
  --threads "$STATE/seed-aidrafts-threads.json" > "$STATE/stub.log" 2>&1 &
PIDS+=($!)

# The stub agent stays off for the suite (the specs play the agent through
# aidraft.mjs). E2E_AUTO_DRAFT=<seconds> turns it on for a served instance.
JH_ARGS=(--port="$JH_PORT")
if [ -n "${E2E_AUTO_DRAFT:-}" ]; then
  if ! [[ "$E2E_AUTO_DRAFT" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then echo "run.sh: E2E_AUTO_DRAFT must be a number of seconds" >&2; exit 2; fi
  JH_ARGS+=(--auto-draft="$E2E_AUTO_DRAFT" --callback-token=e2e-aidraft-token)
  # The demo seed (seed-aidrafts.mjs --demo) also writes the stub agent's answers.
  if [ -f "$STATE/seed-aidrafts-agent.json" ]; then JH_ARGS+=(--drafts="$STATE/seed-aidrafts-agent.json"); fi
fi
echo "== jethatch stub on $JH_STUB"
setsid python3 scripts/jethatch-dev-stub.py "${JH_ARGS[@]}" > "$STATE/jh-stub.log" 2>&1 &
PIDS+=($!)

# Lead Automation engine: BuiltWith list-api + EmailListVerify.
# The stub itself refuses any non-loopback --host.
echo "== builtwith/elv stub on $BW_STUB"
setsid python3 scripts/builtwith-dev-stub.py --port "$BW_PORT" > "$STATE/bw-stub.log" 2>&1 &
PIDS+=($!)

echo "== wrangler dev on $E2E_BASE_URL"
setsid node node_modules/wrangler/bin/wrangler.js dev --port "$PORT" --ip 127.0.0.1 --persist-to "$E2E_STATE" --env-file "$STATE/e2e.env" \
  --test-scheduled --show-interactive-dev-session=false > "$STATE/wrangler.log" 2>&1 &
PIDS+=($!)
echo "$!" > "$STATE/wrangler.pid"

for _ in $(seq 1 90); do
  if curl -s -o /dev/null --max-time 2 "$E2E_BASE_URL/api/health" && curl -s -o /dev/null --max-time 2 "$STUB/_knobs" \
    && curl -s -o /dev/null --max-time 2 "$JH_STUB/_knobs" && curl -s -o /dev/null --max-time 2 "$BW_STUB/_knobs"; then
    READY=1; break
  fi
  sleep 1
done
if [ -z "${READY:-}" ]; then
  echo "run.sh: servers did not come up in 90 s" >&2
  tail -30 "$STATE/wrangler.log" "$STATE/stub.log" "$STATE/jh-stub.log" "$STATE/bw-stub.log" >&2
  exit 1
fi

if [ -n "${E2E_SERVE:-}" ]; then
  echo "$$" > "$STATE/run.pid"
  echo "== serving $E2E_BASE_URL (Instantly stub $STUB, JetHatch stub $JH_STUB)"
  echo "== stop with: kill $$   (pid also in $STATE/run.pid)"
  sleep infinity &
  PIDS+=($!)
  wait $! || true
  exit 0
fi

echo "== playwright (MH_GUARD_MODE=$GUARD_MODE) $*"
set +e
npx playwright test -c e2e/playwright/playwright.config.ts "$@"
CODE=$?
set -e
exit "$CODE"
