#!/usr/bin/env bash
# Everything the CI checks, in order. Runs inside a Fedora container that already has tools/ci-deps.txt
# installed by tools/ci-setup.sh (GitHub Actions, or tools/ci-local.sh). Does not use the toolbox.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci
npm run lint
npm run typecheck
npm run build
rm -rf build/test
npm run build:test
# Unit tests that use GSettings/D-Bus get their own session bus.
dbus-run-session -- gjs -m build/test/tests/run.js | tee build/test-output.txt
if grep -q '^# skip' build/test-output.txt; then
    echo "ci: a test was skipped (missing GStreamer element?); add the package to tools/ci-deps.txt" >&2
    exit 1
fi
tools/pack.sh
tests/pack/pack.test.sh
