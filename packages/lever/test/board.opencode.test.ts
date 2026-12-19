import { describe, expect, test } from "bun:test"
import type { RunEntry } from "../src/contract.js"
import { OpencodeAgent } from "../src/board/opencode.js"

function fakeHost(options: { interrupts?: boolean } = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = []
  const host: OpencodeAgent.Host = {
    create: async (input) => {
      calls.push({ op: "create", args: [input] })
      return "ses_new"
    },
    prompt: async (sessionId, text) => void calls.push({ op: "prompt", args: [sessionId, text] }),
    interrupt: async (sessionId) => {
      calls.push({ op: "interrupt", args: [sessionId] })
      return options.interrupts ?? true
    },
  }
  return { host, calls }
}

async function collect(entries: AsyncIterable<RunEntry>) {
  const all: RunEntry[] = []
  for await (const entry of entries) all.push(entry)
  return all
}

let nextId = 0
// Each call is a distinct bus event; dispatching the same object twice is the same event seen by two instances.
const event = (value: Omit<OpencodeAgent.Event, "id">) => ({ id: `evt_${nextId++}`, ...value }) as OpencodeAgent.Event

describe("native OpenCode agent", () => {
  test("creates a session in the worktree, prompts it and maps its events", async () => {
    const fake = fakeHost()
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt/card", title: "Fix it", prompt: "Fix the bug", model: "anthropic/claude" })
    expect(handle.sessionId).toBe("ses_new")
    expect(fake.calls).toEqual([
      { op: "create", args: [{ directory: "/wt/card", title: "Fix it", model: "anthropic/claude" }] },
      { op: "prompt", args: ["ses_new", "Fix the bug"] },
    ])

    const sessionID = "ses_new"
    agent.dispatch(event({ type: "session.reasoning.ended", data: { sessionID, text: "Thinking it over" } }))
    agent.dispatch(event({ type: "session.tool.input.started", data: { sessionID, id: "call_1", name: "shell" } }))
    agent.dispatch(event({ type: "session.tool.called", data: { sessionID, id: "call_1", input: { command: "bun test" } } }))
    agent.dispatch(event({ type: "session.tool.success", data: { sessionID, id: "call_1", content: [{ type: "text", text: "1 pass" }] } }))
    agent.dispatch(event({ type: "session.text.ended", data: { sessionID: "ses_other", text: "not mine" } }))
    agent.dispatch(event({ type: "session.text.ended", data: { sessionID, text: "Fixed." } }))
    agent.dispatch(event({ type: "session.step.ended", data: { sessionID, cost: 0.01, tokens: { input: 10, output: 5 } } }))
    agent.dispatch(event({ type: "session.execution.succeeded", data: { sessionID } }))

    const entries = await collect(handle.entries)
    expect(entries.map((entry) => entry.seq)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(entries.map((entry) => entry.event)).toEqual([
      { type: "session", sessionId: "ses_new" },
      { type: "thinking", text: "Thinking it over" },
      { type: "tool", id: "call_1", name: "shell", status: "started", input: "bun test" },
      { type: "tool", id: "call_1", name: "shell", status: "succeeded", output: "1 pass" },
      { type: "text", text: "Fixed." },
      { type: "usage", inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
      { type: "result", ok: true, summary: "Fixed." },
    ])
    expect(await handle.done).toEqual({ exitCode: null, ok: true, agentSessionId: "ses_new", error: undefined })
  })

  test("delivers an event once even when several plugin instances forward it", async () => {
    const fake = fakeHost()
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "p" })
    const text = event({ type: "session.text.ended", data: { sessionID: "ses_new", text: "once" } })
    agent.dispatch(text)
    agent.dispatch(text)
    agent.dispatch(event({ type: "session.execution.succeeded", data: { sessionID: "ses_new" } }))
    const texts = (await collect(handle.entries)).filter((entry) => entry.event.type === "text")
    expect(texts).toHaveLength(1)
  })

  test("a failed execution ends the run with its error", async () => {
    const fake = fakeHost()
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "p" })
    agent.dispatch(event({ type: "session.execution.failed", data: { sessionID: "ses_new", error: { message: "rate limited" } } }))
    const entries = await collect(handle.entries)
    expect(entries.slice(-2).map((entry) => entry.event)).toEqual([
      { type: "error", message: "rate limited" },
      { type: "result", ok: false, summary: undefined },
    ])
    expect(await handle.done).toMatchObject({ ok: false, error: "rate limited", agentSessionId: "ses_new" })
  })

  test("a follow-up prompts the same session instead of creating one", async () => {
    const fake = fakeHost()
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "and the tests", resumeSessionId: "ses_old" })
    expect(handle.sessionId).toBe("ses_old")
    expect(fake.calls).toEqual([{ op: "prompt", args: ["ses_old", "and the tests"] }])
  })

  test("stop interrupts the session and ends when OpenCode reports it", async () => {
    const fake = fakeHost({ interrupts: true })
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "p" })
    const stopped = handle.stop()
    await Bun.sleep(0)
    agent.dispatch(event({ type: "session.execution.interrupted", data: { sessionID: "ses_new", reason: "user" } }))
    await stopped
    expect(fake.calls.at(-1)).toEqual({ op: "interrupt", args: ["ses_new"] })
    expect(await handle.done).toMatchObject({ ok: false, error: undefined })
    expect((await collect(handle.entries)).at(-1)?.event).toEqual({ type: "result", ok: false, summary: "Interrupted" })
  })

  test("stop of a session with nothing running ends the run at once", async () => {
    const fake = fakeHost({ interrupts: false })
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "p" })
    await handle.stop()
    expect(await handle.done).toMatchObject({ ok: false })
    expect((await collect(handle.entries)).at(-1)?.event).toEqual({ type: "result", ok: false, summary: "Stopped" })
  })

  test("a shutdown interruption is an error, not a user stop", async () => {
    const fake = fakeHost()
    const agent = OpencodeAgent.make(() => fake.host)
    const handle = await agent.start({ cwd: "/wt", title: "t", prompt: "p" })
    agent.dispatch(event({ type: "session.execution.interrupted", data: { sessionID: "ses_new", reason: "shutdown" } }))
    expect((await handle.done).error).toContain("shutdown")
  })

  test("refuses to start before any plugin instance lent its session API", async () => {
    const agent = OpencodeAgent.make(() => undefined)
    await expect(agent.start({ cwd: "/wt", title: "t", prompt: "p" })).rejects.toThrow("not available")
  })
})
