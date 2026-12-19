/**
 * Grok Build connector (`grok --single=<prompt> --output-format stream-json`). The stream is Claude-shaped for
 * system/assistant/result lines and Cursor-shaped for tools: `tool_call` lines with subtype started|completed whose
 * `tool_call` object has one variant key (`shellToolCall`, ...) holding `args` and, once done, `result`.
 * Unknown tool variants are handled generically; verified live only for shell.
 */
import type { Connector, RunEvent } from "../contract.js"
import { detectBinary } from "./detect.js"
import { isObj, list, num, output, raw, readJson, str, summarize, toolNames } from "./util.js"

export const grok: Connector = {
  id: "grok",
  label: "Grok Build",
  provider: "xai",
  bin: "grok",
  kinds: ["subscription", "api_key"],

  // `--flag=value` forms keep a prompt, model or session id that starts with `-` from being read as a flag.
  argv: (input) => [
    `--single=${input.prompt}`,
    "--output-format",
    "stream-json",
    "--always-approve",
    ...(input.model ? [`--model=${input.model}`] : []),
    ...(input.resumeSessionId ? [`--resume=${input.resumeSessionId}`] : []),
  ],

  parse(line, state) {
    const o = readJson(line)
    if (!o) return [raw(line)]
    const sessionId = str(o.session_id)
    const session: RunEvent[] = sessionId && state.sessionId !== sessionId ? [{ type: "session", sessionId }] : []
    if (sessionId) state.sessionId = sessionId
    const names = toolNames(state)

    switch (o.type) {
      case "system":
        return o.subtype === "init" ? session : [...session, raw(line)]
      case "user":
        return session
      case "assistant": {
        const content = isObj(o.message) ? list(o.message.content) : []
        return [
          ...session,
          ...content.flatMap((b): RunEvent[] => {
            if (!isObj(b)) return []
            if (b.type === "text" && str(b.text)) return [{ type: "text", text: String(b.text) }]
            if (b.type === "thinking" && str(b.thinking ?? b.text)) return [{ type: "thinking", text: String(b.thinking ?? b.text) }]
            return []
          }),
        ]
      }
      case "tool_call": {
        const call = isObj(o.tool_call) ? o.tool_call : {}
        const variant = Object.keys(call)[0]
        const body = variant && isObj(call[variant]) ? (call[variant] as Record<string, unknown>) : undefined
        if (!variant || !body) return [...session, raw(line)]
        const id = str(o.call_id)
        const name = variant.replace(/ToolCall$/, "")
        const input = summarize(body.args)
        if (o.subtype === "started") {
          if (id) names.set(id, name)
          return [...session, { type: "tool", id, name, status: "started", input }]
        }
        if (o.subtype === "completed") {
          const result = isObj(body.result) ? body.result : {}
          const ok = isObj(result.success)
          const detail = ok ? (result.success as Record<string, unknown>) : result
          const text = str(detail.stdout) ?? str(detail.content) ?? str(detail.output) ?? str(detail.message) ?? (Object.keys(detail).length ? JSON.stringify(detail) : undefined)
          return [...session, { type: "tool", id, name: (id && names.get(id)) || name, status: ok ? "succeeded" : "failed", input, output: output(text) }]
        }
        return [...session, raw(line)]
      }
      case "result": {
        const ok = o.subtype === "success" && o.is_error !== true
        const usage = isObj(o.usage) ? o.usage : {}
        const message = str(o.result) || str(o.error) || str(o.subtype) || "Grok failed"
        return [
          ...session,
          { type: "usage", inputTokens: num(usage.inputTokens), outputTokens: num(usage.outputTokens) },
          ...(ok ? [] : [{ type: "error" as const, message }]),
          { type: "result", ok, summary: ok ? str(o.result) : message },
        ]
      }
      default:
        return [...session, raw(line)]
    }
  },

  detect: () => detectBinary("grok"),

  // `-s user` writes the credential's own $GROK_HOME/config.toml; `mcp add` adds or updates. Everything after `--` is
  // the server's. `--always-approve` in argv covers MCP tools as well ("tool calls in general", per Grok's docs).
  mcpRegister: (mcp) => [
    "mcp",
    "add",
    "-s",
    "user",
    mcp.name,
    mcp.command,
    ...Object.entries(mcp.env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    "--",
    ...mcp.args,
  ],
}
