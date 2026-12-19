import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { type AgentChoice, LeverError, type McpServer } from "../src/contract.js"
import type { CommandResult, CommandRunner } from "../src/credential/system.js"
import { gemini } from "../src/connector/gemini.js"
import { runMcpFile, runsRoot } from "../src/paths.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { credential, fakeConnectors, fakeCredentials, initRepo, isolatedHome, run } from "./fixtures/board/helpers.js"

isolatedHome()

async function setup() {
  const root = await initRepo()
  const events: BoardService.Changed[] = []
  const board = BoardService.make({
    credentials: fakeCredentials([]),
    connectors: fakeConnectors().service,
    native: { start: async () => Promise.reject(new Error("unused")) },
    notify: (event) => events.push(event),
    warn: () => undefined,
    registry: BoardRuns.makeRegistry(),
  })
  return { root, board, events }
}

const agent = { connector: "opencode" } as const

async function code(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(LeverError)
  return (error as LeverError).code
}

describe("board cards", () => {
  test("a new board belongs to the repository and starts from its current branch", async () => {
    const t = await setup()
    await run(t.root, ["checkout", "--quiet", "-b", "trunk"])
    expect(await t.board.get(t.root)).toEqual({ root: t.root, baseBranch: "trunk", cards: [] })
  })

  test("creates cards at the end of their column and notifies the board", async () => {
    const t = await setup()
    const first = await t.board.create(t.root, { title: "  First  ", agent })
    const second = await t.board.create(t.root, { title: "Second", description: "more", agent })
    const review = await t.board.create(t.root, { title: "Review", agent, status: "in_review" })
    expect([first.title, first.description, first.status, first.order]).toEqual(["First", "", "todo", 0])
    expect([second.order, review.order, review.status]).toEqual([1, 0, "in_review"])
    expect(first.id).toMatch(/^card_[a-z2-7]{12}$/)
    expect(t.events).toEqual([first, second, review].map((card) => ({ scope: "board", root: t.root, cardId: card.id, runId: undefined })))
  })

  test("refuses an empty title", async () => {
    const t = await setup()
    expect(await code(t.board.create(t.root, { title: "   ", agent }))).toBe("invalid")
    const card = await t.board.create(t.root, { title: "Ok", agent })
    expect(await code(t.board.update(t.root, { id: card.id, title: "" }))).toBe("invalid")
  })

  test("updates title, description and agent", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Old", agent })
    const updated = await t.board.update(t.root, {
      id: card.id,
      title: "New",
      description: "Details",
      agent: { connector: "claude-code", credentialId: "cred_x" },
    })
    expect(updated).toMatchObject({ title: "New", description: "Details", agent: { connector: "claude-code", credentialId: "cred_x" } })
    expect((await t.board.get(t.root)).cards[0].title).toBe("New")
    expect(t.events.at(-1)).toMatchObject({ scope: "board", cardId: card.id })
  })

  test("moves before a card or to the end of a column", async () => {
    const t = await setup()
    const a = await t.board.create(t.root, { title: "A", agent })
    const b = await t.board.create(t.root, { title: "B", agent })
    const c = await t.board.create(t.root, { title: "C", agent })
    await t.board.move(t.root, { id: c.id, status: "todo", before: a.id })
    await t.board.move(t.root, { id: a.id, status: "in_progress" })
    const order = (cards: Awaited<ReturnType<typeof t.board.get>>["cards"], status: string) =>
      cards.filter((card) => card.status === status).sort((x, y) => x.order - y.order).map((card) => card.title)
    const board = await t.board.get(t.root)
    expect(order(board.cards, "todo")).toEqual(["C", "B"])
    expect(order(board.cards, "in_progress")).toEqual(["A"])
    expect(await code(t.board.move(t.root, { id: b.id, status: "done", before: c.id }))).toBe("invalid")
    expect(await code(t.board.move(t.root, { id: "card_missing", status: "done" }))).toBe("not_found")
  })

  test("deletes a card", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Delete me", agent })
    expect(await t.board.remove(t.root, { id: card.id, removeWorktree: true })).toBe(true)
    expect((await t.board.get(t.root)).cards).toEqual([])
    expect(await code(t.board.remove(t.root, { id: card.id, removeWorktree: false }))).toBe("not_found")
  })

  test("sets the base branch only to something that exists", async () => {
    const t = await setup()
    await run(t.root, ["branch", "release"])
    expect((await t.board.setBase(t.root, "release")).baseBranch).toBe("release")
    expect(await code(t.board.setBase(t.root, "nope"))).toBe("invalid")
    expect((await t.board.get(t.root)).baseBranch).toBe("release")
  })

  test("log of a card that never ran is not found", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Idle", agent })
    expect(await code(t.board.log(t.root, { id: card.id }))).toBe("not_found")
  })
})

describe("board tools for CLI runs", () => {
  const mcp: McpServer = { name: "lever", command: "/opt/lever/bin/lever", args: ["board", "mcp", "--home", "/h"], env: {} }
  const claude: AgentChoice = { connector: "claude-code", credentialId: "cred_claude" }
  const geminiAgent = (credentialId: string): AgentChoice => ({ connector: "gemini", credentialId })
  const ok: CommandResult = { stdout: "added", stderr: "", exitCode: 0, timedOut: false, missing: false }

  /** A board whose Gemini registers through `mcpRegister`, with `outcomes` as what each `mcp add` returns in turn. */
  async function tools(options: { mcp?: McpServer; outcomes?: Array<CommandResult | Error>; start?: () => Promise<never> } = {}) {
    const root = await initRepo()
    const connectors = fakeConnectors({ gemini: { mcpRegister: gemini.mcpRegister } })
    const registrations: Array<Parameters<CommandRunner>> = []
    const warnings: string[] = []
    const outcomes = [...(options.outcomes ?? [])]
    const registry = BoardRuns.makeRegistry()
    const board = BoardService.make({
      credentials: fakeCredentials([credential("cred_claude", "anthropic"), credential("cred_g1", "google", "api_key"), credential("cred_g2", "google", "api_key")]),
      connectors: options.start ? { ...connectors.service, start: options.start } : connectors.service,
      native: { start: async () => Promise.reject(new Error("unused")) },
      notify: () => undefined,
      warn: (message) => warnings.push(message),
      registry,
      mcp: options.mcp,
      run: async (...call) => {
        registrations.push(call)
        const outcome = outcomes.shift() ?? ok
        if (outcome instanceof Error) throw outcome
        return outcome
      },
    })
    /** Starts a card for `agent` and ends its run once the test has looked at it. */
    const runCard = async (agent: AgentChoice) => {
      const card = await board.create(root, { title: "Work", agent })
      const started = await board.start(root, { id: card.id })
      const fake = connectors.runs.at(-1)!
      return {
        run: started.run,
        input: fake.state.input,
        end: async () => {
          fake.end({ exitCode: 0, ok: true })
          await registry.get(card.id)?.finished
        },
      }
    }
    return { root, board, registrations, warnings, runCard }
  }

  test("Claude Code gets a per-run MCP config file, owner-only, removed when the run ends", async () => {
    const t = await tools({ mcp })
    const started = await t.runCard(claude)
    const file = runMcpFile(started.run.id)
    expect(started.input.mcp).toEqual({ ...mcp, configFile: file })
    expect(await Bun.file(file).json()).toEqual({ mcpServers: { lever: { command: mcp.command, args: mcp.args, env: {} } } })
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    await started.end()
    expect(await Bun.file(file).exists()).toBe(false)
    expect(t.registrations).toEqual([])
  })

  test("a run that fails to start leaves no config file behind", async () => {
    const t = await tools({ mcp, start: () => Promise.reject(new LeverError("failed", "spawn failed")) })
    const card = await t.board.create(t.root, { title: "Work", agent: claude })
    expect(await code(t.board.start(t.root, { id: card.id }))).toBe("failed")
    expect((await fs.readdir(runsRoot())).filter((name) => name.endsWith(".mcp.json"))).toEqual([])
  })

  test("Gemini registers the server once per credential, as that credential, and runs with it", async () => {
    const t = await tools({ mcp })
    const first = await t.runCard(geminiAgent("cred_g1"))
    expect(first.input.mcp).toEqual(mcp)
    await first.end()
    await (await t.runCard(geminiAgent("cred_g1"))).end()
    await (await t.runCard(geminiAgent("cred_g2"))).end()
    expect(t.registrations).toEqual([
      [["gemini", ...gemini.mcpRegister!(mcp)], { env: { LEVER_TEST_CREDENTIAL: "cred_g1" }, timeoutMs: 20_000 }],
      [["gemini", ...gemini.mcpRegister!(mcp)], { env: { LEVER_TEST_CREDENTIAL: "cred_g2" }, timeoutMs: 20_000 }],
    ])
    expect(await fs.readdir(runsRoot()).then((names) => names.filter((name) => name.endsWith(".mcp.json")))).toEqual([])
  })

  test("a failed registration warns without the CLI's output, runs without the tools, and is tried again", async () => {
    const failed = (result: Partial<CommandResult>): CommandResult => ({ ...ok, stdout: "sk-secret-echo", ...result })
    const t = await tools({
      mcp,
      outcomes: [failed({ exitCode: 2 }), failed({ exitCode: null, timedOut: true }), failed({ exitCode: null, missing: true }), new Error("spawn EACCES")],
    })
    const given = async () => {
      const started = await t.runCard(geminiAgent("cred_g1"))
      await started.end()
      return started.input.mcp
    }
    expect([await given(), await given(), await given(), await given()]).toEqual([undefined, undefined, undefined, undefined])
    expect(t.registrations).toHaveLength(4)
    expect(t.warnings.map((warning) => warning.match(/\((.*)\)/)?.[1])).toEqual(["exit 2", "timed out", "not installed", "spawn EACCES"])
    expect(t.warnings.join("\n")).not.toContain("sk-secret-echo")
    // The next one works, and the tools are back.
    expect((await t.runCard(geminiAgent("cred_g1"))).input.mcp).toEqual(mcp)
  })

  test("without Lever's MCP server, runs get no board tools and nothing is registered", async () => {
    const t = await tools()
    expect((await t.runCard(claude)).input.mcp).toBeUndefined()
    expect((await t.runCard(geminiAgent("cred_g1"))).input.mcp).toBeUndefined()
    expect(t.registrations).toEqual([])
  })
})
