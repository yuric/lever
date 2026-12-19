import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { type AgentChoice, LeverError, type RunHandle } from "../src/contract.js"
import { boardFile, runFile } from "../src/paths.js"
import { BoardGit } from "../src/board/git.js"
import type { OpencodeAgent } from "../src/board/opencode.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import {
  controllableRun,
  credential,
  fakeConnectors,
  fakeCredentials,
  initRepo,
  isolatedHome,
  run,
  until,
} from "./fixtures/board/helpers.js"

isolatedHome()

const claude: AgentChoice = { connector: "claude-code", credentialId: "cred_claude" }

async function setup() {
  const root = await initRepo()
  const connectors = fakeConnectors()
  const natives: Array<{ input: OpencodeAgent.StartInput; run: ReturnType<typeof controllableRun> }> = []
  const events: BoardService.Changed[] = []
  const warnings: unknown[] = []
  const registry = BoardRuns.makeRegistry()
  const board = BoardService.make({
    credentials: fakeCredentials([
      credential("cred_claude", "anthropic"),
      credential("cred_openai", "openai"),
      { ...credential("cred_router", "openrouter", "api_key"), hasSecret: true },
      credential("cred_router_empty", "openrouter", "api_key"),
      { ...credential("cred_router_sub", "openrouter", "subscription"), hasSecret: true },
    ]),
    connectors: connectors.service,
    native: {
      start: async (input) => {
        const started = controllableRun({ cwd: input.cwd, prompt: input.prompt, env: {} })
        natives.push({ input, run: started })
        return { ...started.handle, sessionId: input.resumeSessionId ?? "ses_native" }
      },
    },
    notify: (event) => events.push(event),
    warn: (_message, cause) => warnings.push(cause),
    registry,
  })
  /** Waits until the card's current run has recorded its end on the board. */
  const settled = async (cardId: string) => registry.get(cardId)?.finished
  return { root, board, connectors, natives, events, warnings, registry, settled }
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(LeverError)
  return error as LeverError
}

describe("card runs", () => {
  test("start creates the worktree, runs the agent as its credential and moves the card to in progress", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Add login", description: "Use OAuth", agent: claude })
    const started = await t.board.start(t.root, { id: card.id })

    expect(started.card.status).toBe("in_progress")
    expect(started.run).toMatchObject({ cardId: card.id, connector: "claude-code", credentialId: "cred_claude", state: "running" })
    expect(started.card.worktree?.branch).toBe(`lever/${card.id.slice(-8)}-add-login`)
    expect(await run(started.card.worktree!.path, ["symbolic-ref", "--short", "HEAD"])).toBe(started.card.worktree!.branch)
    expect(t.connectors.runs[0].state.input).toMatchObject({
      cwd: started.card.worktree!.path,
      prompt: "Add login\n\nUse OAuth",
      env: { LEVER_TEST_CREDENTIAL: "cred_claude" },
    })
    expect(t.events.at(-1)).toEqual({ scope: "board", root: t.root, cardId: card.id, runId: started.run.id })
  })

  test("streams entries to the log and the run file, then ends in review", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Stream", agent: claude })
    const started = await t.board.start(t.root, { id: card.id })
    const agent = t.connectors.runs[0]
    agent.emit({ type: "session", sessionId: "claude-session-1" })
    agent.emit({ type: "text", text: "Working" })

    const live = t.registry.get(card.id)!
    await until(() => live.entries.length === 2)
    const during = await t.board.log(t.root, { id: card.id })
    expect(during).toMatchObject({ runId: started.run.id, done: false })
    expect(during.entries.map((entry) => entry.event.type)).toEqual(["session", "text"])
    expect((await t.board.log(t.root, { id: card.id, after: 0 })).entries.map((entry) => entry.seq)).toEqual([1])

    agent.emit({ type: "result", ok: true, summary: "Done" })
    agent.end({ exitCode: 0, ok: true, agentSessionId: "claude-session-1" })
    await t.settled(card.id)

    const ended = (await t.board.get(t.root)).cards[0]
    expect(ended.status).toBe("in_review")
    expect(ended.runs[0]).toMatchObject({ state: "succeeded", exitCode: 0, agentSessionId: "claude-session-1" })
    expect(ended.runs[0].endedAt).toBeNumber()
    const after = await t.board.log(t.root, { id: card.id })
    expect(after.done).toBe(true)
    expect(after.entries.map((entry) => entry.event.type)).toEqual(["session", "text", "result"])
    expect((await Bun.file(runFile(started.run.id)).text()).trim().split("\n")).toHaveLength(3)
  })

  test("a run that ends without ok fails, and a card moved to done meanwhile stays done", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Fails", agent: claude })
    await t.board.start(t.root, { id: card.id })
    await t.board.move(t.root, { id: card.id, status: "done" })
    t.connectors.runs[0].end({ exitCode: 1, ok: false, error: "boom" })
    await t.settled(card.id)
    const ended = (await t.board.get(t.root)).cards[0]
    expect(ended.status).toBe("done")
    expect(ended.runs[0]).toMatchObject({ state: "failed", exitCode: 1, error: "boom" })
  })

  test("refuses start, follow-up and delete while a run is live", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Busy", agent: claude })
    await t.board.start(t.root, { id: card.id })
    expect((await rejection(t.board.start(t.root, { id: card.id }))).code).toBe("conflict")
    expect((await rejection(t.board.followUp(t.root, { id: card.id, prompt: "more" }))).code).toBe("conflict")
    expect((await rejection(t.board.remove(t.root, { id: card.id, removeWorktree: true }))).code).toBe("conflict")
    expect(t.connectors.runs).toHaveLength(1)
  })

  test("two concurrent starts of one card start one agent", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Race", agent: claude })
    const results = await Promise.allSettled([t.board.start(t.root, { id: card.id }), t.board.start(t.root, { id: card.id })])
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(t.connectors.runs).toHaveLength(1)
  })

  test("stop ends the run as stopped", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Stop me", agent: claude })
    await t.board.start(t.root, { id: card.id })
    const stopped = await t.board.stop(t.root, card.id)
    expect(t.connectors.runs[0].state.stopped).toBe(true)
    expect(stopped.status).toBe("in_review")
    expect(stopped.runs[0].state).toBe("stopped")
    expect(t.registry.busy(card.id)).toBe(false)
    // Stopping a card with nothing running is a no-op.
    expect((await t.board.stop(t.root, card.id)).runs).toHaveLength(1)
  })

  test("follow-up resumes the last run's agent session in the same worktree", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Follow", agent: claude })
    const first = await t.board.start(t.root, { id: card.id })
    t.connectors.runs[0].emit({ type: "session", sessionId: "claude-session-9" })
    t.connectors.runs[0].end({ exitCode: 0, ok: true })
    await t.settled(card.id)

    const second = await t.board.followUp(t.root, { id: card.id, prompt: "Now add tests" })
    expect(t.connectors.runs[1].state.input).toMatchObject({
      cwd: first.card.worktree!.path,
      prompt: "Now add tests",
      resumeSessionId: "claude-session-9",
    })
    expect(second.card.runs.map((candidate) => candidate.id)).toEqual([first.run.id, second.run.id])
    expect(second.card.status).toBe("in_progress")
  })

  test("follow-up is refused before a first run and after the agent changed", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Changed", agent: claude })
    expect((await rejection(t.board.followUp(t.root, { id: card.id, prompt: "x" }))).code).toBe("invalid")
    await t.board.start(t.root, { id: card.id })
    t.connectors.runs[0].end({ exitCode: 0, ok: true, agentSessionId: "s" })
    await t.settled(card.id)
    await t.board.update(t.root, { id: card.id, agent: { connector: "codex", credentialId: "cred_openai" } })
    expect((await rejection(t.board.followUp(t.root, { id: card.id, prompt: "x" }))).code).toBe("invalid")
  })

  test("validates the agent before creating a worktree", async () => {
    const t = await setup()
    const wrong = await t.board.create(t.root, { title: "Wrong", agent: { connector: "codex", credentialId: "cred_claude" } })
    expect((await rejection(t.board.start(t.root, { id: wrong.id }))).code).toBe("invalid")
    const missing = await t.board.create(t.root, { title: "Missing", agent: { connector: "claude-code", credentialId: "cred_gone" } })
    expect((await rejection(t.board.start(t.root, { id: missing.id }))).code).toBe("not_found")
    const none = await t.board.create(t.root, { title: "None", agent: { connector: "gemini" } })
    expect((await rejection(t.board.start(t.root, { id: none.id }))).code).toBe("invalid")
    expect((await t.board.get(t.root)).cards.every((candidate) => candidate.worktree === undefined)).toBe(true)
    expect(t.connectors.runs).toHaveLength(0)
    expect(t.registry.busy(wrong.id)).toBe(false)
  })

  test("the native OpenCode agent needs no credential and records its session", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Native", agent: { connector: "opencode", model: "anthropic/x" } })
    const started = await t.board.start(t.root, { id: card.id, prompt: "Do it" })
    expect(t.natives[0].input).toEqual({ cwd: started.card.worktree!.path, title: "Native", prompt: "Do it", resumeSessionId: undefined, model: "anthropic/x" })
    expect(started.run.opencodeSessionId).toBe("ses_native")
    t.natives[0].run.end({ exitCode: null, ok: true, agentSessionId: "ses_native" })
    await t.settled(card.id)
    await t.board.followUp(t.root, { id: card.id, prompt: "again" })
    expect(t.natives[1].input.resumeSessionId).toBe("ses_native")
  })

  test("the native OpenCode agent on an OpenRouter key runs on that credential's provider", async () => {
    const t = await setup()
    const agent = { connector: "opencode", credentialId: "cred_router", model: " anthropic/claude-sonnet-4.5 " } as const
    const card = await t.board.create(t.root, { title: "Routed", agent })
    const started = await t.board.start(t.root, { id: card.id, prompt: "Do it" })
    expect(t.natives[0].input).toEqual({
      cwd: started.card.worktree!.path,
      title: "Routed",
      prompt: "Do it",
      resumeSessionId: undefined,
      model: "lever-cred_router/anthropic/claude-sonnet-4.5",
    })
    expect(started.run).toMatchObject({ connector: "opencode", credentialId: "cred_router", opencodeSessionId: "ses_native" })
    // Nothing of the CLI path: no connector run, no spawn environment.
    expect(t.connectors.runs).toHaveLength(0)
    t.natives[0].run.end({ exitCode: null, ok: true, agentSessionId: "ses_native" })
    await t.settled(card.id)
    await t.board.followUp(t.root, { id: card.id, prompt: "again" })
    expect(t.natives[1].input).toMatchObject({ resumeSessionId: "ses_native", model: "lever-cred_router/anthropic/claude-sonnet-4.5" })
  })

  test("OpenCode on a credential needs an OpenRouter API key with a key stored, and an OpenRouter model", async () => {
    const t = await setup()
    const refused = [
      { agent: { connector: "opencode", credentialId: "cred_router" }, code: "invalid" },
      { agent: { connector: "opencode", credentialId: "cred_router", model: "  " }, code: "invalid" },
      { agent: { connector: "opencode", credentialId: "cred_claude", model: "anthropic/claude-sonnet-4.5" }, code: "invalid" },
      { agent: { connector: "opencode", credentialId: "cred_router_sub", model: "anthropic/claude-sonnet-4.5" }, code: "invalid" },
      { agent: { connector: "opencode", credentialId: "cred_router_empty", model: "anthropic/claude-sonnet-4.5" }, code: "invalid" },
      { agent: { connector: "opencode", credentialId: "cred_gone", model: "anthropic/claude-sonnet-4.5" }, code: "not_found" },
      // An OpenRouter key runs no CLI.
      { agent: { connector: "claude-code", credentialId: "cred_router" }, code: "invalid" },
    ] as const
    for (const input of refused) {
      const card = await t.board.create(t.root, { title: "Refused", agent: input.agent })
      expect([input.agent, (await rejection(t.board.start(t.root, { id: card.id }))).code]).toEqual([input.agent, input.code])
    }
    expect((await rejection(t.board.start(t.root, { id: (await t.board.create(t.root, { title: "x", agent: refused[0].agent })).id }))).message).toBe(
      "Pick an OpenRouter model for this card, such as anthropic/claude-sonnet-4.5",
    )
    expect((await t.board.get(t.root)).cards.every((candidate) => candidate.worktree === undefined)).toBe(true)
    expect(t.natives).toHaveLength(0)
    expect(t.connectors.runs).toHaveLength(0)
  })

  test("throttles change events while a run streams", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Chatty", agent: claude })
    await t.board.start(t.root, { id: card.id })
    const before = t.events.length
    const live = t.registry.get(card.id)!
    Array.from({ length: 50 }, (_, index) => t.connectors.runs[0].emit({ type: "text", text: `line ${index}` }))
    await until(() => live.entries.length === 50)
    // The first entry notifies at once; the rest of the burst waits for the trailing edge.
    expect(t.events.length - before).toBeLessThanOrEqual(2)
    t.connectors.runs[0].end({ exitCode: 0, ok: true })
    await t.settled(card.id)
    expect(t.events.length - before).toBeLessThanOrEqual(3)
  })

  test("a run left running by an earlier process is failed when the board loads", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Orphan", agent: claude })
    await t.board.start(t.root, { id: card.id })
    // A new process: same board file, empty registry.
    const restarted = BoardService.make({
      credentials: fakeCredentials([]),
      connectors: fakeConnectors().service,
      native: { start: async () => Promise.reject(new Error("unused")) },
      notify: () => undefined,
      warn: () => undefined,
      registry: BoardRuns.makeRegistry(),
    })
    const reloaded = (await restarted.get(t.root)).cards[0]
    expect(reloaded.status).toBe("in_review")
    expect(reloaded.runs[0]).toMatchObject({ state: "failed", error: BoardService.RESTARTED })
    expect(JSON.parse(await Bun.file(boardFile(t.root)).text()).cards[0].runs[0].state).toBe("failed")
  })

  test("a card started from inside its own worktree uses the repository's board", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Nested", agent: claude })
    const started = await t.board.start(t.root, { id: card.id })
    const fromWorktree = await t.board.get(started.card.worktree!.path)
    expect(fromWorktree.root).toBe(t.root)
    expect(fromWorktree.cards.map((candidate) => candidate.id)).toEqual([card.id])
  })

  test("a failing agent start releases the card", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Broken", agent: claude })
    t.connectors.service.start = async (): Promise<RunHandle> => {
      throw new LeverError("conflict", "claude is not installed")
    }
    expect((await rejection(t.board.start(t.root, { id: card.id }))).message).toBe("claude is not installed")
    expect(t.registry.busy(card.id)).toBe(false)
    const after = (await t.board.get(t.root)).cards[0]
    expect(after.status).toBe("todo")
    expect(after.runs).toEqual([])
  })

  test("delete removes the card, its worktree and its logs but keeps the branch", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Gone", agent: claude })
    const started = await t.board.start(t.root, { id: card.id })
    t.connectors.runs[0].emit({ type: "text", text: "x" })
    t.connectors.runs[0].end({ exitCode: 0, ok: true })
    await t.settled(card.id)
    expect(await t.board.remove(t.root, { id: card.id, removeWorktree: true })).toBe(true)
    expect((await t.board.get(t.root)).cards).toEqual([])
    expect(await BoardGit.exists(started.card.worktree!.path)).toBe(false)
    expect(await BoardGit.exists(runFile(started.run.id))).toBe(false)
    expect(await run(t.root, ["branch", "--list", started.card.worktree!.branch])).toContain(started.card.worktree!.branch)
  })

  test("diff reports the card worktree's changes", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Diff", agent: claude })
    expect((await rejection(t.board.diff(t.root, card.id))).code).toBe("not_found")
    const started = await t.board.start(t.root, { id: card.id })
    await fs.writeFile(path.join(started.card.worktree!.path, "change.txt"), "x\n")
    expect(await t.board.diff(t.root, card.id)).toEqual({ stat: "", files: ["?? change.txt"] })
  })
})
