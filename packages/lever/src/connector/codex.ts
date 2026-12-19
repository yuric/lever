/**
 * Codex connector (`codex exec --json`). Event names (`thread.started`, `item.started|completed`, `turn.completed`,
 * `turn.failed`) and the item types follow Vibe Kanban's codex executor (Apache-2.0) and the shapes recorded in
 * test/fixtures/connector. Codex has no end-of-run verdict line: `turn.completed` is success, `turn.failed` failure.
 * Adapted from Vibe Kanban (Apache-2.0).
 */
import type { Connector, McpServer, RunEvent } from "../contract.js"
import { detectBinary } from "./detect.js"
import { isObj, list, num, output, raw, readJson, str, summarize, toolNames, withModel } from "./util.js"

/** `/bin/zsh -lc 'ls -a'` -> `ls -a` */
const unwrap = (command: string) => /^(?:\S*\/)?(?:ba|z|da)?sh -lc (['"])([\s\S]*)\1$/.exec(command)?.[2] ?? command

export const codex: Connector = {
  id: "codex",
  label: "Codex",
  provider: "openai",
  bin: "codex",
  kinds: ["subscription", "api_key"],

  // `exec resume` has no `-C`; the runner spawns in `cwd`, which Codex uses as its root.
  argv: (input) => [
    "exec",
    ...(input.resumeSessionId ? ["resume"] : []),
    ...(input.mcp ? mcpOverrides(input.mcp) : []),
    "--json",
    "--dangerously-bypass-approvals-and-sandbox",
    "--skip-git-repo-check",
    ...(input.resumeSessionId ? [] : ["-C", input.cwd]),
    ...withModel(input.model),
    ...(input.resumeSessionId ? [input.resumeSessionId] : []),
    "--", // the prompt may start with `-`
    input.prompt,
  ],

  parse(line, state) {
    const o = readJson(line)
    if (!o) return [raw(line)]
    const names = toolNames(state)
    const fail = (message: string): RunEvent[] => (state.lastError === message ? [] : ((state.lastError = message), [{ type: "error", message }]))

    switch (o.type) {
      case "thread.started":
        return str(o.thread_id) ? [{ type: "session", sessionId: String(o.thread_id) }] : [raw(line)]
      case "turn.started":
        return []
      case "turn.completed": {
        const usage = isObj(o.usage) ? o.usage : {}
        return [
          { type: "usage", inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) },
          { type: "result", ok: true, summary: str(state.lastText) },
        ]
      }
      case "turn.failed": {
        const message = (isObj(o.error) ? str(o.error.message) : undefined) ?? "Codex turn failed"
        return [...fail(message), { type: "result", ok: false, summary: message }]
      }
      case "error": {
        const message = str(o.message) ?? "Codex error"
        // Codex retries dropped streams and says so as an `error` event; that is progress, not a failure.
        return /^reconnecting/i.test(message) ? [raw(line)] : fail(message)
      }
      case "item.started":
      case "item.completed": {
        if (!isObj(o.item)) return [raw(line)]
        const item = o.item
        const id = str(item.id)
        const done = o.type === "item.completed"
        if (item.type === "agent_message") {
          if (!done || !str(item.text)) return []
          state.lastText = item.text
          return [{ type: "text", text: String(item.text) }]
        }
        if (item.type === "reasoning") return done && str(item.text) ? [{ type: "thinking", text: String(item.text) }] : []
        if (item.type === "error") return fail(str(item.message) ?? "Codex error")
        if (item.type === "todo_list") return []

        const tool = (() => {
          if (item.type === "command_execution") {
            return { name: "shell", input: unwrap(str(item.command) ?? ""), out: str(item.aggregated_output), failed: (num(item.exit_code) ?? 0) !== 0 }
          }
          if (item.type === "file_change") {
            const paths = list(item.changes).flatMap((c) => (isObj(c) && str(c.path) ? [`${str(c.kind) ?? "change"} ${String(c.path)}`] : []))
            return { name: "file_change", input: paths.join(", ") || undefined, out: undefined, failed: false }
          }
          if (item.type === "mcp_tool_call") {
            const result = isObj(item.result) ? list(item.result.content).map((c) => (isObj(c) ? (str(c.text) ?? "") : "")).join("\n") : undefined
            return { name: `${str(item.server) ?? "mcp"}.${str(item.tool) ?? "tool"}`, input: summarize(item.arguments), out: result || (isObj(item.error) ? str(item.error.message) : undefined), failed: item.error != null }
          }
          if (item.type === "web_search") return { name: "web_search", input: str(item.query), out: undefined, failed: false }
          return undefined
        })()
        if (!tool) return [raw(line)]
        if (id) names.set(id, tool.name)
        if (!done) return [{ type: "tool", id, name: tool.name, status: "started", input: tool.input || undefined }]
        const failed = tool.failed || item.status === "failed" || item.status === "declined"
        return [{ type: "tool", id, name: tool.name, status: failed ? "failed" : "succeeded", input: tool.input || undefined, output: output(tool.out) }]
      }
      default:
        return [raw(line)]
    }
  },

  detect: () => detectBinary("codex"),
}

/**
 * Lever's board as `-c` overrides of `[mcp_servers.<name>]`, for this run only. Codex parses each value as TOML, and
 * JSON.stringify's escapes (it never writes `\/`) are TOML's too, so it quotes paths with spaces, quotes or backslashes.
 */
function mcpOverrides(mcp: McpServer) {
  const key = `mcp_servers.${mcp.name}`
  const env = Object.entries(mcp.env)
  return [
    "-c",
    `${key}.command=${JSON.stringify(mcp.command)}`,
    "-c",
    `${key}.args=[${mcp.args.map((arg) => JSON.stringify(arg)).join(",")}]`,
    ...(env.length > 0 ? ["-c", `${key}.env={${env.map(([name, value]) => `${JSON.stringify(name)}=${JSON.stringify(value)}`).join(",")}}`] : []),
  ]
}
