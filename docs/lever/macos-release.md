# Releasing Lever for macOS

Lever ships an unsigned build for Apple Silicon: `Lever.app` with the `lever` CLI inside, and the CLI on its own.
This page says how to build one, how a release is cut, and what signing and notarization take once there is an
Apple Developer ID.

## Build it locally

On an Apple Silicon Mac, with Bun 1.4.4 first on `PATH`, the pinned Rust toolchain, and Xcode's command line tools:

```bash
bun install --frozen-lockfile
script/lever/package-macos.sh            # into dist/macos; LEVER_VERSION=0.1.0 sets the version
script/lever/verify-macos-app.sh dist/macos/Lever.app dist/macos/verify
```

`package-macos.sh` does three things:

1. It builds the CLI from `packages/cli` (`script/build.ts --single --skip-web-ui`) and checks
   `lever --version`. The CLI is headless: the desktop app is native and needs no Rune Web bundle, so
   `lever serve` answers the API but serves no browser UI.
2. It builds the app with `packages/desktop/apps/desktop/scripts/build-app.sh` on the `stable` channel, as
   `com.ycstudios.lever` with the `release-thin` profile. `OPENCODE_RUNE_PROFILE=release` builds with fat LTO
   instead, which takes far longer. The checked-in profile-guided data is stamped for another Rune pin, so
   `build-app.sh` leaves it out either way. It copies the CLI in as `Contents/Resources/lever-cli` with
   `lever-cli.version`.
   The sidecar resolver (`workspace/servers/sidecar/cli.rs`) runs that copy, so the app needs no
   `OPENCODE_DESKTOP_CLI_DEV` and no `lever` on `PATH`. The crate version is stamped for the build and put back
   afterwards.
3. It writes `Lever-<version>-macos-arm64.zip`, `lever-<version>-darwin-arm64.tar.gz` and `SHA256SUMS.txt`, plus
   the app's symbols in `symbols/`.

`verify-macos-app.sh` opens the app in a throwaway home (`HOME`, the XDG folders, `TMPDIR` and `LEVER_HOME`). The
window opens in the background. The script checks that the app started `lever-cli serve --service` from its
bundled copy, then drives the window through Rune's `--inspect-socket` to open the Board and Settings →
Credentials. It saves `board.png` and `credentials.png`, then stops the app and the background service it
started. A headless `--snap` can't do this: headless runs never start the server.

## Cut a release

The `lever-release` workflow (`.github/workflows/lever-release.yml`) runs on a `macos-26` runner. It runs
`package-macos.sh`, the headless smoke test (`apps/desktop/scripts/smoke-app.sh`) and `verify-macos-app.sh`, then
uploads the archives as a workflow artifact.

- **Run it by hand** (Actions → lever-release → Run workflow) to build without releasing.
- **Push a version tag** to also open a **draft** release with the zip, the tarball and `SHA256SUMS.txt`
  attached. Review the draft and publish it from the Releases page:

  ```bash
  git tag lever-v0.1.0 && git push origin refs/tags/lever-v0.1.0
  ```

  Lever's tags are `lever-v<version>`. A clone that fetches OpenCode also has OpenCode's `v*` tags, and
  `v0.1.0` there is an OpenCode release from 2025, so a plain `v0.1.0` would mean two different commits.

Re-running the workflow for the same tag replaces the files on the existing release.

## Signing and notarization

The build is ad-hoc signed, so `spctl --assess` rejects it and users clear the quarantine flag themselves (see
the README's Install section). To ship a build that opens without that step, sign it with a **Developer ID
Application** certificate and the hardened runtime, then notarize it. The commands below follow upstream
OpenCode's `.github/release/sign-macos-bundle.sh` and use the entitlements in `.github/release/entitlements/`.
They have not been run for Lever yet.

The app has two executables. Sign them inside-out:

```bash
ID="Developer ID Application: <name> (<team id>)"
APP=dist/macos/Lever.app
# Bun's JIT needs allow-jit; native add-ons need disable-library-validation.
codesign --force --timestamp --options runtime \
  --entitlements .github/release/entitlements/desktop-cli.plist --sign "$ID" "$APP/Contents/Resources/lever-cli"
# The app itself (microphone for dictation).
codesign --force --timestamp --options runtime \
  --entitlements .github/release/entitlements/desktop.plist --sign "$ID" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"
```

Then notarize, staple and zip again:

```bash
ditto -c -k --keepParent "$APP" Lever-notarize.zip
xcrun notarytool submit Lever-notarize.zip --keychain-profile <profile> --wait
xcrun stapler staple "$APP"
spctl --assess --type execute -vv "$APP"     # accepted, source=Notarized Developer ID
ditto -c -k --norsrc --keepParent "$APP" Lever-<version>-macos-arm64.zip
```

The standalone CLI is signed the same way with `.github/release/entitlements/cli.plist`, and notarized inside a
zip. A bare binary can't be stapled, so Gatekeeper checks its ticket online.

To sign in the workflow instead, add these repository secrets:

- the certificate as a base64 `.p12` and its password (`.github/release/import-certificate.sh` imports one into
  a temporary keychain);
- an App Store Connect API key for `notarytool`: the `.p8`, its key ID and the issuer ID.

Then add a signing step between the build and the upload.

## Not covered yet

- **Intel Macs:** `package-macos.sh` builds `aarch64-apple-darwin` only. `build-app.sh` and `fetch-cli.mjs` already
  know `x86_64-apple-darwin`.
- **Linux:** `packages/desktop/apps/desktop/scripts/package-linux.sh` already builds a Lever AppImage, deb, rpm
  and tar.zst with `lever-cli` inside. What's missing is a Linux job that builds the CLI for it and pins the
  browser and office engine archives' hashes at build time (`OPENCODE_BROWSER_ENGINE_TRUST` and friends, which
  upstream's `.github/release/engine-feed.sh` resolves).
- **Windows:** `apps/installer/scripts/package.ps1` still names its outputs and the bundled CLI after OpenCode.
- **Updates:** self-update is off. Users download each new release.
