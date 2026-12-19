/**
 * The credit use of the OpenRouter key connected in OpenCode itself: the usage service against a fake of OpenCode's
 * connections (OpencodeKeys) and a local stand-in for OpenRouter's key endpoint; and the lookup behind OpencodeKeys
 * (usage/opencode.ts) against a fake plugin context, in OpenCode's own order. No key here is real.
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import type { ConnectorService, Credential, OpencodeKey } from "../src/contract.js"
import { LeverPaths } from "../src/paths.js"
import { makeUsageService, OPENCODE_OPENROUTER, STALE_MS } from "../src/usage/index.js"
import { OpencodeConnection } from "../src/usage/opencode.js"
import { credential, fakeConnectors, fakeCredentials, isolatedHome, until } from "./fixtures/board/helpers.js"
import { fakeOpenRouter, reply } from "./fixtures/openrouter/helpers.js"

isolatedHome()
const endpoint = fakeOpenRouter()

const KEY = "sk-or-v1-lever-fake-opencode-key"
const OTHER = "sk-or-v1-lever-fake-other-key"
const work: OpencodeKey = { key: KEY, source: "Work", connection: "credential:cred_work" }
const fromEnv: OpencodeKey = { key: OTHER, source: "OPENROUTER_API_KEY", connection: "env:OPENROUTER_API_KEY" }
const base = { provider: "openrouter", label: "OpenRouter" } as const

/** CLIs that are "installed", for the one test that stores a credential's reading beside OpenCode's. */
function installed(): ConnectorService {
  const fake = fakeConnectors().service
  return { ...fake, get: (id) => ({ ...fake.get(id), detect: async () => ({ installed: true, path: "/bin/true", version: "1" }) }) }
}

function setup(options: { now?: () => number; timeoutMs?: number; credentials?: Credential[]; keys?: boolean } = {}) {
  const events: unknown[] = []
  const warnings: string[] = []
  const state = { active: work as OpencodeKey | undefined, lookup: undefined as Error | undefined }
  const service = makeUsageService({
    credentials: fakeCredentials(options.credentials ?? []),
    connectors: installed(),
    notify: (event) => void events.push(event),
    warn: (message) => void warnings.push(message),
    opencodeKeys:
      options.keys === false
        ? undefined
        : {
            openrouter: async () => {
              if (state.lookup) throw state.lookup
              return state.active
            },
          },
    now: options.now,
    timeoutMs: options.timeoutMs,
    openrouterURL: endpoint.url,
    run: async () => ({ state: "ok", plan: "Max", limits: [], figures: [] }),
  })
  /** OpenRouter's entry of `opencode()`: read now with `refresh`, otherwise the stored reading. */
  const read = async (refresh = false) => (await service.opencode({ refresh }))[0]!
  return { service, events, warnings, state, read }
}

const stored = async () => (await Bun.file(LeverPaths.usageFile()).json()).usage as { credentialId: string; connection?: string }[]
const authorizations = () => endpoint.requests.map((request) => request.authorization)

describe("the OpenRouter key connected in OpenCode", () => {
  test("not connected: the provider alone, no source and no usage, and nothing is asked of OpenRouter", async () => {
    const t = setup()
    t.state.active = undefined
    expect(await t.service.opencode()).toEqual([base])
    expect(await t.service.opencode({ refresh: true })).toEqual([base])
    // Without OpenCode's connections wired in, the same.
    expect(await setup({ keys: false }).service.opencode({ refresh: true })).toEqual([base])
    expect(endpoint.requests).toEqual([])
  })

  test("limited, unlimited and free-tier keys read at the key endpoint with OpenCode's key, under its source", async () => {
    const t = setup()
    endpoint.reply = await reply("key-limited")
    expect(await t.read(true)).toEqual({
      ...base,
      source: "Work",
      usage: {
        credentialId: OPENCODE_OPENROUTER,
        state: "ok",
        readAt: expect.any(Number),
        limits: [{ label: "Credit limit", window: "spend", percent: 12.5 }],
        figures: [
          { label: "Credits used", value: "$12.50" },
          { label: "Credits remaining", value: "$87.50" },
        ],
      },
    })
    expect(endpoint.requests).toEqual([{ method: "GET", path: "/api/v1/key", authorization: `Bearer ${KEY}` }])

    endpoint.reply = await reply("key-unlimited")
    expect((await t.read(true)).usage).toMatchObject({ state: "ok", limits: [], figures: [{ label: "Credits used", value: "$12.50" }] })
    endpoint.reply = await reply("key-free-tier")
    expect((await t.read(true)).usage).toMatchObject({ state: "ok", plan: "Free tier", figures: [{ label: "Credits used", value: "$0.00" }] })
    // The last reading is the stored one: listed without another request, and without the connection it came from.
    const listed = await t.read()
    expect(listed.usage).toMatchObject({ state: "ok", plan: "Free tier" })
    expect(listed.usage).not.toHaveProperty("connection")
    expect(endpoint.requests).toHaveLength(3)
    expect(await stored()).toEqual([expect.objectContaining({ credentialId: OPENCODE_OPENROUTER, connection: "credential:cred_work" })])
    expect(t.events).toEqual([])
  })

  test("a connection that is not an API key (OAuth) is unsupported, with nothing sent anywhere", async () => {
    const t = setup()
    t.state.active = { key: undefined, source: "Signed in", connection: "credential:cred_oauth" }
    for (const refresh of [false, true])
      expect(await t.service.opencode({ refresh })).toEqual([
        {
          ...base,
          source: "Signed in",
          usage: {
            credentialId: OPENCODE_OPENROUTER,
            state: "unsupported",
            readAt: expect.any(Number),
            limits: [],
            figures: [],
            detail: "OpenCode's OpenRouter connection is not an API key; OpenRouter reports credit use for API keys only.",
          },
        },
      ])
    expect(endpoint.requests).toEqual([])
  })

  test("a key OpenRouter refuses (401 or 403) is signed out", async () => {
    const t = setup()
    endpoint.reply = await reply("key-unauthorized")
    expect(await t.read(true)).toMatchObject({
      source: "Work",
      usage: { state: "signed_out", detail: "OpenRouter refused this key (HTTP 401).", limits: [], figures: [] },
    })
    endpoint.reply = { status: 403, body: { error: { code: 403, message: "Forbidden" } } }
    expect((await t.read(true)).usage).toMatchObject({ state: "signed_out", detail: "OpenRouter refused this key (HTTP 403)." })
  })

  test("a 5xx or a timeout keeps the last good figures and their age; a definite answer replaces them", async () => {
    let clock = 1_000_000
    const t = setup({ now: () => clock, timeoutMs: 200 })
    endpoint.reply = { status: 502 }
    expect((await t.read(true)).usage).toMatchObject({
      state: "unavailable",
      detail: "OpenRouter usage could not be read: OpenRouter answered HTTP 502.",
      limits: [],
    })
    endpoint.reply = await reply("key-limited")
    const good = (await t.read(true)).usage!
    clock += 60_000
    endpoint.reply = { status: 502 }
    expect((await t.read(true)).usage).toEqual({
      ...good,
      detail: "OpenRouter usage could not be read: OpenRouter answered HTTP 502.",
    })
    endpoint.reply = "hang"
    expect((await t.read(true)).usage).toMatchObject({
      state: "ok",
      readAt: 1_000_000,
      detail: "OpenRouter usage could not be read: OpenRouter did not answer within 0.2s.",
      limits: [{ percent: 12.5 }],
    })
    endpoint.reply = await reply("key-unauthorized")
    expect((await t.read(true)).usage).toMatchObject({ state: "signed_out", limits: [], figures: [] })
  })

  test("a stale reading is listed and re-read in the background once; the page is told when it is stored", async () => {
    let clock = 1_000_000
    const t = setup({ now: () => clock })
    endpoint.reply = await reply("key-limited")
    // Nothing stored yet: connected, no figures, and a read starts.
    expect(await t.service.opencode()).toEqual([{ ...base, source: "Work" }])
    await until(() => t.events.length === 1)
    expect(t.events).toEqual([{ scope: "credentials" }])
    const first = (await t.read()).usage!
    expect(first).toMatchObject({ state: "ok", readAt: 1_000_000 })

    clock += STALE_MS - 1
    await t.service.opencode()
    expect(endpoint.requests).toHaveLength(1)
    clock += 2
    endpoint.reply = { status: 502 }
    expect((await t.read()).usage).toEqual(first)
    await t.service.opencode()
    await until(() => t.events.length === 2)
    // Tried once: a failing endpoint is not asked again on every list, and the good figures stay.
    expect((await t.read()).usage).toMatchObject({ state: "ok", readAt: 1_000_000, detail: expect.stringContaining("HTTP 502") })
    await Bun.sleep(50)
    expect(endpoint.requests).toHaveLength(2)
  })

  test("a switched connection is another key: the old figures are not shown for it, and it is read in the background", async () => {
    const t = setup()
    endpoint.reply = await reply("key-limited")
    await t.service.opencode({ refresh: true })
    expect(await t.read()).toMatchObject({ source: "Work", usage: { limits: [{ percent: 12.5 }] } })

    t.state.active = fromEnv
    endpoint.reply = await reply("key-unlimited")
    expect(await t.service.opencode()).toEqual([{ ...base, source: "OPENROUTER_API_KEY" }])
    await until(() => t.events.length === 1)
    expect(await t.read()).toMatchObject({
      source: "OPENROUTER_API_KEY",
      usage: { state: "ok", limits: [], figures: [{ label: "Credits used", value: "$12.50" }] },
    })
    expect(authorizations()).toEqual([`Bearer ${KEY}`, `Bearer ${OTHER}`])
    expect(await stored()).toEqual([expect.objectContaining({ connection: "env:OPENROUTER_API_KEY" })])

    // A failed read of the new key never brings back the old key's figures.
    t.state.active = work
    endpoint.reply = { status: 502 }
    expect((await t.read(true)).usage).toMatchObject({ state: "unavailable", limits: [], figures: [] })
  })

  test("a lookup OpenCode cannot answer is unavailable, never a crash, and keeps the last good figures", async () => {
    const t = setup()
    t.state.lookup = new Error("the Location closed")
    expect(await t.service.opencode({ refresh: true })).toEqual([
      {
        ...base,
        source: "OpenCode",
        usage: {
          credentialId: OPENCODE_OPENROUTER,
          state: "unavailable",
          readAt: expect.any(Number),
          limits: [],
          figures: [],
          detail: "Could not ask OpenCode for its OpenRouter key: the Location closed",
        },
      },
    ])
    t.state.lookup = undefined
    endpoint.reply = await reply("key-limited")
    const good = (await t.read(true)).usage!
    t.state.lookup = new Error("the Location closed")
    expect((await t.read()).usage).toEqual({ ...good, detail: "Could not ask OpenCode for its OpenRouter key: the Location closed" })
    expect(t.warnings).toEqual(["could not ask OpenCode for its OpenRouter key", "could not ask OpenCode for its OpenRouter key"])
    expect(endpoint.requests).toHaveLength(1)
  })

  test("a credential's reading and OpenCode's are stored side by side; neither drops the other", async () => {
    const claude = credential("cred_claude", "anthropic")
    const t = setup({ credentials: [claude] })
    endpoint.reply = await reply("key-limited")
    await t.service.opencode({ refresh: true })
    await t.service.refresh()
    await t.service.opencode({ refresh: true })
    expect((await stored()).map((usage) => usage.credentialId).sort()).toEqual([claude.id, OPENCODE_OPENROUTER].sort())
    // The credentials' own list never includes OpenCode's reading.
    expect((await t.service.list()).map((usage) => usage.credentialId)).toEqual([claude.id])
  })

  test("the key is in no stored reading, event or answer", async () => {
    let clock = 1_000_000
    const t = setup({ now: () => clock })
    const answers: unknown[] = []
    for (const [name, refresh] of [["key-limited", true], ["key-daily-limit", false], ["key-unauthorized", true]] as const) {
      endpoint.reply = await reply(name)
      clock += STALE_MS + 1
      answers.push(await t.service.opencode({ refresh }))
      await until(() => refresh || t.events.length > 0)
    }
    t.state.active = fromEnv
    endpoint.reply = { status: 500 }
    answers.push(await t.service.opencode({ refresh: true }))
    expect(authorizations()).toContain(`Bearer ${KEY}`)
    expect(authorizations()).toContain(`Bearer ${OTHER}`)
    const published = JSON.stringify({ answers, events: t.events, warnings: t.warnings, file: await Bun.file(LeverPaths.usageFile()).text() })
    expect(published).not.toContain(KEY)
    expect(published).not.toContain(OTHER)
  })
})

describe("finding OpenCode's OpenRouter key", () => {
  type Connection = { type: "credential"; id: string; label: string; method: "key" | "oauth" | "external" } | { type: "env"; name: string }
  type Value = { type: "key"; key: string } | { type: "oauth"; access: string } | undefined

  /** A plugin context with one active connection, a resolver and the openrouter provider's settings. */
  function host(options: {
    active?: Connection
    resolve?: (connection: Connection) => Effect.Effect<Value, unknown>
    settings?: Record<string, unknown> | "missing"
  }) {
    const resolved: Connection[] = []
    const fake = {
      integration: {
        connection: {
          active: (integrationID: string) => Effect.succeed(integrationID === "openrouter" ? options.active : undefined),
          resolve: (connection: Connection) => {
            resolved.push(connection)
            return options.resolve ? options.resolve(connection) : Effect.succeed(undefined)
          },
        },
      },
      provider: {
        get: (input: { providerID: string }) =>
          options.settings === "missing" || input.providerID !== "openrouter"
            ? Effect.fail(new Error(`Provider not found: ${input.providerID}`))
            : Effect.succeed({ location: {}, data: { id: "openrouter", settings: options.settings } }),
      },
    }
    return { host: fake as unknown as OpencodeConnection.Host, resolved }
  }
  const find = (fake: OpencodeConnection.Host) => Effect.runPromise(OpencodeConnection.openrouter(fake))
  const saved: Connection = { type: "credential", id: "cred_1", label: "Work", method: "key" }
  const env: Connection = { type: "env", name: "OPENROUTER_API_KEY" }
  const config = { apiKey: "sk-or-v1-from-config", baseURL: "http://127.0.0.1:1/api/v1" }

  test("a key saved in Settings → Providers comes first, over a configured key", async () => {
    const { host: fake, resolved } = host({ active: saved, resolve: () => Effect.succeed({ type: "key", key: KEY }), settings: config })
    expect(await find(fake)).toEqual({ key: KEY, source: "Work", connection: "credential:cred_1" })
    expect(resolved).toEqual([saved])
  })

  test("an env var connection gives its key, named by the variable", async () => {
    const { host: fake } = host({ active: env, resolve: () => Effect.succeed({ type: "key", key: OTHER }), settings: config })
    expect(await find(fake)).toEqual({ key: OTHER, source: "OPENROUTER_API_KEY", connection: "env:OPENROUTER_API_KEY" })
  })

  test("a sign-in that is not a key has no key, and is never resolved (that could refresh its token)", async () => {
    const oauth: Connection = { type: "credential", id: "cred_2", label: "Signed in", method: "oauth" }
    const { host: fake, resolved } = host({ active: oauth, resolve: () => Effect.succeed({ type: "oauth", access: "token" }), settings: config })
    expect(await find(fake)).toEqual({ key: undefined, source: "Signed in", connection: "credential:cred_2" })
    expect(resolved).toEqual([])
    // A key connection whose value turns out not to be a key is no key either.
    const odd = host({ active: saved, resolve: () => Effect.succeed({ type: "oauth", access: "token" }), settings: config })
    expect(await find(odd.host)).toEqual({ key: undefined, source: "Work", connection: "credential:cred_1" })
  })

  test("without a connection, or one that resolves to nothing, the key in OpenCode's config answers", async () => {
    const configured = { key: config.apiKey, source: "OpenCode config", connection: "config" }
    expect(await find(host({ settings: config }).host)).toEqual(configured)
    expect(await find(host({ active: saved, settings: config }).host)).toEqual(configured)
    expect(await find(host({ active: env, settings: config }).host)).toEqual(configured)
  })

  test("no key anywhere is undefined: no connection, no configured key, or no openrouter provider at all", async () => {
    expect(await find(host({ settings: { baseURL: config.baseURL } }).host)).toBeUndefined()
    expect(await find(host({ settings: { apiKey: "" } }).host)).toBeUndefined()
    expect(await find(host({}).host)).toBeUndefined()
    expect(await find(host({ settings: "missing" }).host)).toBeUndefined()
  })

  test("a resolve that fails is a failure, for the usage service to report as unavailable", async () => {
    const { host: fake } = host({ active: saved, resolve: () => Effect.fail(new Error("credential store unreadable")), settings: config })
    expect(Exit.isFailure(await Effect.runPromiseExit(OpencodeConnection.openrouter(fake)))).toBe(true)
  })
})
