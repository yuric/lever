import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { LeverError } from "../src/contract.js"
import { makeHandlers, OPENCODE, type Services } from "../src/board/handlers.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { makeCredentialService } from "../src/credential/index.js"
import { OpenRouterProvider } from "../src/openrouter/provider.js"
import { makeUsageService } from "../src/usage/index.js"
import { fakeConnectors, fakeCredentials, initRepo, isolatedHome, tempDir } from "./fixtures/board/helpers.js"
import { fakeRunner } from "./fixtures/credential/helpers.js"
import { fakeOpenRouter, reply } from "./fixtures/openrouter/helpers.js"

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
  const usage = { list: async () => [], refresh: async () => [] }
  return { events, value: { board, credentials, connectors, usage, notify, ...overrides } }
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

  test("connectors.list adds the built-in OpenCode agent, which also runs on an OpenRouter API key", async () => {
    const handlers = makeHandlers(services().value, "/")
    const result = await Effect.runPromise(handlers["connectors.list"]({}, context))
    expect(result.connectors[0]).toEqual({ id: "opencode", label: "OpenCode", provider: "openrouter", installed: true, kinds: ["api_key"] })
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

  test("credentials.usage lists stored readings, and reads now only when asked to refresh", async () => {
    const calls: string[] = []
    const reading = (credentialId: string) => ({ credentialId, state: "unsupported" as const, readAt: 1, limits: [], figures: [] })
    const usage = {
      list: async (ids?: readonly string[]) => (calls.push(`list ${ids}`), [reading("stored")]),
      refresh: async (ids?: readonly string[]) => (calls.push(`refresh ${ids}`), [reading("fresh")]),
    }
    const handlers = makeHandlers(services({ usage }).value, "/")
    const listed = await Effect.runPromise(handlers["credentials.usage"]({ ids: ["a"] }, context))
    const refreshed = await Effect.runPromise(handlers["credentials.usage"]({ ids: ["a", "b"], refresh: true }, context))
    expect(listed.usage.map((u) => u.credentialId)).toEqual(["stored"])
    expect(refreshed.usage.map((u) => u.credentialId)).toEqual(["fresh"])
    expect(calls).toEqual(["list a", "refresh a,b"])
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

describe("an OpenRouter key over RPC", () => {
  const endpoint = fakeOpenRouter()
  const KEY = "sk-or-v1-lever-fake-not-a-key"
  const OTHER = "sk-or-v1-lever-second-fake"

  test("a create, rename or delete refreshes OpenCode's providers, and the key is in no answer or event", async () => {
    const credentials = makeCredentialService({ run: fakeRunner({}).run, platform: "linux", openrouterURL: endpoint.url })
    const reloads: string[] = []
    const providers = OpenRouterProvider.make({ credentials, reload: () => void reloads.push("reload"), warn: () => undefined })
    const refreshes: Promise<void>[] = []
    const base = services({ credentials })
    // As index.ts wires it: a notification of the credentials scope refreshes the providers.
    const notify = (event: BoardService.Changed) => {
      base.events.push(event)
      if (event.scope === "credentials") refreshes.push(providers.refresh())
    }
    const usage = makeUsageService({ credentials, connectors: base.value.connectors, notify, warn: () => undefined, openrouterURL: endpoint.url })
    const handlers = makeHandlers({ ...base.value, credentials, usage, notify }, "/")
    const settled = async <A>(effect: Effect.Effect<A, unknown>) => {
      const answer = await Effect.runPromise(effect)
      await Promise.all(refreshes.splice(0))
      return answer
    }
    endpoint.reply = await reply("key-limited")

    const created = await settled(handlers["credentials.create"]({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY }, context))
    const id = created.credential.id
    expect(reloads).toHaveLength(1)
    const answers: unknown[] = [
      created,
      await settled(handlers["credentials.list"]({}, context)),
      await settled(handlers["credentials.verify"]({ id }, context)),
      await settled(handlers["credentials.usage"]({ ids: [id], refresh: true }, context)),
      await settled(handlers["connectors.list"]({}, context)),
    ]
    expect(reloads).toHaveLength(1)
    // A new key changes nothing registered (the request hook reads the key), so only the rename reloads.
    answers.push(await settled(handlers["credentials.setSecret"]({ id, secret: OTHER }, context)))
    expect(reloads).toHaveLength(1)
    answers.push(await settled(handlers["credentials.rename"]({ id, label: "Personal" }, context)))
    expect(reloads).toHaveLength(2)
    answers.push(await settled(handlers["credentials.delete"]({ id }, context)))
    expect(reloads).toHaveLength(3)

    expect(answers[2]).toMatchObject({ ok: true, credential: { status: "active" } })
    expect(answers[3]).toMatchObject({ usage: [{ credentialId: id, state: "ok" }] })
    // OpenRouter saw both keys; nothing Lever answered or published holds either.
    expect(endpoint.requests.map((request) => request.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`])
    const published = JSON.stringify({ answers, events: base.events })
    expect(published).not.toContain(KEY)
    expect(published).not.toContain(OTHER)
  })
})
