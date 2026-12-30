#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT_DIR/native/keychain-bootstrap/main.cc"
OUTPUT_DIR="${1:-$ROOT_DIR/resources/bin}"
OUTPUT="$OUTPUT_DIR/keychain-bootstrap.node"

mkdir -p "$OUTPUT_DIR"

xcrun clang++ \
  -O2 \
  -std=c++17 \
  -Wno-deprecated-declarations \
  -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 \
  -bundle \
  -undefined dynamic_lookup \
  -framework CoreFoundation \
  -framework Security \
  "$SOURCE" \
  -o "$OUTPUT"
chmod +x "$OUTPUT"
echo "built $OUTPUT"
