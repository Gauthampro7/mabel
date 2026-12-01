#!/usr/bin/env bash
# Build tests in the toolbox, then run them with the host gjs. Usage: tools/test.sh [filter]
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf build/test
tools/dev.sh npm run build:test
exec gjs -m build/test/tests/run.js "$@"
