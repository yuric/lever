# Lever for Windows

How Lever's Windows downloads are built and checked. The file names are in
[release-assets.md](release-assets.md); this page covers what is in them and how they are made.

| File                                  | What it is                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `Lever-<v>-windows-x64-setup.exe`     | The desktop app's setup for 64-bit Intel and AMD PCs, with the `lever` CLI inside    |
| `Lever-<v>-windows-arm64-setup.exe`   | The same for Windows on Arm                                                          |
| `lever-cli-<v>-windows-x64.zip`       | The CLI on its own: `lever.exe`, `LICENSE` and `NOTICE`                              |
| `lever-cli-<v>-windows-arm64.zip`     | The same for Windows on Arm                                                          |

## Installing

The setup installs Lever for the current user, with no administrator prompt, into
`%LOCALAPPDATA%\Programs\Lever`. Double-click it and choose Install, or run it silently:

```powershell
.\Lever-0.1.1-windows-x64-setup.exe --silent                 # install, no window
.\Lever-0.1.1-windows-x64-setup.exe --silent --launch        # install, then start Lever
.\Lever-0.1.1-windows-x64-setup.exe --silent --desktop-shortcut
.\Lever-0.1.1-windows-x64-setup.exe --dir D:\Apps\Lever      # install somewhere else
.\Lever-0.1.1-windows-x64-setup.exe --silent --log setup.log
```

`/S` is the same as `--silent`. It adds Lever to the Start menu and to Apps & features (publisher
Lever), and registers the `lever://` URL scheme and Lever's notifications. To uninstall, use
Apps & features, or run `"%LOCALAPPDATA%\Programs\Lever\Lever.exe" --uninstall` (`--quiet` prints
no errors; `--purge` also deletes Lever's settings folder). Settings stay otherwise.

The install folder holds `Lever.exe` and `Lever.dll` (the app), `lever-cli.exe` and
`lever-cli.version` (the CLI the app starts its server from), `i18n\`, the licences and
`install.json`. The CLI is not put on `PATH`; use the CLI zip for a terminal.

**SmartScreen:** the setup is not signed yet, so the first run shows "Windows protected your PC".
Choose More info, then Run anyway.

## Building

On a Windows machine of the architecture you build (x64 or Arm64), with
[Bun 1.4.x](https://bun.sh), [rustup](https://rustup.rs), Visual Studio 2022's C++ build tools
for that architecture and Git for Windows:

```powershell
bun install --frozen-lockfile
$env:LEVER_VERSION = '0.1.1'                 # default: packages/lever/package.json's version
pwsh script/lever/package-windows.ps1        # writes dist\windows\release\
pwsh script/lever/verify-windows.ps1 -Release dist\windows\release -Diag dist\windows\verify
```

`package-windows.ps1`:

1. builds the CLI with `packages/cli/script/build.ts` (`OPENCODE_TARGET=windows-x64-baseline` on
   x64, as upstream bundles in its Windows app, or `windows-arm64`) and checks that it reports
   `lever v<v>`;
2. stamps the version into the app's crate (`set-crate-version.sh`, put back afterwards) and runs
   `packages/desktop/apps/installer/scripts/package.ps1` with the `release-thin` profile, which builds
   `Lever.exe` and `Lever.dll`, checks that `Lever.exe --version` reports `lever <v> (stable)`,
   stages the CLI as `lever-cli.exe`, and builds the setup around the install folder;
3. zips `lever.exe`, `LICENSE` and `NOTICE`, and writes `SHA256SUMS.txt`.

Both architectures build natively, never cross-compiled: the CLI embeds the native packages
`bun install` puts on that machine, and the app's `--version` check runs there.

`verify-windows.ps1` installs into the real per-user locations and removes what it installed, so
run it on a machine you can throw away. It:

- installs silently into the default folder and checks the files, the PE machine of each binary,
  both `--version` lines, the Apps & features entry (DisplayName and Publisher `Lever`, version,
  install location, uninstall strings), the Start menu shortcut, the `lever://` scheme, the
  notification identity and its toast activator;
- checks that nothing new in Apps & features, `HKCU\Software\Classes`, `%LOCALAPPDATA%\Programs`, the
  Start menu or the desktop is named after OpenCode;
- starts the installed app once, with its folders in a scratch root (`RUNE_DIRS_ROOT`) and the CLI's
  home in a scratch folder, and reports whether it opened a window and started
  `lever-cli serve --service` from the bundled CLI (a screenshot goes to `-Diag`);
- runs the uninstaller as Apps & features does (`QuietUninstallString`) and checks that the folder,
  the entry, the shortcut, the scheme and the notification identity are gone;
- installs again with `--dir` into a folder with a space in its name, checks it, and uninstalls it;
- checks the CLI zip holds exactly `lever.exe`, `LICENSE` and `NOTICE` and reports `lever v<v>`.

### In CI

`lever-release.yml` calls `.github/workflows/lever-build-windows.yml`, which builds on
`windows-2025` (x64) and `windows-11-arm` (Arm64), runs both scripts, checks the release folder
against `script/lever/release-files.sh <v> windows-<arch>`, and uploads `lever-release-windows-<arch>`
(the two release files) and `lever-verify-windows-<arch>` (`summary.txt`, the setup and uninstall
logs, the registry entries the setup wrote, the app's first-run logs and screenshot). To build
Windows alone:

```bash
gh workflow run lever-release.yml -f version=0.1.1 -f platforms=windows
```

## Install identity

Every id is Lever's own, so Lever and OpenCode install side by side without touching each other.

| What                                   | Lever                                                  | OpenCode (upstream)                  |
| -------------------------------------- | ------------------------------------------------------ | ------------------------------------ |
| Install folder                         | `%LOCALAPPDATA%\Programs\Lever`                        | `%LOCALAPPDATA%\Programs\ai.opencode.desktop` |
| Executable, library                    | `Lever.exe`, `Lever.dll`                               | `opencode-desktop.exe`, `.dll`       |
| Bundled CLI                            | `lever-cli.exe`                                        | `opencode-cli.exe`                   |
| Apps & features key (`HKCU\...\Uninstall\`) and AUMID | `com.ycstudios.lever`                   | `ai.opencode.desktop`                |
| Display name, publisher                | Lever, Lever                                           | OpenCode, OpenCode                   |
| URL scheme                             | `lever://`                                             | `opencode://`                        |
| Toast activator CLSID (from the AUMID) | `{ad0e9a84-6e93-4f71-8da7-b3b4db4486cd}`               | `{881e1e79-08e2-469d-bb42-67c6f16a95d8}` |
| Single-instance family                 | `com.ycstudios.lever`                                  | `anomaly.opencode-rune`              |
| Settings folders                       | `%APPDATA%\rune-lever.stable`, `%LOCALAPPDATA%\rune-lever.stable` | `rune-opencode.stable`    |
| Setup's `OriginalFilename`, manifest   | `Lever-setup.exe`, `Lever.Setup`                       | `opencode-setup.exe`, `Anomaly.OpenCodeRune.Setup` |
| App manifest identity                  | `Lever`                                                | `Anomaly.OpenCodeRune`               |

The dev channel uses `com.ycstudios.lever.dev`, "Lever Dev" and `%LOCALAPPDATA%\Programs\Lever Dev`.
Lever registers no file types, so it has no ProgIDs.

**No migration.** Upstream's setup adopted, then removed, OpenCode's Electron installs
(`OpenCode.exe`, `Uninstall OpenCode.exe`, `%LOCALAPPDATA%\Programs\@opencodedesktop`, found by their
uninstall GUIDs). Lever's setup has no such code (`crates/win-install/src/win/electron.rs` is gone),
never points `lever://` at another product, and refuses to install into a folder that another
registered install holds, that holds another product's files, that is OpenCode's
`@opencodedesktop`, or that overlaps Lever's or OpenCode's settings folders
(`crates/win-install/src/win/location.rs`).

## Network

The setup itself makes no network requests. Self-update is off (`features/updater/src/host.rs`,
`NO_RELEASE_FEED`): users download each release. The app's browser and office panes, on every
platform, still download their engines from upstream's feeds
(`https://opencode.ai/update/api/latest/{browser,office}-engine/opencode`, accepted on Windows only
when signed by upstream's publisher): the browser engine's job asks quietly once a launch is over
(`crates/browser-pane/src/prefetch`). A build can point them elsewhere, or turn
them off, with `OPENCODE_BROWSER_ENGINE_SOURCE` / `_TRUST` and `OPENCODE_OFFICE_ENGINE_SOURCE` /
`_TRUST` at build time (`crates/browser-pane/src/source.rs`, `features/office/src/engine/source.rs`).

## Signing (not set up)

Releases are unsigned. Signing needs an Authenticode certificate (or Azure Trusted Signing) and a
step that signs `Lever.exe`, `Lever.dll` and `lever-cli.exe` in the install folder before
`package.ps1` packs it (`-Payload` builds the setup around an archive made earlier), then signs the
setup. Upstream's `sign-windows-archive.ps1` does this with Azure Artifact Signing.
