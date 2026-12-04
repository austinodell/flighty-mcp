#!/usr/bin/env bash
# Build flighty-mcp from this checkout and install it as a LaunchAgent on this Mac.
#
#   ./deploy/install.sh                  build, install the LaunchAgent, check /health
#   ./deploy/install.sh --with-updater   also install the hourly GitHub Packages updater
#
# Safe to re-run: it rebuilds, keeps ~/.flighty-mcp/config.json and the cache
# database (~/.flighty-mcp/flighty.db), and keeps extra environment variables
# already on the LaunchAgent (e.g. CF_ACCESS_*).
set -euo pipefail

APP="$(cd "$(dirname "$0")/.." && pwd)"
NODE="${FLIGHTY_MCP_NODE:-/opt/homebrew/opt/node@22/bin/node}"
LABEL="io.odell.flighty-mcp"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CONF_DIR="$HOME/.flighty-mcp"
LOG_DIR="/usr/local/var/log/mini"
PORT=8712
WITH_UPDATER=0

for arg in "$@"; do
  case "$arg" in
    --with-updater) WITH_UPDATER=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 1 ;;
  esac
done

[[ "$(uname)" == "Darwin" ]] || { echo "This must run on macOS."; exit 1; }
[[ -x "$NODE" ]] || { echo "Node 22 not found at $NODE. Install it with: brew install node@22"; exit 1; }
command -v python3 >/dev/null || { echo "python3 is required (xcode-select --install)"; exit 1; }
export PATH="$(dirname "$NODE"):$PATH"

cd "$APP"
echo "==> Installing dependencies and building"
npm ci --no-fund --no-audit
npm run build

mkdir -p "$CONF_DIR"
chmod 700 "$CONF_DIR"
if ! mkdir -p "$LOG_DIR" 2>/dev/null; then
  sudo mkdir -p "$LOG_DIR"
  sudo chown "$(id -u):$(id -g)" "$LOG_DIR"
fi
if [[ ! -f "$CONF_DIR/config.json" ]]; then
  cat > "$CONF_DIR/config.json" <<'EOF'
{
  "allowedHosts": ["localhost", "127.0.0.1"]
}
EOF
  chmod 600 "$CONF_DIR/config.json"
  echo "Created $CONF_DIR/config.json (localhost only, no Flighty token yet)."
fi
chmod 600 "$CONF_DIR/config.json"
if grep -i -q 'example\.com' "$CONF_DIR/config.json"; then
  echo "Refusing to start: $CONF_DIR/config.json contains example.com placeholder values." >&2
  echo "config.example.json is a sample and is not copied into a live config. Replace every example.com host, or delete the file and re-run so a localhost-only config can be created." >&2
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  exit 1
fi

echo "==> Self-test (config and the local cache database)"
if FLIGHTY_MCP_CONFIG="$CONF_DIR/config.json" "$NODE" dist/index.js --self-test >/tmp/flighty-mcp-selftest.json 2>/tmp/flighty-mcp-selftest.log; then
  echo "Self-test passed."
else
  echo "Self-test did not pass:"
  sed -n '1,40p' /tmp/flighty-mcp-selftest.json /tmp/flighty-mcp-selftest.log || true
fi

echo "==> Installing LaunchAgent $LABEL"
mkdir -p "$(dirname "$PLIST")"
rendered=$(mktemp "${TMPDIR:-/tmp}/flighty-mcp-plist.XXXXXX")
if ! python3 "$APP/deploy/render_plist.py" render \
  --template "$APP/deploy/$LABEL.plist" \
  --existing "$PLIST" \
  --app "$APP" \
  --home "$HOME" \
  --output "$rendered"
then
  rm -f "$rendered"
  exit 1
fi
mv "$rendered" "$PLIST"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

healthy=0
for _ in $(seq 1 15); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null | grep -q '"ok":true'; then
    healthy=1
    break
  fi
  sleep 1
done
if [[ "$healthy" -eq 1 ]]; then
  echo "Health check passed: http://127.0.0.1:$PORT/health"
else
  echo "Health check did not pass yet. See $LOG_DIR/flighty-mcp.log."
fi

if [[ "$WITH_UPDATER" -eq 1 ]]; then
  echo "==> Installing the hourly updater"
  "$APP/deploy/update.sh" --install-agent
fi

cat <<MSG

Installed. Next steps:
  1. Flighty token: add "flightyToken": "<token>" to $CONF_DIR/config.json
     (the same value as the old FLIGHTY_TOKEN Worker secret; the file stays mode 600).
     The config reloads on save. Then fill the cache once:
       FLIGHTY_MCP_CONFIG=$CONF_DIR/config.json $NODE $APP/dist/index.js --sync
     After that the service syncs at the top of every hour, and on start.
  2. Cloudflare Access: add to $CONF_DIR/config.json
       "cloudflareAccess": { "teamDomain": "aodell.cloudflareaccess.com", "aud": "<AUD tag>" }
     then put flighty-mcp.odell.io in allowedHosts. Do not list that hostname until
     cloudflareAccess is set: without it, /mcp refuses any request that looks tunneled.
  3. Tunnel: on the "mini" tunnel, flighty-mcp.odell.io -> http://127.0.0.1:$PORT
  4. Check:  curl -s http://127.0.0.1:$PORT/health
             FLIGHTY_MCP_CONFIG=$CONF_DIR/config.json $NODE $APP/dist/index.js --self-test
  5. Logs:   tail -f $LOG_DIR/flighty-mcp.log
  6. Automatic updates from GitHub Packages: ./deploy/update.sh --install-agent

The account cache lives in $CONF_DIR/flighty.db (SQLite). It is a cache of the
Flighty account, rebuilt by any sync; deleting it is safe.
MSG
