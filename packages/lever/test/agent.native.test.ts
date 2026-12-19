import { describe, expect, test } from "bun:test"
import type { Agent } from "@opencode/schema/agent"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect, Exit } from "effect"
import { AgentNative } from "../src/agent/native.js"
import { AgentTools } from "../src/agent/tools.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { credential, fakeConnectors, fakeCredentials, initRepo, isolatedHome } from "./fixtures/board/helpers.js"

isolatedHome()

const context = {
  sessionID: "ses_chat" as Session.ID,
  agent: "build" as Agent.ID,
  messageID: "msg_1" as SessionMessage.ID,
  id: "call_1" as Tool.CallID,
}

async function setup() {
  const root = await initRepo()
  const connectors = fakeConnectors()
  const credentials = fakeCredentials([credential("cred_claude", "anthropic")])
  const board = BoardService.make({
    credentials,
    connectors: connectors.service,
    native: { start: async () => Promise.reject(new Error("unused")) },
    notify: () => undefined,
    warn: () => undefined,
    registry: BoardRuns.makeRegistry(),
  })
  const tools = AgentTools.make({ board, credentials, connectors: connectors.service })
  const tool = (name: string) => tools.find((candidate) => candidate.name === name)!
  /** Runs a tool the way OpenCode does, with a permission answer of `allow` or a rejection, recording each step. */
  const run = (name: string, input: unknown, answer: "allow" | "reject") => {
    const steps: string[] = []
    const asked: AgentNative.PermissionRequest[] = []
    const execute = AgentNative.execute(tool(name), {
      directory: () => Effect.sync(() => (steps.push("directory"), root)),
      assert: (request) => {
        steps.push("ask")
        asked.push(request)
        return answer === "allow" ? Effect.void : Effect.fail(new Tool.Error({ message: "The user rejected this" }))
      },
    })
    return Effect.runPromiseExit(execute(input, context)).then((exit) => ({ exit, steps, asked }))
  }
  return { root, board, tools, run }
}

describe("board tools in an OpenCode chat", () => {
  test("only the tools that start, stop or delete work ask first", async () => {
    const t = await setup()
    expect(t.tools.filter((tool) => tool.asks).map((tool) => tool.name)).toEqual([
      "card_delete",
      "card_start",
      "card_follow_up",
      "card_stop",
    ])
  })

  test("a read or a card edit runs without asking", async () => {
    const t = await setup()
    const created = await t.run("card_create", { title: "Fix login" }, "reject")
    expect(Exit.isSuccess(created.exit)).toBe(true)
    expect(created.steps).toEqual(["directory"])
    const board = await t.run("board", {}, "reject")
    expect(Exit.isSuccess(board.exit)).toBe(true)
    expect(board.asked).toEqual([])
  })

  test("delete asks OpenCode first, naming the tool and the card, and a rejection leaves the card alone", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Fix login", agent: { connector: "opencode" } })
    const input = { id: card.id, removeWorktree: true }

    const rejected = await t.run("card_delete", input, "reject")
    expect(rejected.steps).toEqual(["ask"])
    expect(rejected.asked).toEqual([
      {
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "lever_card_delete",
        resources: [card.id],
        save: ["*"],
        metadata: input,
      },
    ])
    expect(Exit.isFailure(rejected.exit)).toBe(true)
    expect(String(rejected.exit)).toContain("The user rejected this")
    expect((await t.board.get(t.root)).cards.map((each) => each.id)).toEqual([card.id])

    const allowed = await t.run("card_delete", input, "allow")
    expect(allowed.steps).toEqual(["ask", "directory"])
    expect(Exit.isSuccess(allowed.exit)).toBe(true)
    expect((await t.board.get(t.root)).cards).toEqual([])
  })

  test("a tool's own failure is a tool error carrying its JSON", async () => {
    const t = await setup()
    const result = await t.run("card_stop", { id: "card_missing" }, "allow")
    expect(result.steps).toEqual(["ask", "directory"])
    expect(Exit.isFailure(result.exit)).toBe(true)
    expect(String(result.exit)).toContain("not_found")
  })

  test("input without a card id asks for every card", async () => {
    const t = await setup()
    const request = AgentNative.permission(t.tools.find((tool) => tool.name === "card_start")!, undefined, context)
    expect(request).toMatchObject({ action: "lever_card_start", resources: ["*"], metadata: {} })
  })
})
