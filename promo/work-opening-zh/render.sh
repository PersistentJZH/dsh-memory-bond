#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x node_modules/.bin/remotion ]; then
  npm ci --no-audit --no-fund
fi
exec node scripts/render.mjs "$@"
