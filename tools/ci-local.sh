#!/usr/bin/env bash
# Runs tools/ci.sh in a clean fedora:45 container with podman, on a copy of the committed tree (git archive HEAD),
# so the local node_modules/ and build/ are not touched. Uncommitted changes are not tested. --privileged as in
# .github/workflows/ci.yml: glycin (the PNG loader) runs its decoders under bwrap.
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git archive HEAD | tar -x -C "$WORK"
podman run --rm --privileged -v "$WORK":/src:Z -w /src docker.io/library/fedora:45 \
    bash -c 'tools/ci-setup.sh && tools/ci.sh'
