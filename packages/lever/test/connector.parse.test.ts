import { describe, expect, test } from "bun:test"
import type { Connector, RunEvent } from "../src/contract.js"
import { claude, codex, gemini, grok } from "../src/connector/index.js"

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

describe("every connector", () => {
  for (const c of [claude, codex, gemini, grok]) {
    test(`${c.id}: prose and unknown JSON become raw`, () => {
      expect(c.parse("Loading model...", {})).toEqual([{ type: "raw", stream: "stdout", line: "Loading model..." }])
      expect(c.parse("[1,2]", {})).toEqual([{ type: "raw", stream: "stdout", line: "[1,2]" }])
      expect(c.parse('{"type":"something_new"}', {}).filter((e) => e.type !== "session")).toEqual([{ type: "raw", stream: "stdout", line: '{"type":"something_new"}' }])
    })
  }
})
