#!/bin/sh
# Runs a command with only the loopback interface, so the demo server cannot fetch fresh market data mid-capture
# (the dashboard starts background syncs that would otherwise move the demo database to a newer session).
#   scripts/demo/offline.sh sh -c 'pnpm nvest serve --port 3312 & sleep 8; THEME=light node scripts/demo/screenshots.mjs'
exec unshare -rn sh -c 'ip link set lo up && exec "$@"' sh "$@"
