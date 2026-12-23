#!/bin/bash
# Favorite Things Draft launcher (macOS; works with the stock bash 3.2).
#
#   ./start.sh           home Wi-Fi only (guests' phones must be on this Wi-Fi)
#   ./start.sh --public  also a free Cloudflare Quick Tunnel (public https link)
#
# Ctrl-C stops everything. All data lives in draft.db, so rerunning is safe.
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERE="$(pwd -P)"

PORT=8000
LOCAL_ONLY=1
APP_PID=""
TUNNEL_PID=""
STOPPED_OLD=0
PUBLIC_OK=0           # 1 once the public link answered
PIDS_FILE=.run.pids   # "app <pid>" / "tunnel <pid>" lines while running
PUBLIC_WAIT="${FTD_PUBLIC_WAIT:-60}"   # max seconds to wait for the public link
[[ "$PUBLIC_WAIT" =~ ^[0-9]+$ ]] || PUBLIC_WAIT=60

case "${1:-}" in
  "") ;;
  --public) LOCAL_ONLY=0 ;;
  --local) ;;   # the default; still accepted
  -h|--help) echo "Usage: ./start.sh [--public]"; exit 0 ;;
  *) echo "Unknown option: $1"; echo "Usage: ./start.sh [--public]"; exit 2 ;;
esac

say() { printf '%s\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

# TERM a process; KILL it if still running after ~3 s (cloudflared otherwise
# waits up to 30 s for open requests before exiting).
# shellcheck disable=SC2317  # only reached via the trap below
stop_pid() {
  local pid=$1 _
  kill "$pid" 2>/dev/null || return 0
  for _ in 1 2 3 4 5 6; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.5
  done
  kill -KILL "$pid" 2>/dev/null || true
}

# Stop both background processes (and cloudflared running under caffeinate).
# Runs on every exit; signals are ignored meanwhile so it always finishes.
# shellcheck disable=SC2317  # invoked by trap
cleanup() {
  local child
  trap '' INT TERM HUP
  trap - EXIT
  if [[ -n "$TUNNEL_PID" ]]; then
    if command -v pgrep >/dev/null 2>&1; then
      for child in $(pgrep -P "$TUNNEL_PID" 2>/dev/null || true); do stop_pid "$child"; done
    fi
    stop_pid "$TUNNEL_PID"
  fi
  if [[ -n "$APP_PID" ]]; then
    stop_pid "$APP_PID"
    rm -f "$PIDS_FILE"
  fi
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'say ""; say "Stopping..."; exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP   # Terminal window closed

# --- Helpers for finding copies left running by an earlier start.sh -------------
cmd_of() { ps -o command= -p "$1" 2>/dev/null || true; }

cwd_of() {
  local d=""
  if command -v lsof >/dev/null 2>&1; then
    d="$(lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
  fi
  if [[ -z "$d" && -e "/proc/$1/cwd" ]]; then d="$(readlink "/proc/$1/cwd" 2>/dev/null || true)"; fi
  printf '%s' "$d"
}

# True if PID is alive and is something this folder's start.sh starts:
#   app    = python app.py running in this folder
#   tunnel = caffeinate/cloudflared tunnel to localhost:$PORT
is_ours() {
  local pid=$1 kind=$2 cmd
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || return 1
  cmd="$(cmd_of "$pid")"
  case "$kind" in
    app) [[ "$cmd" == *app.py* && "$(cwd_of "$pid")" == "$HERE" ]] ;;
    tunnel) [[ "$cmd" == *cloudflared*"tunnel --url http://localhost:$PORT"* ]] ;;
    *) return 1 ;;
  esac
}

# True if PID's parent is a start.sh that is still running (another window).
has_live_launcher() {
  local ppid
  ppid="$(ps -o ppid= -p "$1" 2>/dev/null | tr -d ' ' || true)"
  [[ -n "$ppid" && "$ppid" != 1 ]] || return 1
  [[ "$(cmd_of "$ppid")" == *start.sh* ]]
}

already_running() {
  die "The draft is already running in another Terminal window.
Use that window, or press Ctrl-C there first and then run ./start.sh again."
}

# Stop processes recorded in .run.pids by a start.sh that died without cleaning up.
stop_leftovers() {
  local kind pid child
  [[ -f "$PIDS_FILE" ]] || return 0
  while read -r kind pid <&3; do
    if is_ours "$pid" "$kind" && has_live_launcher "$pid"; then already_running; fi
  done 3<"$PIDS_FILE"
  while read -r kind pid <&3; do
    is_ours "$pid" "$kind" || continue
    if command -v pgrep >/dev/null 2>&1; then
      for child in $(pgrep -P "$pid" 2>/dev/null || true); do
        if is_ours "$child" tunnel; then stop_pid "$child"; fi
      done
    fi
    stop_pid "$pid"
    STOPPED_OLD=1
  done 3<"$PIDS_FILE"
  rm -f "$PIDS_FILE"
}

port_busy() {
  command -v lsof >/dev/null 2>&1 && lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1
}

check_tunnel() {
  if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    say ""
    tail -n 20 .tunnel.log >&2 || true
    die "The tunnel stopped while starting (details above, full log in .tunnel.log). Rerun ./start.sh"
  fi
}

# Wait (max $PUBLIC_WAIT s, printing dots) until the public https URL really
# answers. Returns 1 on timeout. Steps without dig/curl are skipped.
wait_for_public_link() {
  local url=$1 host=${1#https://} out deadline reg_deadline
  deadline=$((SECONDS + PUBLIC_WAIT))
  reg_deadline=$((SECONDS + 20))
  # (a) cloudflared has registered with Cloudflare's edge (stop waiting for it after 20 s)
  while ! grep -q "Registered tunnel connection" .tunnel.log 2>/dev/null \
        && ((SECONDS < reg_deadline && SECONDS < deadline)); do
    check_tunnel; printf '.'; sleep 1
  done
  # (b) public DNS has the name. Asking 1.1.1.1 keeps the Mac from caching "not found".
  if command -v dig >/dev/null 2>&1; then
    while :; do
      out="$(dig +short +time=2 +tries=1 @1.1.1.1 "$host" 2>/dev/null || true)"
      if grep -Eq '^[0-9a-fA-F:.]+$' <<<"$out"; then break; fi
      ((SECONDS < deadline)) || return 1
      check_tunnel; printf '.'; sleep 2
    done
  fi
  # (c) the app answers through the tunnel
  if command -v curl >/dev/null 2>&1; then
    while :; do
      out="$(curl -fsS -m 5 "$url/healthz" 2>/dev/null || true)"
      if [[ "$out" == *'"ok"'*true* ]]; then break; fi
      ((SECONDS < deadline)) || return 1
      check_tunnel; printf '.'; sleep 2
    done
  fi
  sleep 2   # small buffer
}

# --- 1. Python ------------------------------------------------------------
if [[ -x /opt/homebrew/bin/python3 ]]; then
  PY=/opt/homebrew/bin/python3
elif command -v python3 >/dev/null 2>&1; then
  PY="$(command -v python3)"
else
  die "Python 3 was not found. Install it with:  brew install python   (or from python.org)"
fi
if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
  die "Python 3.9 or newer is needed, but $PY is $("$PY" -V 2>&1). Install a newer one with:  brew install python"
fi

# --- 2. Virtualenv + requirements -------------------------------------------
if [[ -d .venv ]] && ! .venv/bin/python -c '' >/dev/null 2>&1; then
  say "The .venv folder is broken (Python moved?) - rebuilding it."
  rm -rf .venv
fi
if [[ ! -x .venv/bin/python ]]; then
  say "First run: setting up (this takes a minute)..."
  "$PY" -m venv .venv || die "Could not create .venv with $PY."
fi
if [[ ! -f .venv/.installed || requirements.txt -nt .venv/.installed ]]; then
  say "Installing requirements..."
  .venv/bin/python -m pip install --quiet --disable-pip-version-check -r requirements.txt \
    || die "Installing requirements failed (are you online?). Rerun ./start.sh to try again."
  touch .venv/.installed
fi

# --- 3. cloudflared -----------------------------------------------------------
CLOUDFLARED=""
if [[ "$LOCAL_ONLY" -eq 0 ]]; then
  if command -v cloudflared >/dev/null 2>&1; then
    CLOUDFLARED="$(command -v cloudflared)"
  elif [[ -x /opt/homebrew/bin/cloudflared ]]; then
    CLOUDFLARED=/opt/homebrew/bin/cloudflared
  else
    die "cloudflared is not installed. Install it with:

    brew install cloudflared

(no Homebrew? see https://brew.sh). Or run plain ./start.sh for home Wi-Fi only."
  fi
fi

# --- 4. Leftovers from last time + port check ------------------------------------
stop_leftovers
if port_busy; then
  # Safety net: the listener is this folder's app.py with no start.sh behind it.
  for pid in $(lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true); do
    if is_ours "$pid" app; then
      if has_live_launcher "$pid"; then already_running; fi
      stop_pid "$pid"
      STOPPED_OLD=1
    fi
  done
  for _ in 1 2 3 4; do port_busy || break; sleep 0.5; done
fi
if port_busy; then
  die "Port $PORT is already in use - is the draft already running in another window?
Close that window (or press Ctrl-C there) and try again."
fi
if [[ "$STOPPED_OLD" -eq 1 ]]; then say "Stopped a copy left running from last time."; fi

# --- 5. Local addresses + start the app ------------------------------------------
export PORT
if command -v scutil >/dev/null 2>&1 && LHN="$(scutil --get LocalHostName 2>/dev/null)" && [[ -n "$LHN" ]]; then
  export LOCAL_URL="http://${LHN}.local:${PORT}"
else
  unset LOCAL_URL   # app.py builds one from the hostname
fi
LOCAL_IP=""
if command -v ipconfig >/dev/null 2>&1; then
  LOCAL_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
fi
if [[ -n "$LOCAL_IP" ]]; then
  export LOCAL_IP_URL="http://${LOCAL_IP}:${PORT}"
else
  unset LOCAL_IP_URL
fi

say "Starting the app..."
.venv/bin/python app.py >.app.log 2>&1 &
APP_PID=$!
printf 'app %s\n' "$APP_PID" >"$PIDS_FILE"

healthy() {
  .venv/bin/python - "$PORT" <<'PYEOF' >/dev/null 2>&1
import sys, urllib.request
urllib.request.urlopen("http://127.0.0.1:%s/healthz" % sys.argv[1], timeout=1).read()
PYEOF
}
for _ in $(seq 1 30); do
  if healthy; then break; fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    tail -n 20 .app.log >&2 || true
    die "The app failed to start (details above, full log in .app.log)."
  fi
  sleep 0.5
done
healthy || die "The app did not answer within 15 seconds (see .app.log)."

PIN="$(cat .admin_pin 2>/dev/null || echo "(see the .admin_pin file)")"
BACKUP="${LOCAL_URL:-http://$(hostname).local:$PORT}"
if [[ -n "${LOCAL_IP_URL:-}" ]]; then BACKUP="$BACKUP  or  $LOCAL_IP_URL"; fi

# --- 6. Tunnel ----------------------------------------------------------------------
if [[ "$LOCAL_ONLY" -eq 1 ]]; then
  URL="${LOCAL_IP_URL:-${LOCAL_URL:-http://localhost:$PORT}}"
  # Keep the Mac and the TV awake; ends by itself when the app stops.
  if command -v caffeinate >/dev/null 2>&1; then caffeinate -dims -w "$APP_PID" >/dev/null 2>&1 & fi
else
  say "Opening the public link (this can take up to 45 seconds)..."
  : >.tunnel.log
  CAFFEINATED=0
  if command -v caffeinate >/dev/null 2>&1; then
    caffeinate -dims "$CLOUDFLARED" tunnel --url "http://localhost:$PORT" >.tunnel.log 2>&1 &
    CAFFEINATED=1
  else
    "$CLOUDFLARED" tunnel --url "http://localhost:$PORT" >.tunnel.log 2>&1 &
  fi
  TUNNEL_PID=$!
  printf 'tunnel %s\n' "$TUNNEL_PID" >>"$PIDS_FILE"
  URL=""
  for _ in $(seq 1 90); do
    URL="$(grep -Eo 'https://[A-Za-z0-9-]+\.trycloudflare\.com' .tunnel.log 2>/dev/null \
           | grep -v '^https://api\.' | head -n 1 || true)"
    if [[ -n "$URL" ]]; then break; fi
    if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
      tail -n 20 .tunnel.log >&2 || true
      die "The tunnel failed to start (details above, full log in .tunnel.log). Check the internet connection and rerun ./start.sh"
    fi
    sleep 0.5
  done
  if [[ -z "$URL" ]]; then
    tail -n 20 .tunnel.log >&2 || true
    die "No public link after 45 seconds (see .tunnel.log). Check the internet connection and rerun ./start.sh"
  fi
  # Also record cloudflared itself, in case caffeinate dies first.
  if [[ "$CAFFEINATED" -eq 1 ]] && command -v pgrep >/dev/null 2>&1; then
    for child in $(pgrep -P "$TUNNEL_PID" 2>/dev/null || true); do
      printf 'tunnel %s\n' "$child" >>"$PIDS_FILE"
    done
  fi

  # Don't show the link until it works, so the browser never lands on "server not found".
  printf '%s' "Waiting for the public link to come online..."
  if wait_for_public_link "$URL"; then PUBLIC_OK=1; fi
  say ""
fi

# --- 7. Banner ----------------------------------------------------------------------
LINE="=================================================================="
say ""
say "$LINE"
say "  FAVORITE THINGS DRAFT is running!"
say ""
say "  Guest link:  $URL"
say "  TV link:     $URL/tv"
say "  Admin link:  $URL/admin"
say "  Admin PIN:   $PIN"
say ""
say "  Backup (same Wi-Fi only):  $BACKUP"
if [[ "$LOCAL_ONLY" -eq 1 ]]; then
  say "  (Phones must be on this Wi-Fi. For a public link: ./start.sh --public)"
elif [[ "$PUBLIC_OK" -eq 0 ]]; then
  say "  The public link is taking longer than usual — if the admin page shows an error, wait 30 seconds and reload it."
fi
say ""
say "  Press Ctrl-C to stop. The link stops working when you do."
say "$LINE"
say ""

if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$URL" | pbcopy && say "Guest link copied to the clipboard."
fi
if [[ "$(uname -s)" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
  open "$URL/admin" || true
fi

# --- 8. Wait ----------------------------------------------------------------------
set +e
if [[ "$LOCAL_ONLY" -eq 1 ]]; then
  wait "$APP_PID"
  set -e
  die "The app stopped unexpectedly (see .app.log). Rerun ./start.sh - your data is safe in draft.db."
fi
wait "$TUNNEL_PID"
set -e
die "The tunnel stopped unexpectedly. Rerun ./start.sh - your data is safe in draft.db."
