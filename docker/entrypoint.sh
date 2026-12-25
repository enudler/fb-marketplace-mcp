#!/usr/bin/env sh
set -eu

if [ "${ENABLE_NOVNC:-0}" = "1" ]; then
  DISPLAY_NUM="${DISPLAY:-:99}"
  SCREEN_RES="${XVFB_RESOLUTION:-1280x900x24}"
  NOVNC_PORT="${NOVNC_PORT:-6080}"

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
