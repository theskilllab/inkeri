#!/usr/bin/env bash
# Sends a build to App Store Connect, where TestFlight picks it up.
#   scripts/apple/upload.sh macos|ios FILE
set -euo pipefail

: "${APPSTORE_API_KEY:?}" "${APPSTORE_API_KEY_ID:?}" "${APPSTORE_API_ISSUER_ID:?}"
platform="${1:?usage: upload.sh macos|ios FILE}"
file="${2:?usage: upload.sh macos|ios FILE}"

# altool finds the key by its name in this folder.
API_PRIVATE_KEYS_DIR="$(mktemp -d)"
export API_PRIVATE_KEYS_DIR
trap 'rm -rf "$API_PRIVATE_KEYS_DIR"' EXIT
# The secret may hold the key file as it is, or in base64.
if [[ "$APPSTORE_API_KEY" != *"BEGIN PRIVATE KEY"* ]]; then
  APPSTORE_API_KEY="$(openssl base64 -d -A <<<"$(tr -d '[:space:]' <<<"$APPSTORE_API_KEY")")"
fi
(umask 077 && printf '%s\n' "$APPSTORE_API_KEY" >"$API_PRIVATE_KEYS_DIR/AuthKey_$APPSTORE_API_KEY_ID.p8")

xcrun altool --upload-app --type "$platform" --file "$file" \
  --apiKey "$APPSTORE_API_KEY_ID" --apiIssuer "$APPSTORE_API_ISSUER_ID"
