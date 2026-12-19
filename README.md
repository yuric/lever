# Lever

**An open-source AI coding IDE with a Kanban board, a git worktree per card, and every agent you pay for.**

Lever is [OpenCode](https://github.com/anomalyco/opencode) plus three things:

- **A board.** To do, In progress, In review, Done. Each card gets its own git worktree and branch
  (`lever/<id>-<slug>`), so agents work in parallel without stepping on each other.
- **Connectors.** A card can be worked on by OpenCode's own agent, or by the official CLI of your choice:
  Claude Code, Codex, Gemini CLI or Grok Build. Lever runs the real CLI headless in the card's worktree and
  streams its log back to the card.
- **Credentials.** Save as many logins per provider as you like, subscription or API key. Each one lives in its
  own isolated config directory, so two Claude accounts or two ChatGPT accounts never clobber each other, or your
  personal CLI login.

Lever uses your subscriptions the supported way: through each provider's own CLI and its own login. It never takes
a subscription token and calls a provider API with it.

> **Status:** early (v0.1). It runs from source on macOS and Linux. There are no packaged releases yet.

## Install

Packaged builds are for **macOS on Apple Silicon** (M1 or later, macOS 13 or later). On Linux or Windows,
[run it from source](#run-it-from-source).

1. Download `Lever-<version>-macos-arm64.zip` from [Releases](https://github.com/yuric/lever/releases), unzip it,
   and move `Lever.app` to Applications.
2. The app is not signed with an Apple Developer ID or notarized yet, so Gatekeeper blocks it the first time:
   macOS says Apple "could not verify" Lever, or that it "can't be opened". Clear the quarantine flag your browser
   put on it, once:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Lever.app
   ```

   Or try to open it, then choose **Open Anyway** in System Settings → Privacy & Security.
3. Open Lever. The `lever` CLI is inside the app and the app starts its own server, so you need neither Bun nor
   Rust. Install any of the agent CLIs you want to use: `claude`, `codex`, `gemini`, `grok`.

The terminal CLI on its own is `lever-<version>-darwin-arm64.tar.gz` on the same page:

```bash
tar -xzf lever-<version>-darwin-arm64.tar.gz
mkdir -p ~/.local/bin && mv lever ~/.local/bin/
xattr -d com.apple.quarantine ~/.local/bin/lever 2>/dev/null || true
lever --version
```

`SHA256SUMS.txt` lists both files' checksums (`shasum -a 256 -c SHA256SUMS.txt`). The packaged CLI serves the API
but not the browser UI. Sessions, the board and credentials live where a source build keeps them (see below).

## Run it from source

You need [Bun](https://bun.sh) **1.4.4** (the version in `package.json`), git, and for the desktop app a Rust
toolchain (`rust-toolchain.toml` pins it). Install any of the agent CLIs you want to use: `claude`, `codex`,
`gemini`, `grok`.

```bash
git clone https://github.com/yuric/lever.git
cd lever
bun install
```

Desktop app. This builds the native app (the first build takes a few minutes) and opens it with the board and
credentials plugins loaded. `OPENCODE_DESKTOP_CLI_DEV` tells it to run the Lever server from this checkout, since
there is no packaged `lever` binary yet:

```bash
cd packages/desktop
OPENCODE_DESKTOP_CLI_DEV="$(cd ../cli && pwd)" scripts/dev-fast.sh
```

Terminal UI, or a headless server for other clients:

```bash
bun run dev
bun run dev serve
```

Lever keeps its own data, config and state under `lever` directories (for example `~/.local/share/lever`), separate
from any OpenCode install, and its board and credentials under `~/.lever`. Self-update is off: update with `git pull`.

## Using the board

1. Open a project folder (a git repository) in Lever.
2. **Settings → Credentials → Add credential.** Pick a provider and kind. For a subscription, Lever shows a
   one-line sign-in command such as `CLAUDE_CONFIG_DIR='/Users/you/.lever/credentials/cred_…' claude auth login --claudeai`.
   Run it in your terminal, then press **Verify**.
3. Open **Board** from the title bar. Add a card, pick an agent and a credential, press **Start**.
   The card moves to In progress, its agent runs in a fresh worktree, and when it finishes the card moves to
   In review with its log and diff.
4. Send a follow-up, stop a run, open the worktree, or drag the card to Done.

| Agent | Subscription | API key |
|---|---|---|
| OpenCode | uses OpenCode's providers | uses OpenCode's providers |
| Claude Code | yes (`claude auth login`, or `claude setup-token` for headless use) | yes |
| Codex | yes (`codex login`) | yes |
| Gemini CLI | no: Google ended Gemini CLI subscriptions for individuals on 2026-06-18 | yes |
| Grok Build | yes (`grok login --oauth`) | yes |

**Agents on the board run with their CLI's auto-approve flag** inside the card's worktree, as
[Vibe Kanban](https://github.com/BloopAI/vibe-kanban) does. A worktree is not a sandbox; see
[SECURITY.md](SECURITY.md).

## How it fits together

```
packages/lever                  server plugin: board, worktrees, runs, connectors, credentials
packages/desktop/plugins/lever  desktop UI: Board dialog and Settings → Credentials
docs/lever/PRD.md               what this release does and the rules it keeps
```

Everything else is OpenCode, kept close to upstream so it can be merged regularly. The board, credentials and run
logs live in `~/.lever` (override with `LEVER_HOME`).

Some OpenCode services are still reached under their own names, because they are OpenCode's to run: the models.dev
catalog, OpenCode Zen and Go if you choose those providers, and the desktop's browser and office engine downloads.

## Credits and license

Lever is licensed under the [Apache License 2.0](LICENSE). It is built on
[OpenCode](https://github.com/anomalyco/opencode) (MIT, see [LICENSES/OpenCode-MIT.txt](LICENSES/OpenCode-MIT.txt))
and adapts ideas from [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) (Apache-2.0). See [NOTICE](NOTICE).

Lever is not built by the OpenCode team and is not affiliated with OpenCode or Vibe Kanban.
