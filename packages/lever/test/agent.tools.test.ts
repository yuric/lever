import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import type { CredentialUsage, OpencodeUsage, UsageService } from "../src/contract.js"
import { AgentTools } from "../src/agent/tools.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { credential, fakeConnectors, fakeCredentials, initRepo, isolatedHome, tempDir, until } from "./fixtures/board/helpers.js"

isolatedHome()

const claude = { connector: "claude-code", credentialId: "cred_claude" } as const

async function setup(options: { usage?: UsageService } = {}) {
  const root = await initRepo()
  const registry = BoardRuns.makeRegistry()
  const connectors = fakeConnectors()
  const credentials = fakeCredentials([
    { ...credential("cred_claude", "anthropic"), accountEmail: "me@example.com", hasSecret: true, lastDetail: "probe said OK" },
    credential("cred_openai", "openai", "api_key"),
  ])
  const board = BoardService.make({
    credentials,
    connectors: connectors.service,
    native: { start: async () => Promise.reject(new Error("unused")) },
    notify: () => undefined,
    warn: () => undefined,
    registry,
  })
  const tools = AgentTools.make({ board, credentials, connectors: connectors.service, usage: options.usage })
  /** Calls a tool as an agent working in `directory` and returns its parsed JSON and whether it is an error. */
  const call = async (name: string, input: unknown, directory = root) => {
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`no tool ${name}`)
    const result = await AgentTools.invoke(tool, input, { directory })
    return { isError: result.isError, value: JSON.parse(result.text) }
  }
  const ok = async (name: string, input: unknown, directory = root) => {
    const result = await call(name, input, directory)
    expect(result).toMatchObject({ isError: false })
    return result.value
  }
  return { root, board, tools, call, ok, connectors, registry }
}

describe("agent tools", () => {
  test("one table with object input schemas; usage only when there is a usage service", async () => {
    const t = await setup()
    expect(t.tools.map((tool) => tool.name)).toEqual([
      "board",
      "card",
      "card_create",
      "card_update",
      "card_move",
      "card_delete",
      "card_start",
      "card_follow_up",
      "card_stop",
      "card_log",
      "card_diff",
      "connectors",
      "credentials",
    ])
    expect(t.tools.every((tool) => tool.inputSchema.type === "object" && tool.description.length > 0)).toBe(true)
    expect(t.tools.filter((tool) => tool.readOnly).map((tool) => tool.name)).toEqual(["board", "card", "card_log", "card_diff", "connectors", "credentials"])
    const start = t.tools.find((tool) => tool.name === "card_start")!.inputSchema
    expect(start).toMatchObject({ required: ["id"], properties: { agent: { type: "object", required: ["connector"] } } })
    expect(JSON.stringify(t.tools.map((tool) => tool.inputSchema))).not.toContain("$ref")

    const reading: CredentialUsage = { credentialId: "cred_claude", state: "ok", readAt: 1, limits: [], figures: [] }
    const routed: OpencodeUsage = {
      provider: "openrouter",
      label: "OpenRouter",
      source: "OPENROUTER_API_KEY",
      usage: { credentialId: "opencode:openrouter", state: "ok", readAt: 1, limits: [], figures: [{ label: "Credits used", value: "$1.00" }] },
    }
    const asked: string[] = []
    const usage: UsageService = {
      list: async (ids) => (asked.push(`list ${ids ?? "all"}`), [reading]),
      refresh: async (ids) => (asked.push(`refresh ${ids ?? "all"}`), [reading]),
      opencode: async (options) => (asked.push(`opencode ${options?.refresh ?? false}`), [routed]),
    }
    const withUsage = await setup({ usage })
    expect(withUsage.tools.at(-1)?.name).toBe("usage")
    // The credentials' readings, and the credit use of the OpenRouter key connected in OpenCode itself.
    expect(await withUsage.ok("usage", {})).toEqual({ usage: [reading], opencode: [routed] })
    await withUsage.ok("usage", { ids: ["cred_claude"], refresh: true })
    expect(asked).toEqual(["list all", "opencode false", "refresh cred_claude", "opencode true"])
  })

  test("the board lists cards by column and order with their latest run, and knows the caller's own card", async () => {
    const t = await setup()
    const later = (await t.ok("card_create", { title: "Later" })).card
    const now = (await t.ok("card_create", { title: "Now", agent: claude })).card
    const started = await t.ok("card_start", { id: now.id })
    const worktree = started.card.worktree.path

    const fromRoot = await t.ok("board", {})
    expect(fromRoot).toMatchObject({ root: t.root, baseBranch: "main", yourCardId: null })
    expect(fromRoot.cards).toEqual([
      { id: later.id, title: "Later", status: "todo", agent: { connector: "opencode" }, branch: null, latestRun: null },
      {
        id: now.id,
        title: "Now",
        status: "in_progress",
        agent: claude,
        branch: started.card.worktree.branch,
        latestRun: { id: started.run.id, state: "running", connector: "claude-code", startedAt: started.run.startedAt, endedAt: null, error: null },
      },
    ])
    // From inside the card's worktree, at any depth, the board is the repository's and the card is the caller's.
    await fs.mkdir(path.join(worktree, "src", "deep"), { recursive: true })
    expect(await t.ok("board", {}, worktree)).toMatchObject({ root: t.root, yourCardId: now.id })
    expect((await t.ok("board", {}, path.join(worktree, "src", "deep"))).yourCardId).toBe(now.id)
    expect(await t.ok("card", { id: now.id }, worktree)).toMatchObject({ yours: true, card: { id: now.id, runs: [{ id: started.run.id }] } })
    expect((await t.ok("card", { id: later.id }, worktree)).yours).toBe(false)
  })

  test("creates with OpenCode's agent by default, then updates and moves", async () => {
    const t = await setup()
    const created = (await t.ok("card_create", { title: "Plan", description: "Write it down", status: "in_review" })).card
    expect(created).toMatchObject({ title: "Plan", description: "Write it down", status: "in_review", agent: { connector: "opencode" } })
    const updated = (await t.ok("card_update", { id: created.id, title: "Plan v2", agent: { connector: "codex", credentialId: "cred_openai" } })).card
    expect(updated).toMatchObject({ title: "Plan v2", agent: { connector: "codex", credentialId: "cred_openai" } })
    const other = (await t.ok("card_create", { title: "Other" })).card
    expect((await t.ok("card_move", { id: created.id, status: "todo", before: other.id })).card).toMatchObject({ status: "todo", order: 0 })
  })

  test("refuses to delete or stop the caller's own card, and does both for any other", async () => {
    const t = await setup()
    const mine = (await t.ok("card_create", { title: "Mine", agent: claude })).card
    const theirs = (await t.ok("card_create", { title: "Theirs", agent: claude })).card
    const worktree = (await t.ok("card_start", { id: mine.id })).card.worktree.path
    await t.ok("card_start", { id: theirs.id })

    for (const name of ["card_stop", "card_delete"]) {
      const refused = await t.call(name, { id: mine.id }, worktree)
      expect(refused).toMatchObject({ isError: true, value: { error: { code: "conflict" } } })
      expect(refused.value.error.message).toContain("your own card")
    }
    expect(t.registry.busy(mine.id)).toBe(true)

    expect((await t.ok("card_stop", { id: theirs.id }, worktree)).card).toMatchObject({ status: "in_review", runs: [{ state: "stopped" }] })
    expect(await t.ok("card_delete", { id: theirs.id }, worktree)).toEqual({ deleted: true })
    expect((await t.ok("board", {})).cards.map((card: { id: string }) => card.id)).toEqual([mine.id])
  })

  test("start can pick the agent, which the card keeps; follow-up resumes it", async () => {
    const t = await setup()
    const card = (await t.ok("card_create", { title: "Port it" })).card
    const started = await t.ok("card_start", { id: card.id, prompt: "Port the parser", agent: claude })
    expect(started.run).toMatchObject({ connector: "claude-code", credentialId: "cred_claude", prompt: "Port the parser" })
    expect(started.card.agent).toEqual(claude)
    expect(t.connectors.runs[0].state.input).toMatchObject({ prompt: "Port the parser", env: { LEVER_TEST_CREDENTIAL: "cred_claude" } })

    t.connectors.runs[0].emit({ type: "session", sessionId: "claude-1" })
    t.connectors.runs[0].end({ exitCode: 0, ok: true, agentSessionId: "claude-1" })
    await t.registry.get(card.id)?.finished
    await t.ok("card_follow_up", { id: card.id, prompt: "Now the tests" })
    expect(t.connectors.runs[1].state.input).toMatchObject({ prompt: "Now the tests", resumeSessionId: "claude-1" })
    expect(await t.ok("card_diff", { id: card.id })).toEqual({ stat: "", files: [] })
  })

  test("the log returns its tail by default, pages after a seq, and says whether more is left", async () => {
    const t = await setup()
    const card = (await t.ok("card_create", { title: "Chatty", agent: claude })).card
    await t.ok("card_start", { id: card.id })
    const agent = t.connectors.runs[0]
    Array.from({ length: 5 }, (_, index) => agent.emit({ type: "text", text: `line ${index}` }))
    await until(() => (t.registry.get(card.id)?.entries.length ?? 0) === 5)

    const tail = await t.ok("card_log", { id: card.id, limit: 2 })
    expect(tail).toMatchObject({ done: false, more: true })
    expect(tail.entries.map((entry: { seq: number }) => entry.seq)).toEqual([3, 4])
    const page = await t.ok("card_log", { id: card.id, after: 0, limit: 2 })
    expect(page.entries.map((entry: { seq: number }) => entry.seq)).toEqual([1, 2])
    expect((await t.ok("card_log", { id: card.id, after: 2 })).more).toBe(false)
    expect((await t.ok("card_log", { id: card.id })).entries).toHaveLength(5)
  })

  test("lists connectors with OpenCode first, and credentials without secrets, paths or CLI output", async () => {
    const t = await setup()
    const connectors = (await t.ok("connectors", {})).connectors
    expect(connectors.map((connector: { id: string }) => connector.id)).toEqual(["opencode", "claude-code", "codex", "gemini", "antigravity", "grok"])
    // OpenCode's own agent takes no credential: it runs on the providers connected in OpenCode itself.
    expect(connectors[0]).toEqual({ id: "opencode", label: "OpenCode", installed: true, kinds: [] })
    expect((await t.ok("credentials", {})).credentials).toEqual([
      { id: "cred_claude", provider: "anthropic", kind: "subscription", label: "cred_claude", status: "active", email: "me@example.com" },
      { id: "cred_openai", provider: "openai", kind: "api_key", label: "cred_openai", status: "active", email: null },
    ])
    expect(t.tools.some((tool) => /secret|login|verify/.test(tool.name))).toBe(false)
  })

  test("bad arguments and service failures come back as errors with their code", async () => {
    const t = await setup()
    const card = (await t.ok("card_create", { title: "Here" })).card
    expect(await t.call("card_move", { id: card.id, status: "later" })).toMatchObject({ isError: true, value: { error: { code: "invalid" } } })
    expect(await t.call("card_create", {})).toMatchObject({ isError: true, value: { error: { code: "invalid" } } })
    expect(await t.call("card_log", { id: card.id, limit: 0 })).toMatchObject({ isError: true, value: { error: { code: "invalid" } } })
    expect(await t.call("card", { id: "card_missing" })).toMatchObject({ isError: true, value: { error: { code: "not_found" } } })
    const outside = await t.call("board", {}, await tempDir("lever-not-a-repo-"))
    expect(outside).toMatchObject({ isError: true, value: { error: { code: "invalid", detail: expect.stringContaining("not a git repository") } } })
    // Connector and credential tools need no repository.
    expect((await t.call("credentials", undefined, "/")).isError).toBe(false)
  })
})
