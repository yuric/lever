/**
 * Usage readings: how much of each subscription's limits a credential has used, asked of the provider's own CLI under
 * that credential's own config dir (never a direct API call with a lifted token). API keys are billed per token and
 * publish no limit windows, so they read as `unsupported` without starting anything. OpenRouter keys are the
 * exception: OpenRouter's key endpoint, which is made for API keys, reports the credits a key used against its limit.
 *
 * Adapted from Leverage (MIT): UsageRead.swift (the read gate and per-read budget) and the readers in this folder.
 */
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { CliConnectorId, ConnectorService, Credential, CredentialService, CredentialUsage, SpawnEnv, UsageService } from "../contract.js"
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
  /** Test seams. */
  readonly now?: () => number
  readonly run?: Runner
  readonly timeoutMs?: number
  /** OpenRouter's API root (openrouter/key.ts), pointed at a local stand-in. */
  readonly openrouterURL?: string
}

/** The connector whose binary reads this credential's usage. */
const CONNECTOR: Record<CliProvider, CliConnectorId> = { anthropic: "claude-code", openai: "codex", google: "antigravity", xai: "grok" }

const runsCli = (credential: Credential): credential is CliCredential => credential.provider !== "openrouter"
/** Subscriptions are read through their own CLI, OpenRouter keys at OpenRouter's key endpoint; other keys have nothing. */
const readable = (credential: Credential) => credential.kind === "subscription" || credential.provider === "openrouter"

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

export function makeUsageService(deps: Deps): UsageService {
  const now = deps.now ?? Date.now
  const run = deps.run ?? defaultRun
  const timeoutMs = deps.timeoutMs ?? READ_TIMEOUT_MS
  const inflight = new Map<string, Promise<CredentialUsage>>()
  /** When each credential was last read, kept or not, so a failing CLI is not started again on every list. */
  const attempted = new Map<string, number>()
  const gate = semaphore(MAX_CONCURRENT_READS)

  const unsupported = (credential: Credential): CredentialUsage => ({
    credentialId: credential.id,
    state: "unsupported",
    readAt: now(),
    accountEmail: credential.accountEmail,
    limits: [],
    figures: [],
    detail: UNSUPPORTED,
  })

  /** One read, start to finish. Never throws: whatever goes wrong is this credential's `unavailable` reading. */
  async function measure(credential: Credential): Promise<CredentialUsage> {
    let toolVersion: string | undefined
    const reading = await (async (): Promise<Reading> => {
      try {
        if (!runsCli(credential)) {
          const key = (await deps.credentials.spawnEnv(credential.id)).OPENROUTER_API_KEY
          if (!key) return unavailable("This OpenRouter credential has no key stored.")
          return await OpenRouterUsage.read(key, { baseURL: deps.openrouterURL, timeoutMs })
        }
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
        return unavailable(`Could not read usage: ${label(e instanceof Error ? e.message : String(e), "unknown error", 160)}`)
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

  /** Joins a read of this credential that is already running, so two callers never start two CLIs for one config dir. */
  function read(credential: Credential) {
    const running = inflight.get(credential.id)
    if (running) return running
    const next = gate(() => {
      attempted.set(credential.id, now())
      return measure(credential)
    })
      .then(async (measured) => {
        const usage = await keepLastGood(measured)
        await persist(usage)
        return usage
      })
      .finally(() => inflight.delete(credential.id))
    inflight.set(credential.id, next)
    return next
  }

  /**
   * A read that could not find out (CLI busy, offline, timed out) keeps the last good figures, with their own read
   * time, so the page shows how old they are instead of losing them. A definite answer (signed out) replaces them.
   */
  async function keepLastGood(usage: CredentialUsage): Promise<CredentialUsage> {
    if (usage.state !== "unavailable") return usage
    const previous = (await store.load()).find((stored) => stored.credentialId === usage.credentialId)
    return previous?.state === "ok" ? { ...previous, detail: usage.detail } : usage
  }

  async function persist(usage: CredentialUsage) {
    try {
      const live = new Set((await deps.credentials.list()).map((c) => c.id))
      // A credential deleted while its read ran must not come back as a stored reading.
      if (live.has(usage.credentialId)) await store.save(usage, live)
    } catch (e) {
      deps.warn("could not store a usage reading", e)
    }
  }

  const scoped = async (ids?: readonly string[]) => {
    const all = await deps.credentials.list()
    return ids === undefined ? all : all.filter((c) => ids.includes(c.id))
  }

  function background(targets: Credential[]) {
    const fresh = targets.filter((c) => !inflight.has(c.id))
    if (fresh.length === 0) return
    void Promise.all(fresh.map(read))
      .then(() => deps.notify({ scope: "credentials" }))
      .catch((e) => deps.warn("a background usage read failed", e))
  }

  return {
    async list(ids) {
      const credentials = await scoped(ids)
      const stored = new Map((await store.load()).map((usage) => [usage.credentialId, usage]))
      const readings: CredentialUsage[] = []
      const stale: Credential[] = []
      for (const credential of credentials) {
        if (!readable(credential)) {
          readings.push(unsupported(credential))
          continue
        }
        const usage = stored.get(credential.id)
        if (usage) readings.push(usage)
        const last = Math.max(usage?.readAt ?? 0, attempted.get(credential.id) ?? 0)
        if (now() - last > STALE_MS) stale.push(credential)
      }
      background(stale)
      return readings
    },

    async refresh(ids) {
      const credentials = await scoped(ids)
      return Promise.all(credentials.map((credential) => (readable(credential) ? read(credential) : unsupported(credential))))
    },
  }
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
