/**
 * The server end of `lever board mcp`: an owner-only Unix socket, one per Lever server process, that speaks MCP to
 * every agent bridge that connects. No TCP port: only processes of this user can reach it.
 *
 * Wire: newline-delimited JSON. A bridge's first line is `{"lever":"hello","cwd":"<abs>"}`, the directory the CLI
 * started it in, which says who is calling; every line after that, both ways, is plain MCP JSON-RPC.
 *
 * Discovery: `<home>/agent/agent.json` = `{ socket, pid }` names the newest live server. A newer server takes the path
 * over, live or stale, by renaming its own freshly bound socket onto it, so the path never goes missing in between;
 * on close each server removes the socket and agent.json only while they are still its own.
 */
export * as AgentEndpoint from "./endpoint.js"

import { createHash } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Option, Schema } from "effect"
import { agentDir, agentFile } from "../paths.js"
import { AgentMcp } from "./mcp.js"
import type { AgentTool, Caller } from "./tools.js"

/** macOS caps a socket path at 104 bytes, Linux at 108; keep room for the temporary name it is bound under. */
const SOCKET_PATH_MAX = 100

const Hello = Schema.Struct({ lever: Schema.Literal("hello"), cwd: Schema.String })
const decodeHello = Schema.decodeUnknownOption(Schema.fromJsonString(Hello))

export interface Endpoint {
  readonly socket: string
  /** Stops listening and removes the socket and agent.json if they are still this endpoint's. Synchronous for `exit`. */
  close(): void
}

/** `<agentDir>/board.sock`, or a short name in the temp dir when LEVER_HOME is too deep for a socket path. */
export function socketPath() {
  const preferred = path.join(agentDir(), "board.sock")
  if (Buffer.byteLength(binding(preferred)) <= SOCKET_PATH_MAX) return preferred
  return path.join(os.tmpdir(), `lever-${createHash("sha256").update(agentDir()).digest("hex").slice(0, 8)}.sock`)
}

export async function start(options: { readonly tools: readonly AgentTool[]; readonly version: string }): Promise<Endpoint> {
  const handle = AgentMcp.make(options)
  const socket = socketPath()
  const temporary = binding(socket)
  fs.mkdirSync(agentDir(), { recursive: true, mode: 0o700 })
  // An existing folder keeps its mode through mkdir; this one must be owner-only whatever made it.
  fs.chmodSync(agentDir(), 0o700)
  fs.rmSync(temporary, { force: true })

  const connections = new Set<net.Socket>()
  const server = net.createServer((connection) => {
    connections.add(connection)
    connection.once("close", () => connections.delete(connection))
    serve(connection, handle)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(temporary, () => resolve())
  })
  // Owner-only before it is reachable under its real name.
  fs.chmodSync(temporary, 0o600)
  fs.renameSync(temporary, socket)
  const socketId = fs.statSync(socket).ino
  const agentId = writeAgentFile({ socket, pid: process.pid })

  return {
    socket,
    close() {
      server.close()
      connections.forEach((connection) => connection.destroy())
      if (fs.statSync(socket, { throwIfNoEntry: false })?.ino === socketId) fs.rmSync(socket, { force: true })
      if (fs.statSync(agentFile(), { throwIfNoEntry: false })?.ino === agentId) fs.rmSync(agentFile(), { force: true })
    },
  }
}

/** The name a socket is bound under before it is renamed onto `socket`. Closing a server unlinks this name, not that one. */
function binding(socket: string) {
  return `${socket}.${process.pid}`
}

/** Atomic and 0600; returns the file's inode so `close` can tell whether a newer server has replaced it. */
function writeAgentFile(content: { socket: string; pid: number }) {
  const temporary = `${agentFile()}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(content) + "\n", { mode: 0o600 })
  fs.renameSync(temporary, agentFile())
  return fs.statSync(agentFile()).ino
}

function serve(connection: net.Socket, handle: ReturnType<typeof AgentMcp.make>) {
  const state: { caller?: Caller; buffer: string; refused: boolean } = { buffer: "", refused: false }
  const send = (line: string) => void (connection.writable && connection.write(line + "\n"))
  connection.setEncoding("utf8")
  // A bridge that goes away mid-reply is not an error worth more than dropping the connection.
  connection.on("error", () => connection.destroy())
  connection.on("data", (chunk: string) => {
    const lines = (state.buffer + chunk).split("\n")
    state.buffer = lines.pop() ?? ""
    lines
      .filter((line) => line.trim().length > 0)
      .forEach((line) => {
        if (state.refused) return
        // Requests are answered as they finish, not in order: a slow stop must not hold up a ping.
        if (state.caller) return void handle(line, state.caller).then((reply) => reply && send(reply))
        state.caller = caller(line)
        if (state.caller) return
        state.refused = true
        send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: AgentMcp.INVALID_REQUEST, message: "Expected Lever's hello first" } }))
        connection.end()
      })
  })
}

function caller(line: string): Caller | undefined {
  const hello = decodeHello(line)
  if (Option.isNone(hello)) return undefined
  const directory = hello.value.cwd
  return path.isAbsolute(directory) ? { directory } : undefined
}
