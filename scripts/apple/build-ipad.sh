#!/usr/bin/env bash
# Builds and signs the iPad app for TestFlight. Runs on a Mac; the testflight
# workflow calls it with the secrets named below.
#   BUILD_NUMBER=12.1.0 scripts/apple/build-ipad.sh OUTPUT.ipa
set -euo pipefail

: "${BUILD_NUMBER:?}" "${APPLE_DISTRIBUTION_P12:?}" "${APPLE_DISTRIBUTION_P12_PASSWORD:?}"
: "${IPAD_PROVISIONING_PROFILE:?}"
output="${1:?usage: build-ipad.sh OUTPUT.ipa}"
[[ "$output" == /* ]] || output="$PWD/$output"
cd "$(dirname "$0")/../../crates/app"

version="{\"bundle\":{\"iOS\":{\"bundleVersion\":\"$BUILD_NUMBER\"}}}"

# The Xcode project is made anew each time and is not in the repository:
# everything particular to Inkeri is in tauri.conf.json, Info.plist and
# Info.ios.plist.
rm -rf src-tauri/gen/apple
npm run tauri -- ios init --ci --config "$version"
icons="$(mktemp -d)"
npm run tauri -- icon src-tauri/icons/source/ios.svg --ios-color '#0E5259' --output "$icons"
cp "$icons"/ios/*.png src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/
# Tauri has no setting for a privacy manifest, so it is put into the project.
cp src-tauri/PrivacyInfo.xcprivacy src-tauri/gen/apple/*_iOS/
# Nor for the system libraries the networking code reads the DNS servers with.
spec=src-tauri/gen/apple/project.yml
awk '{ print } /^ *- sdk: WebKit\.framework$/ {
  sub(/WebKit\.framework/, "SystemConfiguration.framework"); print
  sub(/SystemConfiguration\.framework/, "libresolv.tbd"); print
}' "$spec" >"$spec.new"
mv "$spec.new" "$spec"
grep -q 'sdk: libresolv.tbd' "$spec"
(cd src-tauri/gen/apple && xcodegen generate --spec project.yml)

# Tauri makes a keychain from these and deletes it again. It would switch to
# signing in the cloud if it saw an App Store Connect key, so it gets none.
IOS_CERTIFICATE="$APPLE_DISTRIBUTION_P12" \
IOS_CERTIFICATE_PASSWORD="$APPLE_DISTRIBUTION_P12_PASSWORD" \
IOS_MOBILE_PROVISION="$IPAD_PROVISIONING_PROFILE" \
  npm run tauri -- ios build --ci --export-method app-store-connect --config "$version"

package="$(find src-tauri/gen/apple/build -name '*.ipa' | head -n 1)"
if [[ -z "$package" ]]; then
  echo "No .ipa was made" >&2
  exit 1
fi
mkdir -p "$(dirname "$output")"
cp "$package" "$output"
