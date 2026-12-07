#!/usr/bin/env bash
# Start the Rodella Strike tablet UI on port 8081. It is a complete ground
# station on its own (own backend copy, database and telemetry listener): the
# desktop backend on port 8000 does not need to be running. Run from anywhere.
#
#   ./tablet_ui/run.sh
#   TABLET_MAVLINK_CONN=udpin:0.0.0.0:14553 ./tablet_ui/run.sh
set -euo pipefail

cd "$(dirname "$0")/.."
PORT="${TABLET_PORT:-8081}"
export TABLET_PORT="$PORT"
PY="${PYTHON:-python3}"

echo "Rodella Strike — ground station (tablet UI, standalone)"
echo "  telemetry      : ${TABLET_MAVLINK_CONN:-udpin:127.0.0.1:14553}"
echo "  data           : ${TABLET_DATA_DIR:-$HOME/.strike_tablet}"
echo "  offline maps   : ${TABLET_OFFLINE_DIR:-${TABLET_DATA_DIR:-$HOME/.strike_tablet}/offline}  (mode: ${TABLET_MAP_MODE:-as last set in the panel})"
IPS=""
if command -v ipconfig >/dev/null 2>&1; then          # macOS
    for ifc in en0 en1; do IPS="$IPS $(ipconfig getifaddr "$ifc" 2>/dev/null || true)"; done
elif command -v hostname >/dev/null 2>&1; then        # Linux (ground Radxa)
    IPS="$(hostname -I 2>/dev/null || true)"
fi
for ip in $IPS; do
    case "$ip" in *:*) continue ;; esac              # IPv4 only
    echo "  open on tablet : http://${ip}:${PORT}   (same Wi-Fi)"
done
echo "  on this Mac    : http://localhost:${PORT}"
echo

exec "$PY" -m uvicorn tablet_ui.server:app --host 0.0.0.0 --port "$PORT" --workers 1
