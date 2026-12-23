# What a Lever release ships

A Lever release has a desktop download for each platform OpenCode's desktop app covers, plus the terminal CLI on
its own. This page is the contract between `.github/workflows/lever-release.yml` and the three platform
workflows it calls. A platform workflow uploads exactly the files listed here, named exactly as listed, and
nothing else.

`<v>` is the version without the tag prefix: tag `lever-v0.1.1` ships `0.1.1`.

## Desktop app

These are what most people want. Each one contains the app, with the CLI inside it, and the app starts its own
server from that copy.

| Platform | Files |
|---|---|
| macOS, Apple Silicon | `Lever-<v>-mac-arm64.dmg`, `Lever-<v>-mac-arm64.zip` |
| macOS, Intel | `Lever-<v>-mac-x64.dmg`, `Lever-<v>-mac-x64.zip` |
| Windows, x64 | `Lever-<v>-windows-x64-setup.exe` |
| Windows, Arm | `Lever-<v>-windows-arm64-setup.exe` |
| Linux, x86-64 | `Lever-<v>-linux-x86_64.AppImage`, `Lever-<v>-linux-amd64.deb`, `Lever-<v>-linux-x86_64.rpm` |
| Linux, Arm | `Lever-<v>-linux-arm64.AppImage`, `Lever-<v>-linux-arm64.deb`, `Lever-<v>-linux-aarch64.rpm` |

- **macOS:**
  - The `.dmg` opens a window with `Lever.app` and a link to `/Applications` to drag it onto. The volume is
    named `Lever`. The `.zip` holds `Lever.app` alone, made with `ditto -c -k --keepParent`.
- **Windows:**
  - The setup `.exe` installs for the current user, with no administrator prompt, under
    `%LOCALAPPDATA%\Programs\Lever`.
  - It adds a Start menu entry named Lever and an uninstaller listed in Installed apps.
  - The publisher is shown as `Lever`.
  - Its registry keys, install folder and app id are Lever's own.
  - It never migrates, replaces or removes an OpenCode install on the same machine. OpenCode's installer
    migrates OpenCode's older Electron installs (`crates/win-install/src/win/electron.rs`); Lever's must not.
- **Linux:**
  - The packages are the ones `packages/desktop/apps/desktop/scripts/package-linux.sh` makes for the stable
    channel: package `lever`, with `/usr/bin/lever` and the bundled CLI in `/usr/share/lever/lever-cli`.
  - It installs a `Lever` desktop entry with Lever's icon.
  - It puts nothing in OpenCode's paths, so it installs next to OpenCode's desktop package without a conflict.

## Terminal CLI

`lever` on its own, for terminals and servers. The `lever-cli-` prefix keeps it from being mistaken for the app.

| Platform | File | Contents |
|---|---|---|
| macOS, Apple Silicon | `lever-cli-<v>-mac-arm64.tar.gz` | `lever`, `LICENSE`, `NOTICE` |
| macOS, Intel | `lever-cli-<v>-mac-x64.tar.gz` | `lever`, `LICENSE`, `NOTICE` |
| Linux, x86-64 | `lever-cli-<v>-linux-x64.tar.gz` | `lever`, `LICENSE`, `NOTICE` |
| Linux, Arm | `lever-cli-<v>-linux-arm64.tar.gz` | `lever`, `LICENSE`, `NOTICE` |
| Windows, x64 | `lever-cli-<v>-windows-x64.zip` | `lever.exe`, `LICENSE`, `NOTICE` |
| Windows, Arm | `lever-cli-<v>-windows-arm64.zip` | `lever.exe`, `LICENSE`, `NOTICE` |

Every `lever` reports `lever v<v>` for `--version`. The release job writes one `SHA256SUMS.txt` over every file.

`script/lever/release-files.sh <v> [os-arch]` prints these names. The release job checks against it, so a
change to a name changes that script and the tables here together.

## Update manifest

A release with signed Mac builds also has `latest.json`, which `script/lever/update-manifest.sh` writes in the release
job. An installed Lever on a Mac reads it from `https://github.com/yuric/lever/releases/latest/download/latest.json`,
so an update reaches people when the release is published, not while it is a draft. See
[Updates](macos-release.md#updates).

## Workflows

`lever-release.yml` resolves the version, then calls one workflow per platform with `version` as its only input:

| Workflow | Uploads the artifact (one per architecture) |
|---|---|
| `lever-build-macos.yml` | `lever-release-macos-arm64`, `lever-release-macos-x64` |
| `lever-build-windows.yml` | `lever-release-windows-x64`, `lever-release-windows-arm64` |
| `lever-build-linux.yml` | `lever-release-linux-x64`, `lever-release-linux-arm64` |

- **Artifact contents:** each `lever-release-*` artifact holds only that architecture's files from the tables
  above, at its top level.
- **Diagnostics:** what a platform keeps for diagnosis (logs, screenshots, symbols) goes in artifacts named
  `lever-verify-<os>-<arch>`, which a release never attaches.
- **Release job:** it runs only for a pushed `lever-v*` tag. It downloads every `lever-release-*` artifact and
  checks that each file in the tables is there. It writes `latest.json` and `SHA256SUMS.txt`, then creates or
  updates a draft release.
- **Testing a branch:** `gh workflow run lever-release.yml --ref <branch> -f version=0.1.1 -f platforms=windows`
  runs only the platforms named. A manual run never creates a release.

## What each platform checks before it uploads

A platform workflow fails rather than upload a build that does not start.

- **macOS:** `script/lever/verify-macos-app.sh` on the app for that architecture. It opens the app, checks that
  the server is the bundled CLI, and opens the Board and Settings → Credentials.
  The `.dmg` also mounts, and the app copied out of it passes `codesign --verify --deep --strict`.
- **Windows:**
  - The setup `.exe` installs silently into a temporary folder.
  - The installed app reports `lever <v> (stable)` for `--version`, and its bundled CLI reports `lever v<v>`.
  - The uninstaller then removes it.
- **Linux:**
  - The AppImage, the `.deb` and the `.rpm` each pass their tool's metadata check (`dpkg-deb -I`, `rpm -qip`).
  - The app inside reports `lever <v> (stable)` for `--version`, and its bundled CLI reports `lever v<v>`.
- **Every CLI:** it reports `lever v<v>` on a runner of its own architecture.

## Signing

- **macOS:** a build is signed with a Developer ID and notarized when the repository has these secrets.
  With none of them it is ad-hoc signed, and the release notes say how to open it. A partial set fails the build.

  | Secret | Holds |
  |---|---|
  | `APPLE_DEVELOPER_ID_P12` | the Developer ID Application certificate and its key, as a base64 `.p12` |
  | `APPLE_DEVELOPER_ID_P12_PASSWORD` | the `.p12` password (leave it unset for a `.p12` with no password) |
  | `APPLE_NOTARY_APPLE_ID`, `APPLE_NOTARY_PASSWORD`, `APPLE_NOTARY_TEAM_ID` | an Apple ID, an app-specific password for it, and the team id |
  | or `APPLE_NOTARY_KEY`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER_ID` | an App Store Connect API key (the `.p8` file's text), its id and its issuer id |

  Set one way to sign in to the notary service, not both. `script/lever/set-macos-secrets.sh --keychain` sets them from
  your Mac (see `macos-release.md`).

- **Windows:** builds are not signed yet, so SmartScreen warns on first run.
- **Linux:** packages are not signed.
