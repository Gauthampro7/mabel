#!/usr/bin/env bash
# Installs the CI dependencies (tools/ci-deps.txt) in a fresh Fedora container. The sound tests encode an mp4
# with x264enc (high profile) and play it back with avdec_h264. Fedora ships neither: x264enc comes from RPM Fusion
# free (gstreamer1-plugins-ugly) and avdec_h264 needs RPM Fusion's full ffmpeg-libs (openh264dec only decodes the
# baseline profile).
set -euo pipefail
cd "$(dirname "$0")/.."
dnf install -y -q "https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$(rpm -E %fedora).noarch.rpm"
dnf install -y -q $(cat tools/ci-deps.txt)
dnf install -y -q --allowerasing ffmpeg-libs
