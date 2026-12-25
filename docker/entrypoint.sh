#!/usr/bin/env sh
set -eu

# A killed or recreated container leaves profile locks behind that block the next Chromium launch.
# Run only one container per data directory.
rm -f "${FB_DATA_DIR:-/data}"/chrome-profile/Singleton*

if [ "${ENABLE_NOVNC:-0}" = "1" ]; then
  DISPLAY_NUM="${DISPLAY:-:99}"
  SCREEN_RES="${XVFB_RESOLUTION:-1280x900x24}"
  NOVNC_PORT="${NOVNC_PORT:-6080}"

  # A container restart keeps /tmp, and a stale X lock stops Xvfb.
  rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"

  Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN_RES" -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
  XVFB_PID=$!

  # Wait briefly for Xvfb socket
  i=0
  while [ "$i" -lt 20 ]; do
    if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]; then
      break
    fi
    i=$((i + 1))
    sleep 0.2
  done

  fluxbox >/tmp/fluxbox.log 2>&1 &
  x11vnc -display "$DISPLAY_NUM" -rfbport 5900 -listen 127.0.0.1 -forever -shared -nopw >/tmp/x11vnc.log 2>&1 &
  websockify --web=/usr/share/novnc/ "0.0.0.0:${NOVNC_PORT}" 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &

  cleanup() {
    kill "$XVFB_PID" 2>/dev/null || true
  }
  trap cleanup INT TERM
fi

exec "$@"
