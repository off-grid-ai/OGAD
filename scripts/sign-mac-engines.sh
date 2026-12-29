#!/usr/bin/env bash
# sign-mac-engines.sh <folder>: sign every program and library in <folder> with the Developer ID and the hardened runtime.
# Needs CSC_LINK (base64 .p12) and CSC_KEY_PASSWORD. For a local test without the certificate, SIGN_IDENTITY names another identity.
set -euo pipefail
dir=$1
[ -d "$dir" ] || { echo "$dir is not a folder" >&2; exit 1; }
sign=(--force --options runtime)
if [ -n "${SIGN_IDENTITY:-}" ]; then
  sign+=(--sign "$SIGN_IDENTITY")
else
  [ -n "${CSC_LINK:-}" ] || { echo 'Add the CSC_LINK secret; macOS engines are never published unsigned.' >&2; exit 1; }
  keychain="$RUNNER_TEMP/engines.keychain-db"
  security create-keychain -p ci "$keychain"
  security set-keychain-settings -lut 21600 "$keychain"
  security unlock-keychain -p ci "$keychain"
  printf '%s' "$CSC_LINK" | base64 --decode > "$RUNNER_TEMP/cert.p12"
  security import "$RUNNER_TEMP/cert.p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign
  rm -f "$RUNNER_TEMP/cert.p12"
  security set-key-partition-list -S apple-tool:,apple: -s -k ci "$keychain" >/dev/null
  security list-keychains -d user -s "$keychain" $(security list-keychains -d user | tr -d '"')
  identity=$(security find-identity -v -p codesigning "$keychain" | awk -F'"' '/Developer ID Application/ {print $2; exit}')
  [ -n "$identity" ] || { echo 'The certificate holds no Developer ID Application identity.' >&2; exit 1; }
  sign+=(--timestamp --sign "$identity" --keychain "$keychain")
fi
count=0
while IFS= read -r file; do
  file -b "$file" | grep -q Mach-O || continue
  codesign "${sign[@]}" "$file"
  codesign --verify --strict "$file"
  count=$((count + 1))
done < <(find "$dir" -type f)
[ "$count" -gt 0 ] || { echo "No program found in $dir" >&2; exit 1; }
echo "$count files signed"
