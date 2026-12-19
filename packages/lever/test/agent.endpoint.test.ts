import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { AgentEndpoint } from "../src/agent/endpoint.js"
import type { AgentTool } from "../src/agent/tools.js"
import { agentDir, agentFile } from "../src/paths.js"
import { until } from "./fixtures/board/helpers.js"

const where: AgentTool = {
  name: "where",
  description: "The caller's directory.",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
  asks: false,
  call: async (_, caller) => ({ directory: caller.directory }),
}
const gate = Promise.withResolvers<void>()
const slow: AgentTool = {
  name: "slow",
  description: "Answers once the test lets it.",
  inputSchema: { type: "object", properties: {} },
  readOnly: true,
  asks: false,
  call: () => gate.promise.then(() => ({ done: true })),
}
const tools = [where, slow]

const previous = process.env.LEVER_HOME
const endpoints: AgentEndpoint.Endpoint[] = []
const state = { home: "" }

beforeEach(async () => {
  // Short on purpose: a socket path must stay under 104 bytes, and macOS's os.tmpdir() alone takes about half.
  state.home = await fs.mkdtemp("/tmp/lv-")
  process.env.LEVER_HOME = state.home
})
afterEach(async () => {
  endpoints.splice(0).forEach((endpoint) => endpoint.close())
  if (previous === undefined) delete process.env.LEVER_HOME
  else process.env.LEVER_HOME = previous
  await fs.rm(state.home, { recursive: true, force: true })
})

async function start(version = "test") {
  const endpoint = await AgentEndpoint.start({ tools, version })
  endpoints.push(endpoint)
  return endpoint
}

/** A bridge's side of the socket: `send` writes lines, `next` reads the next reply line as JSON. */
async function connect(socket: string) {
  const connection = net.createConnection(socket)
  await new Promise<void>((resolve, reject) => connection.once("connect", resolve).once("error", reject))
  const lines: string[] = []
  const closed = { value: false }
  const buffer = { value: "" }
  connection.setEncoding("utf8")
  connection.on("data", (chunk: string) => {
    const parts = (buffer.value + chunk).split("\n")
    buffer.value = parts.pop() ?? ""
    lines.push(...parts)
  })
  connection.on("close", () => (closed.value = true))
  return {
    send: (...messages: unknown[]) => connection.write(messages.map((message) => JSON.stringify(message) + "\n").join("")),
    raw: (text: string) => connection.write(text),
    next: async () => {
      await until(() => lines.length > 0)
      return JSON.parse(lines.shift()!)
    },
    closed: () => until(() => closed.value),
    end: () => connection.destroy(),
  }
}

const mode = async (file: string) => (await fs.stat(file)).mode & 0o777
const exists = (file: string) => fs.stat(file).then(() => true, () => false)
const initialize = (id: number) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18" } })

describe("agent endpoint", () => {
  test("an owner-only socket, named in agent.json, that answers MCP after the hello", async () => {
    const endpoint = await start("9.9.9")
    expect(endpoint.socket).toBe(path.join(agentDir(), "board.sock"))
    expect(await mode(agentDir())).toBe(0o700)
    expect(await mode(endpoint.socket)).toBe(0o600)
    expect(await mode(agentFile())).toBe(0o600)
    expect(await Bun.file(agentFile()).json()).toEqual({ socket: endpoint.socket, pid: process.pid })

    const bridge = await connect(endpoint.socket)
    bridge.send({ lever: "hello", cwd: "/work/card" }, initialize(1), { jsonrpc: "2.0", method: "notifications/initialized" })
    expect(await bridge.next()).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { version: "9.9.9" } } })
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    expect((await bridge.next()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["lever_where", "lever_slow"])
    // Split across writes, the way a pipe may deliver it.
    bridge.raw('{"jsonrpc":"2.0","id":3,"method":"tools/call",')
    bridge.raw('"params":{"name":"lever_where"}}\n')
    expect(JSON.parse((await bridge.next()).result.content[0].text)).toEqual({ directory: "/work/card" })
    bridge.end()
  })

  test("the hello's cwd is the caller, and replies come as each request finishes", async () => {
    const endpoint = await start()
    const bridge = await connect(endpoint.socket)
    bridge.send(
      { lever: "hello", cwd: "/work/card" },
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lever_slow" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lever_where" } },
    )
    const first = await bridge.next()
    expect(first.id).toBe(2)
    expect(JSON.parse(first.result.content[0].text)).toEqual({ directory: "/work/card" })
    gate.resolve()
    expect(await bridge.next()).toMatchObject({ id: 1, result: { isError: false } })
    bridge.end()
  })

  test.each([
    ["MCP before the hello", initialize(1)],
    ["a relative cwd", { lever: "hello", cwd: "work/card" }],
    ["another greeting", { lever: "hi", cwd: "/work/card" }],
  ])("refuses %s and hangs up", async (_, first) => {
    const endpoint = await start()
    const bridge = await connect(endpoint.socket)
    bridge.send(first, initialize(2))
    expect(await bridge.next()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Expected Lever's hello first" } })
    await bridge.closed()
  })

  test("a newer server takes the socket over; the older one's close leaves the newer's files alone", async () => {
    const older = await start("old")
    const kept = await connect(older.socket)
    const newer = await start("new")
    expect(newer.socket).toBe(older.socket)

    const bridge = await connect(newer.socket)
    bridge.send({ lever: "hello", cwd: "/w" }, initialize(1))
    expect((await bridge.next()).result.serverInfo.version).toBe("new")
    // The older server still serves the bridge it already had.
    kept.send({ lever: "hello", cwd: "/w" }, initialize(1))
    expect((await kept.next()).result.serverInfo.version).toBe("old")

    older.close()
    await kept.closed()
    expect(await Bun.file(agentFile()).json()).toEqual({ socket: newer.socket, pid: process.pid })
    const again = await connect(newer.socket)
    again.send({ lever: "hello", cwd: "/w" }, initialize(2))
    expect((await again.next()).result.serverInfo.version).toBe("new")

    newer.close()
    await bridge.closed()
    expect(await exists(newer.socket)).toBe(false)
    expect(await exists(agentFile())).toBe(false)
    await expect(connect(newer.socket)).rejects.toThrow()
  })

  test("a LEVER_HOME too deep for a socket path gets a short socket in the temp dir", async () => {
    process.env.LEVER_HOME = path.join(state.home, "a".repeat(120))
    const endpoint = await start()
    expect(path.dirname(endpoint.socket)).toBe(os.tmpdir())
    expect(path.basename(endpoint.socket)).toMatch(/^lever-[0-9a-f]{8}\.sock$/)
    expect(AgentEndpoint.socketPath()).toBe(endpoint.socket)
    expect(await mode(endpoint.socket)).toBe(0o600)
    expect((await Bun.file(agentFile()).json()).socket).toBe(endpoint.socket)
    const bridge = await connect(endpoint.socket)
    bridge.send({ lever: "hello", cwd: "/w" }, { jsonrpc: "2.0", id: 1, method: "ping" })
    expect(await bridge.next()).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
    bridge.end()
    endpoint.close()
    expect(await exists(endpoint.socket)).toBe(false)
  })
})
