#!/usr/bin/env sh
# macOS / Linux: start in background and open the dashboard.
# Foreground mode with live logs: node server.js
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 18+ is required: https://nodejs.org"
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[ERROR] Node.js 18+ is required (found v$NODE_MAJOR)"
  exit 1
fi

exec node server.js --background --open "$@"
