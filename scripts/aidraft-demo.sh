#!/usr/bin/env bash
# The local DEMO instance of "AI reply drafts" -- what the narrated QA video
# is recorded on (plan 2.13 and section 9, docs/ai-reply-drafts/demo-script.md).
#
#   bash scripts/aidraft-demo.sh start [--empty-start]   # detach, wait until ready, print how to use it
#   bash scripts/aidraft-demo.sh run   [--empty-start]   # same, in the foreground (see below)
#   bash scripts/aidraft-demo.sh status | stop
#   bash scripts/aidraft-demo.sh reset [--empty-start]   # seed again at the current time, forget the cards
#   bash scripts/aidraft-demo.sh load-kb                 # put the ten knowledge base entries (back) in place
#   bash scripts/aidraft-demo.sh reply <pricing|demo-request|refused|no-answer|not-interested>
#   bash scripts/aidraft-demo.sh login                   # how to sign in as Jasper (Admin) or Riley (Team Member)
#
# WHY IT IS SAFE TO RUN: it is e2e/playwright/run.sh in serve mode (so the
# same loopback-or-refuse checks apply) on its OWN ports and its OWN throwaway
# D1 under $DEMO_HOME (default /tmp/aidraft-demo): never the E2E state, never
# .dev.vars, never --remote. Instantly and JetHatch are the two local stubs;
# every key and token is a fake literal; the leads are fictional `.example`
# addresses. Nothing here can send an email or reach a real service.
#
# THE DRAFTING AGENT IS A STAND-IN: scripts/jethatch-dev-stub.py answers each
# card after $DEMO_AGENT_DELAY seconds (25) with a canned draft
# (scripts/aidseed/demo-drafts.mjs). A ticker fires the Worker's minute cron
# every $DEMO_TICK seconds (5), so a new reply reads "Drafting..." within
# seconds and "Draft ready" about half a minute later.
#
# Ports: 8791 app, 8792 JetHatch stub, 8793 Instantly stub (DEMO_PORT,
# DEMO_JH_PORT, DEMO_STUB_PORT). `start` refuses when one is in use.
# From an agent's exec tool, where a detached child does not survive the
# call, use `run` with background=true instead of `start`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
if [ -x /opt/node22/bin/node ]; then export PATH="/opt/node22/bin:$PATH"; fi
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}" no_proxy="127.0.0.1,localhost" WRANGLER_SEND_METRICS=false

HOME_DIR="${DEMO_HOME:-/tmp/aidraft-demo}"
STATE="$HOME_DIR/state"
PORT="${DEMO_PORT:-8791}"; JH_PORT="${DEMO_JH_PORT:-8792}"; STUB_PORT="${DEMO_STUB_PORT:-8793}"
DELAY="${DEMO_AGENT_DELAY:-25}"; TICK="${DEMO_TICK:-5}"
BASE="http://127.0.0.1:$PORT"
for v in "$PORT" "$JH_PORT" "$STUB_PORT" "$TICK"; do
  [[ "$v" =~ ^[0-9]{1,5}$ ]] || { echo "aidraft-demo: ports and DEMO_TICK must be numbers" >&2; exit 2; }
done
case "$HOME_DIR" in /tmp/?*) ;; *) echo "aidraft-demo: DEMO_HOME must be under /tmp (it is wiped on start)" >&2; exit 2;; esac

CMD="${1:-}"; [ $# -gt 0 ] && shift
SEED_ARGS="--demo"
for a in "$@"; do [ "$a" = "--empty-start" ] && SEED_ARGS="--demo --empty-start"; done

busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
up() { curl -s -o /dev/null --max-time 2 "$BASE/api/health"; }
# A seed write while the ticker's cron run is writing ends in SQLITE_BUSY: the
# ticker waits while $HOME_DIR/hold exists, and the write is tried again.
d1file() {
  touch "$HOME_DIR/hold"
  sleep 2
  local ok=""
  for _ in 1 2 3 4 5 6; do
    if node node_modules/wrangler/bin/wrangler.js d1 execute outbound-deck --local --persist-to "$STATE/d1" --file "$1" \
      > "$HOME_DIR/d1.log" 2>&1; then ok=1; break; fi
    sleep 2
  done
  rm -f "$HOME_DIR/hold"
  [ -n "$ok" ] || { tail -20 "$HOME_DIR/d1.log" >&2; exit 1; }
}
need_up() { up || { echo "aidraft-demo: not running (bash scripts/aidraft-demo.sh start)" >&2; exit 1; }; }

usage() {
  cat <<TXT
Demo instance: $BASE   (all on 127.0.0.1; fictional data; the drafting agent is a local stand-in)
  Sign in        bash scripts/aidraft-demo.sh login
  New reply      bash scripts/aidraft-demo.sh reply pricing      (also: demo-request, refused, no-answer, not-interested)
  Fresh data     bash scripts/aidraft-demo.sh reset [--empty-start]
  Fill the KB    bash scripts/aidraft-demo.sh load-kb            (after --empty-start)
  Record         node e2e/playwright/aidraft-demo.walkthrough.mjs --out=<folder>
  Stop           bash scripts/aidraft-demo.sh stop
A draft appears about $((DELAY + TICK)) seconds after a reply or a Redraft. Logs: $HOME_DIR/run.log, $STATE/*.log
TXT
}

login() {
  cat <<TXT
There is no password: a session is a cookie on the local instance only.
  Jasper Avery (Admin):        sdr_session=demo-local-jasper-session
  Riley Chen (Team Member):    sdr_session=demo-local-riley-session
In a browser: open $BASE , then in the developer console run
  document.cookie = "sdr_session=demo-local-jasper-session; path=/"; location.href = "/ai-responder";
In Playwright: context.addCookies([{ name: "sdr_session", value: "demo-local-jasper-session", url: "$BASE" }])
TXT
}

# Foreground: run.sh in serve mode + the cron ticker. Ends when run.sh ends.
run() {
  for p in "$PORT" "$JH_PORT" "$STUB_PORT"; do
    if busy "$p"; then echo "aidraft-demo: port $p is in use; stop that server or set DEMO_PORT / DEMO_JH_PORT / DEMO_STUB_PORT" >&2; exit 2; fi
  done
  mkdir -p "$HOME_DIR"
  rm -f "$HOME_DIR/hold"
  echo "$$" > "$HOME_DIR/demo.pid"
  E2E_SERVE=1 E2E_PORT="$PORT" E2E_JH_STUB_PORT="$JH_PORT" E2E_STUB_PORT="$STUB_PORT" E2E_STATE="$STATE" \
    E2E_AUTO_DRAFT="$DELAY" E2E_AID_SEED_ARGS="$SEED_ARGS" bash e2e/playwright/run.sh > "$HOME_DIR/run.log" 2>&1 &
  local child=$!
  trap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; rm -f "$HOME_DIR/demo.pid"; exit 0' INT TERM
  while kill -0 "$child" 2>/dev/null; do
    # The minute cron, by hand: Queued becomes Drafting without waiting a minute.
    if [ -f "$STATE/run.pid" ] && [ ! -f "$HOME_DIR/hold" ]; then curl -s -o /dev/null --max-time 20 "$BASE/__scheduled?cron=*+*+*+*+*" || true; fi
    sleep "$TICK" & wait $! || true
  done
  rm -f "$HOME_DIR/demo.pid"
  echo "aidraft-demo: the instance stopped; see $HOME_DIR/run.log" >&2
  tail -5 "$HOME_DIR/run.log" >&2 || true
  exit 1
}

wait_ready() {
  for _ in $(seq 1 120); do
    if [ -f "$STATE/run.pid" ] && up; then return 0; fi
    [ -f "$HOME_DIR/demo.pid" ] || return 1
    sleep 1
  done
  return 1
}

stop() {
  local pid=""
  [ -f "$HOME_DIR/demo.pid" ] && pid="$(cat "$HOME_DIR/demo.pid")"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
  # run.sh stops its three servers in its own exit trap; give it a moment.
  for _ in $(seq 1 20); do
    if ! busy "$PORT" && ! busy "$JH_PORT" && ! busy "$STUB_PORT" && { [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; }; then
      rm -f "$HOME_DIR/demo.pid"; echo "aidraft-demo: stopped; ports $PORT $JH_PORT $STUB_PORT are free"; return 0
    fi
    sleep 1
  done
  echo "aidraft-demo: something still holds a port:" >&2
  ss -ltnp 2>/dev/null | grep -E ":($PORT|$JH_PORT|$STUB_PORT) " >&2 || true
  exit 1
}

case "$CMD" in
  run) run ;;
  start)
    if up; then echo "aidraft-demo: already running"; usage; exit 0; fi
    mkdir -p "$HOME_DIR"; rm -f "$STATE/run.pid"
    setsid nohup bash "$ROOT/scripts/aidraft-demo.sh" run "$@" > "$HOME_DIR/demo.log" 2>&1 < /dev/null &
    sleep 1
    if ! wait_ready; then echo "aidraft-demo: did not come up" >&2; tail -20 "$HOME_DIR/demo.log" "$HOME_DIR/run.log" >&2 || true; exit 1; fi
    usage ;;
  status)
    if up; then echo "aidraft-demo: running at $BASE (pid $(cat "$HOME_DIR/demo.pid" 2>/dev/null || echo '?'))"; else echo "aidraft-demo: stopped"; fi
    ss -ltnp 2>/dev/null | grep -E ":($PORT|$JH_PORT|$STUB_PORT) " || true ;;
  stop) stop ;;
  reset)
    need_up
    # shellcheck disable=SC2086 # SEED_ARGS is a flag list on purpose
    node scripts/seed-aidrafts.mjs --out="$STATE" $SEED_ARGS
    d1file "$STATE/seed-aidrafts.sql"
    curl -s -o /dev/null "http://127.0.0.1:$JH_PORT/_knobs?reset=1"
    echo "aidraft-demo: reset ($SEED_ARGS)" ;;
  load-kb)
    need_up
    node scripts/seed-aidrafts.mjs --out="$STATE" --demo --kb-only
    d1file "$STATE/seed-aidrafts-kb.sql" ;;
  reply) need_up; node scripts/aidseed/demo-reply.mjs "${1:-}" --base="$BASE" --state="$STATE" ;;
  login) login ;;
  *) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
