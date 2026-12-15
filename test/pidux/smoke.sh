#!/bin/bash
# pidux IDE smoke — starts the real workbench against a real piduxd and lets the
# extension check itself from inside the extension host.
#
#   test/pidux/smoke.sh [--keep] [--daemon URL --token T --root ABS]
#
# Defaults point at the lab's throwaway daemon (~/pidux-test, port 8899). The
# verdict is the exit code: 0 = every check passed. Results are printed as
# PIDUX-SMOKE lines and also written to <statedir>/results.txt, because the
# extension host's console is not reliably forwarded to this terminal.
#
# --keep leaves the window running (on Xvfb :99) so a screenshot can be taken.
set -u
HERE=$(cd "$(dirname "$0")/../.." && pwd)   # the fork's root
KEEP=0
DAEMON=http://127.0.0.1:8899
TOKEN=testtoken123
ROOT_ABS=$HOME/pidux-test/repo
NODE=${NODE:-$(command -v node)}
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --daemon) DAEMON=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    --root) ROOT_ABS=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Electron leaves renderer processes behind when a run is cut short, and a
# surviving main process turns the next launch into a no-op (the singleton
# swallows the arguments). Anything from an earlier run goes first.
pkill -9 -f code-oss 2>/dev/null
pkill -9 -f "pidux-ide-fork/.build/electron" 2>/dev/null
sleep 2

SMOKE=${SMOKE_DIR:-/tmp/pidux-smoke}
rm -rf "$SMOKE"
mkdir -p "$SMOKE/ext/pidux-hub" "$SMOKE/data/User" "$SMOKE/workspace"

# A private extensions dir with nothing but pidux-hub: the built-in extensions
# (Copilot and friends) belong to Microsoft's product, not to this one, and
# their sign-in dialog would otherwise sit on top of the window.
cp "$HERE/extensions/pidux-hub/package.json" "$SMOKE/ext/pidux-hub/"
cp -r "$HERE/extensions/pidux-hub/out" "$SMOKE/ext/pidux-hub/out"
cp "$HERE/test/pidux/fakels.mjs" "$SMOKE/fakels.mjs"

cat > "$SMOKE/data/User/settings.json" <<EOJ
{
  "pidux.servers": [
    {"id": "test", "name": "smoke daemon", "baseUrl": "$DAEMON", "token": "$TOKEN"}
  ],
  "pidux.lsp.servers": {
    "shellscript": {
      "cmd": "$NODE",
      "args": ["$SMOKE/fakels.mjs"],
      "languages": ["shellscript"]
    }
  },
  "pidux.fim.enabled": true,
  "pidux.fim.endpoint": "http://127.0.0.1:8891",
  "pidux.fim.model": "fake-model",
  "pidux.fim.token": "faketoken",
  "pidux.fim.debounceMs": 10,
  "workbench.startupEditor": "none",
  "update.mode": "none",
  "telemetry.telemetryLevel": "off",
  "security.workspace.trust.enabled": false,
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "chat.disableAIFeatures": true,
  "window.commandCenter": false
}
EOJ

export DISPLAY=${DISPLAY:-:99}
export PIDUX_SMOKE=1 PIDUX_SMOKE_OUT="$SMOKE/results.txt"
cd "$HERE" || exit 1
( timeout "${SMOKE_TIMEOUT:-180}" ./scripts/code.sh \
    --no-sandbox --disable-gpu --disable-workspace-trust \
    --user-data-dir="$SMOKE/data" --extensions-dir="$SMOKE/ext" \
    "$SMOKE/workspace" > "$SMOKE/stdout.log" 2>&1 ) &

for _ in $(seq 1 "${SMOKE_WAIT:-80}"); do [ -s "$SMOKE/results.txt" ] && break; sleep 2; done
sleep "${SMOKElinger:-2}"
if [ "$KEEP" = 0 ]; then pkill -9 -f code-oss 2>/dev/null; fi

echo "=== results ==="
cat "$SMOKE/results.txt" 2>/dev/null || { echo "NO RESULTS FILE — last lines of the host:"; tail -25 "$SMOKE/stdout.log"; exit 1; }
grep -q "PIDUX-SMOKE PASS" "$SMOKE/results.txt"
