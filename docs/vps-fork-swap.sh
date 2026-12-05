#!/usr/bin/env bash
# Install / rollback of the 9router fork on the VPS. Usage: vps-fork-swap.sh install|rollback
set -euo pipefail
SVC=9router
FORK_DIR="${FORK_DIR:-$HOME/projects/9router-fork}"
FORK_URL="${FORK_URL:-https://github.com/almeidagabriel01/9router.git}"
FORK_BRANCH="${FORK_BRANCH:-master}"
DB_DIR="$HOME/.9router/db"
DROPIN_DIR="$HOME/.config/systemd/user/${SVC}.service.d"
DROPIN="$DROPIN_DIR/fork.conf"
URL="http://127.0.0.1:20128/api/health"

health() { for _ in $(seq 1 30); do curl -fsS "$URL" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }

case "${1:-}" in
install)
  systemctl --user stop "$SVC"
  BK="$HOME/.9router/backup-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BK" && cp -a "$DB_DIR/." "$BK/" && echo "db backup: $BK"
  if [ -d "$FORK_DIR/.git" ]; then git -C "$FORK_DIR" fetch origin && git -C "$FORK_DIR" checkout "$FORK_BRANCH" && git -C "$FORK_DIR" pull --ff-only origin "$FORK_BRANCH"
  else git clone --branch "$FORK_BRANCH" "$FORK_URL" "$FORK_DIR"; fi
  (cd "$FORK_DIR" && npm ci && npm run build)
  STANDALONE="$FORK_DIR/.next/standalone"
  # custom-server.js wraps the standalone server (client IP from the socket); prefer it when present.
  ENTRY="server.js"; [ -f "$STANDALONE/custom-server.js" ] && ENTRY="custom-server.js"
  mkdir -p "$DROPIN_DIR"
  cat > "$DROPIN" <<EOT
[Service]
WorkingDirectory=$STANDALONE
Environment=HOSTNAME=127.0.0.1
Environment=PORT=20128
ExecStart=
ExecStart=$(command -v node) $STANDALONE/$ENTRY
EOT
  systemctl --user daemon-reload
  systemctl --user start "$SVC"
  health && echo "ok: fork running" || { echo "health failed, run: $0 rollback" >&2; exit 1; }
  ;;
rollback)
  systemctl --user stop "$SVC" || true
  rm -f "$DROPIN"
  if [ "${RESTORE_DB:-0}" = 1 ]; then
    BK=$(ls -d "$HOME"/.9router/backup-* | sort | tail -1)
    cp -a "$BK/." "$DB_DIR/" && echo "db restored from $BK"
  fi
  systemctl --user daemon-reload
  systemctl --user start "$SVC"
  health && echo "ok: back on $HOME/.local/bin/9router" || { echo "health failed" >&2; exit 1; }
  ;;
*) echo "usage: $0 install|rollback" >&2; exit 2 ;;
esac
