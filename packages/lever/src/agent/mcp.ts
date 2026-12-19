/**
 * The MCP server side of the board tools: one JSON-RPC message in, at most one out. Transport-free, so the socket
 * endpoint and the tests drive it the same way.
 *
 * Adapted from Leverage (MIT), `mac/Sources/LeverageMCP/MCPServer.swift` and its ADR 0014: newline-delimited JSON-RPC
 * 2.0, protocol negotiation over the four published revisions, only initialize / ping / tools/list / tools/call, the
 * standard JSON-RPC error codes, and every tool result as one text block of JSON plus `isError`.
 */
export * as AgentMcp from "./mcp.js"

import { Option, Schema } from "effect"
import { type AgentTool, AgentTools, type Caller } from "./tools.js"

/** Newest first. A client asking for anything else gets the newest, as the spec asks. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

export const PARSE_ERROR = -32700
export const INVALID_REQUEST = -32600
export const METHOD_NOT_FOUND = -32601
export const INVALID_PARAMS = -32602

type Id = string | number | null
type Reply = { jsonrpc: "2.0"; id: Id } & ({ result: unknown } | { error: { code: number; message: string } })

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

export function make(options: { readonly tools: readonly AgentTool[]; readonly version: string }) {
  const tools = new Map(options.tools.map((tool) => [`${AgentTools.NAMESPACE}_${tool.name}`, tool]))
  const listed = [...tools].map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { readOnlyHint: tool.readOnly },
  }))

  /** Handles one line. Returns the reply line, or nothing for a notification or a client's own reply. */
  return async function handle(line: string, caller: Caller): Promise<string | undefined> {
    const message = decodeJson(line)
    if (Option.isNone(message)) return JSON.stringify(failure(null, PARSE_ERROR, "Parse error"))
    if (!Array.isArray(message.value)) {
      const reply = await dispatch(message.value, caller)
      return reply && JSON.stringify(reply)
    }
    // A batch (2025-03-26 and older). Its notifications get no reply, and an all-notification batch none at all.
    if (message.value.length === 0) return JSON.stringify(failure(null, INVALID_REQUEST, "Invalid Request: empty batch"))
    const replies = (await Promise.all(message.value.map((item) => dispatch(item, caller)))).filter((reply) => reply !== undefined)
    return replies.length > 0 ? JSON.stringify(replies) : undefined
  }

  async function dispatch(message: unknown, caller: Caller): Promise<Reply | undefined> {
    if (!isObject(message)) return failure(null, INVALID_REQUEST, "Invalid Request")
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null
    if (message.jsonrpc !== "2.0") return failure(id, INVALID_REQUEST, "Invalid Request: jsonrpc must be 2.0")
    // A reply to a request we never send: nothing to say.
    if (typeof message.method !== "string") return undefined
    // A notification (initialized, cancelled, ...) never gets a reply.
    if (!("id" in message)) return undefined
    if (id === null) return failure(null, INVALID_REQUEST, "Invalid Request: id must be a string or a number")
    const params = message.params ?? {}
    if (!isObject(params)) return failure(id, INVALID_PARAMS, "Invalid params: params must be an object")

    if (message.method === "initialize") {
      if (typeof params.protocolVersion !== "string") return failure(id, INVALID_PARAMS, "Invalid params: protocolVersion is required")
      return success(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "lever", title: "Lever board", version: options.version },
        instructions: AgentTools.INSTRUCTIONS,
      })
    }
    if (message.method === "ping") return success(id, {})
    if (message.method === "tools/list") return success(id, { tools: listed })
    if (message.method === "tools/call") {
      const tool = typeof params.name === "string" ? tools.get(params.name) : undefined
      if (!tool) return failure(id, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`)
      if (params.arguments !== undefined && !isObject(params.arguments))
        return failure(id, INVALID_PARAMS, "Invalid params: arguments must be an object")
      const result = await AgentTools.invoke(tool, params.arguments, caller)
      return success(id, { content: [{ type: "text", text: result.text }], isError: result.isError })
    }
    return failure(id, METHOD_NOT_FOUND, `Method not found: ${message.method}`)
  }
}

function success(id: Id, result: unknown): Reply {
  return { jsonrpc: "2.0", id, result }
}

function failure(id: Id, code: number, message: string): Reply {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
