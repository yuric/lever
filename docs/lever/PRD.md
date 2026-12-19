# Lever — PRD v0.1 (first part)

Lever is an open-source AI coding IDE built on [OpenCode](https://github.com/anomalyco/opencode). It adds
a Kanban board where every card gets its own git worktree and is worked on by the agent you pick: OpenCode's
own agent, or an official provider CLI (Claude Code, Codex, Gemini CLI, Grok Build) running under one of your
saved credentials. The worktree-per-card and connector-per-CLI ideas come from
[Vibe Kanban](https://github.com/BloopAI/vibe-kanban); the credential isolation rules come from
measuring each CLI's behaviour with isolated config directories.

## Goals of this part

1. **Repository.** Public, Apache-2.0, built on OpenCode with its history kept, so upstream `dev` can be merged.
   OpenCode is credited and its MIT license kept. Lever is not affiliated with the OpenCode team.
2. **Credentials.** Several credentials per provider, subscription or API key, each isolated in its own
   config dir. Sign in with a printed command, verify, rename, delete safely.
3. **Connectors.** One small adapter per CLI: build argv, parse its JSON stream into normalized `RunEvent`s,
   detect the binary. A runner spawns it in a directory with a credential's environment.
4. **Board.** Columns To do, In progress, In review, Done. A card has a title, description and agent choice.
   Start creates a worktree and branch `lever/<id>-<slug>`, runs the agent there and moves the card to
   In progress. When the run ends the card moves to In review. Follow-up, stop, view log, view diff,
   delete card (optionally removing its worktree).
5. **Desktop.** A Board dialog (titlebar button and command) and a Credentials page in Settings.
6. **Branding.** The user-facing product is Lever: binary `lever`, app name, window title, icon, data dirs
   separate from any OpenCode install.

## Non-goals (this part)

Remote runs, PR creation and merge, usage/quota meters, Antigravity, team sync, npm/Homebrew releases,
TUI board.

## Architecture

```
packages/lever            @lever/plugin — server plugin, registered as a built-in in core/src/plugin/internal.ts
  src/contract.ts         schemas, RPC definition ("lever"), module interfaces   (integrator-owned)
  src/paths.ts            on-disk layout under LEVER_HOME (~/.lever)             (integrator-owned)
  src/credential/**       CredentialService                                      (track A)
  src/connector/**        ConnectorService + 4 connectors + runner               (track B)
  src/board/**, index.ts  board store, worktrees, runs, OpenCode agent, RPC      (track C)
packages/desktop/plugins/lever   desktop UI: Board dialog + Credentials settings page   (track D)
branding                  util/cli/desktop app identity, icons                   (track E)
```

The desktop calls `Server.RpcAsync("lever", method, input, { directory })` and listens to
`Server.OnEvent("rpc.lever.changed")`. Only two lines of OpenCode core change to register the plugin.

## Safety rules (measured; do not relax)

- Run the official CLIs only. Never lift a subscription token into a direct API call.
- One config dir per credential, pinned with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME` or
  `GROK_HOME`, always an absolute path without `~` or a trailing slash. Scrub every inherited variable
  that could outrank it, then set the credential's own secret last.
- Never set a config-dir variable to the user's default dir (`~/.claude` etc.).
- Exit status is never proof of success. Parse the output.
- Verify never expires a credential on "could not tell" (`unavailable`). `unverified` never becomes `expired`.
- Delete removes only the config dir the credential was allocated (`<LEVER_HOME>/credentials/<id>`), and for
  Claude only its suffixed keychain items. The user's unsuffixed `Claude Code-credentials` item is never touched.
- Gemini is API-key only: Google ended Gemini CLI subscriptions for individuals on 2026-06-18.
- Agents run with their CLI's auto-approve flag inside the card's worktree, as Vibe Kanban does. The card shows it.

## Acceptance

- `bun test` in `packages/lever` passes; `tsc --noEmit` is clean.
- With the dev server running, every RPC method answers; a card started with each installed connector runs in
  its own worktree, streams a log, and ends In review.
- The desktop app shows the Board and the Credentials page, and a credential can be added, signed in, verified
  and deleted from it.
