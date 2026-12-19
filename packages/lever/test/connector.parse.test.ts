import { describe, expect, test } from "bun:test"
import type { Connector, RunEvent } from "../src/contract.js"
import { antigravity, claude, codex, gemini, grok } from "../src/connector/index.js"

const fixture = async (name: string) => (await Bun.file(new URL(`./fixtures/connector/${name}`, import.meta.url)).text()).split("\n").filter(Boolean)

async function events(connector: Connector, name: string) {
  const state = {}
  return (await fixture(name)).flatMap((line) => connector.parse(line, state))
}
const only = <T extends RunEvent["type"]>(list: RunEvent[], type: T) => list.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type)

describe("claude", () => {
  test("ok fixture", async () => {
    const e = await events(claude, "claude.ok.jsonl")
    expect(only(e, "session")).toEqual([{ type: "session", sessionId: "session-1" }])
    expect(only(e, "text")).toEqual([{ type: "text", text: "OK" }])
    expect(only(e, "usage")[0]?.costUsd).toBeGreaterThan(0)
    expect(only(e, "usage")[0]?.outputTokens).toBe(4)
    expect(e.at(-1)).toEqual({ type: "result", ok: true, summary: "OK" })
    expect(only(e, "raw")).toEqual([])
  })
  test("tool fixture", async () => {
    const e = await events(claude, "claude.tool.jsonl")
    expect(only(e, "tool")).toEqual([
      { type: "tool", id: "id-1", name: "Bash", status: "started", input: "ls -a" },
      { type: "tool", id: "id-1", name: "Bash", status: "succeeded", output: ".\n.." },
    ])
    expect(only(e, "text")[0]?.text).toContain("2")
    expect(only(e, "result")[0]?.ok).toBe(true)
    expect(only(e, "session")).toHaveLength(1)
  })
  test("error fixture: thinking, failed tool, error result", async () => {
    const e = await events(claude, "claude.error.synthetic.jsonl")
    expect(only(e, "thinking")[0]?.text).toBe("Let me read the file.")
    expect(only(e, "tool").map((t) => [t.name, t.status, t.input ?? t.output])).toEqual([
      ["Read", "started", "/work/project/nope.txt"],
      ["Read", "failed", "File does not exist."],
    ])
    expect(only(e, "error")).toEqual([{ type: "error", message: "Execution failed" }])
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
  test("tool output is truncated to 2000 characters", () => {
    const line = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(5000) }] } })
    const out = only(claude.parse(line, {}), "tool")[0]?.output
    expect(out?.length).toBe(2000)
  })
})

describe("codex", () => {
  test("ok fixture", async () => {
    const e = await events(codex, "codex.ok.jsonl")
    expect(only(e, "session")).toEqual([{ type: "session", sessionId: "thread-1" }])
    expect(only(e, "text")).toEqual([{ type: "text", text: "OK" }])
    expect(only(e, "usage")).toEqual([{ type: "usage", inputTokens: 22346, outputTokens: 5 }])
    expect(e.at(-1)).toEqual({ type: "result", ok: true, summary: "OK" })
  })
  test("tool fixture", async () => {
    const e = await events(codex, "codex.tool.jsonl")
    expect(only(e, "tool")).toEqual([
      { type: "tool", id: "item_1", name: "shell", status: "started", input: "ls -a" },
      { type: "tool", id: "item_1", name: "shell", status: "succeeded", input: "ls -a", output: ".\n..\n" },
    ])
    expect(only(e, "text").map((t) => t.text)).toEqual(["I’ll run `ls -a` and count the entries it prints.", "2 entries."])
    expect(only(e, "result")[0]).toEqual({ type: "result", ok: true, summary: "2 entries." })
  })
  test("error fixture: reconnect is not an error, a failed turn is", async () => {
    const e = await events(codex, "codex.error.synthetic.jsonl")
    expect(only(e, "raw")).toHaveLength(1)
    expect(only(e, "error")).toEqual([{ type: "error", message: "stream disconnected" }])
    expect(only(e, "tool").map((t) => [t.name, t.status, t.input])).toEqual([
      ["file_change", "started", "update src/a.ts"],
      ["file_change", "succeeded", "update src/a.ts"],
    ])
    expect(only(e, "thinking")).toHaveLength(1)
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
  test("a non-zero exit code fails the command", () => {
    const line = JSON.stringify({ type: "item.completed", item: { id: "i", type: "command_execution", command: "/bin/bash -lc \"false\"", aggregated_output: "", exit_code: 1, status: "failed" } })
    expect(only(codex.parse(line, {}), "tool")[0]).toMatchObject({ status: "failed", input: "false" })
  })
})

describe("gemini (synthetic fixtures)", () => {
  test("ok", async () => {
    const e = await events(gemini, "gemini.ok.synthetic.jsonl")
    expect(only(e, "session")).toEqual([{ type: "session", sessionId: "gemini-session-1" }])
    expect(only(e, "text")).toEqual([{ type: "text", text: "OK" }])
    expect(e.at(-1)).toEqual({ type: "result", ok: true })
    expect(only(e, "usage")[0]).toEqual({ type: "usage", inputTokens: 100, outputTokens: 20 })
  })
  test("tool", async () => {
    const e = await events(gemini, "gemini.tool.synthetic.jsonl")
    expect(only(e, "tool").map((t) => [t.name, t.status, t.input ?? t.output])).toEqual([
      ["run_shell_command", "started", "ls -a"],
      ["run_shell_command", "succeeded", ".\n.."],
      ["read_file", "started", "/work/project/missing.txt"],
      ["read_file", "failed", "File not found: /work/project/missing.txt"],
    ])
    expect(only(e, "text").map((t) => t.text).join("")).toBe("I will run ls -a.It printed 2 entries.")
    expect(only(e, "result")[0]?.ok).toBe(true)
  })
  test("error result; warnings stay raw", async () => {
    const e = await events(gemini, "gemini.error.synthetic.jsonl")
    expect(only(e, "raw")).toHaveLength(1)
    expect(only(e, "error")[0]?.message).toContain("GEMINI_API_KEY")
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
})

describe("grok", () => {
  test("ok fixture", async () => {
    const e = await events(grok, "grok.ok.jsonl")
    expect(only(e, "session")).toHaveLength(1)
    expect(only(e, "session")[0]?.sessionId).toBe("session-1")
    expect(only(e, "text")).toEqual([{ type: "text", text: "OK" }])
    expect(only(e, "usage")).toEqual([{ type: "usage", inputTokens: 25425, outputTokens: 31 }])
    expect(e.at(-1)).toEqual({ type: "result", ok: true, summary: "OK" })
  })
  test("tool fixture", async () => {
    const e = await events(grok, "grok.tool.jsonl")
    const tools = only(e, "tool")
    expect(tools.map((t) => [t.name, t.status])).toEqual([
      ["shell", "started"],
      ["shell", "succeeded"],
    ])
    expect(tools[0]?.input).toBe('ls -a | wc -l; echo "---"; ls -a')
    expect(tools[1]?.output).toContain("---")
    expect(tools[1]?.output).not.toContain("\u001b")
    expect(only(e, "result")[0]?.ok).toBe(true)
  })
  test("an error result is a failed result", () => {
    const e = grok.parse(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "boom", session_id: "s" }), {})
    expect(only(e, "error")).toEqual([{ type: "error", message: "boom" }])
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
})

/**
 * Real agy 1.6.1 output, recorded with an empty HOME and outbound HTTP sent to a closed local port. `*.stand-in.*`
 * ran agy's own API-key mode against a loopback stand-in for the model API that scripted the replies (and a fake
 * key); the others needed no model: signed out, an unknown conversation, and the API-key mode with no network.
 * Conversation ids and the work dir are replaced. No signed-in subscription run was recorded.
 */
describe("antigravity", () => {
  test("ok: text deltas are joined into one row per step", async () => {
    const e = await events(antigravity, "antigravity/ok.stand-in.jsonl")
    expect(e).toEqual([
      { type: "session", sessionId: "conversation-1" },
      { type: "text", text: "OK" },
      { type: "usage", inputTokens: 1200, outputTokens: 35 },
      { type: "result", ok: true, summary: "OK" },
    ])
  })
  test("tools: started, then succeeded or failed by step index; the last text is the summary", async () => {
    const e = await events(antigravity, "antigravity/tool.stand-in.jsonl")
    expect(only(e, "tool")).toEqual([
      { type: "tool", id: "2", name: "run_command", status: "started", input: "ls -a" },
      { type: "tool", id: "2", name: "run_command", status: "succeeded", input: "ls -a", output: "Command exited with code 0.\n\nCommand output:\n.\t..\r\n" },
      { type: "tool", id: "4", name: "read_file", status: "started", input: "/work/project/missing.txt" },
      { type: "tool", id: "4", name: "read_file", status: "failed", input: "/work/project/missing.txt", output: "file does not exist" },
    ])
    // Cut mid-word on the wire ("I will run `ls -a` and c" + "ount the ent" + "ries."); a tool-only step says nothing.
    expect(only(e, "text").map((t) => t.text)).toEqual(["I will run `ls -a` and count the entries.", "`ls -a` printed 2 entries: `.` and `..`."])
    // One usage, the whole turn's; the per-step usage would show only the last step.
    expect(only(e, "usage")).toEqual([{ type: "usage", inputTokens: 4200, outputTokens: 105 }])
    expect(e.at(-1)).toEqual({ type: "result", ok: true, summary: "`ls -a` printed 2 entries: `.` and `..`." })
    expect(only(e, "session")).toHaveLength(1)
    expect(only(e, "raw")).toEqual([])
  })
  test("a resumed conversation keeps its id; system steps stay quiet", async () => {
    const e = await events(antigravity, "antigravity/resume.stand-in.jsonl")
    expect(only(e, "session")).toEqual([{ type: "session", sessionId: "conversation-1" }])
    expect(only(e, "text")).toEqual([{ type: "text", text: "`ls -a` printed 2 entries: `.` and `..`." }])
    expect(only(e, "raw")).toEqual([])
  })
  test("signed out: agy's own error, a failed result, and no session to resume", async () => {
    const e = await events(antigravity, "antigravity/signed-out.jsonl")
    expect(only(e, "session")).toEqual([])
    expect(only(e, "error")).toEqual([{ type: "error", message: "authentication failed or timed out" }])
    expect(e.at(-1)).toEqual({ type: "result", ok: false, summary: "authentication failed or timed out" })
  })
  test("an unknown conversation fails, and its id is not taken as a session", async () => {
    const e = await events(antigravity, "antigravity/not-found.jsonl")
    expect(only(e, "session")).toEqual([])
    expect(only(e, "error")[0]?.message).toBe('conversation "nope-not-a-conversation" not found')
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
  test("offline: retried model errors stay quiet, the result says why", async () => {
    const e = await events(antigravity, "antigravity/offline.jsonl")
    expect(only(e, "raw")).toEqual([])
    expect(only(e, "error")).toEqual([{ type: "error", message: "There was a network issue connecting to the server, please try again." }])
    expect(only(e, "result")[0]?.ok).toBe(false)
  })
  test("text a step never ended still reaches the log when the turn does", () => {
    const state = {}
    const step = (delta: string) => JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: delta } })
    expect([...antigravity.parse(step("Half "), state), ...antigravity.parse(step("done"), state)]).toEqual([])
    const end = antigravity.parse(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", finished_reason: "interrupted" } }), state)
    expect(end).toEqual([
      { type: "text", text: "Half done" },
      { type: "error", message: "interrupted" },
      { type: "result", ok: false, summary: "interrupted" },
    ])
  })
  test("a step type not seen yet is kept raw", () => {
    const line = JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "plan_update" } })
    expect(antigravity.parse(line, {})).toEqual([{ type: "raw", stream: "stdout", line }])
  })
})

describe("every connector", () => {
  for (const c of [claude, codex, gemini, antigravity, grok]) {
    test(`${c.id}: prose and unknown JSON become raw`, () => {
      expect(c.parse("Loading model...", {})).toEqual([{ type: "raw", stream: "stdout", line: "Loading model..." }])
      expect(c.parse("[1,2]", {})).toEqual([{ type: "raw", stream: "stdout", line: "[1,2]" }])
      expect(c.parse('{"type":"something_new"}', {}).filter((e) => e.type !== "session")).toEqual([{ type: "raw", stream: "stdout", line: '{"type":"something_new"}' }])
    })
  }
})
