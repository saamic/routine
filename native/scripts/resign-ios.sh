#!/bin/bash
# Re-sign and reinstall the iOS app on one iPhone, for a free ("Personal Team") Apple
# account whose signing profiles expire after 7 days. Meant to run from launchd every
# 4 hours (see README); it exits right away until the last successful install is old enough, then
# tries on every run until one works.
#
#   ROUTINE_DEVICE_ID   the iPhone's UDID (xcrun devicectl list devices)   required
#   ROUTINE_TEAM_ID     the signing team ID                                required
#   ROUTINE_RESIGN_AFTER_DAYS   re-sign once the last install is this old (default 4)
#
# Pass --force to re-sign regardless of age, or of a routine being in progress.
set -euo pipefail

: "${ROUTINE_DEVICE_ID:?set ROUTINE_DEVICE_ID to the iPhone UDID}"
: "${ROUTINE_TEAM_ID:?set ROUTINE_TEAM_ID to the signing team ID}"
RESIGN_AFTER_DAYS="${ROUTINE_RESIGN_AFTER_DAYS:-4}"
BUNDLE_ID="co.gatho.routine"
EXPIRY_DAYS=7

NATIVE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE_DIR="$HOME/Library/Application Support/routine-resign"
STAMP="$STATE_DIR/last-success"
NOTICE="$STATE_DIR/due-notice"   # touched when the expiry notification is sent
DERIVED="$HOME/Library/Caches/routine-resign/DerivedData"
BUILD_LOG="$STATE_DIR/last-build.log"
PROFILES_DIR="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$STATE_DIR"

log() { echo "$(date '+%F %T') $*"; }
notify() { osascript -e "display notification \"$1\" with title \"Routine re-sign\"" >/dev/null 2>&1 || true; }

age_days=""
[[ -f "$STAMP" ]] && age_days=$(( ($(date +%s) - $(stat -f %m "$STAMP")) / 86400 ))

fail() {
  log "FAILED: $1"
  # Notify once per signing, a day before the installed app expires; earlier misses just retry at
  # the next run. A successful install makes the stamp newer than the notice, which re-arms it.
  if [[ ( -z "$age_days" || "$age_days" -ge $((EXPIRY_DAYS - 1)) ) && ! "$NOTICE" -nt "$STAMP" ]]; then
    notify "Couldn't re-sign Routine ($1). It has expired or will within a day. It retries every 4 hours: keep the Mac awake and unlocked, with your iPhone on USB or the same Wi-Fi."
    touch "$NOTICE"
  fi
  exit 1
}

FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1
if [[ "$FORCE" == 0 && -n "$age_days" && "$age_days" -lt "$RESIGN_AFTER_DAYS" ]]; then
  log "last re-sign ${age_days}d ago; nothing to do"
  exit 0
fi

# launchd also fires during the few-second maintenance wakes of a sleeping Mac (no display, so no
# "Graphics" capability). Xcode can't finish then, and can't read the Apple ID from the keychain
# while the screen is locked, so leave it to the next run.
mac_in_use() {
  local power session
  power=$(pmset -g systemstate) && session=$(ioreg -n Root -d1) || return 1
  [[ "$power" == *Graphics* && "$session" != *'"CGSSessionScreenIsLocked"=Yes'* ]]
}
mac_in_use || fail "Mac asleep or locked"

# Capacitor 9 needs Node 24+; launchd's PATH has no node at all. Use the newest nvm-installed
# 24.x directly (sourcing nvm.sh exits non-zero under `set -eu`).
node_ok() { node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' 2>/dev/null; }
if ! node_ok; then
  nvm_node=$(ls -d "${NVM_DIR:-$HOME/.nvm}"/versions/node/v24.* 2>/dev/null | sort -V | tail -1)
  [[ -n "$nvm_node" ]] && export PATH="$nvm_node/bin:$PATH"
  node_ok || fail "Node 24 not available"
fi

# Reachability: this opens a connection (USB or Wi-Fi) rather than trusting cached state.
xcrun devicectl device info details --device "$ROUTINE_DEVICE_ID" --timeout 60 >/dev/null 2>&1 \
  || fail "iPhone not reachable"

# Installing restarts the app, so leave it alone mid-routine. If this can't tell, carry on: signing
# matters more, and the app saves its progress as it goes.
check_not_running() {
  [[ "$FORCE" == 1 ]] && return
  local state
  state=$(node "$NATIVE_DIR/scripts/routine-running.mjs" "$ROUTINE_DEVICE_ID" "$BUNDLE_ID" 2>/dev/null) \
    || log "couldn't tell whether a routine is in progress; carrying on"
  [[ "$state" != running ]] || fail "a routine is in progress"
}
check_not_running

log "re-signing (last success: $([[ -n "$age_days" ]] && echo "${age_days}d ago" || echo never))"

# Xcode reuses a cached profile until it expires, which would re-sign with the OLD expiry
# date. Removing Routine's cached profiles (the app's and its extensions', e.g. the timer
# Live Activity) makes it fetch fresh 7-day ones.
shopt -s nullglob
for f in "$PROFILES_DIR"/*.mobileprovision; do
  app_id=$(security cms -D -i "$f" 2>/dev/null | plutil -extract Entitlements.application-identifier raw - 2>/dev/null || true)
  if [[ "$app_id" == *".$BUNDLE_ID" || "$app_id" == *".$BUNDLE_ID".* ]]; then
    rm -f "$f" && log "removed cached profile $(basename "$f")"
  fi
done

(cd "$NATIVE_DIR" && npm run sync >/dev/null) || fail "web build / cap sync failed"

xcodebuild -quiet \
  -project "$NATIVE_DIR/ios/App/App.xcodeproj" -scheme App -configuration Debug \
  -destination "id=$ROUTINE_DEVICE_ID" -derivedDataPath "$DERIVED" \
  DEVELOPMENT_TEAM="$ROUTINE_TEAM_ID" -allowProvisioningUpdates build >"$BUILD_LOG" 2>&1 \
  || fail "xcodebuild failed, see $BUILD_LOG"

check_not_running   # again, in case one started during the build
xcrun devicectl device install app --device "$ROUTINE_DEVICE_ID" \
  "$DERIVED/Build/Products/Debug-iphoneos/App.app" >/dev/null \
  || fail "install failed"

touch "$STAMP"
log "installed; valid until about $(date -v+${EXPIRY_DAYS}d '+%a %b %-d')"
