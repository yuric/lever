# Releasing Lever for macOS

Lever ships the desktop app for Macs with Apple silicon and for Intel Macs, with the `lever` CLI inside, plus the
CLI on its own. [`release-assets.md`](release-assets.md) is the contract for the names; this page says how the
files are built, checked and signed, and what it takes to sign and notarize them with an Apple Developer ID.

| Mac | Files |
|---|---|
| Apple silicon (`arm64`) | `Lever-<v>-mac-arm64.dmg`, `Lever-<v>-mac-arm64.zip`, `lever-cli-<v>-mac-arm64.tar.gz` |
| Intel (`x64`) | `Lever-<v>-mac-x64.dmg`, `Lever-<v>-mac-x64.zip`, `lever-cli-<v>-mac-x64.tar.gz` |

- **The `.dmg`** is what most people want. It opens a volume named `Lever` with `Lever.app` and a link to
  `/Applications` to drag it onto.
- **The `.zip`** holds `Lever.app` alone.
- **The `lever-cli-` tarball** is the terminal CLI (`lever`, `LICENSE`, `NOTICE`), for terminals and servers. It
  is not the app.

The app needs macOS 13 or later.

## Build it locally

Build on a Mac of the architecture you want: `bun install` puts only the native packages of the Mac it runs on in
place, and the CLI embeds them. You need Bun 1.4.4 first on `PATH`, the pinned Rust toolchain
(`packages/desktop/rust-toolchain.toml`) and Xcode's command line tools.

```bash
bun install --frozen-lockfile
LEVER_VERSION=0.1.1 script/lever/package-macos.sh                # Apple silicon, into dist/macos
LEVER_VERSION=0.1.1 script/lever/package-macos.sh --arch x64     # on an Intel Mac
```

Then open the app the way a user gets it, from the disk image:

```bash
script/lever/check-dmg-macos.sh dist/macos/Lever-0.1.1-mac-arm64.dmg dist/macos/from-dmg
script/lever/verify-macos-app.sh dist/macos/from-dmg/Lever.app dist/macos/verify
```

`package-macos.sh` does this, in order:

1. **The CLI.** It builds the CLI from `packages/cli` (`script/build.ts --skip-web-ui`, with `OPENCODE_TARGET`
   `darwin-arm64` or `darwin-x64-baseline`) and checks its architecture. The CLI is headless: the desktop app is
   native and needs no Rune Web bundle, so `lever serve` answers the API but serves no browser UI. The Intel CLI
   is Bun's baseline build, as upstream OpenCode's Intel app bundles: it needs no AVX2, so it also runs under
   Rosetta.
2. **The app.** It builds the app with `packages/desktop/apps/desktop/scripts/build-app.sh` on the `stable`
   channel, as `com.ycstudios.lever`, for `aarch64-apple-darwin` or `x86_64-apple-darwin`, with the `release-thin`
   profile. `OPENCODE_RUNE_PROFILE=release` builds with fat LTO instead, which takes far longer. There is no
   profile-guided data for `release-thin` on either architecture, so the app is built without it. It copies the
   CLI in as `Contents/Resources/lever-cli` with `lever-cli.version`; the sidecar resolver
   (`workspace/servers/sidecar/cli.rs`) runs that copy, so the app needs no `OPENCODE_DESKTOP_CLI_DEV` and no
   `lever` on `PATH`. The crate version is stamped for the build and put back afterwards. Every Mach-O file in
   the bundle must be of the architecture built.
3. **Signing.** `sign-macos.sh app` signs the app inside-out with the hardened runtime (see
   [Signing](#signing)). Then the bundled CLI must report `lever v<v>` and the app `lever <v> (stable)`, so both
   are known to start under the runtime they ship with.
4. **The zip**, with `ditto -c -k --norsrc --keepParent`.
5. **The CLI tarball.** The CLI is signed on its own (`sign-macos.sh cli`), packed with `LICENSE` and `NOTICE` and
   nothing else, unpacked again and run.
6. **The disk image.** `make-dmg-macos.sh` puts the signed app and the `/Applications` link on an APFS,
   lzfse-compressed volume named `Lever` with `hdiutil`, as upstream does. `sign-macos.sh dmg` signs the image.
   `check-dmg-macos.sh` mounts it read-only, checks the volume name and that it holds exactly `Lever.app` and the
   link, copies the app out and runs `codesign --verify --deep --strict` on the copy. The image is detached
   however the check ends.

The app's symbols go to `symbols/opencode-desktop.dSYM.zip`. The script writes no `SHA256SUMS.txt`: the release
job writes one over every platform's files.

`--only build` stops after step 2, and `--only package` runs steps 3 to 6 on what an earlier `--only build` left in
the same folder. CI runs the two apart (see below).

`verify-macos-app.sh` opens the app in a throwaway home (`HOME`, the XDG folders, `TMPDIR` and `LEVER_HOME`). The
window opens in the background. The script checks that the app started `lever-cli serve --service` from its
bundled copy, then drives the window through Rune's `--inspect-socket` to open the Board and Settings →
Credentials. It saves `board.png` and `credentials.png`, then stops the app and the background service it
started. A headless `--snap` can't do this: headless runs never start the server.

## In CI

`.github/workflows/lever-build-macos.yml` builds each architecture on a GitHub-hosted runner of that
architecture: `macos-26` for `arm64` and `macos-15-intel` for `x64`. `lever-release.yml` calls it with the
version and passes the repository's secrets on. With no Rust cache, the `arm64` job takes about 35 minutes and the
`x64` job about 75, most of it the Cargo build. Each job:

1. Builds with `package-macos.sh --only build`. No secret is in the environment and no signing keychain exists
   while the build's code (Cargo build scripts, Bun plugins) runs. The Rust build is cached per architecture
   (`Swatinem/rust-cache`, key `lever-release-thin-<arch>`), also when the job fails.
2. Chooses how to sign. With every signing secret it signs with the Developer ID and notarizes; with none it signs
   ad-hoc; with only some it fails and names the ones missing, so a release is never half-signed.
3. With a Developer ID, imports the certificate into a temporary keychain (`keychain-macos.sh import`).
4. Runs `package-macos.sh --only package`, then deletes the keychain whether that passed or not.
5. Moves the files `script/lever/release-files.sh <v> macos-<arch>` names into the upload folder and fails if the
   folder holds anything else.
6. Copies the app out of the disk image with `check-dmg-macos.sh`, then runs the headless smoke test
   (`apps/desktop/scripts/smoke-app.sh`) and `verify-macos-app.sh` on that copy: the checks run on the app a user
   installs.
7. Uploads `lever-release-macos-<arch>` (the three files) and `lever-verify-macos-<arch>` (the screenshots,
   `app.log` and the symbols, which no release attaches).

To build both without releasing, run the release workflow by hand for macOS only:

```bash
gh workflow run lever-release.yml --ref <branch> -f version=0.1.1 -f platforms=macos
```

## Cut a release

Push a version tag. `lever-release.yml` builds every platform, checks that every file `release-assets.md` lists is
there, writes `SHA256SUMS.txt` and opens a **draft** release. Review the draft and publish it from the Releases
page:

```bash
git tag lever-v0.1.1 && git push origin refs/tags/lever-v0.1.1
```

Lever's tags are `lever-v<version>`. A clone that fetches OpenCode also has OpenCode's `v*` tags, and `v0.1.1`
there is an OpenCode release, so a plain `v0.1.1` would mean two different commits. Running the workflow again
for the same tag replaces the files on the existing release.

## Signing

`sign-macos.sh` follows upstream OpenCode's `.github/release/sign-macos-bundle.sh`. It signs every Mach-O file in
the app that is not a bundle's own executable, then any nested bundle, deepest first, then `Lever.app` itself, so
each seal covers code that is already signed. Every signature has the hardened runtime and exactly the
entitlements below, from `.github/release/entitlements/`; the script checks both after each signature.

| What | Entitlements | Why |
|---|---|---|
| `Lever.app` (`Contents/MacOS/Lever`) | `desktop.plist` | the microphone, for dictation |
| `Contents/Resources/lever-cli` | `desktop-cli.plist` | JIT for Bun's JavaScriptCore; library validation off for the native add-ons it unpacks |
| the standalone `lever` | `cli.plist` | as `desktop-cli.plist`, plus what a CLI run from any shell needs |
| the `.dmg` | none | |

The identity is `LEVER_SIGN_IDENTITY`, and `-` (the default) signs ad-hoc. Ad-hoc signing runs the same steps with
the same entitlements and the same hardened runtime, so every build, local or CI, runs the signing code. macOS
enforces the hardened runtime on an ad-hoc signature too: without `desktop-cli.plist`, `lever-cli` could neither
map JIT memory nor load a library it unpacked. So when `verify-macos-app.sh` sees the app start its server from
the bundled CLI, the entitlements are known to be enough. Ad-hoc signing leaves out only the secure timestamp,
which Apple issues for Developer ID signatures alone, and notarization.

An ad-hoc build is not notarized, so Gatekeeper blocks it on first open. The release notes then tell users to
clear the quarantine flag once (`xattr -dr com.apple.quarantine /Applications/Lever.app`).

### Turn on Developer ID signing and notarization

A maintainer with an Apple Developer Program membership adds repository secrets (Settings → Secrets and variables
→ Actions, or `gh secret set <NAME> --repo yuric/lever`): the certificate, and one way for `notarytool` to sign in,
either an Apple ID with an app-specific password or an App Store Connect API key. Nothing else changes: the next
build signs and notarizes, and the release notes say so. A build with only some of them, or with both ways, fails.

| Secret | Holds | How to get it |
|---|---|---|
| `APPLE_DEVELOPER_ID_P12` | the Developer ID Application certificate and its private key, as a base64 `.p12` | Create a **Developer ID Application** certificate (developer.apple.com → Certificates), then in Keychain Access → login → My Certificates, right-click it → Export → `.p12` |
| `APPLE_DEVELOPER_ID_P12_PASSWORD` | the `.p12` password | the password chosen on export (leave the secret out if the `.p12` has none) |
| **Apple ID** | | |
| `APPLE_NOTARY_APPLE_ID` | the Apple Account's email | |
| `APPLE_NOTARY_PASSWORD` | an app-specific password for it | account.apple.com → Sign-In and Security → App-Specific Passwords |
| `APPLE_NOTARY_TEAM_ID` | the team id | in parentheses in the certificate's name |
| **or an API key** | | |
| `APPLE_NOTARY_KEY` | an App Store Connect API key, the `.p8` file's text | App Store Connect → Users and Access → Integrations → Team Keys, a key with the Developer role or higher |
| `APPLE_NOTARY_KEY_ID` | that key's id | shown beside the key |
| `APPLE_NOTARY_ISSUER_ID` | that key's issuer id | shown above the keys |

`script/lever/set-macos-secrets.sh` sets them from your Mac and prints no secret. It removes the other way's
secrets:

```bash
script/lever/set-macos-secrets.sh --keychain ~/Downloads/AuthKey_KEYID.p8 [issuer-id]   # API key
script/lever/set-macos-secrets.sh --keychain [you@example.com]                          # Apple ID
```

`--keychain` exports the Developer ID Application certificate and its private key from your keychains, and no other
identity, with `export-identity-macos.swift`. It uses a random `.p12` password, which becomes the password secret,
and deletes the `.p12` afterwards. macOS asks you to allow the export with your login password. To use a `.p12`
you exported from Keychain Access instead, pass its path; the script then asks for its password. With an Apple ID it
asks for the email if it isn't given and for an app-specific password, and reads the team id from the certificate.

Before it sets anything, it checks three things:

- the `.p12` opens, in a throwaway keychain that it deletes again;
- the `.p12` holds a Developer ID Application identity;
- Apple accepts the key or the Apple ID, with `notarytool history`.

With them, each macOS job:

1. Decodes the `.p12` into a file only the runner user can read, imports it into a keychain with a random password
   in `$RUNNER_TEMP`, adds that keychain to the search list, and sets `LEVER_SIGN_IDENTITY` to the identity's
   SHA-1. It also imports Apple's two Developer ID intermediate certificates from `script/lever/certs`, the
   original CA and G2, so `codesign` can build the chain whichever one issued the certificate. The step fails if
   the `.p12` holds no valid Developer ID Application identity.
2. Signs as above, with `--timestamp`, and checks that each signature names a Developer ID Application authority
   and carries a timestamp.
3. Notarizes with `notarize-macos.sh`: `xcrun notarytool submit --wait`, with `--apple-id --password --team-id`
   or with `--key --key-id --issuer`. A key is written to a `0600` file in a `0700` folder that is deleted
   afterwards. On a rejection it prints Apple's log.
   The app is sent as a zip and stapled, then checked with `spctl -a -vv -t exec`. The CLI is sent as a zip; a bare
   binary can't hold a ticket, so Gatekeeper looks it up online. The disk image is signed, sent, stapled and
   checked with `spctl -a -vv -t open --context context:primary-signature`, and `check-dmg-macos.sh` checks the
   app copied out of it with `spctl` too.
4. Deletes the keychain, whether signing passed or not.

No secret value is printed. The P12 password and the keychain's own password reach `security` as arguments, and
an app-specific password reaches `notarytool` as one: the only way each takes them, on a single-use runner.

0.1.2 was the first release signed and notarized this way.

## Updates

From 0.1.4 on, Lever for Mac updates itself. It looks for a new release when it starts and about every 10 minutes
while it is in use, or when you choose **Check for Updates…**. It downloads the `.zip` for its architecture in the
background, then shows a blue ↓ button in the title bar that restarts into it. The code is OpenCode's updater (`features/updater`, over `rune-update`) with Lever's feed and Apple team.

- **Where it looks:** `latest.json` on the newest published release (`features/updater/src/config.rs`, `build_feed`).
  Drafts and prereleases are never offered, and neither is a version that isn't newer. The release job marks a version
  with a suffix (`0.1.5-rc.1`) as a prerelease.
- **What it installs:** only an app that matches the manifest's size and SHA-256, has Lever's bundle id and the
  version offered, is signed by Lever's Apple team (`MAC_SIGNING_TEAM`), and passes Gatekeeper as notarized. A change
  of Apple team therefore needs a release, signed by the old team, that accepts the new one.
- **Which builds:** the `stable` channel on macOS (`features/updater/src/host.rs`, `has_release_feed`), when Lever's
  Apple team signed the running app too (`features/updater/src/config_os.rs`). A copy you package yourself is never
  replaced. Windows and
  Linux packages aren't signed, so those apps don't update themselves. Neither does the standalone CLI.
- **Turning it off:** Settings → Preferences → Updates stops the automatic check. `OPENCODE_DISABLE_AUTOUPDATE=1` turns
  the updater off altogether.
- **Taking a release back:** unpublish it (make it a draft or delete it) so no one else is offered it, then publish a
  higher version. Unpublishing alone doesn't reach a Lever that has already downloaded it: that one can still install it
  until it is restarted.

To try the updater locally, build in debug with `OPENCODE_RUNE_BUILD_CHANNEL=stable` and an older
`OPENCODE_RUNE_VERSION`, put the binary in a `Lever.app`, and run it with `OPENCODE_RUNE_UPDATE_FEED` naming a local
server for the same paths, such as `http://127.0.0.1:8000`. Release builds ignore that variable.

## Not covered yet

- **Universal app:** each architecture has its own download; there is no universal (`lipo`) build.
- **Intel icon on macOS 26:** the `macos-15-intel` runner's Xcode can't compile the Liquid Glass `icon.icon`, so
  `build-app.sh` keeps `icon.icns` in the Intel app, and an Intel Mac on macOS 26 shows the older icon.
