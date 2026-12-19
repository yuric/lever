#!/usr/bin/env bash
# Signs Lever's macOS files with the hardened runtime, the way upstream OpenCode's
# .github/release/sign-macos-bundle.sh does, with the entitlements in .github/release/entitlements/.
#
#   script/lever/sign-macos.sh app <Lever.app>    each Mach-O file and nested bundle inside, deepest first,
#                                                 then the app (inside-out)
#   script/lever/sign-macos.sh cli <lever>        the standalone CLI
#   script/lever/sign-macos.sh dmg <Lever.dmg>    the disk image
#
# Environment:
#   LEVER_SIGN_IDENTITY  a Developer ID Application identity, as its SHA-1 or its name; `-` (the default) signs
#                        ad-hoc
#   LEVER_SIGN_KEYCHAIN  the keychain that holds it (in CI, keychain-macos.sh import sets both)
#
# Ad-hoc signing runs the same steps, with the same entitlements and the hardened runtime, so every build runs
# this code and the app is checked under the runtime it ships with. Only the secure timestamp is left out:
# Apple's timestamp service stamps Developer ID signatures only.
#
# Entitlements:
#   Contents/MacOS/<exe>         desktop.plist      the microphone, for dictation
#   Contents/Resources/lever-cli desktop-cli.plist  JIT for Bun's JavaScriptCore; native add-ons it unpacks and
#                                                   loads are not signed by Lever, so library validation is off
#   the standalone CLI           cli.plist          as desktop-cli.plist, plus what a CLI run from any shell needs
#   any other Mach-O file        none
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
ENTITLEMENTS=$ROOT/.github/release/entitlements
mode=${1:?usage: sign-macos.sh app|cli|dmg <path>}
target=${2:?usage: sign-macos.sh app|cli|dmg <path>}
[ -e "$target" ] || { echo "sign-macos.sh: no $target" >&2; exit 1; }

identity=${LEVER_SIGN_IDENTITY:--}
if [ "$identity" = - ]; then
  kind=ad-hoc
  sign_args=(--timestamp=none)
else
  kind="Developer ID $identity"
  sign_args=(--timestamp)
  [ -z "${LEVER_SIGN_KEYCHAIN:-}" ] || sign_args+=(--keychain "$LEVER_SIGN_KEYCHAIN")
fi

rel() {
  case $1 in
    "$base"/*) printf '%s' "${1#"$base"/}" ;;
    *) printf '%s' "${1##*/}" ;;
  esac
}

# The entitlements a signature carries must be exactly the file's, and a Developer ID signature must carry
# the identity's authority and a secure timestamp.
check_signature() {
  local path=$1 entitlements=${2:-} details
  details=$(codesign -d --verbose=4 "$path" 2>&1)
  if [ "$mode" != dmg ]; then
    printf '%s\n' "$details" | grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime' ||
      { echo "$(rel "$path") is not signed with the hardened runtime" >&2; exit 1; }
  fi
  if [ "$identity" = - ]; then
    printf '%s\n' "$details" | grep -q '^Signature=adhoc' || { echo "$(rel "$path") is not ad-hoc signed" >&2; exit 1; }
  else
    printf '%s\n' "$details" | grep -q '^Authority=Developer ID Application: ' ||
      { echo "$(rel "$path") is not signed by a Developer ID Application identity" >&2; exit 1; }
    printf '%s\n' "$details" | grep -q '^Timestamp=' || { echo "$(rel "$path") has no secure timestamp" >&2; exit 1; }
  fi
  codesign -d --entitlements - --xml "$path" 2>/dev/null | python3 -I -c '
import plistlib, sys
raw = sys.stdin.buffer.read()
got = plistlib.loads(raw) if raw.strip() else {}
want = plistlib.load(open(sys.argv[1], "rb")) if sys.argv[1] else {}
if got != want:
    sys.exit(f"entitlements {sorted(got)} are not {sorted(want)}")
' "$entitlements" || { echo "$(rel "$path") carries the wrong entitlements" >&2; exit 1; }
}

sign() {
  local path=$1 entitlements=${2:-} runtime=(--options runtime)
  [ "$mode" != dmg ] || runtime=()
  if [ -n "$entitlements" ]; then
    codesign --force "${sign_args[@]}" ${runtime[@]+"${runtime[@]}"} --entitlements "$entitlements" --sign "$identity" "$path"
  else
    codesign --force "${sign_args[@]}" ${runtime[@]+"${runtime[@]}"} --sign "$identity" "$path"
  fi
  check_signature "$path" "$entitlements"
  echo "signed $(rel "$path") ($kind${runtime[*]:+, hardened runtime}${entitlements:+, ${entitlements##*/}})" >&2
}

is_macho() {
  file -b "$1" | grep -q '^Mach-O'
}

# What a bundle signs as its own code: Contents/MacOS/<CFBundleExecutable> of an .app, or Versions/<v>/<name>
# of a .framework. These are signed with their bundle, not on their own.
is_bundle_executable() {
  local f=$1 dir exe versions fw
  case $f in
    *.app/Contents/MacOS/*)
      dir=${f%/Contents/MacOS/*}
      exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$dir/Contents/Info.plist" 2>/dev/null || true)
      [ -n "$exe" ] && [ "$f" = "$dir/Contents/MacOS/$exe" ]
      ;;
    *.framework/Versions/*/*)
      versions=${f%/*/*} fw=${f%/*/*/*}
      [ "${versions##*/}" = Versions ] && [ "${fw##*/}" = "${f##*/}.framework" ]
      ;;
    *) return 1 ;;
  esac
}

case $mode in
  app)
    app=$(cd "$target" && pwd)
    base=$(dirname "$app")
    [ -f "$app/Contents/Info.plist" ] || { echo "$app is not an app bundle" >&2; exit 1; }
    # Files first, then nested bundles, deepest first, so each seal covers code that is already signed.
    items=$(mktemp "${TMPDIR:-/tmp}/lever-sign.XXXXXX")
    trap 'rm -f "$items"' EXIT
    {
      find "$app/Contents" -type f -print0 | while IFS= read -r -d '' f; do
        if is_macho "$f" && ! is_bundle_executable "$f"; then printf '%s\n' "$f"; fi
      done | awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr -k2 | cut -f2-
      find "$app/Contents" -type d \( -name '*.app' -o -name '*.framework' \) -print |
        awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr -k2 | cut -f2-
    } > "$items"
    count=0
    while IFS= read -r item; do
      [ -n "$item" ] || continue
      if [ "$item" = "$app/Contents/Resources/lever-cli" ]; then
        sign "$item" "$ENTITLEMENTS/desktop-cli.plist"
      else
        sign "$item"
      fi
      count=$((count + 1))
    done < "$items"
    [ -f "$app/Contents/Resources/lever-cli" ] || { echo "$app has no Contents/Resources/lever-cli to sign" >&2; exit 1; }
    sign "$app" "$ENTITLEMENTS/desktop.plist"
    codesign --verify --deep --strict --verbose=2 "$app" 2>&1 | sed 's/^/  /' >&2
    echo "signed $((count + 1)) items in $(basename "$app"), inside-out" >&2
    ;;
  cli)
    base=$(cd "$(dirname "$target")" && pwd)
    is_macho "$target" || { echo "$target is not a Mach-O file" >&2; exit 1; }
    sign "$target" "$ENTITLEMENTS/cli.plist"
    codesign --verify --strict --verbose=2 "$target" 2>&1 | sed 's/^/  /' >&2
    ;;
  dmg)
    base=$(cd "$(dirname "$target")" && pwd)
    sign "$target"
    codesign --verify --strict --verbose=2 "$target" 2>&1 | sed 's/^/  /' >&2
    ;;
  *) echo "sign-macos.sh: unknown mode '$mode' (app, cli or dmg)" >&2; exit 1 ;;
esac
