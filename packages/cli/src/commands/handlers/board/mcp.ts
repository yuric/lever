/**
 * `lever board mcp`: Lever's board as a stdio MCP server for an agent CLI (Claude Code, Codex, Gemini CLI, Grok Build,
 * Antigravity). Only a pipe: it finds the running Lever server's owner-only agent socket through
 * `<home>/agent/agent.json`, says hello with its working directory (the server finds the caller's card from it), then
 * copies stdin to the socket and the socket to stdout. Stdout carries nothing but MCP; errors go to stderr with a
 * non-zero exit. It needs no server connection of its own. The server end is packages/lever/src/agent/endpoint.ts.
 */
import { readFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

const decodeAgent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ socket: Schema.String, pid: Schema.Number })),
)

export default Runtime.handler(
  Commands.commands.board.commands.mcp,
  Effect.fn("cli.board.mcp")(function* (input) {
    const failure = yield* Effect.promise(() => bridge(leverHome(Option.getOrUndefined(input.home))))
    if (failure === undefined) return
    process.stderr.write(`lever board mcp: ${failure}${os.EOL}`)
    process.exitCode = 1
  }),
)

/** Resolves once the connection is over: with why, unless the client ended it by closing stdin. */
async function bridge(home: string) {
  const file = path.join(home, "agent", "agent.json")
  const agent = await readFile(file, "utf8").then(decodeAgent, () => Option.none())
  if (Option.isNone(agent)) return `Lever is not running for ${home}: ${file} is missing or unreadable`
  const socket = net.createConnection(agent.value.socket)
  const refused = await new Promise<Error | undefined>((resolve) => {
    socket.once("connect", () => resolve(undefined))
    socket.once("error", resolve)
  })
  if (refused) return `cannot reach Lever at ${agent.value.socket}: ${refused.message}`

  const state = { inputEnded: false }
  const over = new Promise<string | undefined>((resolve) => {
    // A reset or a server that went away also ends in `close`, which says what happened.
    socket.on("error", () => undefined)
    socket.once("close", () => resolve(state.inputEnded ? undefined : "Lever closed the connection"))
  })
  process.stdin.once("end", () => (state.inputEnded = true))
  socket.write(JSON.stringify({ lever: "hello", cwd: process.cwd() }) + "\n")
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
  return over
}

/** `--home`, else LEVER_HOME (a quoted `~/x` reaches us unexpanded), else `~/.lever`: the server's own rule. */
function leverHome(flag: string | undefined) {
  const value = flag ?? process.env.LEVER_HOME
  if (!value) return path.join(os.homedir(), ".lever")
  return path.resolve(value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value)
}
