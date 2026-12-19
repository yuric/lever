#!/usr/bin/env bash
# Builds an unsigned Lever.app for Apple Silicon with the Lever CLI inside, and the archives a
# release attaches. Run from anywhere in the repository after `bun install --frozen-lockfile`.
#
#   script/lever/package-macos.sh [OUT]          OUT defaults to dist/macos (gitignored)
#
# Environment:
#   LEVER_VERSION          version to stamp (default: packages/lever/package.json's)
#   OPENCODE_RUNE_PROFILE  Cargo profile for the app (default: release-thin; `release` is fat LTO)
#
# Writes to OUT:
#   Lever.app                              ad-hoc signed; Contents/Resources/lever-cli is the CLI
#   Lever-<version>-macos-arm64.zip        the app, for the GitHub release
#   lever-<version>-darwin-arm64.tar.gz    the standalone `lever` CLI
#   SHA256SUMS.txt
#   symbols/opencode-desktop.dSYM.zip      the app's symbols (not attached to a release)
#
# The CLI is built headless (--skip-web-ui): the desktop app is native and does not need the Rune
# Web bundle, so `lever serve` answers the API but serves no browser UI. Signing and notarization
# with a Developer ID are a separate step (see docs/lever/macos-release.md).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${1:-$ROOT/dist/macos}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
DESKTOP=$ROOT/packages/desktop

[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] || { echo "package-macos.sh builds on Apple Silicon macOS only" >&2; exit 1; }
bun_version=$(bun --version)
case "$bun_version" in
  1.4.*) ;;
  *) echo "bun $bun_version is first on PATH; the CLI build needs bun 1.4.x (package.json packageManager)" >&2; exit 1 ;;
esac

VERSION=${LEVER_VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$ROOT/packages/lever/package.json" | head -1)}
VERSION=${VERSION#v}
printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || {
  echo "LEVER_VERSION must look like 1.2.3 or 1.2.3-rc.1, got '$VERSION'" >&2
  exit 1
}
PROFILE=${OPENCODE_RUNE_PROFILE:-release-thin}
echo "Packaging Lever $VERSION for macOS arm64 (app profile $PROFILE) into $OUT" >&2

# 1. The standalone CLI. --skip-install: `bun install` already put this host's native packages in place.
CLI_OUT=$OUT/cli
(
  cd "$ROOT/packages/cli"
  OPENCODE_VERSION=$VERSION OPENCODE_CHANNEL=latest \
    bun run script/build.ts --single --skip-install --skip-web-ui "--outdir=$CLI_OUT"
)
CLI_BIN=$CLI_OUT/cli-darwin-arm64/bin/opencode
cli_reported=$("$CLI_BIN" --version)
[ "$cli_reported" = "lever v$VERSION" ] || { echo "the CLI reported '$cli_reported', expected 'lever v$VERSION'" >&2; exit 1; }

# 2. The app. build-app.sh checks `--version` against the crate version, which set-crate-version.sh
# stamps into apps/desktop/Cargo.toml and Cargo.lock; both are put back when this script exits.
stamp=$(mktemp -d "${TMPDIR:-/tmp}/lever-stamp.XXXXXX")
cp "$DESKTOP/apps/desktop/Cargo.toml" "$stamp/Cargo.toml"
cp "$DESKTOP/Cargo.lock" "$stamp/Cargo.lock"
restore() {
  cp "$stamp/Cargo.toml" "$DESKTOP/apps/desktop/Cargo.toml"
  cp "$stamp/Cargo.lock" "$DESKTOP/Cargo.lock"
  rm -rf "$stamp"
}
trap restore EXIT
"$DESKTOP/apps/desktop/scripts/set-crate-version.sh" "$DESKTOP" "$VERSION"

mkdir -p "$OUT/symbols"
rm -rf "$OUT/Lever.app"
(
  cd "$DESKTOP"
  OPENCODE_RUNE_VERSION=$VERSION \
  OPENCODE_RUNE_BUILD_CHANNEL=stable \
  OPENCODE_RUNE_TARGET=aarch64-apple-darwin \
  OPENCODE_RUNE_PROFILE=$PROFILE \
  OPENCODE_RUNE_SYMBOLS=$OUT/symbols \
  OPENCODE_RUNE_CLI_BIN=$CLI_BIN \
    apps/desktop/scripts/build-app.sh "$OUT" >/dev/null
)
APP=$OUT/Lever.app

# 3. What the sidecar resolver (workspace/servers/sidecar/cli.rs) reads: Resources/lever-cli and its version file.
[ -x "$APP/Contents/Resources/lever-cli" ] || { echo "no lever-cli in $APP/Contents/Resources" >&2; exit 1; }
[ "$(cat "$APP/Contents/Resources/lever-cli.version")" = "$VERSION" ] || { echo "lever-cli.version is not $VERSION" >&2; exit 1; }
bundled_reported=$("$APP/Contents/Resources/lever-cli" --version)
[ "$bundled_reported" = "lever v$VERSION" ] || { echo "the bundled CLI reported '$bundled_reported'" >&2; exit 1; }
app_reported=$("$APP/Contents/MacOS/Lever" --version)
[ "$app_reported" = "lever $VERSION (stable)" ] || { echo "the app reported '$app_reported'" >&2; exit 1; }
codesign --verify --deep --strict "$APP"

# 4. Archives. ditto keeps the bundle's symlinks and modes; --norsrc leaves out local extended attributes.
ZIP=Lever-$VERSION-macos-arm64.zip
TARBALL=lever-$VERSION-darwin-arm64.tar.gz
rm -f "$OUT/$ZIP" "$OUT/$TARBALL" "$OUT/SHA256SUMS.txt"
/usr/bin/ditto -c -k --norsrc --keepParent "$APP" "$OUT/$ZIP"
cli_stage=$(mktemp -d "${TMPDIR:-/tmp}/lever-cli.XXXXXX")
cp "$CLI_BIN" "$cli_stage/lever"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$cli_stage/"
tar -C "$cli_stage" -czf "$OUT/$TARBALL" lever LICENSE NOTICE
rm -rf "$cli_stage"
(cd "$OUT" && shasum -a 256 "$ZIP" "$TARBALL" > SHA256SUMS.txt)

echo "Lever.app: $(du -sh "$APP" | cut -f1)  $ZIP: $(du -h "$OUT/$ZIP" | cut -f1)  $TARBALL: $(du -h "$OUT/$TARBALL" | cut -f1)" >&2
echo "$OUT"
