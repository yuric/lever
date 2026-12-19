# Lever — PRD v0.1 (first part)

Lever is an open-source AI coding IDE built on [OpenCode](https://github.com/anomalyco/opencode). It adds
a Kanban board where every card gets its own git worktree and is worked on by the agent you pick: OpenCode's
own agent, on the providers connected in OpenCode itself, or an official provider CLI (Claude Code, Codex, Gemini CLI,
Antigravity, Grok Build) running under one of your saved credentials. The worktree-per-card and connector-per-CLI
ideas come from [Vibe Kanban](https://github.com/BloopAI/vibe-kanban); the credential isolation rules come from
measuring each CLI's behaviour with isolated config directories.

## Goals of this part

1. **Repository.** Public, Apache-2.0, built on OpenCode with its history kept, so upstream `dev` can be merged.
   OpenCode is credited and its MIT license kept. Lever is not affiliated with the OpenCode team.
2. **Credentials.** Several credentials per provider, subscription or API key, each isolated in its own
   config dir. Sign in with a printed command, verify, rename, delete safely. A Google subscription signs in
   and runs through Google's Antigravity CLI (`agy`); a Google API key runs Gemini CLI. Each subscription shows
   how much of its limits it has used (5-hour, weekly, per model), read through its own CLI, never by calling a
   provider API with a lifted token.

   OpenRouter is not a Lever credential. A card on OpenCode's own agent uses OpenCode's own `openrouter` provider
   (model `openrouter/<OpenRouter model id>`, such as `openrouter/anthropic/claude-sonnet-4.5`) on the key connected in
   OpenCode's Settings → Providers, found in OpenCode's own order: the active saved connection or env var
   (`OPENROUTER_API_KEY`), then a key in OpenCode's config. Lever never stores or copies that key. It shows the key's
   credit use, read at OpenRouter's key endpoint, beside the credentials, naming where the key comes from. A
   connection that is not an API key reads as unsupported. OpenRouter keys saved as Lever credentials by 0.1.1 are
   retired: they still list, so they can be removed (their stored key with them), but never run, re-key or verify.
3. **Connectors.** One small adapter per CLI: build argv, parse its JSON stream into normalized `RunEvent`s,
   detect the binary. A runner spawns it in a directory with a credential's environment.
4. **Board.** Columns To do, In progress, In review, Done. A card has a title, description and agent choice.
   Start creates a worktree and branch `lever/<id>-<slug>`, runs the agent there and moves the card to
   In progress. When the run ends the card moves to In review. Follow-up, stop, view log, view diff,
   delete card (optionally removing its worktree).
5. **Desktop.** A Board dialog (titlebar button and command) and a Credentials page in Settings, with logins and
   API tokens grouped by provider, a usage meter per subscription, and the credit use of the OpenRouter key
   connected in OpenCode.
6. **Branding.** The user-facing product is Lever: binary `lever`, app name, window title, icon, data dirs
   separate from any OpenCode install.

## Non-goals (this part)

Remote runs, PR creation and merge, team sync, npm/Homebrew releases, TUI board.

## Architecture

```
packages/lever            @lever/plugin — server plugin, registered as a built-in in core/src/plugin/internal.ts
  src/contract.ts         schemas, RPC definition ("lever"), module interfaces   (integrator-owned)
  src/paths.ts            on-disk layout under LEVER_HOME (~/.lever)             (integrator-owned)
  src/credential/**       CredentialService                                      (track A)
  src/openrouter/**       OpenRouter's key endpoint, for the credit use of OpenCode's OpenRouter key
  src/connector/**        ConnectorService + 5 connectors + runner               (track B)
  src/board/**, index.ts  board store, worktrees, runs, OpenCode agent, RPC      (track C)
packages/desktop/plugins/lever   desktop UI: Board dialog + Credentials settings page   (track D)
branding                  util/cli/desktop app identity, icons                   (track E)
```

The desktop calls `Server.RpcAsync("lever", method, input, { directory })` and listens to
`Server.OnEvent("rpc.lever.changed")`. Only two lines of OpenCode core change to register the plugin.

## Safety rules (measured; do not relax)

- Run the official CLIs only. Never lift a subscription token into a direct API call.
- The one direct provider call Lever makes is `GET https://openrouter.ai/api/v1/key`, and only with an OpenRouter
  API key (the one connected in OpenCode), to read its credit use. It follows no redirect, and a timeout, a 429 or a
  5xx is "could not tell". No subscription token or OAuth sign-in is ever sent to it or to any other provider API.
  Lever keeps only the reading and which of OpenCode's connections it came from, never the key, and never puts the
  key in a log, an event or an answer. Model requests on OpenRouter are OpenCode's own.
- One config dir per credential, pinned with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME` or
  `GROK_HOME`, always an absolute path without `~` or a trailing slash. Scrub every inherited variable
  that could outrank it, then set the credential's own secret last.
- Antigravity has no config-dir variable and keeps everything under `$HOME/.gemini`, so `HOME` itself is the
  credential's dir, with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so the login is a file there rather than in the
  macOS Keychain, which is per user, not per HOME (the way Leverage isolates agy accounts). Because HOME moves,
  the user's own git, gh, npm, cargo and docker config is pointed back to explicitly (`GIT_CONFIG_GLOBAL` only
  when a global git config exists), never overriding what the parent already sets.
- Never set a config-dir variable to the user's default dir (`~/.claude` etc.), nor agy's HOME to `~` or `~/.gemini`.
- Exit status is never proof of success. Parse the output.
- Verify never expires a credential on "could not tell" (`unavailable`). `unverified` never becomes `expired`.
- Delete removes only the config dir the credential was allocated (`<LEVER_HOME>/credentials/<id>`), and for
  Claude only its suffixed keychain items. The user's unsuffixed `Claude Code-credentials` item is never touched.
- Gemini CLI is API-key only: Google ended Gemini CLI subscriptions for individuals on 2026-06-18. A Google
  subscription runs Antigravity instead.
- Agents run with their CLI's auto-approve flag inside the card's worktree, as Vibe Kanban does. The card shows it.

## Acceptance

- `bun test` in `packages/lever` passes; `tsc --noEmit` is clean.
- With the dev server running, every RPC method answers; a card started with each installed connector runs in
  its own worktree, streams a log, and ends In review.
- The desktop app shows the Board and the Credentials page, and a credential can be added, signed in, verified
  and deleted from it.
