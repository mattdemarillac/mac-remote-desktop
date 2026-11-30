#!/bin/sh
# Compile the native capture/encode/input helper (needs Xcode command line tools).
set -eu
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -swift-version 5 host/macrd-host.swift -o bin/macrd-host
echo "Built accel/bin/macrd-host"
echo "Grant Screen Recording + Accessibility to the process that launches it (Terminal, or the node binary for launchd)."
