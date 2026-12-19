/**
 * The OpenCode provider Lever registers per OpenRouter credential, against real credentials under a temp LEVER_HOME
 * and an editor holding a stand-in for OpenCode's own `openrouter` catalog record.
 */
import { describe, expect, test } from "bun:test"
import type { ProviderEditor, ProviderRecord } from "@opencode/plugin/effect/provider"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Integration } from "@opencode/schema/integration"
import { makeCredentialService } from "../src/credential/index.js"
import { OpenRouterProvider } from "../src/openrouter/provider.js"
import { fakeRunner, tempLeverHome } from "./fixtures/credential/helpers.js"

const KEY = "sk-or-v1-lever-fake-not-a-key"
const OTHER = "sk-or-v1-lever-second-fake"
const USERS_OWN = "sk-or-v1-the-users-own-connection"

tempLeverHome()

const source: ProviderRecord = {
  provider: {
    id: Provider.ID.openrouter,
    integrationID: Integration.ID.make("openrouter"),
    name: "OpenRouter",
    activation: "auto",
    package: "@opencode/ai/providers/openrouter",
    settings: { baseURL: "https://openrouter.ai/api/v1", apiKey: USERS_OWN },
    headers: { "HTTP-Referer": "https://opencode.ai/", "X-Title": "opencode" },
    experimental: { identity: "someone" },
  },
  models: new Map(
    ["anthropic/claude-sonnet-4.5", "openai/gpt-5"].map((id) => [id, Model.Info.default(Provider.ID.openrouter, Model.ID.make(id))]),
  ),
}

/** An editor over a fixed catalog that records what the transform adds. */
function editor(records: readonly ProviderRecord[]) {
  const added: Parameters<ProviderEditor["add"]>[0][] = []
  const unused = () => {
    throw new Error("the transform only reads and adds")
  }
  const value: ProviderEditor = {
    list: () => records,
    get: (id) => records.find((record) => record.provider.id === id),
    add: (input) => void added.push(input),
    update: unused,
    remove: unused,
    models: { set: unused, update: unused, remove: unused },
  }
  return { value, added }
}

function setup() {
  const credentials = makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })
  const reloads: number[] = []
  const warnings: unknown[] = []
  const providers = OpenRouterProvider.make({ credentials, reload: () => void reloads.push(reloads.length), warn: (_message, cause) => void warnings.push(cause) })
  const registered = () => {
    const target = editor([source])
    providers.transform(target.value)
    return target.added
  }
  return { credentials, providers, reloads, warnings, registered }
}

describe("OpenRouter providers", () => {
  test("one provider per OpenRouter key: OpenCode's openrouter record under lever-<id>, on that key alone", async () => {
    const t = setup()
    const router = (await t.credentials.create({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY })).credential
    await t.credentials.create({ provider: "anthropic", kind: "api_key", label: "Claude", secret: "sk-ant-fake" })
    await t.credentials.create({ provider: "openai", kind: "subscription", label: "Codex" })
    await t.providers.refresh()

    const added = t.registered()
    expect(added).toHaveLength(1)
    expect(added[0]!.info).toEqual({
      id: Provider.ID.make(`lever-${router.id}`),
      name: "OpenRouter · Work",
      activation: "enabled",
      package: "@opencode/ai/providers/openrouter",
      compatibility: undefined,
      headers: { "HTTP-Referer": "https://opencode.ai/", "X-Title": "opencode" },
      body: undefined,
      settings: { baseURL: "https://openrouter.ai/api/v1", apiKey: OpenRouterProvider.PLACEHOLDER_KEY },
    })
    // The key is in no part of what OpenCode registers, and so in no answer of OpenCode's provider API.
    expect(JSON.stringify(added)).not.toContain(KEY)
    // No integration, canonical id or identity: none of the user's own OpenRouter sign-ins can answer for this key.
    expect(added[0]!.info).not.toHaveProperty("integrationID")
    expect(added[0]!.info).not.toHaveProperty("experimental")
    expect(added[0]!.models).toEqual([...source.models.values()])
    expect(OpenRouterProvider.providerId(router.id)).toBe(`lever-${router.id}`)
  })

  test("authorize puts the credential's key and Lever's attribution in a request, and leaves others alone", async () => {
    const t = setup()
    const router = (await t.credentials.create({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY })).credential
    await t.providers.refresh()
    expect(t.providers.ids()).toEqual([router.id])

    const headers = new Headers({ authorization: `Bearer ${OpenRouterProvider.PLACEHOLDER_KEY}`, "X-Title": "opencode" })
    t.providers.authorize(router.id, headers)
    expect(Object.fromEntries(headers)).toEqual({
      authorization: `Bearer ${KEY}`,
      "http-referer": "https://github.com/yuric/lever",
      "x-title": "Lever",
    })

    // A credential deleted since its provider was registered: the placeholder stays, and OpenRouter refuses it.
    const stale = new Headers({ authorization: `Bearer ${OpenRouterProvider.PLACEHOLDER_KEY}` })
    t.providers.authorize("cred_gone", stale)
    expect(stale.get("authorization")).toBe(`Bearer ${OpenRouterProvider.PLACEHOLDER_KEY}`)
  })

  test("nothing is registered without OpenCode's own openrouter record or without a key", async () => {
    const t = setup()
    const router = (await t.credentials.create({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY })).credential
    await t.providers.refresh()
    const empty = editor([])
    t.providers.transform(empty.value)
    expect(empty.added).toEqual([])
    await t.credentials.delete(router.id)
    await t.providers.refresh()
    expect(t.registered()).toEqual([])
  })

  test("reloads OpenCode's providers when a key is added, re-keyed, renamed or deleted, and only then", async () => {
    const t = setup()
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(0)

    const router = (await t.credentials.create({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY })).credential
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(1)
    // Usage readings and verifies notify the credentials scope too; with nothing to register changed, no reload.
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(1)

    // A new key needs no reload: the request hook reads it as each request leaves.
    await t.credentials.setSecret(router.id, OTHER)
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(1)
    const headers = new Headers({ authorization: `Bearer ${OpenRouterProvider.PLACEHOLDER_KEY}` })
    t.providers.authorize(router.id, headers)
    expect(headers.get("authorization")).toBe(`Bearer ${OTHER}`)

    await t.credentials.rename(router.id, "Personal")
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(2)
    expect(t.registered()[0]!.info.name).toBe("OpenRouter · Personal")

    await t.credentials.delete(router.id)
    await t.providers.refresh()
    expect(t.reloads).toHaveLength(3)
    expect(t.registered()).toEqual([])
    expect(t.warnings).toEqual([])
  })

  test("refreshes run one at a time, so the last one decides", async () => {
    const t = setup()
    const router = (await t.credentials.create({ provider: "openrouter", kind: "api_key", label: "Work", secret: KEY })).credential
    const first = t.providers.refresh()
    await t.credentials.delete(router.id)
    await Promise.all([first, t.providers.refresh()])
    expect(t.registered()).toEqual([])
  })
})
