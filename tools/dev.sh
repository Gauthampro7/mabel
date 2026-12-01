#!/usr/bin/env bash
# Run a command inside the mabel-dev toolbox (or directly, if already inside it).
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -e /run/.toolboxenv ]; then
    exec "$@"
fi
exec toolbox run -c mabel-dev "$@"
