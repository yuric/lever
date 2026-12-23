# Linux release

`.github/workflows/lever-build-linux.yml` builds Lever for Linux on GitHub-hosted runners, one job per
architecture: `ubuntu-24.04` for x86-64 and `ubuntu-24.04-arm` for Arm64. Both are free for public repositories.
`lever-release.yml` calls it. The files and artifact names are the contract in
[release-assets.md](release-assets.md).

## What a job does

1. Installs Bun 1.4.4 and the Rust toolchain `packages/desktop/rust-toolchain.toml` names, and restores the Cargo
   cache (`Swatinem/rust-cache`, one key per architecture).
2. Installs the build packages with apt, then `packages/desktop/scripts/setup-linux-zig-cc.sh --glibc 2.31
   --mode desktop`, which links the app with Zig's C toolchain against glibc 2.31. The packages therefore run on
   Ubuntu 20.04 and later, Debian 11 and later, and Fedora and RHEL 8 and later.
3. `script/lever/package-linux.sh` builds:
   - the CLI (`packages/cli/script/build.ts --single --skip-install --skip-web-ui`; the x86-64 one is the
     `--baseline` build, which runs on CPUs without AVX2), and checks it reports `lever v<version>`;
   - the app (`cargo build --locked -p opencode-desktop --profile release-thin`, with the crate version stamped and
     put back afterwards, as the macOS build does);
   - the AppImage, `.deb` and `.rpm` through `packages/desktop/apps/desktop/scripts/package-linux.sh`, with the CLI
     inside, then renames them to the contract's names;
   - `lever-cli-<version>-linux-<arch>.tar.gz` with `lever`, `LICENSE` and `NOTICE`.
4. `script/lever/verify-linux-packages.sh` checks what it made (below).
5. Uploads `lever-release-linux-<arch>` (exactly the files `script/lever/release-files.sh <version> linux-<arch>`
   prints) and, always, `lever-verify-linux-<arch>` (package metadata, file lists, install logs).

The `.tar.zst` that `package-linux.sh` also makes is for upstream's update deltas. Lever doesn't update itself on
Linux, so it is left in `raw/` and not uploaded.

## What the packages are

- Package `lever`, version `<version>`, maintainer `Lever`, vendor `Lever`, homepage `https://github.com/yuric/lever`.
- `/usr/bin/lever`, the bundled CLI at `/usr/share/lever/lever-cli` (with `lever-cli.version` beside it), a desktop
  entry `/usr/share/applications/com.ycstudios.lever.desktop` named Lever that claims `lever://` links, and
  hicolor icons named `lever`. The AppImage has the same tree under `usr/`.
- The app finds the CLI through `find_bundled_cli` in `apps/desktop/src/workspace/servers/sidecar/cli.rs`:
  `<prefix>/share/<exe name>/lever-cli`, then `<prefix>/share/lever/lever-cli`. Both resolve to the file above, for
  an installed package and inside a mounted AppImage.
- No path or script in a package names OpenCode, and nothing is shared with OpenCode's own package, so the two
  install side by side. The `.rpm` does not obsolete `opencode`.
- Not signed.

## Checks before upload

Run on a runner of the package's own architecture:

- the folder holds exactly the contract's four files;
- `dpkg-deb -I` and `-c`, and `rpm -qip` and `-qlp`: package `lever`, the version, Lever's maintainer and vendor,
  and no `opencode` in any path, control file or script;
- the `.deb` installs with `apt-get install`: `/usr/bin/lever --version` prints `lever <v> (stable)`,
  `/usr/share/lever/lever-cli --version` prints `lever v<v>`, the desktop entry has `Name=Lever`; then it is removed
  and leaves nothing;
- the AppImage is extracted with `--appimage-extract` (no FUSE) and gives the same two lines from inside;
- the `.rpm`'s files, unpacked with `rpm2cpio`, give the same two lines;
- the CLI tarball's `lever --version` prints `lever v<v>`.

## The browser and office engines

Upstream's desktop app downloads a browser engine and an office engine the first time they are used. It trusts a
download only if its SHA-256 is pinned into the build (`OPENCODE_BROWSER_ENGINE_TRUST`,
`OPENCODE_BROWSER_CEF_TRUST`, `OPENCODE_OFFICE_ENGINE_TRUST`, which upstream's workflow reads from its own engine
feed). Lever does not ship those engines, so it sets none of the three. The build then has an empty trust rule on
Linux, and `engine::source::configured()` is false: the app never offers to download an engine, and
`--office-check`, which `package-linux.sh` runs on the staged executable, reports "lazy engine not installed (no
published source pinned in this build)" and exits 0. The macOS build sets none of them either (`build-app.sh` passes no pin). Nothing is fetched from OpenCode's servers while building.

## What it does not check

The workflow does not open the app's window: a runner has no display. The app starting, its Board and Settings
pages, and the server starting from the bundled CLI are checked on macOS only (`verify-macos-app.sh`). On Linux the
`--version` lines prove the executable and the bundled CLI load and run, and the sidecar resolver's path is checked
by reading its code, not by a launch.

## Changes to `packages/desktop` for Lever

`apps/desktop/scripts/package-linux.sh` was upstream's, with OpenCode's metadata in it. For Lever it:

- sets the maintainer (`Lever <noreply@github.com>`), vendor, homepage and a description, in the `.deb` and `.rpm`;
- drops the AppArmor profile for the browser engine (`/etc/apparmor.d/opencode-rune-browser-engine`), its
  maintainer-script handling and its triggers: Lever has no browser engine, and a file shared with OpenCode's
  package would be removed with Lever's;
- drops `Obsoletes: opencode` from the `.rpm`, which would have removed OpenCode when Lever was installed;
- drops the checks for a hidden compatibility launcher that the script no longer makes, which failed on the stable
  channel;
- owns `/usr/share/lever` and the doc folder in the `.rpm`, so removing it leaves no empty folders;
- caches the AppImage runtime under `~/.cache/lever`.
