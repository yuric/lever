import { describe, expect, test } from "bun:test"
import { LeverError } from "../src/contract.js"
import { AgentMcp } from "../src/agent/mcp.js"
import { type AgentTool, AgentTools } from "../src/agent/tools.js"

const echo: AgentTool = {
  name: "echo",
  description: "Echo the input and the caller's directory.",
  inputSchema: { type: "object", properties: { say: { type: "string" } } },
  readOnly: true,
  asks: false,
  call: async (input, caller) => ({ input, directory: caller.directory }),
}
const broken: AgentTool = {
  name: "broken",
  description: "Always fails.",
  inputSchema: { type: "object", properties: {} },
  readOnly: false,
  asks: false,
  call: async () => Promise.reject(new LeverError("conflict", "Card card_1 is running")),
}

const caller = { directory: "/work/card" }
const handle = AgentMcp.make({ tools: [echo, broken], version: "1.2.3" })
/** Sends one message and parses the reply line, if any. */
const send = async (message: unknown) => {
  const line = await handle(typeof message === "string" ? message : JSON.stringify(message), caller)
  return line === undefined ? undefined : JSON.parse(line)
}
const request = (id: number | string, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, params })

describe("agent MCP", () => {
  test.each(AgentMcp.PROTOCOL_VERSIONS)("initialize agrees to %s", async (version) => {
    expect(await send(request(1, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "0" } }))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "lever", title: "Lever board", version: "1.2.3" },
        instructions: AgentTools.INSTRUCTIONS,
      },
    })
  })

  test("initialize answers an unknown revision with the newest, and needs one", async () => {
    expect((await send(request("a", "initialize", { protocolVersion: "2099-01-01" }))).result.protocolVersion).toBe("2025-11-25")
    expect(await send(request(2, "initialize", {}))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: AgentMcp.INVALID_PARAMS, message: "Invalid params: protocolVersion is required" },
    })
  })

  test("notifications and replies get no answer; ping gets an empty result", async () => {
    expect(await send({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined()
    expect(await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })).toBeUndefined()
    expect(await send({ jsonrpc: "2.0", id: 9, result: {} })).toBeUndefined()
    expect(await send(request(3, "ping"))).toEqual({ jsonrpc: "2.0", id: 3, result: {} })
  })

  test("lists the tools under lever_ names with their schema and read-only hint", async () => {
    expect((await send(request(4, "tools/list", {}))).result.tools).toEqual([
      { name: "lever_echo", description: echo.description, inputSchema: echo.inputSchema, annotations: { readOnlyHint: true } },
      { name: "lever_broken", description: broken.description, inputSchema: broken.inputSchema, annotations: { readOnlyHint: false } },
    ])
  })

  test("a call returns one JSON text block, and a tool's failure is a result with isError", async () => {
    const called = await send(request(5, "tools/call", { name: "lever_echo", arguments: { say: "hi" } }))
    expect(called.result.isError).toBe(false)
    expect(called.result.content).toHaveLength(1)
    expect(called.result.content[0].type).toBe("text")
    expect(JSON.parse(called.result.content[0].text)).toEqual({ input: { say: "hi" }, directory: "/work/card" })

    const failed = await send(request(6, "tools/call", { name: "lever_broken" }))
    expect(failed.result.isError).toBe(true)
    expect(JSON.parse(failed.result.content[0].text)).toEqual({ error: { code: "conflict", message: "Card card_1 is running" } })
  })

  test("protocol mistakes are JSON-RPC errors with the standard codes", async () => {
    const error = async (message: unknown) => (await send(message)).error.code
    expect(await send("{not json")).toEqual({ jsonrpc: "2.0", id: null, error: { code: AgentMcp.PARSE_ERROR, message: "Parse error" } })
    expect(await error(request(7, "resources/list"))).toBe(AgentMcp.METHOD_NOT_FOUND)
    expect(await error(request(8, "tools/call", { name: "lever_missing" }))).toBe(AgentMcp.INVALID_PARAMS)
    expect(await error(request(8, "tools/call", { name: "echo" }))).toBe(AgentMcp.INVALID_PARAMS)
    expect(await error(request(9, "tools/call", { name: "lever_echo", arguments: ["say"] }))).toBe(AgentMcp.INVALID_PARAMS)
    expect(await error(request(10, "tools/list", "all"))).toBe(AgentMcp.INVALID_PARAMS)
    expect(await send({ jsonrpc: "1.0", id: 11, method: "ping" })).toMatchObject({ id: 11, error: { code: AgentMcp.INVALID_REQUEST } })
    expect(await send({ jsonrpc: "2.0", id: null, method: "ping" })).toMatchObject({ id: null, error: { code: AgentMcp.INVALID_REQUEST } })
    expect(await send({ jsonrpc: "2.0", id: { nested: true }, method: "ping" })).toMatchObject({ id: null, error: { code: AgentMcp.INVALID_REQUEST } })
    expect(await send("42")).toMatchObject({ id: null, error: { code: AgentMcp.INVALID_REQUEST } })
  })

  test("a batch gets one array of replies, without the notifications'", async () => {
    expect(await send([request(1, "ping"), { jsonrpc: "2.0", method: "notifications/initialized" }, request(2, "nope")])).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, error: { code: AgentMcp.METHOD_NOT_FOUND, message: "Method not found: nope" } },
    ])
    expect(await send([{ jsonrpc: "2.0", method: "notifications/initialized" }])).toBeUndefined()
    expect(await send([])).toMatchObject({ id: null, error: { code: AgentMcp.INVALID_REQUEST } })
  })
})
