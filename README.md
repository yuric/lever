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

Agents that run through a provider's CLI (Claude Code, Codex and Grok Build) use your subscription through that CLI's
own login: Lever never takes its token to call the provider's API. OpenCode's own agent is different. It can sign in to
some plans itself (ChatGPT, GitHub Copilot, SuperGrok and Google AI Ultra), and then calls that provider directly with
the sign-in you gave it. Those sign-ins are OpenCode's, so the provider's page may say OpenCode.

> **Status:** early. Lever has downloads for macOS, Windows and Linux on the
> [Releases](https://github.com/yuric/lever/releases/latest) page.

## Install

Download the app for your computer from the [latest release](https://github.com/yuric/lever/releases/latest). Each
download has the `lever` CLI inside, and the app starts its own server, so you need neither Bun nor Rust. Then install
any of the agent CLIs you want to use: `claude`, `codex`, `gemini`, `grok`.

| Your computer | Download |
|---|---|
| Mac with Apple silicon (M1 or later) | `Lever-<version>-mac-arm64.dmg` |
| Mac with an Intel processor | `Lever-<version>-mac-x64.dmg` |
| Windows PC | `Lever-<version>-windows-x64-setup.exe` |
| Windows on Arm | `Lever-<version>-windows-arm64-setup.exe` |
| Linux, x86-64 | `Lever-<version>-linux-x86_64.AppImage`, `-linux-amd64.deb` or `-linux-x86_64.rpm` |
| Linux, Arm | `Lever-<version>-linux-arm64.AppImage`, `.deb` or `-linux-aarch64.rpm` |

- **Mac (macOS 13 or later):** open the `.dmg` and drag Lever to Applications. Releases are signed and notarized by
  Apple from 0.1.2 on.
- **Windows:** run the setup `.exe`. It installs for your user only, with no administrator prompt, and adds Lever to
  the Start menu. The installer is not signed yet, so SmartScreen warns the first time: choose **More info**, then
  **Run anyway**.
- **Linux:** install the `.deb` (`sudo apt install ./Lever-<version>-linux-amd64.deb`) or the `.rpm`
  (`sudo dnf install ./Lever-<version>-linux-x86_64.rpm`), or make the AppImage executable and run it.

**Updates:** from 0.1.4 on, Lever for Mac updates itself. It downloads a new release in the background, then shows a blue
↓ button at the top right that restarts into it. To check right away, choose **Check for Updates…** in the Lever menu.
It installs only an app that Lever's Apple team signed and Apple notarized. If you have 0.1.3 or older, install the
newest `.dmg` once by hand. On Windows and Linux, and for the CLI on its own, download each new release.

The `lever-cli-*` files are the terminal CLI on its own, for servers and scripts. They are not the app. On a Mac or
Linux:

```bash
tar -xzf lever-cli-<version>-mac-arm64.tar.gz
mkdir -p ~/.local/bin && mv lever ~/.local/bin/
lever --version
```

On a Mac, run `xattr -d com.apple.quarantine ~/.local/bin/lever` first if macOS blocks it. `SHA256SUMS.txt` lists
every file's checksum (`shasum -a 256 -c SHA256SUMS.txt --ignore-missing`). The packaged CLI serves the API but not
the browser UI. Sessions, the board and credentials live where a source build keeps them (see below).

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
credentials plugins loaded. `OPENCODE_DESKTOP_CLI_DEV` tells it to run the Lever server from this checkout, rather
than an installed `lever`:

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
from any OpenCode install, and its board and credentials under `~/.lever`. In a source checkout, update with
`git pull`.

## Using the board

1. Open a project folder (a git repository) in Lever.
2. **Credentials → Add credential.** Credentials is under the new-session box, at the top right of the window
   (the lock; at the foot of the sidebar in the Sidebar layout), and in Settings. Pick a provider and kind.
   For a subscription, Lever shows a one-line sign-in command such as
   `CLAUDE_CONFIG_DIR='/Users/you/.lever/credentials/cred_…' claude auth login --claudeai`.
   Run it in your terminal, then press **Verify**.
3. Open the **Board**: under the new-session box, beside the lock, or with ⌘⇧K (Ctrl+Shift+K).
   Add a card, pick an agent and a credential, press **Start**.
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

## Third-party services

Lever is a local app with no servers of its own. Beyond the model providers and agent CLIs you sign in to yourself,
these are the services it can contact. Most are OpenCode's to run, so they keep their own names: Lever does not
host replacements or redirect them.

| Service | What it is for | When Lever contacts it |
|---|---|---|
| [models.dev](https://models.dev) | The model catalog: provider and model names, context limits, prices. A snapshot ships in the build. | The server fetches it to refresh the model list. `OPENCODE_DISABLE_MODELS_FETCH=1` turns the fetch off; `OPENCODE_MODELS_URL` points it at a mirror. |
| OpenCode Zen and Go (`opencode.ai/inference/…`) | The `opencode` and `opencode-go` model providers, including their free models. | Only if you connect or pick one of those providers. |
| OpenCode Console (`opencode.ai/console`) | Sign-in, plus the Go allowance and Console budget views. | Only if you sign in to it. |
| MCP OAuth client metadata (`opencode.ai/oauth/opencode/client.json`) | The client ID Lever presents when you sign in to a remote MCP server. The MCP server fetches it, not Lever. | When you sign in to an MCP server that accepts client ID metadata. |
| JSON schemas (`opencode.ai/…/*.json`) | The `$schema` lines in config and theme files. | Never by Lever. Your editor may fetch them to validate the file. |
| GitHub (`api.github.com`, `github.com/yuric/lever`) | The contributor count on the About page, and the Help, feedback and bug links. | When you open About, or press a link. |
| Lever's releases (`github.com/yuric/lever/releases`, which GitHub serves from `release-assets.githubusercontent.com`) | New versions of the Mac app. | When Lever starts and about every 10 minutes while you use it. Settings → Preferences → Updates turns the automatic check off; `OPENCODE_DISABLE_AUTOUPDATE=1` turns updates off altogether. |

The Browse tip links out (to a Chrome Web Store listing) only if you press its button.

## Credits and license

Lever is licensed under the [Apache License 2.0](LICENSE). It is built on
[OpenCode](https://github.com/anomalyco/opencode) (MIT, see [LICENSES/OpenCode-MIT.txt](LICENSES/OpenCode-MIT.txt))
and adapts ideas from [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) (Apache-2.0). See [NOTICE](NOTICE).

Lever is not built by the OpenCode team and is not affiliated with OpenCode or Vibe Kanban.
