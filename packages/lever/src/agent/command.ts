/**
 * How a CLI run reaches the board: the MCP server it is given is this Lever's own `lever board mcp`, a stdio bridge
 * to the agent socket (`endpoint.ts`). The same for every run; the bridge finds the caller's card from its cwd.
 */
export * as AgentCommand from "./command.js"

import fs from "node:fs"
import path from "node:path"
import type { McpServer } from "../contract.js"
import { home } from "../paths.js"

/**
 * `lever board mcp --home <home>`, started the way this server process was: the compiled binary is
 * `process.execPath`; in dev the runtime runs the CLI's entry script, `process.argv[1]` (the rule of the CLI's
 * `selfCommand()`, which started this server). Bun reads `bunfig.toml` from the working directory only, and the agent
 * starts the bridge in a card's worktree, so in dev it is handed the bunfig this server started with (the CLI's
 * preload) by path.
 */
export function server(runtime: Runtime = { execPath: process.execPath, entry: process.argv[1], cwd: process.cwd() }): McpServer {
  return { name: "lever", command: runtime.execPath, args: [...launcher(runtime), "board", "mcp", "--home", home()], env: {} }
}

export interface Runtime {
  readonly execPath: string
  /** The script the runtime was started with, when it is bun or node. */
  readonly entry: string
  readonly cwd: string
}

function launcher(runtime: Runtime) {
  const name = path.basename(runtime.execPath, path.extname(runtime.execPath)).toLowerCase()
  if (name === "node") return [path.resolve(runtime.entry)]
  if (name !== "bun") return []
  const bunfig = path.join(runtime.cwd, "bunfig.toml")
  return [...(fs.existsSync(bunfig) ? [`--config=${bunfig}`] : []), path.resolve(runtime.entry)]
}

/** Claude Code's `--mcp-config` file for one run: `{"mcpServers":{"lever":{...}}}`, 0600, never overwritten. */
export async function writeConfig(file: string, mcp: McpServer) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const config = { mcpServers: { [mcp.name]: { command: mcp.command, args: mcp.args, env: mcp.env } } }
  await fs.promises.writeFile(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
}
