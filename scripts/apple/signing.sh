#!/usr/bin/env bash
# Makes what Apple and GitHub need to sign Inkeri, on any machine with
# openssl: no Mac and no Keychain. docs/releasing.md walks through it.
#
#   signing.sh request              two keys and two certificate requests
#   signing.sh bundle               Apple's .cer files become .p12 files
#   signing.sh upload OWNER/REPO    what is there becomes secrets of the
#                                   repository's "testflight" environment
#
# Files that are not there are skipped, so that a certificate or key the
# organization already has as a secret is used as it is.
#
# The files are kept in ~/.inkeri-signing (or $INKERI_SIGNING_DIR), outside
# the repository. Back that folder up and keep it private: whoever has it
# can sign apps in your name.
set -euo pipefail
umask 077

dir="${INKERI_SIGNING_DIR:-$HOME/.inkeri-signing}"

fail() {
  echo "$*" >&2
  exit 1
}

need() {
  [[ -s "$dir/$1" ]] || fail "missing $dir/$1: $2"
}

request() {
  mkdir -p "$dir"
  for name in distribution installer; do
    if [[ -e "$dir/$name.key" ]]; then
      echo "kept $dir/$name.key"
    else
      openssl genrsa -out "$dir/$name.key" 2048 2>/dev/null
    fi
    openssl req -new -key "$dir/$name.key" -subj "/CN=Inkeri $name" \
      -out "$dir/$name.certSigningRequest"
  done
  cat <<EOF
Upload these at https://developer.apple.com/account/resources/certificates/add

  $dir/distribution.certSigningRequest   as "Apple Distribution"
  $dir/installer.certSigningRequest      as "Mac Installer Distribution"

and save the downloads as

  $dir/distribution.cer
  $dir/installer.cer
EOF
}

bundle() {
  [[ -s "$dir/password" ]] || openssl rand -hex 24 >"$dir/password"
  for name in distribution installer; do
    if [[ ! -e "$dir/$name.cer" ]]; then
      echo "$name: no $dir/$name.cer, skipped"
      continue
    fi
    need "$name.key" "run '$0 request' first"
    openssl x509 -inform DER -in "$dir/$name.cer" -out "$dir/$name.pem"
    if [[ "$(openssl x509 -in "$dir/$name.pem" -noout -pubkey)" != \
      "$(openssl pkey -in "$dir/$name.key" -pubout)" ]]; then
      fail "$name.cer was made from another request; are the two files swapped?"
    fi
    # The Mac's import tool does not read openssl's newer default encryption.
    openssl pkcs12 -export -inkey "$dir/$name.key" -in "$dir/$name.pem" \
      -name "Inkeri $name" -out "$dir/$name.p12" -passout "file:$dir/password" \
      -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1
    echo "$name: $(openssl x509 -in "$dir/$name.pem" -noout -subject -enddate | tr '\n' ' ')"
  done
}

upload() {
  local repo="${1:-}"
  [[ "$repo" == */* ]] || fail "usage: $0 upload OWNER/REPO"
  command -v gh >/dev/null || fail "this needs the GitHub command line tool (gh)"
  set_secret() { gh secret set "$1" --repo "$repo" --env testflight; }
  # Only tags and runs started from main may read the secrets.
  gh api --method PUT "repos/$repo/environments/testflight" --input - >/dev/null <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
  gh api --method POST "repos/$repo/environments/testflight/deployment-branch-policies" \
    -f name=main -f type=branch >/dev/null 2>&1 || true
  gh api --method POST "repos/$repo/environments/testflight/deployment-branch-policies" \
    -f name='v*' -f type=tag >/dev/null 2>&1 || true

  # A file as base64, or a text file as it is; skipped when it is not there.
  send() {
    local name="$1" file="$dir/$2" form="$3"
    if [[ ! -s "$file" ]]; then
      echo "$name: no $file, so a secret of the organization is used if there is one"
    elif [[ "$form" == base64 ]]; then
      openssl base64 -A -in "$file" | set_secret "$name"
    else
      printf '%s' "$(tr -d '\r' <"$file")" | set_secret "$name"
    fi
  }
  send MAC_PROVISIONING_PROFILE mac.provisionprofile base64
  send IPAD_PROVISIONING_PROFILE ipad.mobileprovision base64
  # A certificate and its password belong together.
  send APPLE_CERTIFICATE distribution.p12 base64
  [[ ! -s "$dir/distribution.p12" ]] || send APPLE_CERTIFICATE_PASSWORD password text
  send APPLE_INSTALLER_CERTIFICATE installer.p12 base64
  [[ ! -s "$dir/installer.p12" ]] || send APPLE_INSTALLER_CERTIFICATE_PASSWORD password text
  send APPLE_API_KEY_P8 api-key.p8 text
  send APPLE_API_KEY api-key-id text
  send APPLE_API_ISSUER api-issuer-id text
}

case "${1:-}" in
  request) request ;;
  bundle) bundle ;;
  upload) upload "${2:-}" ;;
  *) fail "usage: $0 request | bundle | upload OWNER/REPO" ;;
esac
