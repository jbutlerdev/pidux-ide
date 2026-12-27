#!/usr/bin/env bash
# Assemble a runnable pidux-ide directory from an already-compiled fork, and
# tar it. Run from the fork root after:
#
#   npm ci
#   npm run gulp compile-client
#   npm run gulp compile-extension:pidux-hub
#   npm run gulp vscode-linux-x64   # the production bundle (out-vscode/) — required
#   npm run electron               # fetches/links the Electron runtime into .build/electron
#
# out-vscode/ rather than out/, and that is not a preference: the workbench asks
# the main process whether this is a dev build, and without VSCODE_DEV it loads
# the bundled stylesheet out/vs/workbench/workbench.desktop.main.css — which only
# the production pipeline emits. A package built from out/ boots to a white
# window whose body is empty and whose only complaint is a CSS file 404. The
# first version of this script did exactly that.
#
# Why a script and not a gulp task: vscode's own Linux release path
# (`vscode-linux-x64`) only bundles the JS (out-vscode/) and then hands the
# rest to fpm + the distro packaging scripts under build/linux, which need root
# and a Debian toolchain. A beta tester needs one tarball and one command, and
# the layout below is exactly the layout the e2e suite launches — Electron's
# `resources/app/` next to the binary, whose package.json says
# `"main": "./out/main.js"`. If the e2e passes, this runs.
#
# shortcut: ships the whole node_modules and only drops *.js.map, so the
# tarball is ~1 GB compressed. Upgrade when distribution over the internet (not
# the LAN) becomes the point: prune dev dependencies and asar the app.
set -euo pipefail

cd "$(dirname "$0")/.."
FORK="$PWD"
NAME=$(python3 -c "import json;print(json.load(open('product.json'))['applicationName'])")
# package.json carries the version; product.json has none in an OSS build.
VERSION=$(python3 -c "import json;print(json.load(open('package.json'))['version'])")
OUT_DIR="${1:-$FORK/dist}"
APP="$OUT_DIR/pidux-ide-linux-x64"

for required in .build/electron/$NAME .build/electron/resources out-vscode/vs/workbench/workbench.desktop.main.css extensions/pidux-hub/out/register.js; do
	if [ ! -e "$required" ]; then
		echo "pidux-package: $required is missing — build first (see the header of this script)" >&2
		exit 1
	fi
done

mkdir -p "$OUT_DIR"

# The Electron runtime, verbatim: patching it is how you get a build that works
# here and dies there.
rm -rf "$APP"
mkdir -p "$APP/resources/app"
cp -a .build/electron/. "$APP/"

# The application code, without the maps — they are the single biggest thing a
# tester will never read.
cp package.json product.json "$APP/resources/app/"
# Write the build identity into both places it has to agree: the asset next to the
# tarball (what the daemon serves) and the app's own product.json (what the running
# app compares against). Upstream's product.json has neither commit nor version, so
# before this the update notice could not fire in a packaged build at all — it was
# live in every dev run and dead on the laptop.
# The identity writer wants the commit; CI has GITHUB_SHA, a local build has git.
export PIDUX_BUILD_COMMIT="${PIDUX_BUILD_COMMIT:-${GITHUB_SHA:-$(git -C "$FORK" rev-parse HEAD 2>/dev/null || echo '')}}"
node "$FORK/scripts/pidux-build-info.mjs" "$OUT_DIR" linux-x64 "$APP/resources/app/product.json"
rsync -a --exclude '**/*.js.map' out-vscode/ "$APP/resources/app/out/"
rsync -a \
	--exclude '**/*.js.map' \
	--exclude '**/test/**' \
	--exclude '**/node_modules/.cache/**' \
	--exclude 'vscode-api-tests/' \
	--exclude 'vscode-test-resolver/' \
	--exclude 'vscode-colorize-tests/' \
	--exclude 'vscode-colorize-perf-tests/' \
	extensions/ "$APP/resources/app/extensions/"

# The four vscode-* extensions are harnesses for vscode's own tests; shipped, they
# arrive in a tester's extension host and one of them even registers a chat
# participant ("api-test.participant") that nothing in this product asks for.
# The copilot SDK goes in the bin. It is inert in this product (nothing registers
# an agent host that would load it) but it is 60 MB of Microsoft code sitting in a
# pidux artifact, and the residue check exists precisely so upstream merges cannot
# bring it back. If something starts importing it eagerly, this exclusion is the
# first thing to suspect — and the answer is to delete the importer, not the rule.
rsync -a --exclude '**/*.js.map' \
	--exclude '.pnpm/@microsoft+copilot-sdk*/' \
	--exclude '@microsoft/copilot-sdk/' \
	--exclude '@microsoft/copilot-sdk-linux-x64/' \
	node_modules/ "$APP/resources/app/node_modules/"

# The two modules Electron dlopens at startup. pnpm installed this tree with
# --ignore-scripts, so unless someone ran `pnpm rebuild @vscode/sqlite3
# native-keymap` they do not exist — and the resulting tarball starts, looks
# entirely healthy, and cannot save a single setting: the palette writes
# pidux.servers, no layer reports an error, and the pane sits on
# "could not list sessions". That is a silent artifact, and this is the only place
# that can tell before a tester does.
for want in vscode-sqlite3.node keymapping.node; do
	if ! find "$APP/resources/app/node_modules" -name "$want" -print -quit | grep -q .; then
		echo "pidux-package: $want is not in the package — pnpm install ran --ignore-scripts; run pnpm rebuild @vscode/sqlite3 native-keymap and package again" >&2
		exit 1
	fi
done

# The archive the built app actually resolves AMD node modules from.
#
# `src/vs/amdX.ts` decides with `isBuilt = Boolean(product.commit)`. pidux-build-info.mjs stamps a
# commit (the update notice needs it), so in the published artifact EVERY `importAMDNodeModule`
# resolves out of `node_modules.asar` and the plain `node_modules/` rsynced above is never
# consulted. A dev tree has no commit, so it always takes the working branch — which is why no dev
# test, however thorough, could ever have seen this. The symptom was total and silent: no xterm, so
# no terminal ever rendered, our remote shell's `open()` never ran and the daemon was never asked;
# the same missing archive also takes down tree-sitter, oniguruma syntax highlighting, katex and
# sandboxed terminals.
#
# `npm run gulp vscode-linux-x64` already builds this archive — with the *.node/.wasm unpack list
# node-pty and the wasm grammars need — into ../VSCode-linux-x64/resources/app/. It was being
# thrown away. Take it from there; do not hand-roll a second unpack list that silently drifts.
ASAR_SRC="../VSCode-linux-x64/resources/app"
for archive in node_modules.asar node_modules.asar.unpacked; do
	if [ ! -e "$ASAR_SRC/$archive" ]; then
		echo "pidux-package: $ASAR_SRC/$archive is missing — package only after 'npm run gulp vscode-linux-x64'" >&2
		exit 1
	fi
	cp -a "$ASAR_SRC/$archive" "$APP/resources/app/"
done

# An asar's header is plain JSON, so a path inside it is greppable without the asar CLI. Crude on
# purpose: this is the check that decides whether the published app can show a terminal at all, and
# nothing else in the build will ever say so.
if ! grep -a -q '@xterm/xterm/lib/xterm.js' "$APP/resources/app/node_modules.asar"; then
	echo "pidux-package: @xterm/xterm is not inside node_modules.asar — the packaged app cannot render a terminal" >&2
	exit 1
fi
# The plain tree excludes the copilot SDK; an archive built from that same tree must not smuggle it
# back in as 60 MB of Microsoft code inside a pidux artifact. Fails the build rather than shipping
# it — the residue rule survives the packaging change.
if grep -a -q '@microsoft/copilot-sdk' "$APP/resources/app/node_modules.asar"; then
	echo "pidux-package: node_modules.asar carries @microsoft/copilot-sdk — exclude it in the gulp packageTask, not here" >&2
	exit 1
fi

# A separate name on purpose. The launcher used to be written *over* the
# Electron binary (same name, same directory) and produced a shell script that
# exec'd itself — the app never started and nothing said why.
if [ ! -f "$APP/$NAME" ] || head -c 2 "$APP/$NAME" | grep -q '#!'; then
	echo "pidux-package: $APP/$NAME is not the Electron binary — did the runtime copy fail?" >&2
	exit 1
fi
# Git blame, gutter decorations and the source control view all come from one
# in-tree extension. Its absence does not stop the app, it just makes it feel
# broken, so say so at build time rather than letting a tester discover it.
if [ ! -d extensions/git/out ]; then
	echo "pidux-package: WARNING extensions/git is not compiled — run 'npm run gulp compile-extensions' and package again" >&2
fi

cat > "$APP/pidux-ide" <<LAUNCHER
#!/bin/sh
# One entry point, so a tester never learns where Electron lives.
here=\$(dirname "\$(readlink -f "\$0")")
exec "\$here/$NAME" --no-sandbox "\$@"
LAUNCHER
chmod +x "$APP/pidux-ide"

# What a bug report has to name: the fork's commit and the daemon it expects.
{
	echo "pidux-ide $VERSION"
	echo "commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
	echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$APP/pidux-ide-version.txt"
# The release body reads the same file, so the download page and the installed
# tree can never disagree about which build they are.
mkdir -p "$OUT_DIR"
cp "$APP/pidux-ide-version.txt" "$OUT_DIR/pidux-ide-version.txt"

TARBALL="$OUT_DIR/pidux-ide-$VERSION-linux-x64.tar.gz"
rm -f "$TARBALL"
tar -czf "$TARBALL" -C "$OUT_DIR" "$(basename "$APP")"
echo "pidux-package: $TARBALL ($(du -h "$TARBALL" | cut -f1))"
echo "pidux-package: run it with  tar xzf $(basename "$TARBALL") && ./pidux-ide-linux-x64/pidux-ide"
