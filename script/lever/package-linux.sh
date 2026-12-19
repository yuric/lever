#!/usr/bin/env bash
# Builds the Linux downloads for this machine's architecture (x86-64 or Arm64): the AppImage, .deb and
# .rpm, and the standalone CLI tarball, named as docs/lever/release-assets.md lists them. Run on Linux
# from anywhere in the repository after `bun install --frozen-lockfile`.
#
#   script/lever/package-linux.sh [OUT]          OUT defaults to dist/linux (gitignored)
#
# Environment:
#   LEVER_VERSION          version to stamp (default: packages/lever/package.json's)
#   OPENCODE_RUNE_PROFILE  Cargo profile for the app (default: release-thin; `release` is fat LTO)
#
# The app is linked against glibc 2.31 through zig-cc, so it runs on Ubuntu 20.04 and later, Debian 11
# and later, and Fedora and RHEL 8 and later. Set that up first (the workflow does):
#   bash packages/desktop/scripts/setup-linux-zig-cc.sh --glibc 2.31 --mode desktop
# and install the packages the build needs: see .github/workflows/lever-build-linux.yml.
#
# Writes to OUT:
#   release/   exactly what `release-files.sh <version> linux-<arch>` prints, and nothing else
#   cli/       the CLI build
#   raw/       what packages/desktop/apps/desktop/scripts/package-linux.sh made, including a .tar.zst that
#              a release does not attach
#   SHA256SUMS.txt over release/
#
# The CLI is built headless (--skip-web-ui), as the macOS build does: the desktop app is native and does
# not need the Rune Web bundle. The browser and office engines are not built or pinned: see
# docs/lever/linux-release.md.
# shellcheck disable=SC2012,SC2024 # ls of a folder of plain names; the redirects are the user's own
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${1:-$ROOT/dist/linux}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
DESKTOP=$ROOT/packages/desktop

[ "$(uname -s)" = Linux ] || { echo "package-linux.sh builds on Linux only" >&2; exit 1; }
case $(uname -m) in
  x86_64) ARCH=x64; CLI_FLAGS=(--baseline) ;;   # baseline: runs on x86-64 CPUs without AVX2
  aarch64) ARCH=arm64; CLI_FLAGS=() ;;
  *) echo "unsupported machine $(uname -m)" >&2; exit 1 ;;
esac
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
echo "Packaging Lever $VERSION for Linux $ARCH (app profile $PROFILE) into $OUT" >&2

# The names the contract gives this architecture, from the one script the release job checks against.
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
[ -n "$APPIMAGE" ] && [ -n "$DEB" ] && [ -n "$RPM" ] && [ -n "$TARBALL" ] || { echo "release-files.sh gave '${names[*]}'" >&2; exit 1; }

# 1. The standalone CLI. --skip-install: `bun install` already put this host's native packages in place.
CLI_OUT=$OUT/cli
(
  cd "$ROOT/packages/cli"
  OPENCODE_VERSION=$VERSION OPENCODE_CHANNEL=latest \
    bun run script/build.ts --single "${CLI_FLAGS[@]}" --skip-install --skip-web-ui "--outdir=$CLI_OUT"
)
mapfile -t found < <(find "$CLI_OUT" -type f -path '*/bin/opencode')
[ "${#found[@]}" -eq 1 ] || { echo "expected one CLI binary in $CLI_OUT, found: ${found[*]:-none}" >&2; exit 1; }
CLI_BIN=${found[0]}
cli_reported=$("$CLI_BIN" --version)
[ "$cli_reported" = "lever v$VERSION" ] || { echo "the CLI reported '$cli_reported', expected 'lever v$VERSION'" >&2; exit 1; }

# 2. The app. `--version` is checked against the crate version, which set-crate-version.sh stamps into
# apps/desktop/Cargo.toml and Cargo.lock; both are put back when this script exits.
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

# No OPENCODE_BROWSER_ENGINE_TRUST, OPENCODE_BROWSER_CEF_TRUST or OPENCODE_OFFICE_ENGINE_TRUST: the build
# pins no engine, so the app never offers to download one (docs/lever/linux-release.md).
export OPENCODE_RUNE_VERSION=$VERSION
export OPENCODE_RUNE_BUILD_CHANNEL=stable
(
  cd "$DESKTOP"
  cargo build --locked -p opencode-desktop --profile "$PROFILE"
)

# 3. The packages. package-linux.sh puts the CLI where the sidecar resolver (workspace/servers/sidecar/cli.rs)
# looks: /usr/share/lever/lever-cli beside /usr/bin/lever, and the same inside the AppImage.
rm -rf "$OUT/raw" "$OUT/release"
mkdir -p "$OUT/raw" "$OUT/release"
(
  cd "$DESKTOP"
  OPENCODE_RUNE_CLI_BIN=$CLI_BIN \
  OPENCODE_RUNE_MAX_GLIBC=2.31 \
  OPENCODE_LINUX_REQUIRE_ZST=1 \
    bash apps/desktop/scripts/package-linux.sh "target/$PROFILE/opencode-desktop" "$OUT/raw"
)
stem=$OUT/raw/Lever-$VERSION-linux-$ARCH
mv "$stem.AppImage" "$OUT/release/$APPIMAGE"
mv "$stem.deb" "$OUT/release/$DEB"
mv "$stem.rpm" "$OUT/release/$RPM"

# 4. The CLI tarball: `lever`, LICENSE and NOTICE.
cli_stage=$(mktemp -d "${TMPDIR:-/tmp}/lever-cli.XXXXXX")
cp "$CLI_BIN" "$cli_stage/lever"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$cli_stage/"
tar -C "$cli_stage" -czf "$OUT/release/$TARBALL" lever LICENSE NOTICE
rm -rf "$cli_stage"

# Exactly the contract's files.
[ "$(cd "$OUT/release" && ls | sort)" = "$(printf '%s\n' "${names[@]}" | sort)" ] || {
  echo "release/ holds '$(ls "$OUT/release" | tr '\n' ' ')', expected '${names[*]}'" >&2
  exit 1
}
(cd "$OUT/release" && sha256sum "${names[@]}" > "$OUT/SHA256SUMS.txt")
(cd "$OUT/release" && ls -l "${names[@]}") >&2
echo "$OUT/release"
