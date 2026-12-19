#!/usr/bin/env bash
# Builds Lever.app for one Mac architecture with the Lever CLI inside, signs it, and writes the files a
# release ships for that architecture (docs/lever/release-assets.md). Run from anywhere in the repository after
# `bun install --frozen-lockfile`, on a Mac of the architecture you build: `bun install` puts only this Mac's
# native packages in place, and the CLI embeds them.
#
#   script/lever/package-macos.sh [--arch arm64|x64] [--only build|package] [OUT]
#
#   --arch   arm64 (the default) or x64
#   --only   build: build the CLI and Lever.app into OUT, and stop there
#            package: sign, notarize and pack what an earlier `--only build` left in OUT
#            CI runs the two apart, so the build's code never runs with the signing secrets or keychain.
#   OUT      defaults to dist/macos (gitignored)
#
# Environment:
#   LEVER_VERSION          version to stamp (default: packages/lever/package.json's); the same for both halves
#   OPENCODE_RUNE_PROFILE  Cargo profile for the app (default: release-thin; `release` is fat LTO)
#   LEVER_SIGN_IDENTITY    a Developer ID Application identity (SHA-1 or name); `-`, the default, signs ad-hoc
#   LEVER_SIGN_KEYCHAIN    the keychain that holds it
#   APPLE_NOTARY_KEY, APPLE_NOTARY_KEY_ID, APPLE_NOTARY_ISSUER_ID, or
#   APPLE_NOTARY_APPLE_ID, APPLE_NOTARY_PASSWORD, APPLE_NOTARY_TEAM_ID
#                          an API key or an Apple ID, needed with a Developer ID (see notarize-macos.sh): the app,
#                          the disk image and the CLI are then notarized, and the app and the image stapled
#
# Writes to OUT:
#   Lever.app                              Contents/Resources/lever-cli is the CLI
#   Lever-<version>-mac-<arch>.dmg         the app and a link to /Applications, on a volume named Lever
#   Lever-<version>-mac-<arch>.zip         the app alone
#   lever-cli-<version>-mac-<arch>.tar.gz  the standalone `lever` CLI, with LICENSE and NOTICE
#   symbols/opencode-desktop.dSYM.zip      the app's symbols (not attached to a release)
#
# The release job writes SHA256SUMS.txt over every platform's files, so this script writes none.
#
# The CLI is built headless (--skip-web-ui): the desktop app is native and does not need the Rune Web bundle,
# so `lever serve` answers the API but serves no browser UI. The x64 CLI is Bun's baseline build, as upstream
# OpenCode's Intel desktop app bundles: it needs no AVX2, so it also runs under Rosetta.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DESKTOP=$ROOT/packages/desktop
LEVER=$ROOT/script/lever

ARCH=arm64
ONLY=
OUT=
while [ $# -gt 0 ]; do
  case $1 in
    --arch) ARCH=${2:?--arch needs arm64 or x64}; shift 2 ;;
    --arch=*) ARCH=${1#--arch=}; shift ;;
    --only) ONLY=${2:?--only needs build or package}; shift 2 ;;
    --only=*) ONLY=${1#--only=}; shift ;;
    -*) echo "package-macos.sh: unknown option $1" >&2; exit 1 ;;
    *) [ -z "$OUT" ] || { echo "package-macos.sh: one OUT only" >&2; exit 1; }; OUT=$1; shift ;;
  esac
done
case $ARCH in
  arm64) RUST_TARGET=aarch64-apple-darwin CLI_TARGET=darwin-arm64 MACHO_ARCH=arm64 MAC="a Mac with Apple silicon" ;;
  x64) RUST_TARGET=x86_64-apple-darwin CLI_TARGET=darwin-x64-baseline MACHO_ARCH=x86_64 MAC="an Intel Mac" ;;
  *) echo "package-macos.sh: --arch is arm64 or x64, not '$ARCH'" >&2; exit 1 ;;
esac
case $ONLY in
  "") BUILD=1 PACKAGE=1 ;;
  build) BUILD=1 PACKAGE=0 ;;
  package) BUILD=0 PACKAGE=1 ;;
  *) echo "package-macos.sh: --only is build or package, not '$ONLY'" >&2; exit 1 ;;
esac
OUT=${OUT:-$ROOT/dist/macos}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

[ "$(uname -s)-$(uname -m)" = "Darwin-$MACHO_ARCH" ] ||
  { echo "package-macos.sh builds $ARCH on $MAC only, and this is $(uname -s)-$(uname -m)" >&2; exit 1; }

VERSION=${LEVER_VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$ROOT/packages/lever/package.json" | head -1)}
VERSION=${VERSION#v}
printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || {
  echo "LEVER_VERSION must look like 1.2.3 or 1.2.3-rc.1, got '$VERSION'" >&2
  exit 1
}
PROFILE=${OPENCODE_RUNE_PROFILE:-release-thin}

# A Developer ID build is always notarized: a signed build that Gatekeeper still rejects helps no one.
export LEVER_SIGN_IDENTITY=${LEVER_SIGN_IDENTITY:--}
NOTARIZE=0
if [ "$PACKAGE" = 1 ] && [ "$LEVER_SIGN_IDENTITY" != - ]; then
  "$LEVER/notarize-macos.sh" --check || { echo "a Developer ID build is notarized, so it needs those" >&2; exit 1; }
  NOTARIZE=1
fi

APP=$OUT/Lever.app
CLI_BIN=$OUT/cli/cli-$CLI_TARGET/bin/opencode
DMG=Lever-$VERSION-mac-$ARCH.dmg
ZIP=Lever-$VERSION-mac-$ARCH.zip
TARBALL=lever-cli-$VERSION-mac-$ARCH.tar.gz
work=$(mktemp -d "${TMPDIR:-/tmp}/lever-package.XXXXXX")
trap 'rm -rf "$work"' EXIT

if [ "$BUILD" = 1 ]; then
  bun_version=$(bun --version)
  case "$bun_version" in
    1.4.*) ;;
    *) echo "bun $bun_version is first on PATH; the CLI build needs bun 1.4.x (package.json packageManager)" >&2; exit 1 ;;
  esac
  echo "Building Lever $VERSION for macOS $ARCH (app profile $PROFILE) into $OUT" >&2

  # 1. The standalone CLI. --skip-install: `bun install` already put this Mac's native packages in place.
  (
    cd "$ROOT/packages/cli"
    OPENCODE_TARGET=$CLI_TARGET OPENCODE_VERSION=$VERSION OPENCODE_CHANNEL=latest \
      bun run script/build.ts --skip-install --skip-web-ui "--outdir=$OUT/cli"
  )
  [ "$(lipo -archs "$CLI_BIN")" = "$MACHO_ARCH" ] || { echo "the CLI is $(lipo -archs "$CLI_BIN"), not $MACHO_ARCH" >&2; exit 1; }

  # 2. The app. build-app.sh checks `--version` against the crate version, which set-crate-version.sh stamps
  # into apps/desktop/Cargo.toml and Cargo.lock; both are put back when this script exits.
  cp "$DESKTOP/apps/desktop/Cargo.toml" "$work/Cargo.toml"
  cp "$DESKTOP/Cargo.lock" "$work/Cargo.lock"
  trap 'cp "$work/Cargo.toml" "$DESKTOP/apps/desktop/Cargo.toml"; cp "$work/Cargo.lock" "$DESKTOP/Cargo.lock"; rm -rf "$work"' EXIT
  "$DESKTOP/apps/desktop/scripts/set-crate-version.sh" "$DESKTOP" "$VERSION"
  mkdir -p "$OUT/symbols"
  rm -rf "$APP"
  (
    cd "$DESKTOP"
    OPENCODE_RUNE_VERSION=$VERSION \
    OPENCODE_RUNE_BUILD_CHANNEL=stable \
    OPENCODE_RUNE_TARGET=$RUST_TARGET \
    OPENCODE_RUNE_PROFILE=$PROFILE \
    OPENCODE_RUNE_SYMBOLS=$OUT/symbols \
    OPENCODE_RUNE_CLI_BIN=$CLI_BIN \
      apps/desktop/scripts/build-app.sh "$OUT" >/dev/null
  )
  while IFS= read -r -d '' f; do
    if file -b "$f" | grep -q '^Mach-O'; then
      [ "$(lipo -archs "$f")" = "$MACHO_ARCH" ] || { echo "${f#"$OUT"/} is $(lipo -archs "$f"), not $MACHO_ARCH" >&2; exit 1; }
    fi
  done < <(find "$APP" -type f -print0)
fi

[ "$PACKAGE" = 1 ] || { echo "$APP"; exit 0; }
[ -d "$APP" ] && [ -x "$CLI_BIN" ] || { echo "no Lever.app and CLI in $OUT: run package-macos.sh --only build first" >&2; exit 1; }
echo "Packaging Lever $VERSION for macOS $ARCH ($([ "$NOTARIZE" = 1 ] && echo 'Developer ID, notarized' || echo 'ad-hoc signed')) into $OUT" >&2
rm -f "$OUT/$DMG" "$OUT/$ZIP" "$OUT/$TARBALL"

# 3. Sign inside-out with the hardened runtime (ad-hoc without a Developer ID), then check that what the sidecar
# resolver (workspace/servers/sidecar/cli.rs) reads, Resources/lever-cli and its version file, runs under it.
# The binaries run without the notary key in their environment.
"$LEVER/sign-macos.sh" app "$APP"
clean=(env -u APPLE_NOTARY_KEY -u APPLE_NOTARY_KEY_ID -u APPLE_NOTARY_ISSUER_ID -u APPLE_NOTARY_APPLE_ID
  -u APPLE_NOTARY_PASSWORD -u APPLE_NOTARY_TEAM_ID)
[ -x "$APP/Contents/Resources/lever-cli" ] || { echo "no lever-cli in $APP/Contents/Resources" >&2; exit 1; }
[ "$(cat "$APP/Contents/Resources/lever-cli.version")" = "$VERSION" ] || { echo "lever-cli.version is not $VERSION" >&2; exit 1; }
bundled_reported=$("${clean[@]}" "$APP/Contents/Resources/lever-cli" --version)
[ "$bundled_reported" = "lever v$VERSION" ] || { echo "the bundled CLI reported '$bundled_reported'" >&2; exit 1; }
app_reported=$("${clean[@]}" "$APP/Contents/MacOS/Lever" --version)
[ "$app_reported" = "lever $VERSION (stable)" ] || { echo "the app reported '$app_reported'" >&2; exit 1; }
if [ "$NOTARIZE" = 1 ]; then
  "$LEVER/notarize-macos.sh" "$APP"
  spctl -a -vv -t exec "$APP"
fi

# 4. The zip. ditto keeps the bundle's symlinks and modes; --norsrc leaves out local extended attributes.
/usr/bin/ditto -c -k --norsrc --keepParent "$APP" "$OUT/$ZIP"

# 5. The standalone CLI, signed for any shell to run, as lever with LICENSE and NOTICE and nothing else.
mkdir "$work/cli"
cp "$CLI_BIN" "$work/cli/lever"
"$LEVER/sign-macos.sh" cli "$work/cli/lever"
[ "$NOTARIZE" = 0 ] || "$LEVER/notarize-macos.sh" "$work/cli/lever"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$work/cli/"
COPYFILE_DISABLE=1 tar --no-mac-metadata -C "$work/cli" -czf "$OUT/$TARBALL" lever LICENSE NOTICE
[ "$(tar -tzf "$OUT/$TARBALL" | LC_ALL=C sort | tr '\n' ' ')" = "LICENSE NOTICE lever " ] ||
  { echo "$TARBALL holds $(tar -tzf "$OUT/$TARBALL" | tr '\n' ' ')" >&2; exit 1; }
mkdir "$work/cli-check"
tar -C "$work/cli-check" -xzf "$OUT/$TARBALL"
cli_reported=$("${clean[@]}" "$work/cli-check/lever" --version)
[ "$cli_reported" = "lever v$VERSION" ] || { echo "the CLI in $TARBALL reported '$cli_reported'" >&2; exit 1; }

# 6. The disk image, made from the signed (and stapled) app, then signed itself.
"$LEVER/make-dmg-macos.sh" "$APP" "$OUT/$DMG"
"$LEVER/sign-macos.sh" dmg "$OUT/$DMG"
[ "$NOTARIZE" = 0 ] || "$LEVER/notarize-macos.sh" "$OUT/$DMG"
"$LEVER/check-dmg-macos.sh" "$OUT/$DMG"

for f in "$DMG" "$ZIP" "$TARBALL"; do echo "$f: $(du -h "$OUT/$f" | cut -f1)" >&2; done
echo "$OUT"
