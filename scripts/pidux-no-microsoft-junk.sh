#!/usr/bin/env bash
# Fail the build if a Microsoft/Copilot-shaped thing has come back.
#
# Why a *check* and not a strip script: deleting the extensions is a one-time
# edit, but this fork merges upstream, and an upstream merge that resurrects
# `extensions/copilot/` would silently put a startup-activating Copilot back into
# every dev window — exactly the thing that once kept the pidux hub socket from
# ever connecting, while CI stayed green behind a `--disable-extension` flag.
# Stale comments about copilot are left alone on purpose; this checks the things
# that actually ship or actually fetch.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
fail=0
say() { echo "pidux-no-microsoft-junk: $*"; }
bad() { echo "  FIX: $*"; fail=1; }

# ── the extensions must not be in the tree ──────────────────────────────────
# A dev workbench treats every folder under extensions/ with a package.json as a
# built-in (there is no built-in manifest in this tree), so presence == shipped.
for d in copilot github github-authentication microsoft-authentication; do
  if [ -e "extensions/$d/package.json" ]; then
    say "extensions/$d is back — a dev host will load it as a built-in"
    bad "git rm -r extensions/$d, and drop it from pnpm-workspace.yaml + build/npm/dirs.ts"
  fi
  # An exact list entry, not a prefix: `extensions/github` must not match
  # `extensions/github-badge`, which is a real built-in we keep.
  if grep -qE "^[[:space:]]*-[[:space:]]*extensions/$d[[:space:]]*$" pnpm-workspace.yaml; then
    say "pnpm-workspace.yaml still installs extensions/$d"
    bad "remove that entry (pnpm-lock.yaml needs a regenerate afterwards)"
  fi
done

# ── product.json: no Copilot endpoints, no auto-updating Copilot, no MS gallery ──
python3 - <<'PY' || fail=1
import json, sys
p = json.load(open('product.json'))
errs = []
up = p.get('builtInExtensionsEnabledWithAutoUpdates')
if up != []:
    errs.append(f'builtInExtensionsEnabledWithAutoUpdates is {up!r}, expected [] '
                '(it must stay present but empty: extensionsScannerService derefs it)')
agent = p.get('defaultChatAgent', {})
leaked = {k: v for k, v in agent.items() if isinstance(v, str) and v.startswith('http')}
if leaked:
    errs.append(f'defaultChatAgent points at live Microsoft endpoints again: {sorted(leaked)} '
                '(blank the strings, do NOT delete the object — defaultAccount.ts derefs it unguarded)')
if p.get('aiKey') or p.get('enableTelemetry') or p.get('crashReporter'):
    errs.append(f'telemetry is switched on again: aiKey={bool(p.get("aiKey"))} '
                f'enableTelemetry={p.get("enableTelemetry")} crashReporter={bool(p.get("crashReporter"))}')
gallery = json.dumps(p.get('extensionsGallery', {}))
if 'marketplace.visualstudio.com' in gallery:
    errs.append('the extension gallery points at the Microsoft marketplace again')
for e in errs:
    print(f'  product.json: {e}')
    print('  FIX: blank the value (keep the key) and re-run scripts/code.sh to confirm the window still boots')
sys.exit(1 if errs else 0)
PY

# ── the crutch that hid this once must not come back ─────────────────────────
# An argument, not prose: the comment above this launch explains why there is
# no list here, and a grep for the bare flag would flag that explanation.
if grep -qE "^\s*'--disable-extension',[[:space:]]*$|^\s*'--disable-extension',[[:space:]]*'" test/e2e/pidux.spec.ts; then
  say "the e2e launch disables an extension again"
  bad "that flag is what let Copilot starve the hub socket with a green suite. Fix the built-in instead."
fi

# ── the Copilot-facing workbench contributions stay unregistered ────────────
# chat.shared.contribution.ts is a hot upstream file, so an update can resurrect
# the install flow, the quota/promo/exp nags or the Copilot status bar entries
# without anyone meaning to. Their absence from the registration list is the
# proof they are gone; the generic chat machinery is deliberately still wired.
CHAT_LEAF=src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts
for id in ChatCompatibilityNotifier ChatSetupContribution ChatTeardownContribution \
          ChatEntitlementSimulationContribution SimulateChatEntitlementAction \
          ChatMicrosoftSignInProbeContribution ChatQuotaNotificationContribution \
          ChatPromoNotificationContribution ChatExpNotificationContribution \
          ChatGettingStartedContribution ChatStatusBarEntry CodexStatusBarEntry \
          ChatModelFeedbackSurveyActionRendering ChatModelFeedbackSurveyPromptContribution; do
  if grep -qE "register(WorkbenchContribution2|Action2)\($id\." "$CHAT_LEAF"; then
    say "$id is registered again in $CHAT_LEAF"
    bad "this fork has no Copilot to install, sign into or nag about — keep it unregistered"
  fi
done

[ $fail -eq 0 ] && say "clean: no copilot, no microsoft endpoints, no crutch"
exit $fail
