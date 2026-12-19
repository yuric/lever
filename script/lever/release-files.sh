#!/usr/bin/env bash
# Prints the files a Lever release ships, one per line, as docs/lever/release-assets.md lists them.
#
#   script/lever/release-files.sh <version> [os-arch]
#
# With os-arch (macos-arm64, macos-x64, windows-x64, windows-arm64, linux-x64, linux-arm64), prints only the
# files that one lever-release-<os-arch> artifact holds. SHA256SUMS.txt is written by the release job, so it is
# not listed.
set -euo pipefail

v=${1:?usage: release-files.sh <version> [os-arch]}
only=${2:-}

files() {
  case $1 in
    macos-arm64) printf '%s\n' "Lever-$v-mac-arm64.dmg" "Lever-$v-mac-arm64.zip" "lever-cli-$v-mac-arm64.tar.gz" ;;
    macos-x64) printf '%s\n' "Lever-$v-mac-x64.dmg" "Lever-$v-mac-x64.zip" "lever-cli-$v-mac-x64.tar.gz" ;;
    windows-x64) printf '%s\n' "Lever-$v-windows-x64-setup.exe" "lever-cli-$v-windows-x64.zip" ;;
    windows-arm64) printf '%s\n' "Lever-$v-windows-arm64-setup.exe" "lever-cli-$v-windows-arm64.zip" ;;
    linux-x64)
      printf '%s\n' "Lever-$v-linux-x86_64.AppImage" "Lever-$v-linux-amd64.deb" "Lever-$v-linux-x86_64.rpm" \
        "lever-cli-$v-linux-x64.tar.gz"
      ;;
    linux-arm64)
      printf '%s\n' "Lever-$v-linux-arm64.AppImage" "Lever-$v-linux-arm64.deb" "Lever-$v-linux-aarch64.rpm" \
        "lever-cli-$v-linux-arm64.tar.gz"
      ;;
    *) echo "unknown os-arch '$1'" >&2; return 1 ;;
  esac
}

if [ -n "$only" ]; then
  files "$only"
else
  for t in macos-arm64 macos-x64 windows-x64 windows-arm64 linux-x64 linux-arm64; do files "$t"; done
fi
