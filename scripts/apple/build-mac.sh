#!/usr/bin/env bash
# Builds and signs the Mac app for TestFlight. Runs on a Mac; the testflight
# workflow calls it with the secrets named below.
#   BUILD_NUMBER=12.1.0 scripts/apple/build-mac.sh OUTPUT.pkg
set -euo pipefail

: "${BUILD_NUMBER:?}" "${APPLE_DISTRIBUTION_P12:?}" "${APPLE_INSTALLER_P12:?}"
: "${APPLE_DISTRIBUTION_P12_PASSWORD:?}" "${APPLE_INSTALLER_P12_PASSWORD:?}"
: "${MAC_PROVISIONING_PROFILE:?}"
output="${1:?usage: build-mac.sh OUTPUT.pkg}"
[[ "$output" == /* ]] || output="$PWD/$output"
cd "$(dirname "$0")/../../crates/app"

identifier="$(plutil -extract identifier raw -o - src-tauri/tauri.conf.json)"
work="$(mktemp -d)"
keychain="$work/signing.keychain-db"
cleanup() {
  security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$work" src-tauri/embedded.provisionprofile
}
trap cleanup EXIT

# The profile says which team this is; the entitlements must name the same.
base64 -D <<<"$MAC_PROVISIONING_PROFILE" >src-tauri/embedded.provisionprofile
security cms -D -i src-tauri/embedded.provisionprofile >"$work/profile.plist"
team="$(plutil -extract TeamIdentifier.0 raw -o - "$work/profile.plist")"
allowed="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.application-identifier' "$work/profile.plist")"
if [[ "$allowed" != "$team.$identifier" ]]; then
  echo "The Mac provisioning profile is for $allowed, not $team.$identifier" >&2
  exit 1
fi
sed "s/TEAM_ID/$team/g" src-tauri/Entitlements.plist >"$work/Entitlements.plist"

# A keychain of its own, so nothing of the machine's is touched.
password="$(openssl rand -hex 16)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$password" "$keychain"
for name in DISTRIBUTION INSTALLER; do
  variable="APPLE_${name}_P12"
  secret="APPLE_${name}_P12_PASSWORD"
  base64 -D <<<"${!variable}" >"$work/$name.p12"
  security import "$work/$name.p12" -k "$keychain" -f pkcs12 -P "${!secret}" \
    -T /usr/bin/codesign -T /usr/bin/productbuild -T /usr/bin/security
done
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
# shellcheck disable=SC2046 # one argument per keychain, without the quotes
security list-keychains -d user -s "$keychain" $(security list-keychains -d user | tr -d '"')

identity() {
  security find-identity -v "$keychain" | sed -n "s/.*\"\($1: .*\)\"/\1/p" | head -n 1
}
application="$(identity 'Apple Distribution')"
installer="$(identity '3rd Party Mac Developer Installer')"
[[ -n "$installer" ]] || installer="$(identity 'Mac Installer Distribution')"
if [[ -z "$application" || -z "$installer" ]]; then
  echo "This needs an Apple Distribution and a Mac Installer Distribution certificate." >&2
  echo "One is missing, expired, not trusted, or of another type. Found:" >&2
  security find-identity "$keychain" >&2
  exit 1
fi

# No notarization here: that is for apps handed out outside the App Store.
APPLE_SIGNING_IDENTITY="$application" npm run tauri -- build \
  --target universal-apple-darwin --bundles app \
  --config src-tauri/tauri.appstore.conf.json \
  --config "{\"bundle\":{\"macOS\":{\"bundleVersion\":\"$BUILD_NUMBER\",\"entitlements\":\"$work/Entitlements.plist\"}}}"

app="src-tauri/target/universal-apple-darwin/release/bundle/macos/Inkeri.app"
codesign --verify --deep --strict --verbose=2 "$app"
codesign --display --entitlements - --xml "$app" | plutil -convert xml1 -o "$work/signed.plist" -
for key in com.apple.security.app-sandbox com.apple.application-identifier; do
  /usr/libexec/PlistBuddy -c "Print :$key" "$work/signed.plist" >/dev/null || {
    echo "The app was signed without $key" >&2
    exit 1
  }
done

mkdir -p "$(dirname "$output")"
xcrun productbuild --sign "$installer" --keychain "$keychain" \
  --component "$app" /Applications "$output"
pkgutil --check-signature "$output" || true
