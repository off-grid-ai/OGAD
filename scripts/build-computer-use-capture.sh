#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$ROOT_DIR/lib/swiftc-universal.sh"
SRC="$ROOT_DIR/computer-use-capture/main.swift"
OUT_DIR="${1:-$ROOT_DIR/computer-use-capture}"
OUT="$OUT_DIR/computer-use-capture"

mkdir -p "$OUT_DIR"
swiftc_universal "$OUT" "$SRC"
