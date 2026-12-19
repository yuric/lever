#!/usr/bin/env bash
# Checks the Linux downloads package-linux.sh made, on a Linux machine of their architecture, and writes what it
# saw to OUT (package metadata, file lists, versions) for diagnosis. Installs the .deb with apt (it needs sudo
# and removes the package again), so run it on a throwaway machine such as a CI runner.
#
#   script/lever/verify-linux-packages.sh <version> <release-dir> [OUT]
#
# Checks, as docs/lever/release-assets.md lists:
#   - the folder holds exactly the files `release-files.sh` prints for this architecture;
#   - the .deb and .rpm are package `lever` at the version, with Lever's maintainer and vendor, and no path or
#     script naming OpenCode;
#   - the installed .deb's /usr/bin/lever reports `lever <v> (stable)`, its bundled /usr/share/lever/lever-cli
#     reports `lever v<v>`, the desktop entry is named Lever, and removing the package takes them all away;
#   - the same two reports come from inside the AppImage (extracted, so no FUSE) and from the .rpm's files;
#   - the CLI tarball holds `lever`, LICENSE and NOTICE, and its `lever` reports `lever v<v>`.
# shellcheck disable=SC2012,SC2024 # ls of a folder of plain names; the redirects are the user's own
set -euo pipefail

VERSION=${1:?usage: verify-linux-packages.sh <version> <release-dir> [OUT]}
REL=$(cd "${2:?usage: verify-linux-packages.sh <version> <release-dir> [OUT]}" && pwd)
OUT=${3:-$PWD/lever-verify}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
ROOT=$(cd "$(dirname "$0")/../.." && pwd)

case $(uname -m) in
  x86_64) ARCH=x64 ;;
  aarch64) ARCH=arm64 ;;
  *) echo "unsupported machine $(uname -m)" >&2; exit 1 ;;
esac
mapfile -t names < <("$ROOT/script/lever/release-files.sh" "$VERSION" "linux-$ARCH")
APPIMAGE=; DEB=; RPM=; TARBALL=
for n in "${names[@]}"; do
  case $n in
    *.AppImage) APPIMAGE=$n ;;
    *.deb) DEB=$n ;;
    *.rpm) RPM=$n ;;
    *.tar.gz) TARBALL=$n ;;
  esac
done

fail() { echo "verify-linux: $*" >&2; exit 1; }
expect() { # expect <what> <got> <want>
  [ "$2" = "$3" ] || fail "$1 reported '$2', expected '$3'"
  echo "ok: $1 -> $2"
}
APP_LINE="lever $VERSION (stable)"
CLI_LINE="lever v$VERSION"

[ "$(cd "$REL" && ls | sort)" = "$(printf '%s\n' "${names[@]}" | sort)" ] \
  || fail "$REL holds '$(ls "$REL" | tr '\n' ' ')', expected '${names[*]}'"
echo "ok: $REL holds exactly ${names[*]}"

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lever-verify.XXXXXX")
trap 'rm -rf "$work"' EXIT

# --- .deb metadata ---
dpkg-deb -I "$REL/$DEB" | tee "$OUT/deb-info.txt"
dpkg-deb -c "$REL/$DEB" > "$OUT/deb-contents.txt"
dpkg-deb -e "$REL/$DEB" "$work/deb-control"
[ "$(dpkg-deb -f "$REL/$DEB" Package)" = lever ] || fail "deb Package is not lever"
expect "deb Version" "$(dpkg-deb -f "$REL/$DEB" Version)" "$VERSION"
expect "deb Architecture" "$(dpkg-deb -f "$REL/$DEB" Architecture)" "$(dpkg --print-architecture)"
case $(dpkg-deb -f "$REL/$DEB" Maintainer) in Lever\ *) ;; *) fail "deb Maintainer does not say Lever" ;; esac
dpkg-deb -f "$REL/$DEB" Description | grep -q Lever || fail "deb Description does not say Lever"
if grep -qi opencode "$OUT/deb-contents.txt"; then fail "a path in the .deb names opencode"; fi
if grep -rniE 'opencode|anoma|anomaly' "$work/deb-control"; then fail "the .deb's control files name OpenCode or its publisher"; fi
echo "ok: .deb metadata and file list"

# --- .rpm metadata ---
rpm -qip "$REL/$RPM" | tee "$OUT/rpm-info.txt"
rpm -qlp "$REL/$RPM" > "$OUT/rpm-contents.txt"
rpm -qp --scripts "$REL/$RPM" > "$OUT/rpm-scripts.txt"
expect "rpm Name" "$(rpm -qp --qf '%{NAME}' "$REL/$RPM")" lever
expect "rpm Version" "$(rpm -qp --qf '%{VERSION}' "$REL/$RPM")" "$VERSION"
expect "rpm Vendor" "$(rpm -qp --qf '%{VENDOR}' "$REL/$RPM")" Lever
case $(rpm -qp --qf '%{PACKAGER}' "$REL/$RPM") in Lever\ *) ;; *) fail "rpm Packager does not say Lever" ;; esac
rpm -qp --qf '%{SUMMARY}\n%{DESCRIPTION}\n' "$REL/$RPM" | grep -q Lever || fail "rpm Summary does not say Lever"
if grep -qi opencode "$OUT/rpm-contents.txt"; then fail "a path in the .rpm names opencode"; fi
if grep -qiE 'opencode|anoma' "$OUT/rpm-scripts.txt" "$OUT/rpm-info.txt"; then fail "the .rpm's info or scripts name OpenCode or its publisher"; fi
if rpm -qp --obsoletes --conflicts "$REL/$RPM" | grep -qi opencode; then fail "the .rpm obsoletes or conflicts with opencode"; fi
echo "ok: .rpm metadata and file list"

# --- the .rpm's files run ---
mkdir "$work/rpm-root"
(cd "$work/rpm-root" && rpm2cpio "$REL/$RPM" | cpio -idm --quiet)
expect ".rpm's /usr/bin/lever --version" "$("$work/rpm-root/usr/bin/lever" --version)" "$APP_LINE"
expect ".rpm's lever-cli --version" "$("$work/rpm-root/usr/share/lever/lever-cli" --version)" "$CLI_LINE"

# --- the .deb installed ---
sudo apt-get install -y "$REL/$DEB" > "$OUT/apt-install.txt" 2>&1 || { cat "$OUT/apt-install.txt"; fail "apt could not install the .deb"; }
dpkg -s lever > "$OUT/dpkg-status.txt"
expect "installed /usr/bin/lever --version" "$(/usr/bin/lever --version)" "$APP_LINE"
expect "installed /usr/share/lever/lever-cli --version" "$(/usr/share/lever/lever-cli --version)" "$CLI_LINE"
desktop=/usr/share/applications/com.ycstudios.lever.desktop
cp "$desktop" "$OUT/installed.desktop"
grep -Fxq 'Name=Lever' "$desktop" || fail "$desktop has no Name=Lever"
grep -Fxq 'Exec=/usr/bin/lever %u' "$desktop" || fail "$desktop does not run /usr/bin/lever"
grep -Fxq 'Icon=lever' "$desktop" || fail "$desktop has no Icon=lever"
[ -f /usr/share/icons/hicolor/256x256/apps/lever.png ] || fail "no installed icon"
echo "ok: installed desktop entry Name=Lever, with its icon"
dpkg -L lever > "$OUT/dpkg-files.txt"
sudo apt-get remove -y lever > "$OUT/apt-remove.txt" 2>&1 || { cat "$OUT/apt-remove.txt"; fail "apt could not remove lever"; }
if [ -e /usr/bin/lever ] || [ -e /usr/share/lever/lever-cli ] || [ -e "$desktop" ]; then fail "the removed .deb left files behind"; fi
echo "ok: the .deb removes cleanly"

# --- the AppImage, extracted (no FUSE) ---
mkdir "$work/appimage"
cp "$REL/$APPIMAGE" "$work/appimage/Lever.AppImage"
chmod +x "$work/appimage/Lever.AppImage"
(cd "$work/appimage" && ./Lever.AppImage --appimage-extract > "$OUT/appimage-extract.txt")
SQ=$work/appimage/squashfs-root
expect "AppImage's usr/bin/lever --version" "$("$SQ/usr/bin/lever" --version)" "$APP_LINE"
expect "AppImage's lever-cli --version" "$("$SQ/usr/share/lever/lever-cli" --version)" "$CLI_LINE"
grep -Fxq 'Name=Lever' "$SQ/com.ycstudios.lever.desktop" || fail "the AppImage's desktop entry has no Name=Lever"
(cd "$SQ" && find . -type f -o -type l | sort) > "$OUT/appimage-contents.txt"
if grep -qi opencode "$OUT/appimage-contents.txt"; then fail "a path in the AppImage names opencode"; fi
echo "ok: AppImage"

# --- the CLI tarball ---
mkdir "$work/cli"
tar -C "$work/cli" -xzf "$REL/$TARBALL"
[ "$(cd "$work/cli" && ls | sort | tr '\n' ' ')" = "LICENSE NOTICE lever " ] || fail "the CLI tarball holds '$(ls "$work/cli" | tr '\n' ' ')'"
expect "CLI tarball's lever --version" "$("$work/cli/lever" --version)" "$CLI_LINE"

ls -l "$REL" > "$OUT/release-files.txt"
echo "verify-linux: every check passed for linux-$ARCH"
