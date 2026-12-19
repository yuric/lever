/**
 * Gemini CLI connector (`gemini -o stream-json`, 0.68). Event types init / message / tool_use / tool_result / error /
 * result come from the CLI's own JsonStreamEventType (bundle of @google/gemini-cli), cross-checked with Vibe Kanban's
 * gemini executor (Apache-2.0). API-key only: Google ended Gemini CLI subscriptions for individuals on 2026-06-18.
 * Adapted from Vibe Kanban (Apache-2.0).
 *
 * Resume: `gemini --resume` accepts only `latest` or a list index, never a session id, so a follow-up starts a fresh
 * Gemini session. `argv` prepends CONTINUE_NOTE to the prompt when `resumeSessionId` is set so the agent re-reads the
 * worktree instead of assuming it remembers.
 */
import type { Connector, RunEvent } from "../contract.js"
import { detectBinary } from "./detect.js"
import { isObj, num, output, raw, readJson, str, summarize, toolNames, withModel } from "./util.js"

export const CONTINUE_NOTE =
  "Continue the previous task in this worktree. You have no memory of earlier turns; inspect the files and git status to see what was already done.\n\n"

export const gemini: Connector = {
  id: "gemini",
  label: "Gemini CLI",
  provider: "google",
  bin: "gemini",
  kinds: ["api_key"],

  argv: (input) => [
    "--skip-trust",
    "--approval-mode",
    "yolo",
    "-o",
    "stream-json",
    ...withModel(input.model),
    // `--prompt=<text>` keeps a prompt that starts with `-` from being read as a flag.
    `--prompt=${input.resumeSessionId ? CONTINUE_NOTE : ""}${input.prompt}`,
  ],

  parse(line, state) {
    const o = readJson(line)
    if (!o) return [raw(line)]
    const names = toolNames(state)

    switch (o.type) {
      case "init":
        return str(o.session_id) ? [{ type: "session", sessionId: String(o.session_id) }] : [raw(line)]
      case "message":
        if (o.role === "user") return []
        return str(o.content) ? [{ type: "text", text: String(o.content) }] : []
      case "tool_use": {
        const id = str(o.tool_id)
        const name = str(o.tool_name) ?? "tool"
        if (id) names.set(id, name)
        return [{ type: "tool", id, name, status: "started", input: summarize(o.parameters) }]
      }
      case "tool_result": {
        const id = str(o.tool_id)
        const failed = o.status === "error"
        const text = failed && isObj(o.error) ? str(o.error.message) : str(o.output)
        return [{ type: "tool", id, name: (id && names.get(id)) || "tool", status: failed ? "failed" : "succeeded", output: output(text) }]
      }
      case "error":
        // Warnings (loop detected, retries) do not end the run; only `result` does.
        return o.severity === "warning" ? [raw(line)] : [{ type: "error", message: str(o.message) ?? "Gemini error" }]
      case "result": {
        const stats = isObj(o.stats) ? o.stats : {}
        const usage: RunEvent = { type: "usage", inputTokens: num(stats.input_tokens), outputTokens: num(stats.output_tokens) }
        if (o.status === "success") return [usage, { type: "result", ok: true }]
        const message = (isObj(o.error) ? str(o.error.message) : undefined) ?? "Gemini failed"
        return [usage, { type: "error", message }, { type: "result", ok: false, summary: message }]
      }
      default:
        return [raw(line)]
    }
  },

  detect: () => detectBinary("gemini"),

  // A user-scope server lands in the credential's own $GEMINI_CLI_HOME/.gemini/settings.json; adding it again updates
  // it. `-e` takes many values, so it goes after the positionals and `--` ends it; `--` also keeps the server's own
  // flags (`--home`) from being read as Gemini's. `--approval-mode yolo` in argv already allows every tool, MCP ones
  // included (the bundled policies/yolo.toml allows `*`), so no `--trust`.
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
