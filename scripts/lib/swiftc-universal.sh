# shellcheck shell=bash
# swiftc_universal OUT [swiftc arguments…]
# Compiles a Swift helper for Apple silicon and Intel and joins both into one file, so one checkout
# serves every Mac. Packaging keeps only the slice of the app it is making (thin-mac-binaries.mjs).
swiftc_universal() {
  local out="$1" target="${MACOSX_DEPLOYMENT_TARGET:-${MACOS_DEPLOYMENT_TARGET:-13.0}}" work arch
  shift
  work="$(mktemp -d)" || return 1
  for arch in arm64 x86_64; do
    if ! swiftc -O -target "${arch}-apple-macos${target}" -emit-executable "$@" -o "$work/$arch"; then
      rm -rf "$work"
      return 1
    fi
  done
  if ! lipo -create "$work/arm64" "$work/x86_64" -output "$work/universal"; then
    rm -rf "$work"
    return 1
  fi
  mv -f "$work/universal" "$out" && chmod 755 "$out"
  local status=$?
  rm -rf "$work"
  return "$status"
}
