#!/usr/bin/env bash
# Adds the repository secrets that turn on Developer ID signing and notarization for Lever's Mac builds, from files
# on your Mac. Prints no secret.
#
#   script/lever/set-macos-secrets.sh <DeveloperID.p12> [apple-id]                          notarize with an Apple ID
#   script/lever/set-macos-secrets.sh <DeveloperID.p12> <AuthKey_KEYID.p8> <issuer-id>      or with an API key
#
#   DeveloperID.p12    the Developer ID Application certificate with its private key, exported from Keychain Access
#   apple-id           your Apple Account's email (asked for when left out); it asks for an app-specific password
#                      for it, which you make at
#                      account.apple.com → Sign-In and Security → App-Specific Passwords. The team id is the
#                      certificate's.
#   AuthKey_KEYID.p8   an App Store Connect API key, under the name Apple downloads it with (the key id is in it)
#   issuer-id          the issuer id shown above the API keys in App Store Connect
#
# It asks for the .p12's password (press Return if it has none). Before setting anything it checks that the password
# opens the .p12 in a throwaway keychain, which it deletes again, that the .p12 holds a Developer ID Application
# identity, and that Apple accepts the Apple ID or the key. It removes the other way's secrets, since a build refuses
# both. Needs `gh` signed in with access to the repository's secrets. LEVER_REPO overrides the repository
# (default yuric/lever).
set -euo pipefail

repo=${LEVER_REPO:-yuric/lever}
fail() { echo "set-macos-secrets.sh: $*" >&2; exit 1; }

case $# in
  1 | 2) method=apple-id p12=$1 apple_id=${2:-}
     [ -n "$apple_id" ] || read -r -p "Apple ID email: " apple_id
     [[ $apple_id =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || fail "$apple_id is not an email address" ;;
  3) method=key p12=$1 p8=$2 issuer=$3
     [ -s "$p8" ] || fail "no .p8 at $p8"
     grep -q -- '-----BEGIN PRIVATE KEY-----' "$p8" || fail "$p8 is not an App Store Connect API key (.p8)"
     key_id=$(basename "$p8" .p8)
     key_id=${key_id#AuthKey_}
     [[ $key_id =~ ^[A-Z0-9]{10}$ ]] || fail "keep the key's file name as Apple downloads it, AuthKey_<KEYID>.p8"
     [[ $issuer =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
       fail "the issuer id looks like 01234567-89ab-cdef-0123-456789abcdef" ;;
  *) fail "usage: set-macos-secrets.sh <DeveloperID.p12> [apple-id] | <DeveloperID.p12> <AuthKey_KEYID.p8> <issuer-id>" ;;
esac
[ -s "$p12" ] || fail "no .p12 at $p12"
gh secret list --repo "$repo" > /dev/null || fail "gh can't read $repo's secrets; run gh auth login first"

read -r -s -p "Password for $(basename "$p12") (Return if none): " password
echo

# The password opens the .p12, and it holds a Developer ID Application identity.
work=$(mktemp -d)
check=$work/check.keychain-db
cleanup() {
  security delete-keychain "$check" 2> /dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
chmod 700 "$work"
check_password=$(openssl rand -base64 24)
security create-keychain -p "$check_password" "$check"
security unlock-keychain -p "$check_password" "$check"
security import "$p12" -k "$check" -f pkcs12 -P "$password" > /dev/null 2>&1 ||
  fail "the password doesn't open $p12, or it is not a .p12"
identity=$(security find-identity -v -p codesigning "$check" | grep -o '"Developer ID Application: [^"]*"' | head -1 || true)
[ -n "$identity" ] ||
  fail "$p12 holds no valid Developer ID Application identity; export it from My Certificates, with its key"
cleanup
trap - EXIT
echo "ok  $p12 opens and holds $identity"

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
echo "$(basename "$p12")$([ "$method" = key ] && echo " and $(basename "$p8")") hold private keys: keep them in your password manager, or delete them."
