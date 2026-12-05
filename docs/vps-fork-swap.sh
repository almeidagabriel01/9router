#!/usr/bin/env bash
# Swap the running 9router for this fork, or go back. Usage: vps-fork-swap.sh install|rollback
#
# The live unit `9router` is a TRANSIENT user unit (systemd-run): stopping it deletes it, so a
# drop-in is not enough. install writes a real unit file with the same name; rollback removes it
# and recreates the transient unit with the original command (~/.local/bin/9router ...).
# The database, accounts, API key, JWT secret and machine id live in $DATA_DIR and are never touched
# (the db is only copied to a backup).
#
# Overrides (all optional; the test copy uses SVC/PORT/DATA_DIR/UNIT_DIR/ORIG_CMD):
#   SVC=9router  PORT=20128  BIND_HOST=127.0.0.1  DATA_DIR=~/.9router  UNIT_DIR=~/.config/systemd/user
#   FORK_DIR=~/projects/9router-fork  FORK_URL=...  FORK_BRANCH=master  ORIG_CMD="<original command>"
#   SKIP_BUILD=1 (use the existing build in FORK_DIR)   RESTORE_DB=1 (rollback: also restore the db)
set -euo pipefail

SVC="${SVC:-9router}"
PORT="${PORT:-20128}"
BIND_HOST="${BIND_HOST:-127.0.0.1}"
DATA_DIR="${DATA_DIR:-$HOME/.9router}"
UNIT_DIR="${UNIT_DIR:-$HOME/.config/systemd/user}"
FORK_DIR="${FORK_DIR:-$HOME/projects/9router-fork}"
FORK_URL="${FORK_URL:-https://github.com/almeidagabriel01/9router.git}"
FORK_BRANCH="${FORK_BRANCH:-master}"
ORIG_CMD="${ORIG_CMD:-$HOME/.local/bin/9router -H $BIND_HOST -p $PORT -n --skip-update}"
UNIT="$UNIT_DIR/$SVC.service"
HEALTH="http://$BIND_HOST:$PORT/api/health"
STANDALONE="$FORK_DIR/.next/standalone"

health() { for _ in $(seq 1 40); do curl -fsS "$HEALTH" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
sc() { systemctl --user "$@"; }
# PATH of the running unit (so `node` resolves like it does today); falls back to ours.
unit_path() { local p; p=$(sc show "$SVC" -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^PATH=//p' | head -1); echo "${p:-$PATH}"; }

start_original() {
  # shellcheck disable=SC2086
  sc reset-failed "$SVC" 2>/dev/null || true
  # shellcheck disable=SC2086
  systemd-run --user --unit="$SVC" --collect --setenv=PATH="$SVC_PATH" $ORIG_CMD >/dev/null
}

case "${1:-}" in
install)
  for b in node git npm curl systemctl systemd-run; do command -v "$b" >/dev/null || { echo "missing: $b" >&2; exit 1; }; done
  SVC_PATH=$(unit_path)
  # 1) build first, with the old service still serving (no downtime during npm ci/build)
  if [ "${SKIP_BUILD:-0}" != 1 ]; then
    if [ -d "$FORK_DIR/.git" ]; then
      git -C "$FORK_DIR" fetch origin && git -C "$FORK_DIR" checkout "$FORK_BRANCH" && git -C "$FORK_DIR" pull --ff-only origin "$FORK_BRANCH"
    else
      git clone --branch "$FORK_BRANCH" "$FORK_URL" "$FORK_DIR"
    fi
    (cd "$FORK_DIR" && npm install --no-audit --no-fund && npm run build)
  fi
  ENTRY="server.js"; [ -f "$STANDALONE/custom-server.js" ] && ENTRY="custom-server.js"  # real socket IP, like the CLI
  [ -f "$STANDALONE/$ENTRY" ] || { echo "no standalone build at $STANDALONE" >&2; exit 1; }
  # 2) stop, back up the db (copy only), swap the unit, start
  sc stop "$SVC" 2>/dev/null || true
  BK="$DATA_DIR/backup-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BK" "$UNIT_DIR"
  cp -a "$DATA_DIR/db/." "$BK/" && echo "db backup: $BK"
  [ -f "$UNIT" ] && cp -a "$UNIT" "$UNIT.bak"
  {
    echo "[Unit]"; echo "Description=9router (fork build)"
    echo "[Service]"
    echo "Environment=PATH=$SVC_PATH"
    echo "Environment=HOSTNAME=$BIND_HOST"
    echo "Environment=PORT=$PORT"
    [ "$DATA_DIR" = "$HOME/.9router" ] || echo "Environment=DATA_DIR=$DATA_DIR"
    echo "WorkingDirectory=$STANDALONE"
    echo "ExecStart=$(command -v node) --max-old-space-size=6144 $STANDALONE/$ENTRY"
    echo "Restart=on-failure"
    echo "RestartSec=3"
    echo "[Install]"; echo "WantedBy=default.target"
  } > "$UNIT"
  sc daemon-reload
  sc start "$SVC"
  if health; then echo "ok: fork running on $HEALTH"
  else echo "health failed; rolling back" >&2; "$0" rollback || true; exit 1; fi
  ;;
rollback)
  SVC_PATH=$(unit_path)
  sc stop "$SVC" 2>/dev/null || true
  rm -f "$UNIT"
  if [ "${RESTORE_DB:-0}" = 1 ]; then
    BK=$(ls -d "$DATA_DIR"/backup-* 2>/dev/null | sort | tail -1)
    [ -n "$BK" ] && cp -a "$BK/." "$DATA_DIR/db/" && echo "db restored from $BK"
  fi
  sc daemon-reload
  start_original
  health && echo "ok: back on original ($ORIG_CMD)" || { echo "health failed after rollback" >&2; exit 1; }
  ;;
*) echo "usage: $0 install|rollback" >&2; exit 2 ;;
esac
