/**
 * Credentials: several per provider, each isolated in its own config dir under LEVER_HOME. Metadata lives in
 * credentials.json; a key or setup-token lives in the dir's `.lever-secret` (0600) and never leaves this module
 * except inside a child process environment, or for an OpenRouter key, in the request to OpenRouter's key endpoint
 * and the OpenCode provider Lever registers for it (see openrouter/provider.ts).
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Option, Schema } from "effect"
import { Credential, LeverError, type CredentialService, type CredentialStatus, type LoginCommand, type Provider, type SpawnEnv } from "../contract.js"
import { LeverPaths } from "../paths.js"
import { engineFor, HOME_PASSTHROUGH, type Engine } from "./engines.js"
import { deleteKeychainItems, keychainServices, runCommand, searchPath, type CommandRunner } from "./system.js"
import { accountEmail, verifyCredential, verifyOpenRouterKey, type Verdict } from "./verify.js"

export type { CommandResult, CommandRunner } from "./system.js"

export function makeCredentialService(
  options: {
    run?: CommandRunner
    platform?: NodeJS.Platform
    /** Test seam: OpenRouter's API root (openrouter/key.ts), pointed at a local stand-in. */
    openrouterURL?: string
  } = {},
): CredentialService {
  const run = options.run ?? runCommand
  const macos = (options.platform ?? process.platform) === "darwin"

  const spawnEnv = async (id: string) => {
    const credential = await mustGet(id)
    await ensureDir(credential)
    return buildEnv(credential, await readSecret(id))
  }

  return {
    list: readAll,
    get: async (id) => (await readAll()).find((c) => c.id === id),

    async create(input) {
      const label = requireLabel(input.label)
      const secret = input.secret?.trim() || undefined
      if (input.kind === "api_key" && !secret) throw new LeverError("invalid", "an API key credential needs its key")
      if (input.kind === "subscription") requireSubscription(input.provider, secret)
      const id = LeverPaths.newId("cred")
      const configDir = LeverPaths.credentialDir(id)
      await fs.mkdir(LeverPaths.credentialsRoot(), { recursive: true, mode: 0o700 })
      // Not recursive: the id is fresh, so an existing dir here would be somebody else's.
      await fs.mkdir(configDir, { mode: 0o700 })
      if (secret) await writeSecret(id, secret)
      const credential: Credential = {
        id,
        provider: input.provider,
        kind: input.kind,
        label,
        status: "unverified",
        configDir,
        hasSecret: secret !== undefined,
        createdAt: Date.now(),
      }
      await exclusive(async () => writeAll([...(await readAll()), credential]))
      return { credential, login: input.kind === "subscription" ? loginCommand(credential) : undefined }
    },

    rename: (id, label) => update(id, (c) => ({ ...c, label: requireLabel(label) })),

    async setSecret(id, secret) {
      const value = secret.trim()
      if (!value) throw new LeverError("invalid", "the secret is empty")
      const credential = await mustGet(id)
      if (credential.kind === "subscription") requireSubscription(credential.provider, value)
      await ensureDir(credential)
      await writeSecret(id, value)
      // A new key or token has not been verified; it never worked yet, so it cannot expire either.
      return update(id, (c) => ({ ...c, hasSecret: true, status: "unverified", verifiedAt: undefined, lastReason: undefined, lastDetail: undefined }))
    },

    async login(id) {
      const credential = await mustGet(id)
      if (credential.provider === "openrouter") throw new LeverError("invalid", "OpenRouter has no sign-in; it runs on its API key")
      if (credential.kind === "api_key") throw new LeverError("invalid", "API key credentials have no sign-in; Lever hands the key to the CLI itself")
      return loginCommand(credential)
    },

    async verify(id) {
      const credential = await mustGet(id)
      const secret = await readSecret(id)
      await ensureDir(credential)
      const verdict =
        credential.provider === "openrouter"
          ? await verifyOpenRouterKey(requireKey(secret), { baseURL: options.openrouterURL })
          : await verifyCredential({
              provider: credential.provider,
              kind: credential.kind,
              dir: credential.configDir,
              env: await buildEnv(credential, secret),
              tokenSupplied: credential.kind === "subscription" && engineFor(credential.provider, credential.kind).tokenVar !== undefined && secret !== undefined,
              run,
              macos,
            })
      // A CLI may echo what it was given; the secret never goes into stored or returned text.
      const detail = secret ? verdict.detail.replaceAll(secret, "[redacted]") : verdict.detail
      const email = verdict.ok ? await accountEmail(credential.provider, credential.configDir) : undefined
      const updated = await update(id, (c) => ({
        ...c,
        status: nextStatus(c.status, verdict),
        accountEmail: email ?? c.accountEmail,
        verifiedAt: Date.now(),
        lastReason: verdict.ok ? undefined : verdict.reason,
        lastDetail: detail,
      }))
      return { credential: updated, ok: verdict.ok, reason: verdict.ok ? undefined : verdict.reason, detail }
    },

    async delete(id) {
      const credential = await mustGet(id)
      const others = (await readAll()).filter((c) => c.id !== id)
      const kept = await purge(credential, others, run, macos)
      await exclusive(async () => writeAll((await readAll()).filter((c) => c.id !== id)))
      return { deleted: true, keptDir: kept }
    },

    spawnEnv,
  }
}

/**
 * A subscription signs in through its provider's own CLI; only Claude's also takes a pasted `claude setup-token`.
 * OpenRouter has no subscription at all.
 */
function requireSubscription(provider: Provider, secret: string | undefined) {
  if (provider === "openrouter") throw new LeverError("invalid", "OpenRouter has API keys only; add its key as an API key credential")
  if (secret && !engineFor(provider, "subscription").tokenVar) {
    throw new LeverError("invalid", `${provider} subscriptions take no secret; sign in with the login command instead`)
  }
}

/** ok → active. Only a definite auth failure expires a credential, and only one that was active. */
function nextStatus(current: CredentialStatus, verdict: Verdict): CredentialStatus {
  if (verdict.ok) return "active"
  if (verdict.reason === "unavailable" || verdict.reason === "unsupported") return current
  return current === "active" ? "expired" : current
}

// ─── Environment ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Scrub, then the engine's own settings, then pin, then the secret, in that order. The token and key variables are
 * also on the scrub lists (an inherited one must never answer for us), so setting ours after the scrub is what makes
 * ours win. USER stays inherited (Claude Code files its keychain item under $USER), and so does HOME, except for agy,
 * whose config dir is HOME itself. An OpenRouter key runs no CLI, so its environment is the key and nothing else.
 */
async function buildEnv(credential: Credential, secret: string | undefined): Promise<SpawnEnv> {
  if (credential.provider === "openrouter") return { OPENROUTER_API_KEY: requireKey(secret) }
  const engine = engineFor(credential.provider, credential.kind)
  requirePinnable(credential.configDir, engine)
  const host = engine.configDirVar === "HOME" ? await hostConfig(os.homedir(), process.env) : {}
  const env: SpawnEnv = { PATH: searchPath(), ...Object.fromEntries(engine.scrub.map((name) => [name, undefined])), ...host, ...engine.setEnv, ...engine.runEnv }
  env[engine.configDirVar] = credential.configDir
  if (credential.kind === "api_key") env[engine.apiKeyVar] = requireKey(secret)
  if (credential.kind === "subscription" && engine.tokenVar && secret) env[engine.tokenVar] = secret
  return env
}

function requireKey(secret: string | undefined) {
  if (!secret) throw new LeverError("invalid", "this API key credential has no key stored; set one first")
  return secret
}

/**
 * For an engine that pins HOME (agy): the user's own config for the agent's own commands, so `git commit` in a card's
 * worktree keeps the user's identity and npm, cargo, gh and docker keep theirs. A variable the parent already sets
 * passes through untouched (the runner merges this over the parent's env). GIT_CONFIG_GLOBAL names one file, so it is
 * set only when the user has a global git config, ~/.gitconfig first, else the XDG one; Leverage always names
 * ~/.gitconfig, which loses an XDG-only config. (Git normally reads both; a user with both keeps only ~/.gitconfig.)
 */
export async function hostConfig(home: string, parent: Record<string, string | undefined>): Promise<SpawnEnv> {
  const xdgConfig = parent.XDG_CONFIG_HOME || path.join(home, ".config")
  const gitFiles = [path.join(home, ".gitconfig"), path.join(xdgConfig, "git", "config")]
  const found = await Promise.all(gitFiles.map((file) => Bun.file(file).exists()))
  const wanted: SpawnEnv = {
    ...Object.fromEntries(Object.entries(HOME_PASSTHROUGH).map(([name, relative]) => [name, path.join(home, relative)])),
    GH_CONFIG_DIR: path.join(xdgConfig, "gh"),
    GIT_CONFIG_GLOBAL: gitFiles.find((_, index) => found[index]),
  }
  return Object.fromEntries(Object.entries(wanted).filter((entry) => entry[1] !== undefined && parent[entry[0]] === undefined))
}

/**
 * Claude Code hashes the raw CLAUDE_CONFIG_DIR string into its keychain service name, so `~/x`, `x` and `/abs/x/`
 * are three different logins, and setting the variable to the default dir is not the same as leaving it unset.
 */
function requirePinnable(dir: string, engine: Engine) {
  const home = os.homedir()
  // path.resolve drops a trailing slash and `..`; a leading `~` is not absolute.
  if (!path.isAbsolute(dir) || dir !== path.resolve(dir)) {
    throw new LeverError("invalid", `the config dir ${JSON.stringify(dir)} is not an absolute, normalized path`)
  }
  if (engine.defaultDirs.some((d) => path.resolve(home, d) === dir)) {
    throw new LeverError("invalid", `refusing to pin ${engine.configDirVar} to your own default ${dir}`)
  }
}

// ─── Login command ──────────────────────────────────────────────────────────────────────────────────────────────────

function loginCommand(credential: Credential): LoginCommand {
  const engine = engineFor(credential.provider, credential.kind)
  if (!engine.login) throw new LeverError("invalid", `${engine.bin} has no sign-in; this credential runs on an API key`)
  requirePinnable(credential.configDir, engine)
  // Pre-filling the email makes picking the wrong one of two accounts in the browser harder.
  const email = credential.provider === "anthropic" && credential.accountEmail ? ["--email", credential.accountEmail] : []
  const argv = [engine.bin, ...engine.login, ...email].map(word)
  // The dir is always quoted, even when it needs no quoting: one space in $HOME would otherwise split it.
  const prefix = [`${engine.configDirVar}=${quote(credential.configDir)}`, ...Object.entries(engine.setEnv ?? {}).map(([name, value]) => `${name}=${word(value)}`)].join(" ")
  return { command: `${prefix} ${argv.join(" ")}`, note: loginNote(credential.provider, prefix) }
}

function loginNote(provider: Provider, prefix: string) {
  if (provider === "anthropic") {
    return (
      "Run this in your own terminal and finish the Claude sign-in in the browser, then press Verify. " +
      `No browser on this machine, or Lever runs where your keychain is locked? Run \`${prefix} claude setup-token\` ` +
      "instead and paste the token it prints into this credential's secret; Lever then passes it as " +
      "CLAUDE_CODE_OAUTH_TOKEN and no keychain is involved."
    )
  }
  if (provider === "openai") return "Run this in your own terminal and finish the ChatGPT sign-in in the browser, then press Verify. Codex keeps the login in this credential's own CODEX_HOME."
  if (provider === "google") {
    return (
      "Run this in your own terminal and finish the Google sign-in in the browser, then press Verify. Antigravity keeps " +
      "the login in this credential's own folder, not in your keychain or your own ~/.gemini. On a machine without a " +
      `browser, run \`${prefix} agy login --no-browser\` instead and paste the code it asks for.`
    )
  }
  return `Run this in your own terminal and finish the sign-in in the browser, then press Verify. On a machine without a browser, run \`${prefix} grok login --device-auth\` instead.`
}

/** POSIX single quotes: `it's` becomes `'it'\''s'`. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** A shell word: as it is when nothing in it is special to a shell, else single-quoted. */
const word = (value: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : quote(value))

// ─── Delete ─────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// A credential may only purge a config dir it alone owns. "Under the credentials root" is not ownership: a throwaway
// credential that points at another credential's dir must never take that working login with it. Ownership is derived from the
// one name Lever allocates, and everything that cannot be proved is kept. A wrong refusal leaves a dir behind; a wrong
// purge loses a login the user cannot get back.

/** Returns the dir when it was left on disk. */
async function purge(credential: Credential, others: Credential[], run: CommandRunner, macos: boolean) {
  const dir = credential.configDir
  const allocated = dir === LeverPaths.credentialDir(credential.id)
  const shared = (await Promise.all(others.map((o) => sameDir(o.configDir, dir)))).some(Boolean)
  // The keychain items are named after the allocated path string, so they are this credential's logins even if the
  // dir itself has been swapped for a symlink; they are shared only when another credential names the same dir.
  if (credential.provider === "anthropic" && macos && allocated && !shared) await deleteKeychainItems(keychainServices(dir), run)

  const real = await fs.realpath(dir).catch(() => undefined)
  if (real === undefined) return undefined
  // realpath must land exactly on <real credentials root>/<id>: a symlink at <id> pointing anywhere else (~/.claude,
  // say) fails this. Resolving only the root keeps a LEVER_HOME reached through a symlink (/tmp, /var) working.
  const root = await fs.realpath(LeverPaths.credentialsRoot()).catch(() => undefined)
  const owned = allocated && root !== undefined && real === path.join(root, credential.id)
  if (owned && !shared) {
    await fs.rm(dir, { recursive: true, force: true })
    return undefined
  }
  // Our own allocation, still used by another credential: take only our secret out of it.
  if (owned) await fs.rm(LeverPaths.secretFile(credential.id), { force: true })
  return dir
}

/** The same dir however it is spelled: `~`, a trailing slash, a relative path or a symlink. */
async function sameDir(a: string, b: string) {
  const canonical = async (dir: string) => {
    const expanded = dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir
    const resolved = path.resolve(expanded)
    return fs.realpath(resolved).catch(() => resolved)
  }
  const [x, y] = await Promise.all([canonical(a), canonical(b)])
  return x === y
}

// ─── Store ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const decodeStore = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ credentials: Schema.Array(Credential) })))

/** One queue for every read-modify-write in this process, so a verify finishing cannot undo a rename. */
let queue: Promise<unknown> = Promise.resolve()
function exclusive<T>(fn: () => Promise<T>) {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}

async function readAll(): Promise<Credential[]> {
  const file = Bun.file(LeverPaths.credentialsFile())
  if (!(await file.exists())) return []
  const decoded = decodeStore(await file.text())
  // Refusing beats treating the file as empty: the next write would then drop every credential in it.
  if (Option.isNone(decoded)) throw new LeverError("failed", `${LeverPaths.credentialsFile()} is not a valid credentials file; fix or move it aside`)
  return [...decoded.value.credentials]
}

async function writeAll(credentials: Credential[]) {
  await fs.mkdir(LeverPaths.home(), { recursive: true, mode: 0o700 })
  const file = LeverPaths.credentialsFile()
  const tmp = `${file}.${randomUUID()}.tmp`
  await fs.writeFile(tmp, JSON.stringify({ credentials }, null, 2) + "\n", { mode: 0o600 })
  await fs.rename(tmp, file)
}

function update(id: string, change: (credential: Credential) => Credential) {
  return exclusive(async () => {
    const credentials = await readAll()
    const index = credentials.findIndex((c) => c.id === id)
    if (index === -1) throw new LeverError("not_found", `no credential ${id}`)
    const next = change(credentials[index])
    credentials[index] = next
    await writeAll(credentials)
    return next
  })
}

async function mustGet(id: string) {
  const credential = (await readAll()).find((c) => c.id === id)
  if (!credential) throw new LeverError("not_found", `no credential ${id}`)
  return credential
}

function requireLabel(label: string) {
  const trimmed = label.trim()
  if (!trimmed) throw new LeverError("invalid", "a credential needs a label")
  return trimmed
}

/** Recreates a missing allocated dir (0700). A dir the credential was not allocated is never created or touched. */
async function ensureDir(credential: Credential) {
  if (credential.configDir !== LeverPaths.credentialDir(credential.id)) return
  await fs.mkdir(LeverPaths.credentialsRoot(), { recursive: true, mode: 0o700 })
  await fs.mkdir(credential.configDir, { recursive: true, mode: 0o700 })
}

async function readSecret(id: string) {
  const file = Bun.file(LeverPaths.secretFile(id))
  if (!(await file.exists())) return undefined
  return (await file.text()).trim() || undefined
}

/** 0600 from the first byte: written to a fresh temp file with that mode, then renamed over the old one. */
async function writeSecret(id: string, secret: string) {
  const file = LeverPaths.secretFile(id)
  const tmp = `${file}.${randomUUID()}.tmp`
  await fs.writeFile(tmp, secret, { mode: 0o600, flag: "wx" })
  await fs.rename(tmp, file)
}

