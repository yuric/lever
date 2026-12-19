#!/usr/bin/env bash
# Puts the Developer ID Application certificate from the repository's secrets into a temporary keychain on a
# GitHub macOS runner, and deletes that keychain again. It runs on CI runners only, never on your own Mac.
#
#   script/lever/keychain-macos.sh import   needs APPLE_DEVELOPER_ID_P12 (the .p12, base64) and, unless the
#                                           .p12 has none, APPLE_DEVELOPER_ID_P12_PASSWORD; writes
#                                           LEVER_SIGN_IDENTITY (the identity's SHA-1) and LEVER_SIGN_KEYCHAIN to
#                                           $GITHUB_ENV
#   script/lever/keychain-macos.sh delete   deletes the keychain, which also takes it off the search list
#
# The .p12 is decoded into a file only this user can read and deleted as soon as it is imported. The keychain's
# own password is random and never leaves this script. `security` takes passwords only as arguments; the runner
# is a single-use VM, so nothing else on it can read them.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] && [ -n "${RUNNER_TEMP:-}" ] && [ -n "${GITHUB_ENV:-}" ] ||
  { echo "keychain-macos.sh runs on a GitHub Actions runner only" >&2; exit 1; }
keychain=$RUNNER_TEMP/lever-signing.keychain-db
certs=$(cd "$(dirname "$0")" && pwd)/certs

case ${1:-} in
  import)
    [ -n "${APPLE_DEVELOPER_ID_P12:-}" ] || { echo "keychain-macos.sh import needs APPLE_DEVELOPER_ID_P12" >&2; exit 1; }
    work=$(mktemp -d "$RUNNER_TEMP/lever-cert.XXXXXX")
    trap 'rm -rf "$work"' EXIT
    chmod 700 "$work"
    (umask 077 && printf '%s' "$APPLE_DEVELOPER_ID_P12" | base64 --decode > "$work/cert.p12")
    [ -s "$work/cert.p12" ] || { echo "APPLE_DEVELOPER_ID_P12 is not a base64 .p12" >&2; exit 1; }
    password=$(openssl rand -base64 32)
    security create-keychain -p "$password" "$keychain"
    # Locks itself after 6 hours, longer than the job's timeout, or when the runner sleeps.
    security set-keychain-settings -lut 21600 "$keychain"
    security unlock-keychain -p "$password" "$keychain"
    security import "$work/cert.p12" -k "$keychain" -f pkcs12 -P "${APPLE_DEVELOPER_ID_P12_PASSWORD:-}" \
      -T /usr/bin/codesign -T /usr/bin/security > /dev/null ||
      { echo "couldn't import APPLE_DEVELOPER_ID_P12 (is APPLE_DEVELOPER_ID_P12_PASSWORD its password?)" >&2; exit 1; }
    rm -f "$work/cert.p12"
    # Apple's Developer ID intermediates, from apple.com/certificateauthority: the runner image may lack the one
    # that issued this certificate (the original CA or G2), and without it codesign can't build the chain. A .p12
    # may already carry it, and a keychain refuses the same certificate twice.
    have=$(security find-certificate -a -Z "$keychain" | sed -n 's/^SHA-256 hash: //p')
    for ca in "$certs"/DeveloperIDCA.pem "$certs"/DeveloperIDG2CA.pem; do
      sha=$(openssl x509 -in "$ca" -outform der | shasum -a 256 | cut -c1-64 | tr 'a-f' 'A-F')
      if grep -qx "$sha" <<< "$have"; then
        echo "the .p12 already holds ${ca##*/}" >&2
      else
        security import "$ca" -k "$keychain" > /dev/null || { echo "couldn't import ${ca##*/}" >&2; exit 1; }
      fi
    done
    # codesign reaches the private key without a prompt.
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" > /dev/null
    # codesign looks for the certificate's chain through the user's search list, so add this keychain to it.
    search=()
    while IFS= read -r line; do
      line=${line#*\"} line=${line%\"*}
      [ -z "$line" ] || search+=("$line")
    done < <(security list-keychains -d user)
    security list-keychains -d user -s "$keychain" ${search[@]+"${search[@]}"}
    found=$(security find-identity -v -p codesigning "$keychain" | grep '"Developer ID Application: ' | head -1 || true)
    [ -n "$found" ] || {
      security find-identity -v -p codesigning "$keychain" >&2 || true
      echo "APPLE_DEVELOPER_ID_P12 holds no valid Developer ID Application identity (is its private key in the .p12?)" >&2
      exit 1
    }
    identity=$(printf '%s\n' "$found" | awk '{ print $2 }')
    printf '%s\n' "LEVER_SIGN_IDENTITY=$identity" "LEVER_SIGN_KEYCHAIN=$keychain" >> "$GITHUB_ENV"
    echo "imported ${found#*\"}" | sed 's/"$//' >&2
    ;;
  delete)
    if [ -e "$keychain" ]; then
      security delete-keychain "$keychain"
      echo "deleted the signing keychain" >&2
    fi
    ;;
  *) echo "usage: keychain-macos.sh import|delete" >&2; exit 1 ;;
esac
