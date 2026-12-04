#!/bin/bash
# Install the latest @austinodell/flighty-mcp from GitHub Packages into
# ~/services/flighty-mcp (or $FLIGHTY_MCP_APP), restart the LaunchAgent,
# and check /health. A newer published version is required; this never
# downgrades. ~/.flighty-mcp/config.json is created only when it is missing,
# as a localhost-only config. config.example.json is never copied. A live
# config that still contains example.com is not started.
#
# One-time:  ./deploy/update.sh --install-agent
# Hourly job: ~/Library/LaunchAgents/io.odell.flighty-mcp-update.plist
# Auth: ~/.npmrc with @austinodell:registry=https://npm.pkg.github.com
# and //npm.pkg.github.com/:_authToken=... (read:packages). The token is
# not passed on the command line.
set -euo pipefail

PKG="@austinodell/flighty-mcp"
REGISTRY="https://npm.pkg.github.com"
LABEL="io.odell.flighty-mcp"
UPDATER_LABEL="io.odell.flighty-mcp-update"

usage() {
  cat <<'EOF'
Usage: update.sh [--check | --force | --install-agent]

  (no flag)        Install the latest published version when it is newer.
  --check          Print the installed and published versions and exit.
                   Exit 10 when an update is available. Exit 0 when not.
  --force          Reinstall the published version when it is the same or
                   newer. Refuses to downgrade.
  --install-agent  Install the hourly LaunchAgent and exit.

The script polls GitHub Packages. It does not open an SSH session.
EOF
}

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

die() {
  log "error: $*"
  exit 1
}

copy_tools() {
  src="$1"
  dest="$2"
  name=""
  mkdir -p "$dest" || return 1
  for name in update.sh render_plist.py io.odell.flighty-mcp-update.plist; do
    if [[ ! -f "$src/$name" ]]; then
      return 1
    fi
    cp "$src/$name" "$dest/$name" || return 1
  done
  chmod 755 "$dest/update.sh" || return 1
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

if [[ "${FLIGHTY_MCP_UPDATE_REEXEC:-}" != "1" ]]; then
  src=$(cd "$(dirname "$0")" >/dev/null 2>&1 && pwd)
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/flighty-mcp-updater.XXXXXX")
  if ! copy_tools "$src" "$tmp"; then
    echo "updater files missing in $src" >&2
    rm -rf "$tmp"
    exit 1
  fi
  export FLIGHTY_MCP_UPDATE_REEXEC=1
  export FLIGHTY_MCP_UPDATE_TMP="$tmp"
  exec /bin/bash "$tmp/update.sh" "$@"
fi

SCRIPT_DIR=$(cd "$(dirname "$0")" >/dev/null 2>&1 && pwd)
PY="$SCRIPT_DIR/render_plist.py"
UPDATER_TEMPLATE="$SCRIPT_DIR/io.odell.flighty-mcp-update.plist"
APP="${FLIGHTY_MCP_APP:-$HOME/services/flighty-mcp}"
LOG_DIR="${FLIGHTY_MCP_LOG_DIR:-/usr/local/var/log/mini}"
HEALTH_URL="${FLIGHTY_MCP_HEALTH_URL:-http://127.0.0.1:8712/health}"
HEALTH_TRIES="${FLIGHTY_MCP_HEALTH_TRIES:-30}"
HEALTH_SLEEP="${FLIGHTY_MCP_HEALTH_SLEEP:-1}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UPDATER_PLIST="$HOME/Library/LaunchAgents/$UPDATER_LABEL.plist"
USER_ID=$(id -u)
DOMAIN="gui/$USER_ID"

STAGE=""
LOCK_DIR=""
PLIST_NEW=""
PLIST_BACKUP=""
HAD_PLIST=0

cleanup() {
  owner=""
  if [[ -n "${LOCK_DIR:-}" && -f "$LOCK_DIR/pid" ]]; then
    owner=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
    if [[ "$owner" == "$$" ]]; then
      rm -rf "$LOCK_DIR"
    fi
  fi
  if [[ -n "${STAGE:-}" && -d "$STAGE" ]]; then
    rm -rf "$STAGE"
  fi
  if [[ -n "${PLIST_NEW:-}" && -f "$PLIST_NEW" ]]; then
    rm -f "$PLIST_NEW"
  fi
  if [[ -n "${PLIST_BACKUP:-}" && -f "$PLIST_BACKUP" ]]; then
    rm -f "$PLIST_BACKUP"
  fi
  if [[ -n "${FLIGHTY_MCP_UPDATE_TMP:-}" && -d "$FLIGHTY_MCP_UPDATE_TMP" ]]; then
    rm -rf "$FLIGHTY_MCP_UPDATE_TMP"
  fi
}
trap cleanup EXIT

CHECK=0
FORCE=0
INSTALL_AGENT=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --force) FORCE=1 ;;
    --install-agent) INSTALL_AGENT=1 ;;
    *)
      usage >&2
      die "unknown argument: $arg"
      ;;
  esac
done

if [[ "$(uname)" != "Darwin" && "${FLIGHTY_MCP_UPDATE_TEST:-}" != "1" ]]; then
  die "This must run on macOS."
fi

command -v python3 >/dev/null 2>&1 || die "python3 is required (install the Xcode command line tools)"

if [[ -n "${FLIGHTY_MCP_NODE:-}" ]]; then
  NODE="$FLIGHTY_MCP_NODE"
else
  NODE="/opt/homebrew/opt/node@22/bin/node"
fi
if [[ ! -x "$NODE" ]]; then
  die "Node 22 not found at $NODE. Install it with: brew install node@22"
fi
node_major=$("$NODE" -p "process.versions.node.split('.')[0]")
case "$node_major" in
  ''|*[!0-9]*) die "could not read the Node version from $NODE" ;;
esac
if [[ "$node_major" -lt 22 ]]; then
  die "Node 22 or newer is required ($NODE reports major $node_major)"
fi
export PATH="$(dirname "$NODE"):$PATH"
hash -r

ensure_log_dir() {
  if [[ -d "$LOG_DIR" && -w "$LOG_DIR" ]]; then
    return 0
  fi
  if mkdir -p "$LOG_DIR" 2>/dev/null; then
    return 0
  fi
  if [[ "${FLIGHTY_MCP_UPDATE_TEST:-}" == "1" ]]; then
    return 0
  fi
  sudo mkdir -p "$LOG_DIR"
  sudo chown "$(id -u):$(id -g)" "$LOG_DIR"
}

service_stop() {
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
}

service_start() {
  mkdir -p "$(dirname "$PLIST")" || return 1
  launchctl bootstrap "$DOMAIN" "$PLIST" || return 1
  launchctl kickstart -k "$DOMAIN/$LABEL" || return 1
}

wait_healthy() {
  tries="$HEALTH_TRIES"
  pause="$HEALTH_SLEEP"
  i=1
  body=""
  while [[ "$i" -le "$tries" ]]; do
    body=$(curl -sS --max-time 5 "$HEALTH_URL" 2>/dev/null || true)
    case "$body" in
      *'"ok":true'*|*'"ok": true'*)
        log "health ok"
        return 0
        ;;
    esac
    i=$((i + 1))
    if [[ "$pause" != "0" ]]; then
      sleep "$pause"
    fi
  done
  log "health check failed: ${body:-empty}"
  return 1
}

rollback() {
  log "update failed; restoring the previous install"
  service_stop
  if [[ -d "$APP.previous" ]]; then
    rm -rf "$APP.failed"
    if [[ -d "$APP" ]]; then
      mv "$APP" "$APP.failed" || log "could not move the failed install aside"
    fi
    mv "$APP.previous" "$APP" || die "rollback could not restore $APP"
  else
    log "no previous install to restore; stopped the LaunchAgent and left $APP in place"
  fi
  if [[ -n "$PLIST_BACKUP" && -f "$PLIST_BACKUP" ]]; then
    mkdir -p "$(dirname "$PLIST")"
    cp "$PLIST_BACKUP" "$PLIST"
  elif [[ "$HAD_PLIST" -eq 0 ]]; then
    rm -f "$PLIST"
  fi
  if [[ -d "$APP" && -f "$PLIST" ]]; then
    if ! service_start; then
      log "could not start the restored LaunchAgent"
      return 0
    fi
    if wait_healthy; then
      log "previous version is healthy again"
    else
      log "previous version did not pass the health check"
    fi
  fi
}

fail_after_swap() {
  log "error: $*"
  rollback
  exit 1
}

acquire_lock() {
  base="$HOME/.flighty-mcp/update.lockdir"
  mkdir -p "$HOME/.flighty-mcp"
  if mkdir "$base" 2>/dev/null; then
    echo $$ > "$base/pid"
    LOCK_DIR="$base"
    return 0
  fi
  old=""
  if [[ -f "$base/pid" ]]; then
    old=$(cat "$base/pid" 2>/dev/null || true)
  fi
  if [[ -n "$old" ]] && kill -0 "$old" 2>/dev/null; then
    log "another update is already running (pid $old)"
    exit 0
  fi
  rm -rf "$base"
  mkdir "$base"
  echo $$ > "$base/pid"
  LOCK_DIR="$base"
}

fetch_latest() {
  err=$(mktemp)
  out=""
  if ! out=$(npm view "$PKG" version --json --loglevel=error --registry "$REGISTRY" 2>"$err"); then
    log "could not read the published version of $PKG from $REGISTRY"
    log "check ~/.npmrc: @austinodell:registry=$REGISTRY and a read:packages token"
    if [[ -s "$err" ]]; then
      sed -n '1,40p' "$err" >&2
    fi
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  printf '%s' "$out" | python3 -c 'import json,sys; data=json.load(sys.stdin); value=data if isinstance(data,str) else data[0];
assert isinstance(value,str); print(value)'
}

write_safe_config() {
  cat > "$1" <<'EOF'
{
  "allowedHosts": ["localhost", "127.0.0.1"]
}
EOF
  chmod 600 "$1"
}

# example.com in a live config is a copied sample (config.example.json). Do not start.
reject_placeholder_config() {
  dest="$HOME/.flighty-mcp/config.json"
  if [[ -f "$dest" ]] && grep -i -q 'example\.com' "$dest"; then
    log "error: refusing to start: $dest contains example.com placeholder values."
    log "error: config.example.json is a sample and is not copied into a live config. Replace every example.com host and address, or delete $dest so the next run can write a localhost-only config."
    return 1
  fi
}

ensure_config() {
  dest="$HOME/.flighty-mcp/config.json"
  mkdir -p "$HOME/.flighty-mcp"
  if [[ -f "$dest" ]]; then
    return 0
  fi
  if [[ -e "$dest" ]]; then
    log "error: $dest exists and is not a file; leaving it untouched"
    return 1
  fi
  write_safe_config "$dest" || return 1
  log "created $dest with localhost-only allowedHosts (add flightyToken and cloudflareAccess)"
}

refresh_stable_tools() {
  src="$APP/deploy"
  if ! copy_tools "$src" "$HOME/.flighty-mcp"; then
    log "installed package has no updater files; leaving ~/.flighty-mcp/update.sh as it is"
    return 0
  fi
  log "refreshed ~/.flighty-mcp/update.sh from the installed package"
}

install_agent() {
  ensure_log_dir
  if ! copy_tools "$SCRIPT_DIR" "$HOME/.flighty-mcp"; then
    die "could not copy the updater into ~/.flighty-mcp"
  fi
  mkdir -p "$(dirname "$UPDATER_PLIST")"
  python3 "$PY" render \
    --template "$UPDATER_TEMPLATE" \
    --existing "$UPDATER_PLIST" \
    --app "$APP" \
    --home "$HOME" \
    --output "$UPDATER_PLIST"
  launchctl bootout "$DOMAIN/$UPDATER_LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$UPDATER_PLIST"
  launchctl kickstart -k "$DOMAIN/$UPDATER_LABEL" >/dev/null 2>&1 || true
  log "installed $UPDATER_LABEL (hourly). Log: $LOG_DIR/flighty-mcp-update.log"
  log "app directory: $APP"
}

verify_native() {
  root="$1"
  (
    cd "$root" || exit 1
    "$NODE" --input-type=module -e "import Database from 'better-sqlite3'; if (typeof Database !== 'function') process.exit(1);" || exit 1
  )
}

install_deps() {
  root="$1"
  (
    cd "$root" || exit 1
    export npm_config_ignore_scripts=false
    export npm_config_fund=false
    export npm_config_audit=false
    export npm_config_update_notifier=false
    if [[ -f package-lock.json ]]; then
      if ! npm ci --omit=dev --no-fund --no-audit --loglevel=error; then
        echo "npm ci failed; falling back to npm install" >&2
        npm install --omit=dev --no-fund --no-audit --loglevel=error || exit 1
      fi
    else
      npm install --omit=dev --no-fund --no-audit --loglevel=error || exit 1
    fi
  )
}

stage_package() {
  version="$1"
  mkdir -p "$HOME/.flighty-mcp" || return 1
  STAGE=$(mktemp -d "$HOME/.flighty-mcp/stage.XXXXXX") || return 1
  err=$(mktemp)
  pack_json=""
  if ! pack_json=$(cd "$STAGE" && npm pack "$PKG@$version" --json --loglevel=error --registry "$REGISTRY" 2>"$err"); then
    log "npm pack $PKG@$version failed"
    if [[ -s "$err" ]]; then
      sed -n '1,40p' "$err" >&2
    fi
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  filename=$(printf '%s' "$pack_json" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["filename"])') || return 1
  case "$filename" in
    /*) tarball="$filename" ;;
    *) tarball="$STAGE/$filename" ;;
  esac
  if [[ ! -f "$tarball" ]]; then
    log "npm pack did not produce $tarball"
    return 1
  fi
  tar -xzf "$tarball" -C "$STAGE" || return 1
  if [[ ! -f "$STAGE/package/package.json" || ! -f "$STAGE/package/dist/index.js" ]]; then
    log "tarball is missing package.json or dist/index.js"
    return 1
  fi
  got=$(python3 "$PY" read-version "$STAGE/package/package.json") || return 1
  if [[ "$got" != "$version" ]]; then
    log "staged package version is ${got:-unknown}, expected $version"
    return 1
  fi
  if ! install_deps "$STAGE/package"; then
    log "dependency install failed"
    return 1
  fi
  if verify_native "$STAGE/package"; then
    log "verified better-sqlite3"
  else
    log "better-sqlite3 did not load; rebuilding for this Node"
    if ! (cd "$STAGE/package" && npm rebuild better-sqlite3 --loglevel=error); then
      log "native rebuild of better-sqlite3 failed"
      return 1
    fi
    if ! verify_native "$STAGE/package"; then
      log "better-sqlite3 failed to load after rebuild"
      return 1
    fi
    log "rebuilt and verified better-sqlite3"
  fi
}

swap_in() {
  src="$1"
  if [[ -L "$APP" ]]; then
    log "error: $APP is a symlink. Point FLIGHTY_MCP_APP at the real directory."
    return 1
  fi
  if [[ -e "$APP" && ! -d "$APP" ]]; then
    log "error: $APP exists and is not a directory"
    return 1
  fi
  mkdir -p "$(dirname "$APP")" || return 1
  rm -rf "$APP.previous" || return 1
  if [[ -d "$APP" ]]; then
    mv "$APP" "$APP.previous" || return 1
  fi
  if ! mv "$src" "$APP"; then
    if [[ -d "$APP.previous" && ! -d "$APP" ]]; then
      mv "$APP.previous" "$APP" || true
    fi
    return 1
  fi
}

do_update() {
  version="$1"
  command -v curl >/dev/null 2>&1 || die "curl is required to verify $HEALTH_URL"
  acquire_lock
  if ! stage_package "$version"; then
    die "staged install of $PKG@$version failed; the running service was not changed"
  fi
  template="$STAGE/package/deploy/$LABEL.plist"
  if [[ ! -f "$template" ]]; then
    die "staged package is missing deploy/$LABEL.plist"
  fi
  PLIST_NEW=$(mktemp "${TMPDIR:-/tmp}/flighty-mcp-plist.XXXXXX") || die "could not create a temp plist"
  if ! python3 "$PY" render \
    --template "$template" \
    --existing "$PLIST" \
    --app "$APP" \
    --home "$HOME" \
    --output "$PLIST_NEW"
  then
    die "could not render the LaunchAgent plist; the running service was not changed"
  fi
  if [[ -f "$PLIST" ]]; then
    HAD_PLIST=1
    PLIST_BACKUP=$(mktemp "${TMPDIR:-/tmp}/flighty-mcp-plist-backup.XXXXXX") || die "could not create a plist backup"
    cp "$PLIST" "$PLIST_BACKUP" || die "could not back up the LaunchAgent plist; the running service was not changed"
  fi
  ensure_log_dir
  service_stop
  if ! swap_in "$STAGE/package"; then
    service_start || true
    die "could not replace $APP"
  fi
  # The stage directory still holds the tarball. The package dir has moved.
  leftover="$STAGE"
  STAGE=""
  rm -rf "$leftover" || true
  mkdir -p "$(dirname "$PLIST")" || fail_after_swap "could not create LaunchAgents"
  if ! mv "$PLIST_NEW" "$PLIST"; then
    fail_after_swap "could not install the LaunchAgent plist"
  fi
  PLIST_NEW=""
  if ! ensure_config; then
    fail_after_swap "config was not created"
  fi
  if ! reject_placeholder_config; then
    log "error: the new install is in place and the previous process was stopped. Fix the config, then start $LABEL."
    exit 1
  fi
  if ! service_start; then
    fail_after_swap "LaunchAgent did not start"
  fi
  if ! wait_healthy; then
    fail_after_swap "$HEALTH_URL did not return ok"
  fi
  refresh_stable_tools || log "could not refresh ~/.flighty-mcp/update.sh"
  rm -rf "$APP.failed" || true
  log "updated $APP to $PKG@$version"
}

if [[ "$INSTALL_AGENT" -eq 1 ]]; then
  if [[ "$CHECK" -eq 1 || "$FORCE" -eq 1 ]]; then
    die "--install-agent cannot be combined with --check or --force"
  fi
  install_agent
  exit 0
fi

command -v npm >/dev/null 2>&1 || die "npm is required (it ships with Homebrew node@22)"

remote=$(fetch_latest) || exit 1
if [[ -z "$remote" ]]; then
  die "published version was empty"
fi
local_version=""
if [[ -f "$APP/package.json" ]]; then
  if ! local_version=$(python3 "$PY" read-version "$APP/package.json"); then
    die "could not read $APP/package.json"
  fi
fi

set +e
python3 "$PY" newer --remote "$remote" --local "$local_version"
cmp_rc=$?
set -e
if [[ "$cmp_rc" -eq 2 ]]; then
  die "could not compare versions (published=$remote installed=${local_version:-none})"
fi

if [[ "$CHECK" -eq 1 ]]; then
  case "$cmp_rc" in
    0) log "update available (${local_version:-none} -> $remote)"; exit 10 ;;
    10) log "$APP is already at $remote"; exit 0 ;;
    11) log "$APP is at $local_version, which is newer than published $remote; not downgrading"; exit 0 ;;
    *) die "unexpected version comparison status $cmp_rc" ;;
  esac
fi

case "$cmp_rc" in
  0)
    log "published $remote is newer than ${local_version:-none}; updating $APP"
    ;;
  10)
    if [[ "$FORCE" -eq 1 ]]; then
      log "reinstalling $PKG@$remote"
    else
      log "$APP is already at $remote"
      exit 0
    fi
    ;;
  11)
    log "$APP is at $local_version, which is newer than published $remote; not downgrading"
    exit 0
    ;;
  *)
    die "unexpected version comparison status $cmp_rc"
    ;;
esac

do_update "$remote"
