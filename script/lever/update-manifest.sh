#!/usr/bin/env bash
# Prints latest.json, the manifest Lever's updater reads from the newest published release
# (packages/desktop/features/updater/src/config.rs, `build_feed`).
#
#   script/lever/update-manifest.sh <version> <folder with the release files> [tag]
#
# It lists the Mac app only: the updater installs nothing it can't check against Lever's Apple team, and the
# Windows and Linux packages aren't signed. `darwin-*` is what the updater downloads and swaps in; `macos-*-dmg` is
# what it opens in the browser when it can't replace the app where it is, such as when run from the disk image.
#
# The URLs name the release's tag rather than `latest`, so a manifest always goes with its own files.
set -euo pipefail

v=${1:?usage: update-manifest.sh <version> <folder> [tag]}
dir=${2:?usage: update-manifest.sh <version> <folder> [tag]}
tag=${3:-lever-v$v}
printf '%s\n' "$v" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || { echo "'$v' is not a version" >&2; exit 1; }
base=https://github.com/yuric/lever/releases/download/$tag

sha256() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

targets='{}'
add() {
  local f=$dir/$2
  [ -s "$f" ] || { echo "update-manifest.sh: no $2 in $dir" >&2; exit 1; }
  targets=$(jq --arg key "$1" --arg url "$base/$2" --argjson size "$(wc -c < "$f" | tr -d ' ')" --arg sha "$(sha256 "$f")" \
    '.[$key] = {url: $url, size: $size, sha256: $sha}' <<< "$targets")
}
add darwin-aarch64 "Lever-$v-mac-arm64.zip"
add darwin-x86_64 "Lever-$v-mac-x64.zip"
add macos-arm64-dmg "Lever-$v-mac-arm64.dmg"
add macos-x64-dmg "Lever-$v-mac-x64.dmg"

# `sequence` is required by the format and only goes up; the updater compares versions, not this.
IFS=. read -r major minor patch <<< "${v%%-*}"
jq -n --arg v "$v" --argjson sequence "$((major * 1000000 + minor * 1000 + patch))" --argjson targets "$targets" \
  --arg notes "https://github.com/yuric/lever/releases/tag/$tag" '{
    schema: 1, app: "lever", artifact: "desktop", channel: "stable", sequence: $sequence,
    release: {version: $v, notes_url: $notes, rollout_percent: 100, targets: $targets}
  }'
