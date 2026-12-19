#!/usr/bin/env bash
# Sends a Developer ID-signed Lever.app, disk image or CLI to Apple's notary service, waits for the verdict, and
# staples the ticket to an app or a disk image. A bare binary can't hold a ticket: Gatekeeper looks it up online.
#
#   script/lever/notarize-macos.sh <Lever.app | Lever.dmg | lever>
#   script/lever/notarize-macos.sh --check   exits 0 if exactly one way to sign in below is complete, else says why
#
# Environment (the repository secrets of the same names, see docs/lever/macos-release.md), one of:
#   an App Store Connect API key:
#     APPLE_NOTARY_KEY        the .p8 file's text
#     APPLE_NOTARY_KEY_ID     its key id
#     APPLE_NOTARY_ISSUER_ID  its issuer id
#   an Apple ID:
#     APPLE_NOTARY_APPLE_ID   the Apple Account's email
#     APPLE_NOTARY_PASSWORD   an app-specific password for it (account.apple.com → Sign-In and Security)
#     APPLE_NOTARY_TEAM_ID    the team that owns the Developer ID certificate
#
# A key is written to a file only this user can read, in a folder that is deleted when the script exits. An
# app-specific password reaches notarytool as an argument, the only way it takes one, on a single-use runner.
set -euo pipefail

key_vars=(APPLE_NOTARY_KEY APPLE_NOTARY_KEY_ID APPLE_NOTARY_ISSUER_ID)
apple_id_vars=(APPLE_NOTARY_APPLE_ID APPLE_NOTARY_PASSWORD APPLE_NOTARY_TEAM_ID)
count_set() { local n=0 name; for name in "$@"; do [ -z "${!name:-}" ] || n=$((n + 1)); done; echo $n; }
missing() { local name; for name in "$@"; do [ -n "${!name:-}" ] || printf ' %s' "$name"; done; }
keys=$(count_set "${key_vars[@]}") apple_ids=$(count_set "${apple_id_vars[@]}")
if [ "$keys" = 3 ] && [ "$apple_ids" = 0 ]; then
  method=key
elif [ "$apple_ids" = 3 ] && [ "$keys" = 0 ]; then
  method=apple-id
elif [ "$keys" != 0 ] && [ "$apple_ids" != 0 ]; then
  echo "notarize-macos.sh: set an API key or an Apple ID for notarizing, not both" >&2; exit 1
elif [ "$keys" != 0 ]; then
  echo "notarize-macos.sh: the API key is missing$(missing "${key_vars[@]}")" >&2; exit 1
elif [ "$apple_ids" != 0 ]; then
  echo "notarize-macos.sh: the Apple ID is missing$(missing "${apple_id_vars[@]}")" >&2; exit 1
else
  echo "notarize-macos.sh needs an API key (${key_vars[*]}) or an Apple ID (${apple_id_vars[*]})" >&2; exit 1
fi
[ "${1:-}" != --check ] || exit 0

target=${1:?usage: notarize-macos.sh <Lever.app | Lever.dmg | lever>}
[ -e "$target" ] || { echo "notarize-macos.sh: no $target" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/lever-notary.XXXXXX")
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"
if [ "$method" = key ]; then
  (umask 077 && printf '%s\n' "$APPLE_NOTARY_KEY" > "$work/key.p8")
  auth=(--key "$work/key.p8" --key-id "$APPLE_NOTARY_KEY_ID" --issuer "$APPLE_NOTARY_ISSUER_ID")
else
  auth=(--apple-id "$APPLE_NOTARY_APPLE_ID" --password "$APPLE_NOTARY_PASSWORD" --team-id "$APPLE_NOTARY_TEAM_ID")
fi

name=${target##*/}
case $target in
  *.app | *.app/)
    target=${target%/}
    upload=$work/${name%.app}.zip
    /usr/bin/ditto -c -k --keepParent "$target" "$upload"
    staple=1
    ;;
  *.dmg) upload=$target staple=1 ;;
  *)
    upload=$work/$name.zip
    /usr/bin/ditto -c -k --keepParent "$target" "$upload"
    staple=0
    ;;
esac

echo "notarizing $name" >&2
xcrun notarytool submit "$upload" "${auth[@]}" --wait --timeout 45m --output-format json > "$work/submit.json" || true
id=$(plutil -extract id raw -o - "$work/submit.json" 2>/dev/null || true)
status=$(plutil -extract status raw -o - "$work/submit.json" 2>/dev/null || true)
if [ "$status" != Accepted ]; then
  cat "$work/submit.json" >&2 || true
  [ -z "$id" ] || xcrun notarytool log "$id" "${auth[@]}" >&2 || true
  echo "Apple did not notarize $name (status '${status:-none}', submission '${id:-none}')" >&2
  exit 1
fi
echo "notarized $name (submission $id)" >&2

if [ "$staple" = 1 ]; then
  xcrun stapler staple "$target" >&2
  xcrun stapler validate "$target" >&2
fi
