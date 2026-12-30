#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT_DIR="${1:-$ROOT_DIR/resources/bin}"
mkdir -p "$OUTPUT_DIR"
xcrun clang++ -O2 -std=c++17 -fobjc-arc -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 -bundle -undefined dynamic_lookup \
  -framework Foundation -framework CoreLocation \
  "$ROOT_DIR/native/location/main.mm" -o "$OUTPUT_DIR/location.node"
echo "built $OUTPUT_DIR/location.node"
