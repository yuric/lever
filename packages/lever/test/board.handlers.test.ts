import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { LeverError } from "../src/contract.js"
import { makeHandlers, OPENCODE, type Services } from "../src/board/handlers.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { fakeConnectors, fakeCredentials, initRepo, isolatedHome, tempDir } from "./fixtures/board/helpers.js"

isolatedHome()

type Handlers = ReturnType<typeof makeHandlers>
// The server's call context builds a plain error value; the brand only exists at the type level.
const context = {
  error: (type: string, message: string, data?: unknown) => ({ type, message, data }),
} as unknown as Parameters<Handlers["board.get"]>[1]

function services(overrides: Partial<Services> = {}) {
  const events: BoardService.Changed[] = []
  const notify = (event: BoardService.Changed) => void events.push(event)
  const credentials = fakeCredentials([])
  const connectors = fakeConnectors().service
  const board = BoardService.make({
    credentials,
    connectors,
    native: { start: async () => Promise.reject(new Error("unused")) },
    notify,
    warn: () => undefined,
    registry: BoardRuns.makeRegistry(),
  })
  return { events, value: { board, credentials, connectors, notify, ...overrides } }
}

async function failure(effect: Effect.Effect<unknown, unknown>) {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) throw new Error("expected a failure")
  return exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : []))[0]
}

describe("lever RPC handlers", () => {
  test("a LeverError becomes the declared error of the same code, with git's stderr as detail", async () => {
    const handlers = makeHandlers(services().value, await tempDir("lever-not-a-repo-"))
    const error = await failure(handlers["board.get"]({}, context))
    expect(error).toMatchObject({ type: "invalid", data: { detail: expect.stringContaining("not a git repository") } })
    expect((error as { message: string }).message).toContain("is not inside a git repository")
  })

  test("every LeverError code maps through", async () => {
    const codes = ["not_found", "invalid", "conflict", "failed"] as const
    const results = await Promise.all(
      codes.map((code) => {
        const handlers = makeHandlers(
          services({
            credentials: {
              ...fakeCredentials([]),
              list: async () => {
                throw new LeverError(code, `boom ${code}`)
              },
            },
          }).value,
          "/",
        )
        return failure(handlers["credentials.list"]({}, context))
      }),
    )
    expect(results).toEqual(codes.map((code) => ({ type: code, message: `boom ${code}`, data: { detail: undefined } })))
  })

  test("anything unexpected is failed", async () => {
    const handlers = makeHandlers(
      services({
        connectors: {
          ...fakeConnectors().service,
          list: async () => {
            throw new TypeError("cannot read properties of undefined")
          },
        },
      }).value,
      "/",
    )
    expect(await failure(handlers["connectors.list"]({}, context))).toEqual({
      type: "failed",
      message: "cannot read properties of undefined",
      data: {},
    })
  })

  test("connectors.list adds the built-in OpenCode agent", async () => {
    const handlers = makeHandlers(services().value, "/")
    const result = await Effect.runPromise(handlers["connectors.list"]({}, context))
    expect(result.connectors[0]).toEqual(OPENCODE)
    expect(result.connectors.map((connector) => connector.id)).toEqual(["opencode", "claude-code", "codex", "gemini", "antigravity", "grok"])
  })

  test("credential mutations notify the credentials scope", async () => {
    const setup = services()
    const handlers = makeHandlers(setup.value, "/")
    const created = await Effect.runPromise(
      handlers["credentials.create"]({ provider: "anthropic", kind: "subscription", label: "Work" }, context),
    )
    expect(created.credential.provider).toBe("anthropic")
    expect(setup.events).toEqual([{ scope: "credentials" }])
  })

  test("board methods resolve the repository from the Location directory", async () => {
    const root = await initRepo()
    const setup = services()
    const handlers = makeHandlers(setup.value, root)
    const created = await Effect.runPromise(
      handlers["card.create"]({ title: "From RPC", agent: { connector: "opencode" } }, context),
    )
    const listed = await Effect.runPromise(handlers["board.get"]({}, context))
    expect(listed.board.root).toBe(root)
    expect(listed.board.cards.map((card) => card.id)).toEqual([created.card.id])
    expect(setup.events).toEqual([{ scope: "board", root, cardId: created.card.id, runId: undefined }])
  })
})
