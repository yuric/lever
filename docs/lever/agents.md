# Lever — agents and the board

Every agent that runs inside Lever can read and change Lever's Kanban board and start other cards' agents, the
way Vibe Kanban exposes its board over MCP. OpenCode's own agents get the board as in-process tools; every
official CLI run (Claude Code, Codex, Gemini CLI, Grok Build) gets the same tools from a stdio MCP server,
`lever board mcp`. Both sides use one tool table (`packages/lever/src/agent/tools.ts`) and return the same JSON.

## How an agent reaches the board

```
OpenCode agent ──ctx.tool (in process)──────────────────────────────┐
                                                                    ├─> AgentTools ─> BoardService
CLI agent ─stdio─> lever board mcp ─unix socket─> AgentEndpoint ─MCP┘
```

- **OpenCode's own agents.** The Lever plugin registers the tools with `ctx.tool` under the namespace `lever`, so
  they are named `lever_board`, `lever_card_start` and so on (in Code Mode: `tools.lever.board()`). The caller is
  the calling session's directory.
- **The Lever server's agent socket.** Each Lever server process listens on one Unix socket,
  `<LEVER_HOME>/agent/board.sock`, and writes `<LEVER_HOME>/agent/agent.json` = `{ "socket", "pid" }`. If
  LEVER_HOME is so deep that the path would pass the 104-byte socket limit, the socket is
  `<tmpdir>/lever-<8 hex>.sock` instead and agent.json names it. A newer server takes the path over from an older
  or crashed one; a server that closes removes the socket and agent.json only while they are still its own.
- **The bridge.** `lever board mcp [--home <dir>]` reads agent.json (home: `--home`, else `LEVER_HOME`, else
  `~/.lever`), connects, sends one line `{"lever":"hello","cwd":"<its working directory>"}` and then pipes stdin
  and stdout to the socket. Everything after the hello is plain MCP JSON-RPC, one message per line. stdout carries
  only MCP; errors go to stderr with a non-zero exit (Lever not running, socket unreachable).
- **The MCP server.** The server side speaks MCP itself: `initialize` (revisions 2025-11-25, 2025-06-18,
  2025-03-26 and 2024-11-05; anything else gets the newest), `ping`, `tools/list` and `tools/call`, with the
  standard JSON-RPC error codes. A tool result is one text block of JSON plus `isError`.
- **Who is calling.** From the hello's directory the server picks the board (a card's worktree maps to its main
  repository) and the caller's own card: the card whose worktree holds that directory. `lever_board` reports it as
  `yourCardId`.

### How each CLI is given the server

Every run gets the same server: the running Lever binary with `board mcp --home <LEVER_HOME>` (in dev, the
runtime with the CLI's entry script and its `bunfig.toml`, since the bridge starts in a card's worktree).

| CLI         | How                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| Claude Code | `--mcp-config <LEVER_HOME>/runs/<run id>.mcp.json`, a 0600 file written before the run and removed when it ends. Not `--strict-mcp-config`: the user's own servers stay. |
| Codex       | `-c mcp_servers.lever.command=…` and `-c mcp_servers.lever.args=[…]` on the run's command line.     |
| Gemini CLI  | `gemini mcp add -s user lever …`, run once per credential per server lifetime as that credential, so it lands in the credential's own `GEMINI_CLI_HOME`. |
| Grok Build  | `grok mcp add -s user lever …`, the same way, into the credential's own `GROK_HOME`.                 |

The CLIs' auto-approve flags (`--approval-mode yolo`, `--always-approve`, and the bypass flags of Claude Code
and Codex) are what let the agent call the tools without a prompt. A registration that fails or takes more than
20 s is logged (how it failed, never the CLI's output) and the run goes ahead without the board tools; the next
run tries again. A connector for another CLI that only reads servers from its own config implements
`Connector.mcpRegister` and gets the same treatment.

## Tools

| Tool                   | Does                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `lever_board`          | Repository root, base branch, every card (column, agent, branch, latest run) and `yourCardId`.     |
| `lever_card`           | One card in full, with every run, and whether it is yours.                                         |
| `lever_card_create`    | New card; OpenCode's own agent unless one is given.                                                |
| `lever_card_update`    | Title, description or agent.                                                                       |
| `lever_card_move`      | To a column, before a card or at its end.                                                          |
| `lever_card_delete`    | Card and run logs; worktree only with `removeWorktree`. Refused for your own card.                 |
| `lever_card_start`     | Start the card's agent in its worktree, optionally with another agent `{connector, credentialId?, model?}`, which the card keeps, and a prompt. `opencode` takes no credential: its model is one of OpenCode's own providers, such as `openrouter/anthropic/claude-sonnet-4.5` on the OpenRouter key connected in OpenCode. |
| `lever_card_follow_up` | New prompt for a finished card, resuming its agent session.                                        |
| `lever_card_stop`      | Stop a running card. Refused for your own card.                                                    |
| `lever_card_log`       | A run's entries: the last `limit` (default 100, at most 500), or those after a `seq`.             |
| `lever_card_diff`      | `git diff --stat` against the base branch, plus uncommitted files.                                 |
| `lever_connectors`     | OpenCode's agent (no credential, OpenCode's own providers) and each CLI: provider, credential kinds, installed. |
| `lever_credentials`    | Saved credentials: id, provider, kind, label, status, account email. No secrets.                   |
| `lever_usage`          | `usage`: limits per subscription credential. `opencode`: credits used by the OpenRouter key connected in OpenCode, with where it comes from, never the key. Only when Lever has a usage service. |

## Security boundary

- **Same user only.** No TCP port. The agent folder is 0700, the socket and agent.json are 0600, and the socket is
  made owner-only before it gets its real name. Any process of the user can reach the board, as it already can
  read `~/.lever`; nobody else can.
- **The caller is not authenticated.** The caller is whoever the hello says it is. Refusing to delete or stop your
  own card keeps an agent from ending its own run by mistake; it is not a permission check.
- **No credential management.** No tool creates, signs in, re-keys, verifies or deletes a credential, and none
  returns a secret or a credential's config dir. The MCP config Lever writes or registers holds a command line
  and no secrets.
- **A person is asked before work starts, stops or goes away.** In OpenCode, `lever_card_delete`,
  `lever_card_start`, `lever_card_follow_up` and `lever_card_stop` go through OpenCode's permission prompt, as
  OpenCode's own tools do: in your own chat the default rules ask you, and "Always allow" saves a rule for that tool
  in the project. A board run's session allows everything, so the agent on a card is never held up by a prompt
  nobody is watching; the CLIs ask, or not, by their own rules and run with their auto-approve flags.
- **The same agents as the board's.** `lever_card_start` starts exactly what the board's own Start does: an
  official CLI under a saved credential, or OpenCode's own agent on the providers connected in OpenCode, in the
  card's worktree, with its auto-approve flag. An agent can only choose among the credentials the user has saved.
- **Config stays per credential.** Gemini and Grok registrations run with the credential's own environment, so they
  write only that credential's config dir, never the user's default one.
