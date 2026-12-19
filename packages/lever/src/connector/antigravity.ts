/**
 * Antigravity connector (`agy -p --output-format stream-json`, 1.6.1): runs a google subscription through Google's
 * Antigravity CLI. One JSON object per line, keyed by `event`:
 *   init         `conversation_id` (the session to resume with `--conversation`), cwd, tools
 *   step_update  one step of the conversation: `step_index`, `state` (ACTIVE, then DONE or ERROR), `step_type`.
 *                `agent_response` steps stream their text as `text_delta` pieces cut anywhere, even mid-word, so a
 *                step's text is joined and sent once it ends. `tool` steps carry `tool_info` with `name`,
 *                `parameters` and, once ended, `output` or `error`. No thinking text is streamed.
 *   result       the end of the turn: `status` SUCCESS or ERROR, `response`, `error`, `usage` for the whole turn
 * The result is read the way Leverage's AgyTranslation reads `--output-format json` (`status` is the verdict,
 * `error` says why, the exit code never decides). The step shapes were recorded from agy 1.6.1 against a loopback
 * stand-in for the model API (test/fixtures/connector/antigravity); no signed-in subscription run was recorded.
 * Adapted from Leverage (MIT).
 */
import type { Connector, ParseState, RunEvent } from "../contract.js"
import { detectBinary } from "./detect.js"
import { isObj, num, output, raw, readJson, str, summarize, type Obj } from "./util.js"

/** Steps that carry nothing to show: the prompt itself, injected system text, and retried model errors (the result says why). */
const QUIET = new Set(["user_input", "system_message", "error_message"])
/** How a step can end other than DONE. Seen: ERROR; the rest are step states named in agy 1.6.1's own strings. */
const FAILED = new Set(["ERROR", "CANCELED", "HALTED", "INTERRUPTED"])

export const antigravity: Connector = {
  id: "antigravity",
  label: "Antigravity",
  provider: "google",
  bin: "agy",
  kinds: ["subscription"],

  // `--flag=value` keeps a prompt, model or conversation id that starts with `-` bound to its flag (measured: the
  // prompt `--help me` reached the model as typed). `--dangerously-skip-permissions` is agy's auto-approve
  // ("permission_mode":"always-proceed" in init); the runner spawns in the card's worktree, which agy takes as its
  // workspace (init reports it as `cwd`). A conversation lives in the credential's own HOME, so a follow-up resumes
  // only under the same credential.
  argv: (input) => [
    `--print=${input.prompt}`,
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    ...(input.model ? [`--model=${input.model}`] : []),
    ...(input.resumeSessionId ? [`--conversation=${input.resumeSessionId}`] : []),
  ],

  parse(line, state) {
    const o = readJson(line)
    if (!o) return [raw(line)]
    if (o.event === "init") return session(str(o.conversation_id))
    if (o.event === "step_update" && isObj(o.step_update)) return step(o.step_update, state, line)
    if (o.event === "result" && isObj(o.result)) return result(o.result, state)
    return [raw(line)]
  },

  detect: () => detectBinary("agy"),

  // Measured on 1.6.1 with an empty HOME: flags must come before the name ("flags must come before the server
  // name"), `--` keeps a command or argument that starts with `-` from being read as a flag, and the server lands in
  // <HOME>/.gemini/config/mcp_config.json as {"mcpServers":{"lever":{command,args,env,disabled:false}}}. Adding it
  // again replaces the entry, env included.
  mcpRegister: (server) => [
    "mcp",
    "add",
    ...Object.entries(server.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    server.name,
    "--",
    server.command,
    ...server.args,
  ],
}

/** Only init names a conversation that exists: a result also echoes an id it could not resume ("not found"). */
const session = (id: string | undefined): RunEvent[] => (id ? [{ type: "session", sessionId: id }] : [])

function step(s: Obj, state: ParseState, line: string): RunEvent[] {
  const key = String(num(s.step_index) ?? "")

  if (s.step_type === "agent_response") {
    const texts = pending(state)
    const text = (texts.get(key) ?? "") + (str(s.text_delta) ?? "")
    if (s.state !== "DONE" && !FAILED.has(String(s.state))) {
      texts.set(key, text)
      return []
    }
    texts.delete(key)
    return say(text, state)
  }

  if (s.step_type === "tool") {
    const info = isObj(s.tool_info) ? s.tool_info : {}
    const name = str(info.name) ?? str(s.tool_name) ?? "tool"
    const input = summarize(info.parameters)
    if (s.state === "DONE")
      return [{ type: "tool", id: key, name, status: "succeeded", input, output: output(str(info.output)) }]
    if (FAILED.has(String(s.state))) {
      const error = isObj(info.error) ? str(info.error.message) : undefined
      return [{ type: "tool", id: key, name, status: "failed", input, output: output(error ?? str(info.output)) }]
    }
    // Any other state (ACTIVE, or one not seen yet) means still running; the first one is the start.
    const started = startedTools(state)
    if (started.has(key)) return []
    started.add(key)
    return [{ type: "tool", id: key, name, status: "started", input }]
  }

  return QUIET.has(str(s.step_type) ?? "") ? [] : [raw(line)]
}

function result(r: Obj, state: ParseState): RunEvent[] {
  // A step that never reported its end (a turn cut short) still had something to say; the run is over now.
  const texts = pending(state)
  const flushed = [...texts.values()].flatMap((text) => say(text, state))
  texts.clear()
  const ok = r.status === "SUCCESS"
  const message = str(r.error) || str(r.finished_reason) || "Antigravity failed"
  // The whole turn's usage. Each agent_response step carries its own too, but the log shows only the latest usage.
  const usage: RunEvent[] = isObj(r.usage)
    ? [{ type: "usage", inputTokens: num(r.usage.input_tokens), outputTokens: num(r.usage.output_tokens) }]
    : []
  return [
    ...flushed,
    ...usage,
    ...(ok ? [] : [{ type: "error" as const, message }]),
    { type: "result", ok, summary: ok ? (str(state.lastText) ?? (str(r.response)?.trim() || undefined)) : message },
  ]
}

/** One finished piece of agent text; the last one is the run's summary, as Codex's last message is. */
function say(text: string, state: ParseState): RunEvent[] {
  const trimmed = text.trimEnd()
  if (!trimmed) return []
  state.lastText = trimmed
  return [{ type: "text", text: trimmed }]
}

const pending = (state: ParseState) => (state.texts ??= new Map<string, string>()) as Map<string, string>
const startedTools = (state: ParseState) => (state.started ??= new Set<string>()) as Set<string>
