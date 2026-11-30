#!/bin/sh
# One-shot setup for the WebRTC fast path on the Mac being controlled. Safe to re-run.
#
#   ./accel/install.sh                           build, install the login agent, start it, walk through permissions
#   ./accel/install.sh --tunnel remote.example.com   also publish /fast/* through the existing cloudflared tunnel
#   ./accel/install.sh --uninstall               stop and remove the login agent (leaves MacRD.app and the tunnel alone)
#   ./accel/install.sh --no-load                 write everything but do not start it (used by tests)
#
# Environment: any server setting you export (CF_TURN_KEY_ID, CF_TURN_API_TOKEN, TURN_*, FPS, MAX_WIDTH, ...) is baked into the agent.
#              PUBLIC_URL (https://remote.example.com; implied by --tunnel), PORT (8090), MACRD_NODE (node binary),
#              APP_DIR (~/Applications), AGENT_DIR (~/Library/LaunchAgents), CLOUDFLARED_CONFIG (~/.cloudflared/config.yml)
set -eu

ROOT=$(cd "$(dirname "$0")" && pwd)
APP_DIR=${APP_DIR:-$HOME/Applications}
AGENT_DIR=${AGENT_DIR:-$HOME/Library/LaunchAgents}
CF_CONFIG=${CLOUDFLARED_CONFIG:-$HOME/.cloudflared/config.yml}
PORT=${PORT:-8090}
LABEL=local.macrd-accel
PLIST="$AGENT_DIR/$LABEL.plist"
LOG="$HOME/Library/Logs/macrd-accel.log"
APP="$APP_DIR/MacRD.app"
UID_=$(id -u)

LOAD=1; TUNNEL=""; UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-load) LOAD=0 ;;
    --uninstall) UNINSTALL=1 ;;
    --tunnel) shift; TUNNEL=${1:?--tunnel needs a hostname, e.g. remote.example.com} ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
  shift
done

say() { printf '\n==> %s\n' "$*"; }
stale() { [ ! -e "$1" ] || [ "$2" -nt "$1" ]; }   # output missing or older than its source

if [ "$UNINSTALL" = 1 ]; then
  launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $PLIST. MacRD.app and the tunnel config were left alone."
  exit 0
fi

say "Checking requirements"
[ "$(uname -s)" = Darwin ] || { echo "macOS only" >&2; exit 1; }
NODE=${MACRD_NODE:-$(command -v node || true)}
[ -x "${NODE:-}" ] || { echo "node not found (brew install node)" >&2; exit 1; }
command -v swiftc >/dev/null || { echo "swiftc not found (xcode-select --install)" >&2; exit 1; }
command -v npm >/dev/null || { echo "npm not found" >&2; exit 1; }
NODE_MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 24 ] || { echo "node 24+ required for the built-in SQLite (found $NODE_MAJOR)" >&2; exit 1; }

# The address you open on the iPad. Passkeys are bound to its hostname, so keep it stable.
[ -n "$TUNNEL" ] && PUBLIC_URL="https://$TUNNEL"
if [ -z "${PUBLIC_URL:-}" ] && [ -f "$PLIST" ]; then PUBLIC_URL=$(plutil -extract EnvironmentVariables.PUBLIC_URL raw "$PLIST" 2>/dev/null || true); fi
[ -n "${PUBLIC_URL:-}" ] || { echo "Which address will you open on the iPad? Run again with --tunnel remote.example.com (or PUBLIC_URL=https://...)." >&2; exit 1; }
PUBLIC_URL=${PUBLIC_URL%/}
echo "public address: $PUBLIC_URL"

say "Building the capture/encode/input helper"
if stale "$ROOT/bin/macrd-host" "$ROOT/host/macrd-host.swift"; then "$ROOT/build-host.sh"; else echo "up to date"; fi

say "Installing server dependencies"
(cd "$ROOT/server" && npm ci --no-audit --no-fund 2>&1 | tail -2)

say "Building MacRD.app (owns the Screen Recording + Accessibility permissions)"
# Rebuilding changes the app's code identity, and macOS then asks for the permissions again, so only build when needed.
if stale "$APP/Contents/MacOS/macrd-launcher" "$ROOT/launcher/macrd-launcher.swift"; then APP_DIR="$APP_DIR" "$ROOT/build-launcher.sh"; else echo "up to date (permissions stay granted)"; fi

say "Writing the login agent"
mkdir -p "$AGENT_DIR" "$(dirname "$LOG")"
# Server settings given in the environment of this script are baked into the agent (so a re-run keeps them).
EXTRA=""
for v in CF_TURN_KEY_ID CF_TURN_API_TOKEN TURN_URLS TURN_USERNAME TURN_CREDENTIAL FPS MAX_WIDTH START_BITRATE MAX_BITRATE DISPLAY_ID CURSOR ICE_PORT_BEGIN ICE_PORT_END; do
  eval "val=\${$v:-}"
  [ -n "$val" ] || continue
  val=$(printf '%s' "$val" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')
  EXTRA="$EXTRA
    <key>$v</key><string>$val</string>"
done
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/macrd-launcher</string><string>$ROOT/server/server.mjs</string></array>
  <key>WorkingDirectory</key><string>$ROOT/server</string>
  <key>EnvironmentVariables</key><dict>
    <key>PORT</key><string>$PORT</string>
    <key>PUBLIC_URL</key><string>$PUBLIC_URL</string>
    <key>MACRD_NODE</key><string>$NODE</string>$EXTRA
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOG</string><key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
chmod 600 "$PLIST"   # may hold TURN credentials
plutil -lint "$PLIST" >/dev/null && echo "$PLIST"

if [ -n "$TUNNEL" ]; then
  say "Publishing /fast/* through the cloudflared tunnel ($TUNNEL)"
  [ -f "$CF_CONFIG" ] || { echo "no tunnel config at $CF_CONFIG (see the README to create a tunnel first)" >&2; exit 1; }
  cp "$CF_CONFIG" "$CF_CONFIG.bak-pre-macrd"
  T=$(grep -E '^tunnel:' "$CF_CONFIG"); C=$(grep -E '^credentials-file:' "$CF_CONFIG")
  cat > "$CF_CONFIG" <<EOF
$T
$C
ingress:
  # Only the fast path (page, login, signaling) is public.
  - hostname: $TUNNEL
    path: ^/fast(/.*)?\$
    service: http://localhost:$PORT
  - service: http_status:404
EOF
  if command -v cloudflared >/dev/null && cloudflared tunnel --config "$CF_CONFIG" ingress validate >/dev/null 2>&1; then
    echo "config valid (backup: $CF_CONFIG.bak-pre-macrd)"
    [ "$LOAD" = 1 ] && launchctl kickstart -k "gui/$UID_/com.cloudflare.cloudflared" 2>/dev/null \
      && echo "restarted cloudflared" || echo "restart cloudflared yourself to apply it"
  else
    cp "$CF_CONFIG.bak-pre-macrd" "$CF_CONFIG"; echo "generated config did not validate; restored the original" >&2; exit 1
  fi
fi

[ "$LOAD" = 1 ] || { echo; echo "Not started (--no-load)."; exit 0; }

say "Starting"
launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null || true
# bootout returns before the old job is fully gone; bootstrapping too early fails with "Input/output error".
for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1 || break; sleep 1; done
: > "$LOG"
for i in 1 2 3 4 5; do launchctl bootstrap "gui/$UID_" "$PLIST" 2>/dev/null && break; sleep 2; done
launchctl print "gui/$UID_/$LABEL" >/dev/null 2>&1 || { echo "could not load the login agent: $PLIST" >&2; exit 1; }
for i in 1 2 3 4 5 6 7 8; do curl -fsS -m 2 -o /dev/null "http://127.0.0.1:$PORT/fast/healthz" 2>/dev/null && break; sleep 1; done
curl -fsS -m 2 "http://127.0.0.1:$PORT/fast/healthz" >/dev/null 2>&1 && echo "server is up on 127.0.0.1:$PORT" || { echo "server did not start; see $LOG" >&2; exit 1; }
sleep 1
PERM=$(grep -m1 'macOS permissions' "$LOG" | sed 's/.*process: //' || true)
echo "permissions: ${PERM:-unknown}"

case "$PERM" in
  *'"accessibility":true'*'"screen":true'*) say "All set: permissions are granted." ;;
  *)
    say "One manual step: macOS must be told to allow MacRD (it cannot be scripted)"
    cat <<MSG
  1. Screen Recording            -> + -> MacRD.app -> on
  2. Device Control and Data Access (called Accessibility on older macOS) -> + -> MacRD.app -> on
  Both panes open now, with MacRD.app shown in Finder. Re-run this script afterwards to confirm.
MSG
    open -R "$APP" 2>/dev/null || true
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" 2>/dev/null || true
    sleep 2
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" 2>/dev/null || true ;;
esac

echo
USERS=$(cd "$ROOT/server" && PUBLIC_URL="$PUBLIC_URL" "$NODE" users.mjs list 2>/dev/null | grep -c . || true)
if [ "${USERS:-0}" = 0 ]; then
  say "No accounts yet: create yours (it asks for a password, 12+ characters)"
  echo "  PUBLIC_URL=$PUBLIC_URL $NODE $ROOT/server/users.mjs add <username>"
else
  echo "Accounts: $USERS (manage with: PUBLIC_URL=$PUBLIC_URL $NODE $ROOT/server/users.mjs list|add|passwd|remove)"
fi
echo
echo "Open $PUBLIC_URL/fast/ on the iPad and sign in. Then tap Security to add a passkey and an authenticator app."
if ! "$ROOT/bin/macrd-host" devices 2>/dev/null | grep -qi blackhole; then
  echo "Optional: to talk from the iPad in meetings, install a virtual microphone on the Mac: brew install blackhole-2ch"
fi
echo "Log: $LOG"
