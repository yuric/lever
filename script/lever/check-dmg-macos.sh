#!/usr/bin/env bash
# Checks a Lever disk image the way docs/lever/release-assets.md describes it: it mounts, its volume is named
# Lever and holds Lever.app and a link to /Applications, and the app copied out of it passes
# `codesign --verify --deep --strict`. An image with a Developer ID signature must also pass Gatekeeper, and so
# must the app in it. The image is detached however the script ends.
#
#   script/lever/check-dmg-macos.sh <Lever.dmg> [DEST]
#
# With DEST, the copy is kept as DEST/Lever.app (verify-macos-app.sh opens it); without, it is deleted.
set -euo pipefail

dmg=${1:?usage: check-dmg-macos.sh <Lever.dmg> [DEST]}
[ -f "$dmg" ] || { echo "check-dmg-macos.sh: no $dmg" >&2; exit 1; }
dmg=$(cd "$(dirname "$dmg")" && pwd)/${dmg##*/}
dest=${2:-}

work=$(mktemp -d "${TMPDIR:-/tmp}/lever-dmg-check.XXXXXX")
work=$(cd "$work" && pwd -P)
mnt=$work/mnt
mkdir "$mnt"
attached=0
cleanup() {
  if [ "$attached" = 1 ]; then
    for _ in 1 2 3; do
      hdiutil detach "$mnt" -quiet 2>/dev/null && break
      sleep 2
    done
    if mount | grep -qF " on $mnt ("; then hdiutil detach "$mnt" -force -quiet 2>/dev/null || true; fi
  fi
  if mount | grep -qF " on $mnt ("; then
    echo "could not detach $mnt; left $work in place" >&2
  else
    rm -rf "$work"
  fi
}
trap cleanup EXIT

hdiutil verify -quiet "$dmg"
codesign --verify --strict "$dmg"
developer_id=0
if codesign -d --verbose=2 "$dmg" 2>&1 | grep -q '^Authority=Developer ID Application: '; then developer_id=1; fi

attached=1
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$dmg" > /dev/null
volume=$(diskutil info "$mnt" | sed -n 's/^ *Volume Name: *//p')
[ "$volume" = Lever ] || { echo "the volume is named '$volume', not Lever" >&2; exit 1; }
entries=$(cd "$mnt" && find . -mindepth 1 -maxdepth 1 ! -name '.*' | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')
[ "$entries" = "Applications Lever.app " ] || { echo "the volume holds '$entries', not Applications and Lever.app" >&2; exit 1; }
[ -L "$mnt/Applications" ] && [ "$(readlink "$mnt/Applications")" = /Applications ] ||
  { echo "Applications on the volume is not a link to /Applications" >&2; exit 1; }
[ -d "$mnt/Lever.app" ] && [ ! -L "$mnt/Lever.app" ] || { echo "Lever.app on the volume is not a folder" >&2; exit 1; }

copy=${dest:-$work/copy}
mkdir -p "$copy"
copy=$(cd "$copy" && pwd)
rm -rf "$copy/Lever.app"
/usr/bin/ditto "$mnt/Lever.app" "$copy/Lever.app"
codesign --verify --deep --strict --verbose=2 "$copy/Lever.app" 2>&1 | sed 's/^/  /' >&2
if [ "$developer_id" = 1 ]; then
  xcrun stapler validate "$dmg" >&2
  spctl -a -vv -t open --context context:primary-signature "$dmg" 2>&1 | sed 's/^/  /' >&2
  spctl -a -vv -t exec "$copy/Lever.app" 2>&1 | sed 's/^/  /' >&2
fi

echo "${dmg##*/}: volume Lever with Lever.app and Applications; the copy's signature is valid$([ "$developer_id" = 1 ] && echo ', and Gatekeeper accepts it')" >&2
[ -z "$dest" ] || echo "$copy/Lever.app"
