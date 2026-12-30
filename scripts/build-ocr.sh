#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUTPUT_DIR="${1:-$ROOT/electron/accessibility}"
. "$ROOT/scripts/lib/swiftc-universal.sh"
mkdir -p "$OUTPUT_DIR"
swiftc_universal "$OUTPUT_DIR/ocr" -framework Vision -framework AppKit -framework PDFKit \
  "$ROOT/electron/accessibility/ocr.swift"
