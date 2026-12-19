/**
 * Usage readings: how much of each subscription's limits a credential has used, asked of the provider's own CLI under
 * that credential's own config dir (never a direct API call with a lifted token). API keys are billed per token and
 * publish no limit windows, so they read as `unsupported` without starting anything; so does a retired OpenRouter
 * credential (see Provider in contract.ts), with a note to remove it.
 *
 * The one exception is a key Lever does not hold: the OpenRouter key connected in OpenCode itself. OpenRouter's key
 * endpoint, which is made for API keys, reports the credits it used against its limit. Lever asks OpenCode for the
 * active key on each read (OpencodeKeys) and keeps only the reading and which connection it came from, never the key.
 *
 * Adapted from Leverage (MIT): UsageRead.swift (the read gate and per-read budget) and the readers in this folder.
 */
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type {
  CliConnectorId,
  ConnectorService,
  Credential,
  CredentialService,
  CredentialUsage,
  OpencodeKey,
  OpencodeKeys,
  OpencodeUsage,
  SpawnEnv,
  UsageService,
} from "../contract.js"
import type { CliProvider } from "../credential/engines.js"
import * as agy from "./agy.js"
import * as claude from "./claude.js"
import * as codex from "./codex.js"
import * as grok from "./grok.js"
import { OpenRouterUsage } from "./openrouter.js"
import { label, unavailable, type Reading } from "./parse.js"
import type { Spec } from "./proc.js"
import * as store from "./store.js"

export const READ_TIMEOUT_MS = 15_000
export const MAX_CONCURRENT_READS = 4
/** A stored reading older than this is read again in the background. */
export const STALE_MS = 9 * 60_000

/** The stored reading of the OpenRouter key connected in OpenCode itself. No credential id looks like it. */
export const OPENCODE_OPENROUTER = "opencode:openrouter"

type CliCredential = Credential & { readonly provider: CliProvider }

/** Everything a reader needs to run one CLI as one credential. */
export interface Job {
  readonly credential: CliCredential
  readonly spec: Omit<Spec, "args" | "stdin">
}

export type Runner = (job: Job) => Promise<Reading>

export interface Deps {
  readonly credentials: CredentialService
  readonly connectors: ConnectorService
  readonly notify: (event: { scope: "credentials" }) => void
  readonly warn: (message: string, cause: unknown) => void
  /** OpenCode's own connections (index.ts). Without it, OpenCode has no OpenRouter key as far as Lever can tell. */
  readonly opencodeKeys?: OpencodeKeys
  /** Test seams. */
  readonly now?: () => number
  readonly run?: Runner
  readonly timeoutMs?: number
  /** OpenRouter's API root (openrouter/key.ts), pointed at a local stand-in. */
  readonly openrouterURL?: string
}

/** The connector whose binary reads this credential's usage. */
const CONNECTOR: Record<CliProvider, CliConnectorId> = { anthropic: "claude-code", openai: "codex", google: "antigravity", xai: "grok" }

/** Only a subscription is read, through its own CLI. A retired OpenRouter credential never starts anything. */
const readable = (credential: Credential): credential is CliCredential => credential.kind === "subscription" && credential.provider !== "openrouter"

export const defaultRun: Runner = ({ credential, spec }) => {
  switch (credential.provider) {
    case "anthropic":
      return claude.read(spec)
    case "openai":
      return codex.read(spec, credential.configDir)
    case "google":
      return agy.read(spec)
    case "xai":
      return grok.read(spec)
  }
}

const UNSUPPORTED = "API keys are billed per token and publish no usage limits, so there is nothing to read."
const RETIRED = "No longer used: OpenRouter now runs on the key connected in Settings → Providers. Remove this saved key."
const NOT_A_KEY = "OpenCode's OpenRouter connection is not an API key; OpenRouter reports credit use for API keys only."

/** An OpenCode connection that holds an API key, so its credits can be read. */
type Keyed = OpencodeKey & { readonly key: string }

export function makeUsageService(deps: Deps): UsageService {
  const now = deps.now ?? Date.now
  const run = deps.run ?? defaultRun
  const timeoutMs = deps.timeoutMs ?? READ_TIMEOUT_MS
  /** Reads running now: by credential id, or for OpenCode's key by the connection it is read from (`flight`). */
  const inflight = new Map<string, Promise<store.Stored>>()
  /** When each was last read, kept or not, so a failing CLI or endpoint is not asked again on every list. */
  const attempted = new Map<string, number>()
  const gate = semaphore(MAX_CONCURRENT_READS)

  const unsupported = (credential: Credential): CredentialUsage => ({
    credentialId: credential.id,
    state: "unsupported",
    readAt: now(),
    accountEmail: credential.accountEmail,
    limits: [],
    figures: [],
    detail: credential.provider === "openrouter" ? RETIRED : UNSUPPORTED,
  })

  /** One read, start to finish. Never throws: whatever goes wrong is this credential's `unavailable` reading. */
  async function measure(credential: CliCredential): Promise<CredentialUsage> {
    let toolVersion: string | undefined
    const reading = await (async (): Promise<Reading> => {
      try {
        const connector = deps.connectors.get(CONNECTOR[credential.provider])
        const found = await connector.detect()
        if (!found.installed || !found.path) return unavailable(`${connector.label} is not installed, so its usage cannot be read.`)
        toolVersion = found.version ? `${connector.bin} ${found.version}` : connector.bin
        // The credential's own environment over the server's, exactly as a run gets it (connector/runner.ts).
        const env: SpawnEnv = { ...process.env, ...(await deps.credentials.spawnEnv(credential.id)) }
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "lever-usage-"))
        try {
          return await run({ credential, spec: { bin: found.path, env, cwd, timeoutMs } })
        } finally {
          await fs.rm(cwd, { recursive: true, force: true }).catch(() => {})
        }
      } catch (e) {
        deps.warn(`could not read usage of ${credential.id}`, e)
        return unavailable(`Could not read usage: ${reason(e)}`)
      }
    })()
    return {
      credentialId: credential.id,
      state: reading.state,
      readAt: now(),
      plan: reading.plan,
      accountEmail: reading.accountEmail ?? credential.accountEmail,
      limits: [...reading.limits],
      figures: [...reading.figures],
      detail: reading.detail,
      toolVersion,
    }
  }

  /** OpenCode's OpenRouter key at OpenRouter's key endpoint. Never throws, and the key is in nothing it returns. */
  async function measureOpenRouter(active: Keyed): Promise<store.Stored> {
    const reading = await OpenRouterUsage.read(active.key, { baseURL: deps.openrouterURL, timeoutMs }).catch((e: unknown) => {
      deps.warn("could not read the usage of OpenCode's OpenRouter key", e)
      return unavailable(`Could not read usage: ${reason(e)}`)
    })
    return {
      credentialId: OPENCODE_OPENROUTER,
      state: reading.state,
      readAt: now(),
      plan: reading.plan,
      limits: [...reading.limits],
      figures: [...reading.figures],
      detail: reading.detail?.replaceAll(active.key, "[redacted]"),
      connection: active.connection,
    }
  }

  /**
   * Joins a read already running under `flight`, so two callers never start two CLIs for one config dir, or two
   * requests for one key; otherwise runs `job` when the gate lets it, then stores what it found.
   */
  function track(flight: string, job: () => Promise<store.Stored>) {
    const running = inflight.get(flight)
    if (running) return running
    const next = gate(() => {
      attempted.set(flight, now())
      return job()
    })
      .then(async (measured) => {
        const usage = await keepLastGood(measured)
        await persist(usage)
        return usage
      })
      .finally(() => inflight.delete(flight))
    inflight.set(flight, next)
    return next
  }

  const read = (credential: CliCredential) => track(credential.id, () => measure(credential))
  /** Another connection is another key: its read is its own, never joined to or kept from the previous one's. */
  const flightOf = (connection: string) => `${OPENCODE_OPENROUTER}\n${connection}`
  const readOpenRouter = (active: Keyed) => track(flightOf(active.connection), () => measureOpenRouter(active))

  /**
   * A read that could not find out (CLI busy, offline, timed out) keeps the last good figures, with their own read
   * time, so the page shows how old they are instead of losing them. A definite answer (signed out) replaces them, and
   * so does any answer about another of OpenCode's connections: their figures were another key's.
   */
  async function keepLastGood(usage: store.Stored): Promise<store.Stored> {
    if (usage.state !== "unavailable") return usage
    const previous = (await store.load()).find((stored) => stored.credentialId === usage.credentialId)
    return previous?.state === "ok" && previous.connection === usage.connection ? { ...previous, detail: usage.detail } : usage
  }

  async function persist(usage: store.Stored) {
    try {
      const live = new Set((await deps.credentials.list()).map((c) => c.id))
      // A credential deleted while its read ran must not come back as a stored reading. OpenCode's reading has no
      // credential of Lever's behind it and always stays.
      if (live.has(usage.credentialId) || usage.credentialId === OPENCODE_OPENROUTER)
        await store.save(usage, new Set([...live, OPENCODE_OPENROUTER]))
    } catch (e) {
      deps.warn("could not store a usage reading", e)
    }
  }

  const scoped = async (ids?: readonly string[]) => {
    const all = await deps.credentials.list()
    return ids === undefined ? all : all.filter((c) => ids.includes(c.id))
  }

  /** Reads that nobody waits for; once they are stored, the page is told to fetch the readings again. */
  function background(reads: readonly Promise<unknown>[]) {
    if (reads.length === 0) return
    void Promise.all(reads)
      .then(() => deps.notify({ scope: "credentials" }))
      .catch((e) => deps.warn("a background usage read failed", e))
  }

  /**
   * OpenCode's active OpenRouter key, asked fresh each time. A lookup that fails is an answer of its own (`failed`):
   * it must not read as "no key", nor as a key with no figures.
   */
  async function activeKey(): Promise<{ readonly found: OpencodeKey | undefined } | { readonly failed: string }> {
    try {
      return { found: await deps.opencodeKeys?.openrouter() }
    } catch (e) {
      deps.warn("could not ask OpenCode for its OpenRouter key", e)
      return { failed: `Could not ask OpenCode for its OpenRouter key: ${reason(e)}` }
    }
  }

  /** A reading of OpenCode's key with nothing to show, for a state that needs no request. */
  const outcome = (state: "unavailable" | "unsupported", detail: string): CredentialUsage => ({
    credentialId: OPENCODE_OPENROUTER,
    state,
    readAt: now(),
    limits: [],
    figures: [],
    detail,
  })

  const storedOpenRouter = async () => (await store.load()).find((usage) => usage.credentialId === OPENCODE_OPENROUTER)

  async function openrouter(refresh: boolean): Promise<OpencodeUsage> {
    const base = { provider: "openrouter", label: "OpenRouter" } as const
    const lookup = await activeKey()
    if ("failed" in lookup) {
      // Which connection is active is unknown now; the last good figures stay, as for any read that could not find out.
      const stored = await storedOpenRouter()
      const usage = stored?.state === "ok" ? { ...answer(stored), detail: lookup.failed } : outcome("unavailable", lookup.failed)
      return { ...base, source: "OpenCode", usage }
    }
    const active = lookup.found
    if (!active) return base
    const source = active.source
    if (active.key === undefined) return { ...base, source, usage: outcome("unsupported", NOT_A_KEY) }
    const keyed: Keyed = { ...active, key: active.key }
    if (refresh) return { ...base, source, usage: answer(await readOpenRouter(keyed)) }
    const stored = await storedOpenRouter()
    // A reading from another connection is another key's: it is not shown for this one, and this one is read now.
    const current = stored?.connection === active.connection ? stored : undefined
    const flight = flightOf(active.connection)
    const last = Math.max(current?.readAt ?? 0, attempted.get(flight) ?? 0)
    if (now() - last > STALE_MS && !inflight.has(flight)) background([readOpenRouter(keyed)])
    return { ...base, source, ...(current ? { usage: answer(current) } : {}) }
  }

  return {
    async list(ids) {
      const credentials = await scoped(ids)
      const stored = new Map((await store.load()).map((usage) => [usage.credentialId, usage]))
      const readings: CredentialUsage[] = []
      const stale: CliCredential[] = []
      for (const credential of credentials) {
        if (!readable(credential)) {
          readings.push(unsupported(credential))
          continue
        }
        const usage = stored.get(credential.id)
        if (usage) readings.push(answer(usage))
        const last = Math.max(usage?.readAt ?? 0, attempted.get(credential.id) ?? 0)
        if (now() - last > STALE_MS) stale.push(credential)
      }
      background(stale.filter((c) => !inflight.has(c.id)).map(read))
      return readings
    },

    async refresh(ids) {
      const credentials = await scoped(ids)
      return Promise.all(
        credentials.map(async (credential) => (readable(credential) ? answer(await read(credential)) : unsupported(credential))),
      )
    },

    async opencode(options) {
      return [await openrouter(options?.refresh ?? false)]
    },
  }
}

/** An error as one safe line: no key-shaped runs, no emails. */
const reason = (e: unknown) => label(e instanceof Error ? e.message : String(e), "unknown error", 160)

/** A stored reading as an answer: without the OpenCode connection it was read from. */
function answer(stored: store.Stored): CredentialUsage {
  const { connection: _, ...usage } = stored
  return usage
}

/** At most `limit` of the given jobs run at once; the rest wait their turn in order. */
function semaphore(limit: number) {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    else active++
    try {
      return await job()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}
