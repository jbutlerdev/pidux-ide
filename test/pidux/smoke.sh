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
# The inline-completion stub binds a port of its own. It used to be a hardcoded
# 8891, so the smoke could not run while any other process held that port — and
# it reported that as "the FIM feature is broken", which is a lie about the
# product. Same lesson as the daemon settings above: it travels as an env var.
FIM_PORT=${PIDUX_SMOKE_FIM_PORT:-8891}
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

SMOKE=${SMOKE_DIR:-/tmp/pidux-smoke}

# Electron leaves renderer processes behind when a run is cut short, and a
# surviving main process turns the next launch into a no-op (the singleton
# swallows the arguments), so anything from an earlier run goes first. Scoped to
# this run's --user-data-dir, which every one of its processes carries: matching
# "code-oss" or ".build/electron" also matched whatever the developer had open
# from the same tree, which is fine to do by hand and not fine to do from
# scripts/integration.sh.
pkill -9 -f "$SMOKE/data" 2>/dev/null
sleep 2
rm -rf "$SMOKE"
mkdir -p "$SMOKE/ext/pidux-hub" "$SMOKE/data/User" "$SMOKE/workspace"

# A private extensions dir with nothing but pidux-hub: the built-in extensions
# (Copilot and friends) belong to Microsoft's product, not to this one, and
# their sign-in dialog would otherwise sit on top of the window.
cp "$HERE/extensions/pidux-hub/package.json" "$SMOKE/ext/pidux-hub/"
cp -r "$HERE/extensions/pidux-hub/out" "$SMOKE/ext/pidux-hub/out"
cp "$HERE/test/pidux/fakels.mjs" "$SMOKE/fakels.mjs"

# The fixture the checks assume, created rather than trusted to exist. Two of
# them are only meaningful because of this: "the listing has no .env" is true
# when nobody ever made one, so the secrets are put on disk deliberately and the
# smoke then proves the daemon keeps them out of sight. Litter from earlier runs
# goes too — the language document is named by timestamp so a language server
# pooled from a previous run cannot answer for a didOpen that never happened.
# (This writes the root with plain fs, so the runner has to be on the box the
# root is on; a --root it cannot write makes these lines no-op and the smoke
# says so rather than passing on a vacuity.)
mkdir -p "$ROOT_ABS/src" "$ROOT_ABS/.ssh" "$ROOT_ABS/sub" 2>/dev/null
printf 'line1\nline2\nalpha_word=1\n' > "$ROOT_ABS/notes.txt" 2>/dev/null
printf '#!/bin/sh\necho hi\n' > "$ROOT_ABS/src/main.sh" 2>/dev/null
for secret in .env .git-credentials id_rsa .ssh/id_ed25519 sub/.git-credentials sub/id_rsa; do
  printf 'do-not-list-me\n' > "$ROOT_ABS/$secret" 2>/dev/null
done
rm -f "$ROOT_ABS"/smoke-lang*.sh 2>/dev/null
rm -rf "$ROOT_ABS"/smoke-dir-A "$ROOT_ABS"/smoke-dir-B "$ROOT_ABS"/pidux-smoke-tmp 2>/dev/null
for required in notes.txt .env id_rsa sub/.git-credentials; do
  [ -e "$ROOT_ABS/$required" ] || echo "smoke: WARNING — cannot seed $ROOT_ABS/$required; the checks that depend on it will say so" >&2
done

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
  "pidux.fim.endpoint": "http://127.0.0.1:${FIM_PORT}",
  "pidux.fim.model": "fake-model",
  "pidux.fim.token": "faketoken",
  "pidux.fim.debounceMs": 10,
  "workbench.startupEditor": "none",
  "update.mode": "none",
  "telemetry.telemetryLevel": "off",
  "security.workspace.trust.enabled": false,
  "extensions.autoUpdate": false,
  "extensions.autoCheckUpdates": false,
  "window.commandCenter": false
}
EOJ

export DISPLAY=${DISPLAY:-:99}
export PIDUX_SMOKE=1 PIDUX_SMOKE_OUT="$SMOKE/results.txt"
# The extension host must talk to the SAME daemon this script was pointed at.
# These used to be hardcoded in smoke.ts, so --daemon/--token changed only the
# settings.json while the checks themselves kept hitting localhost.
export PIDUX_SMOKE_URL="$DAEMON" PIDUX_SMOKE_TOKEN="$TOKEN" PIDUX_SMOKE_ROOT="$ROOT_ABS" PIDUX_SMOKE_FIM_PORT="$FIM_PORT"
cd "$HERE" || exit 1
# pidux-hub is loaded as a USER extension here (as in the e2e harness), and vscode refuses a
# proposed API to a user extension unless it is named on the command line. Without the flag
# below the extension never activates, and smoke used to report "NO RESULTS FILE" — which is
# why it is asserted rather than assumed: the check at the end fails if results.txt is empty.
( timeout "${SMOKE_TIMEOUT:-180}" ./scripts/code.sh \
    --no-sandbox --disable-gpu --disable-workspace-trust \
    --user-data-dir="$SMOKE/data" --extensions-dir="$SMOKE/ext" \
    --enable-proposed-api=pidux.pidux-hub \
    "$SMOKE/workspace" > "$SMOKE/stdout.log" 2>&1 ) &

for _ in $(seq 1 "${SMOKE_WAIT:-80}"); do [ -s "$SMOKE/results.txt" ] && break; sleep 2; done
sleep "${SMOKElinger:-2}"
if [ "$KEEP" = 0 ]; then pkill -9 -f code-oss 2>/dev/null; fi

echo "=== results ==="
cat "$SMOKE/results.txt" 2>/dev/null || { echo "NO RESULTS FILE — last lines of the host:"; tail -25 "$SMOKE/stdout.log"; exit 1; }
grep -q "PIDUX-SMOKE PASS" "$SMOKE/results.txt"
