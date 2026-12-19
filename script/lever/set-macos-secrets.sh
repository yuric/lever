#!/usr/bin/env bash
# Adds the repository secrets that turn on Developer ID signing and notarization for Lever's Mac builds, from your
# Mac. Prints no secret.
#
#   script/lever/set-macos-secrets.sh --keychain <AuthKey_KEYID.p8> [issuer-id]     notarize with an API key
#   script/lever/set-macos-secrets.sh --keychain [apple-id]                         or with an Apple ID
#
# Instead of --keychain, the first argument can be a .p12 you exported yourself (it asks for its password); left
# out, it asks for one: drag the file into the terminal.
#
#   --keychain         exports the Developer ID Application certificate and its private key from your keychains,
#                      and no other identity, into a .p12 with a random password that is deleted afterwards
#                      (export-identity-macos.swift). macOS asks you to allow the export: your login password.
#   AuthKey_KEYID.p8   an App Store Connect API key, under the name Apple downloads it with (the key id is in it)
#   issuer-id          the issuer id shown above the API keys in App Store Connect (asked for when left out)
#   apple-id           your Apple Account's email (asked for when left out); it asks for an app-specific password
#                      for it, made at account.apple.com → Sign-In and Security → App-Specific Passwords. The team id
#                      is the certificate's.
#
# Before setting anything it checks that the .p12 opens in a throwaway keychain, which it deletes again, that it
# holds a Developer ID Application identity, and that Apple accepts the key or the Apple ID. It removes the other
# way's secrets, since a build refuses both. Needs `gh` signed in with access to the repository's secrets.
# LEVER_REPO overrides the repository (default yuric/lever).
set -euo pipefail

repo=${LEVER_REPO:-yuric/lever}
here=$(cd "$(dirname "$0")" && pwd)
fail() { echo "set-macos-secrets.sh: $*" >&2; exit 1; }

work=$(mktemp -d)
check=$work/check.keychain-db
trap 'security delete-keychain "$check" 2> /dev/null || true; rm -rf "$work"' EXIT
chmod 700 "$work"

[ $# -le 3 ] || fail "usage: set-macos-secrets.sh <--keychain | DeveloperID.p12> <AuthKey_KEYID.p8> [issuer-id] | [--keychain | DeveloperID.p12] [apple-id]"
p12=${1:-}
if [ -z "$p12" ]; then
  read -r -p "Drag the .p12 file here, then press Return: " p12
  # A dragged path comes with a trailing space and its spaces escaped or quoted.
  p12=${p12%"${p12##*[![:space:]]}"} p12=${p12//\\/} p12=${p12#\'} p12=${p12%\'} p12=${p12#\"} p12=${p12%\"}
fi
if [[ ${2:-} == *.p8 ]]; then
  method=key p8=$2 issuer=${3:-}
  [ -s "$p8" ] || fail "no .p8 at $p8"
  grep -q -- '-----BEGIN PRIVATE KEY-----' "$p8" || fail "$p8 is not an App Store Connect API key (.p8)"
  key_id=$(basename "$p8" .p8)
  key_id=${key_id#AuthKey_}
  [[ $key_id =~ ^[A-Z0-9]{10}$ ]] || fail "keep the key's file name as Apple downloads it, AuthKey_<KEYID>.p8"
  [ -n "$issuer" ] || read -r -p "Issuer ID (shown above the keys in App Store Connect): " issuer
  issuer=$(printf '%s' "$issuer" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
  [[ $issuer =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    fail "the issuer id looks like 01234567-89ab-cdef-0123-456789abcdef"
else
  [ $# -le 2 ] || fail "the second argument is the API key, AuthKey_<KEYID>.p8, or an Apple ID"
  method=apple-id apple_id=${2:-}
  [ -n "$apple_id" ] || read -r -p "Apple ID email: " apple_id
  [[ $apple_id =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || fail "$apple_id is not an email address"
fi
gh secret list --repo "$repo" > /dev/null || fail "gh can't read $repo's secrets; run gh auth login first"

if [ "$p12" = --keychain ]; then
  shas=$(security find-identity -v -p codesigning | grep '"Developer ID Application: ' | awk '{ print $2 }' | sort -u || true)
  [ -n "$shas" ] || fail "your keychains hold no valid Developer ID Application identity"
  [ "$(printf '%s\n' "$shas" | wc -l | tr -d ' ')" = 1 ] ||
    fail "your keychains hold several Developer ID Application identities: export the one to use as a .p12 and pass it"
  name=$(security find-identity -v -p codesigning | grep "$shas" | grep -o '"[^"]*"' | head -1)
  swiftc -O -o "$work/lever-export-identity" "$here/export-identity-macos.swift" > "$work/swiftc.log" 2>&1 ||
    { cat "$work/swiftc.log" >&2; fail "can't compile export-identity-macos.swift (are Xcode's tools installed?)"; }
  echo "Exporting $name from your keychain."
  echo "macOS asks to allow lever-export-identity to export its key: enter your login password, then Allow."
  password=$(openssl rand -hex 24)
  p12=$work/DeveloperID.p12
  LEVER_P12_PASSWORD=$password "$work/lever-export-identity" "$shas" "$p12" || fail "the certificate wasn't exported"
  from_keychain=1
else
  [ -s "$p12" ] || fail "no .p12 at $p12"
  read -r -s -p "Password for $(basename "$p12") (Return if none): " password
  echo
  from_keychain=0
fi

# The password opens the .p12, and it holds a Developer ID Application identity.
check_password=$(openssl rand -base64 24)
security create-keychain -p "$check_password" "$check"
security unlock-keychain -p "$check_password" "$check"
security import "$p12" -k "$check" -f pkcs12 -P "$password" > /dev/null 2>&1 ||
  fail "the password doesn't open $p12, or it is not a .p12"
identity=$(security find-identity -v -p codesigning "$check" | grep -o '"Developer ID Application: [^"]*"' | head -1 || true)
[ -n "$identity" ] ||
  fail "$p12 holds no valid Developer ID Application identity; export it from My Certificates, with its key"
security delete-keychain "$check"
echo "ok  the .p12 opens and holds $identity"

# Apple accepts the Apple ID or the key.
if [ "$method" = apple-id ]; then
  team=$(printf '%s' "$identity" | sed -nE 's/.*\(([A-Z0-9]{10})\)"$/\1/p')
  [ -n "$team" ] || fail "can't read the team id from $identity"
  read -r -s -p "App-specific password for $apple_id: " app_password
  echo
  [ -n "$app_password" ] || fail "an app-specific password is needed"
  xcrun notarytool history --apple-id "$apple_id" --password "$app_password" --team-id "$team" \
    --output-format json > /dev/null 2>&1 ||
    fail "Apple refused $apple_id with that app-specific password for team $team"
  echo "ok  Apple accepts $apple_id for team $team"
else
  xcrun notarytool history --key "$p8" --key-id "$key_id" --issuer "$issuer" --output-format json > /dev/null 2>&1 ||
    fail "Apple refused the API key: check the issuer id, and that the key is a Team Key that is not revoked"
  echo "ok  Apple accepts API key $key_id"
fi

base64 -i "$p12" | gh secret set APPLE_DEVELOPER_ID_P12 --repo "$repo"
if [ -n "$password" ]; then
  printf '%s' "$password" | gh secret set APPLE_DEVELOPER_ID_P12_PASSWORD --repo "$repo"
else
  gh secret delete APPLE_DEVELOPER_ID_P12_PASSWORD --repo "$repo" > /dev/null 2>&1 || true
fi
drop() { local name; for name in "$@"; do gh secret delete "$name" --repo "$repo" > /dev/null 2>&1 || true; done; }
if [ "$method" = apple-id ]; then
  printf '%s' "$apple_id" | gh secret set APPLE_NOTARY_APPLE_ID --repo "$repo"
  printf '%s' "$app_password" | gh secret set APPLE_NOTARY_PASSWORD --repo "$repo"
  printf '%s' "$team" | gh secret set APPLE_NOTARY_TEAM_ID --repo "$repo"
  drop APPLE_NOTARY_KEY APPLE_NOTARY_KEY_ID APPLE_NOTARY_ISSUER_ID
else
  gh secret set APPLE_NOTARY_KEY --repo "$repo" < "$p8"
  printf '%s' "$key_id" | gh secret set APPLE_NOTARY_KEY_ID --repo "$repo"
  printf '%s' "$issuer" | gh secret set APPLE_NOTARY_ISSUER_ID --repo "$repo"
  drop APPLE_NOTARY_APPLE_ID APPLE_NOTARY_PASSWORD APPLE_NOTARY_TEAM_ID
fi
unset app_password
unset password

echo
gh secret list --repo "$repo"
echo
echo "Done: the next Mac build of $repo signs with the Developer ID and notarizes."
keep=()
[ "$from_keychain" = 1 ] || keep+=("$(basename "$p12")")
[ "$method" != key ] || keep+=("$(basename "$p8")")
case ${#keep[@]} in
  0) ;;
  1) echo "${keep[0]} holds a private key: keep it in your password manager, or delete it." ;;
  *) echo "${keep[*]} hold private keys: keep them in your password manager, or delete them." ;;
esac
