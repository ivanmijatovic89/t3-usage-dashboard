#!/bin/sh
# Runs the collector with the Node.js runtime bundled in the T3 Code app
# (it has the WebSocket support the collector needs; the system Node is too old).
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
T3_APP="/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)"
if [ ! -x "$T3_APP" ]; then
  echo "$(date -u +%FT%TZ) T3 Code app not found at $T3_APP" >&2
  exit 1
fi
ELECTRON_RUN_AS_NODE=1 exec "$T3_APP" "$DIR/collect.mjs"
