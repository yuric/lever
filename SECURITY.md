# Security

## Reporting a vulnerability

Please report security issues privately through GitHub's
["Report a vulnerability"](https://github.com/yuric/lever/security/advisories/new) form, not in a public issue.
Include the affected version or commit, steps to reproduce, and the impact you observed.

Issues that only affect the upstream OpenCode code that Lever has not changed should also be reported to
[OpenCode](https://github.com/anomalyco/opencode/security/advisories/new).

## Threat model

Lever is a local AI coding IDE. Agents run on your machine with your permissions.

- **No sandbox.** OpenCode's permission prompts are a UX feature, not isolation. Board cards go further: each
  card's agent runs headless with its CLI's auto-approve flag (for example `--dangerously-skip-permissions` for
  Claude Code; OpenCode's own agent gets an allow-all permission rule on its card session), inside that card's own
  git worktree. The worktree limits where it starts, not what it can do.
  Run Lever in a VM or container if you need real isolation.
- **Credentials.** Each saved credential gets its own config directory under `~/.lever/credentials/<id>`
  (mode 0700). Subscription logins are created and kept by the provider's own CLI there. API keys and
  `claude setup-token` tokens are stored in that directory in a `.lever-secret` file (mode 0600) and never leave
  the local server. Lever only deletes directories and keychain items that a credential provably owns.
- **Server.** The local server requires the password it prints at start (HTTP Basic Auth). Exposing it beyond
  localhost is your responsibility.

## Out of scope

Data you send to model providers (governed by their policies), MCP servers you configure, and changes to your own
config files.
