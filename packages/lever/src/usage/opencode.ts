/**
 * OpenCode's active OpenRouter key, found the way OpenCode itself finds the key for an `openrouter/<model>` request
 * (packages/core/src/plugin/provider/openrouter.ts `load`, and the model resolver): the integration's active
 * connection first, a key saved in Settings → Providers or an env var such as OPENROUTER_API_KEY, then a key in
 * OpenCode's config (`providers.openrouter.settings.apiKey`). It is looked up fresh for every read and never kept.
 */
export * as OpencodeConnection from "./opencode.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option } from "effect"
import type { OpencodeKey } from "../contract.js"

/** What the lookup reads of a plugin instance's context. */
export interface Host {
  readonly integration: { readonly connection: Pick<Context["integration"]["connection"], "active" | "resolve"> }
  readonly provider: Pick<Context["provider"], "get">
}

const OPENROUTER = "openrouter"

/** `undefined` when OpenCode has no OpenRouter key. Fails only when OpenCode could not say (a resolve that failed). */
export const openrouter = Effect.fnUntraced(function* (host: Host): Effect.fn.Return<OpencodeKey | undefined, unknown> {
  const connection = yield* host.integration.connection.active(OPENROUTER)
  if (connection?.type === "credential") {
    const id = `credential:${connection.id}`
    // A sign-in is never resolved here: that may refresh its token, and only an API key has credits to read.
    if (connection.method !== "key") return { key: undefined, source: connection.label, connection: id }
    const value = yield* host.integration.connection.resolve(connection)
    if (value !== undefined) return { key: value.type === "key" ? value.key : undefined, source: connection.label, connection: id }
  }
  if (connection?.type === "env") {
    const value = yield* host.integration.connection.resolve(connection)
    if (value?.type === "key") return { key: value.key, source: connection.name, connection: `env:${connection.name}` }
  }
  // As in OpenCode, a connection that resolves to nothing (removed meanwhile) leaves the configured key to answer.
  // OpenCode's provider API fails only for a provider it does not have, which has no configured key either.
  const provider = Option.getOrUndefined(yield* host.provider.get({ providerID: Provider.ID.make(OPENROUTER) }).pipe(Effect.option))
  const apiKey = provider?.data.settings?.apiKey
  return typeof apiKey === "string" && apiKey !== "" ? { key: apiKey, source: "OpenCode config", connection: "config" } : undefined
})
