/**
 * Claude Code connector. Stream shape (`claude -p --output-format stream-json --verbose`) and its mapping follow
 * Vibe Kanban's claude executor (Apache-2.0): system init carries the session id, assistant messages carry
 * text / thinking / tool_use blocks, user messages carry tool_result blocks, and `result` closes the turn.
 * Adapted from Vibe Kanban (Apache-2.0).
 */
import type { Connector, RunEvent } from "../contract.js"
import { detectBinary } from "./detect.js"
import { isObj, list, num, output, raw, readJson, str, summarize, toolNames, withModel } from "./util.js"

/** System lines that carry no run content. Everything else under `system` is kept as `raw`. */
const NOISE = new Set(["init", "hook_started", "hook_response", "task_summary", "post_turn_summary", "status", "task_started", "task_progress"])

export const claude: Connector = {
  id: "claude-code",
  label: "Claude Code",
  provider: "anthropic",
  bin: "claude",
  kinds: ["subscription", "api_key"],

  argv: (input) => [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
    ...withModel(input.model),
    ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : []),
    // Right before `--`: the option takes several files and would swallow a following argument. Not
    // `--strict-mcp-config`, so the user's own MCP servers stay available too.
    ...(input.mcp?.configFile ? ["--mcp-config", input.mcp.configFile] : []),
    "--", // the prompt may start with `-`
    input.prompt,
  ],

  parse(line, state) {
    const o = readJson(line)
    if (!o) return [raw(line)]
    const sessionId = str(o.session_id)
    const session: RunEvent[] = sessionId && state.sessionId !== sessionId ? [{ type: "session", sessionId }] : []
    if (sessionId) state.sessionId = sessionId
    const names = toolNames(state)

    if (o.type === "system") return [...session, ...(NOISE.has(str(o.subtype) ?? "") ? [] : [raw(line)])]
    if (o.type === "rate_limit_event" || o.type === "stream_event") return session

    if (o.type === "assistant" || o.type === "user") {
      const content = isObj(o.message) ? list(o.message.content) : []
      return [
        ...session,
        ...content.flatMap((block): RunEvent[] => {
          if (!isObj(block)) return []
          if (block.type === "text" && o.type === "assistant") return str(block.text) ? [{ type: "text", text: String(block.text) }] : []
          if (block.type === "thinking") return str(block.thinking) ? [{ type: "thinking", text: String(block.thinking) }] : []
          if (block.type === "tool_use") {
            const id = str(block.id)
            const name = str(block.name) ?? "tool"
            if (id) names.set(id, name)
            return [{ type: "tool", id, name, status: "started", input: summarize(block.input) }]
          }
          if (block.type === "tool_result") {
            const id = str(block.tool_use_id)
            const body = typeof block.content === "string" ? block.content : list(block.content).map((c) => (isObj(c) ? (str(c.text) ?? "") : "")).join("\n")
            return [{ type: "tool", id, name: (id && names.get(id)) || "tool", status: block.is_error === true ? "failed" : "succeeded", output: output(body) }]
          }
          return []
        }),
      ]
    }

    if (o.type === "result") {
      const ok = o.subtype === "success" && o.is_error !== true
      const usage = isObj(o.usage) ? o.usage : {}
      const input = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].map((n) => num(n) ?? 0).reduce((a, b) => a + b, 0)
      const message = str(o.result) || list(o.errors).map(String).join("; ") || str(o.subtype) || "Claude Code failed"
      return [
        ...session,
        { type: "usage", inputTokens: input, outputTokens: num(usage.output_tokens), costUsd: num(o.total_cost_usd) },
        ...(ok ? [] : [{ type: "error" as const, message }]),
        { type: "result", ok, summary: ok ? str(o.result) : message },
      ]
    }

    return [...session, raw(line)]
  },

  detect: () => detectBinary("claude"),
}
