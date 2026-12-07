#!/usr/bin/env bash
# install.sh — set up a venv for the tablet ground station and install + enable
# its systemd unit (ground Radxa). The tablet UI is the main GCS UI.
# Usage: sudo ./tablet_ui/deploy/install.sh   (needs python3 + the venv module)
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$DEPLOY_DIR/../.." && pwd)"          # .../dive_guidance
VENV="$REPO_DIR/tablet_ui/.venv"
RUN_USER="${SUDO_USER:-$(whoami)}"
UNIT_SRC="$DEPLOY_DIR/strike-tablet.service"
UNIT_DST="/etc/systemd/system/strike-tablet.service"

echo "==> venv: $VENV (user: $RUN_USER)"
if [ ! -x "$VENV/bin/python" ]; then
    sudo -u "$RUN_USER" python3 -m venv "$VENV"
fi
sudo -u "$RUN_USER" "$VENV/bin/pip" install --upgrade pip
sudo -u "$RUN_USER" "$VENV/bin/pip" install -r "$REPO_DIR/tablet_ui/requirements.txt"

echo "==> installing systemd unit -> $UNIT_DST"
sed -e "s|__USER__|$RUN_USER|g" \
    -e "s|__REPO_DIR__|$REPO_DIR|g" \
    -e "s|__VENV__|$VENV|g" \
    "$UNIT_SRC" > "$UNIT_DST"

systemctl daemon-reload
systemctl enable --now strike-tablet.service
systemctl --no-pager --lines=5 status strike-tablet.service || true

echo "==> done. Ground station UI on http://<this-ip>:8081 (open it on the tablet)"
