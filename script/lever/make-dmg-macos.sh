#!/usr/bin/env bash
# Makes Lever's disk image: a volume named Lever that holds Lever.app and a link to /Applications to drag it
# onto, as upstream OpenCode's .github/release/sign-macos-bundle.sh makes its own (APFS, lzfse-compressed).
#
#   script/lever/make-dmg-macos.sh <Lever.app> <out.dmg>
#
# The image is not signed here: package-macos.sh signs it with sign-macos.sh, then notarizes it when it has a
# Developer ID, and check-dmg-macos.sh checks it.
set -euo pipefail

app=$(cd "${1:?usage: make-dmg-macos.sh <Lever.app> <out.dmg>}" && pwd)
out=${2:?usage: make-dmg-macos.sh <Lever.app> <out.dmg>}
[ "${app##*/}" = Lever.app ] || { echo "make-dmg-macos.sh packs Lever.app, not ${app##*/}" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
out=$(cd "$(dirname "$out")" && pwd)/${out##*/}

stage=$(mktemp -d "${TMPDIR:-/tmp}/lever-dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
/usr/bin/ditto "$app" "$stage/Lever/Lever.app"
ln -s /Applications "$stage/Lever/Applications"

rm -f "$out"
# hdiutil create fails now and then with "Resource busy" on CI runners; it succeeds when tried again.
for attempt in 1 2 3; do
  if hdiutil create -quiet -fs APFS -format ULFO -volname Lever -srcfolder "$stage/Lever" -ov "$out"; then
    echo "made ${out##*/}: $(du -h "$out" | cut -f1)" >&2
    exit 0
  fi
  echo "hdiutil create failed (attempt $attempt)" >&2
  sleep $((attempt * 5))
done
exit 1
