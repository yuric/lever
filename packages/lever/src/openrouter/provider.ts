/**
 * One OpenCode provider per OpenRouter credential, so a card can run Lever's own OpenCode agent on that key. Each is a
 * copy of OpenCode's own `openrouter` provider (its package, compatibility, request overlays and models) under the id
 * `lever-<credential id>`, with no integration, canonical id or identity, so the user's own OpenRouter sign-in never
 * answers for it.
 *
 * The key is never in the provider: its `settings.apiKey` is a placeholder (OpenCode's resolver needs some configured
 * key to build the request), and `authorize`, run from a `session` `http.request` hook scoped to that provider, puts
 * the real key in each request as it leaves. OpenCode's provider API returns provider settings as they are, so the key
 * stays out of every answer, and a request that somehow misses the hook carries the placeholder and is refused.
 *
 * OpenCode calls the transform synchronously, so `refresh` reads the keys into memory ahead of it, and when the
 * providers to register changed, asks every plugin instance to sync its hooks and `ctx.provider.reload()`. The key
 * lives only in that memory; Lever never puts it in a log, an event or a Lever RPC answer.
 */
export * as OpenRouterProvider from "./provider.js"

import type { ProviderEditor } from "@opencode/plugin/effect/provider"
import { Provider } from "@opencode/schema/provider"
import type { CredentialService } from "../contract.js"

/** OpenCode's own OpenRouter provider, from its models.dev catalog: what each credential's provider copies. */
const SOURCE = "openrouter"
/** The settings OpenCode's model resolver reads as configured auth; any the source has are somebody else's. */
const AUTH_SETTINGS = new Set(["apiKey", "gatewayApiKey", "authToken", "accessToken"])

/** The OpenCode provider of an OpenRouter credential; a card's model is `lever-<credential id>/<OpenRouter model id>`. */
export const providerId = (credentialId: string) => `lever-${credentialId}`

/** What the provider's settings carry instead of the key; `authorize` replaces it in every request. */
export const PLACEHOLDER_KEY = "lever-sets-the-openrouter-key-per-request"

/** OpenRouter's app attribution for Lever's requests, in place of the "opencode" OpenCode's own OpenRouter plugin sets. */
const ATTRIBUTION = { "HTTP-Referer": "https://github.com/yuric/lever", "X-Title": "Lever" }

interface Entry {
  readonly label: string
  readonly key: string
}

export function make(deps: {
  readonly credentials: Pick<CredentialService, "list" | "spawnEnv">
  /** Rebuilds OpenCode's providers, so the transform runs again with the new keys. */
  readonly reload: () => void
  readonly warn: (message: string, cause: unknown) => void
}) {
  let entries: ReadonlyMap<string, Entry> = new Map()
  let pending = Promise.resolve()

  /** Every OpenRouter credential with a key, by id. One that cannot be read now is left out until the next refresh. */
  async function load() {
    const keyed = (await deps.credentials.list()).filter((c) => c.provider === "openrouter" && c.kind === "api_key" && c.hasSecret)
    const read = await Promise.all(
      keyed.map(async (c) => {
        const key = await deps.credentials.spawnEnv(c.id).then((env) => env.OPENROUTER_API_KEY, () => undefined)
        return key ? [[c.id, { label: c.label, key }] as const] : []
      }),
    )
    const next = new Map(read.flat())
    const previous = entries
    entries = next
    // A new key alone changes nothing registered: `authorize` reads the key as each request leaves.
    const changed = next.size !== previous.size || [...next].some(([id, entry]) => previous.get(id)?.label !== entry.label)
    if (changed) deps.reload()
  }

  return {
    /** The credentials whose providers are registered now, by id: one `http.request` hook each. */
    ids: () => [...entries.keys()],

    /**
     * Puts the credential's key and Lever's attribution in a request to its provider. A credential deleted since the
     * provider was registered leaves the placeholder in place, which OpenRouter refuses.
     */
    authorize(credentialId: string, headers: Headers) {
      const entry = entries.get(credentialId)
      if (!entry) return
      headers.set("authorization", `Bearer ${entry.key}`)
      Object.entries(ATTRIBUTION).forEach(([name, value]) => headers.set(name, value))
    },

    /**
     * Re-reads the credentials, one refresh at a time, and reloads the providers only when what they register changed,
     * so following every `credentials` notification (usage readings included) costs one read of credentials.json.
     */
    refresh: () =>
      (pending = pending.then(load).catch((cause: unknown) =>
        deps.warn("Lever could not read its OpenRouter credentials; their OpenCode providers are unchanged", cause),
      )),

    /** The provider transform. Until OpenCode's catalog holds an `openrouter` provider there is nothing to copy. */
    transform(editor: ProviderEditor) {
      const source = editor.get(SOURCE)
      if (!source) return
      const settings = Object.fromEntries(Object.entries(source.provider.settings ?? {}).filter((entry) => !AUTH_SETTINGS.has(entry[0])))
      const models = [...source.models.values()]
      entries.forEach((entry, id) =>
        editor.add({
          // Not the integration, canonical id or identity: each would let another sign-in answer for this key.
          info: {
            id: Provider.ID.make(providerId(id)),
            name: `OpenRouter · ${entry.label}`,
            activation: "enabled",
            package: source.provider.package,
            compatibility: source.provider.compatibility,
            headers: source.provider.headers,
            body: source.provider.body,
            settings: { ...settings, apiKey: PLACEHOLDER_KEY },
          },
          models,
        }),
      )
    },
  }
}

export type Interface = ReturnType<typeof make>
