/**
 * The two things credentials need from the machine: running a CLI with a deadline, and the macOS keychain items
 * Claude Code names after a config dir. Everything here goes through a `CommandRunner` so tests never touch the
 * real keychain or a real login.
 */
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import type { SpawnEnv } from "../contract.js"

export type CommandResult = {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  /** The executable was found nowhere on the search path; nothing was started. */
  missing: boolean
}

export type CommandRunner = (argv: string[], options: { env: SpawnEnv; cwd?: string; timeoutMs: number }) => Promise<CommandResult>

/**
 * Inherited PATH first, then the dirs the CLIs install themselves into. Appending (never prepending) means a home
 * dir can only add names the service could not run at all; it cannot shadow `git`, `node` or `sh`. Empty entries
 * are dropped because a shell reads them as the working directory.
 */
export function searchPath() {
  const home = os.homedir()
  const extra = [".local/bin", ".grok/bin", ".bun/bin", "/opt/homebrew/bin", "/usr/local/bin", ".npm-global/bin"].map((dir) => path.resolve(home, dir))
  const inherited = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0)
  return [...new Set([...inherited, ...extra])].join(path.delimiter)
}

/** Bun.spawn with a hard deadline. The child leads its own process group so a timeout takes its children too. */
export const runCommand: CommandRunner = async (argv, options) => {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries({ ...process.env, ...options.env }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  // Resolving first makes "not installed" a verdict reached without starting anything. An absolute argv[0] is
  // checked as given.
  const program = Bun.which(argv[0], { PATH: env.PATH ?? "" })
  if (!program) return { stdout: "", stderr: "", exitCode: null, timedOut: false, missing: true }

  const proc = Bun.spawn([program, ...argv.slice(1)], { env, cwd: options.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true })
  const signal = (sig: NodeJS.Signals) => {
    // The group may already be gone; that is the outcome we wanted.
    try {
      process.kill(-proc.pid, sig)
    } catch {
      proc.kill(sig)
    }
  }
  const state = { timedOut: false }
  const timer = setTimeout(() => {
    state.timedOut = true
    signal("SIGTERM")
    setTimeout(() => signal("SIGKILL"), 2000).unref()
  }, options.timeoutMs)
  const stdout = collect(proc.stdout)
  const stderr = collect(proc.stderr)
  await proc.exited
  clearTimeout(timer)
  // A grandchild that inherited the pipes can hold them open after the CLI exits; give the drain a moment, then cut it.
  await Promise.race([Promise.all([stdout.done, stderr.done]), Bun.sleep(1000)])
  await Promise.all([stdout.cancel(), stderr.cancel()])
  return { stdout: stdout.text(), stderr: stderr.text(), exitCode: proc.exitCode, timedOut: state.timedOut, missing: false }
}

function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  const done = (async () => {
    while (true) {
      const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (next.done) return
      chunks.push(decoder.decode(next.value, { stream: true }))
    }
  })()
  return { done, text: () => chunks.join("") + decoder.decode(), cancel: () => reader.cancel().catch(() => {}) }
}

// ─── macOS keychain (anthropic only) ────────────────────────────────────────────────────────────────────────────────
//
// Claude Code stores a login in the login keychain under a service named after the raw CLAUDE_CONFIG_DIR string:
// "Claude Code-credentials-" + sha256(NFC(dir))[0..8], account $USER, plus "Claude Code-<same suffix>" for a console
// API key. Re-measured on 2.1.325 with a logging `security` shim on PATH (the shim answered "not found" itself, so
// the real keychain was never read). With CLAUDE_CONFIG_DIR unset the name has no suffix: that item is the user's
// own login and nothing here may ever delete it.

const SUFFIXED_SERVICE = /^Claude Code(-credentials)?-[0-9a-f]{8}$/
const SECURITY = "/usr/bin/security"

export function keychainServices(dir: string) {
  const suffix = createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8)
  return [`Claude Code-credentials-${suffix}`, `Claude Code-${suffix}`]
}

/** The account Claude Code files its items under: $USER, or its own fallback when that is unusable. */
export function keychainAccount() {
  const user = process.env.USER ?? ""
  return /^[A-Za-z0-9._-]+$/.test(user) ? user : "claude-code-user"
}

/**
 * Does this dir own a keychain item? Metadata only: never `-w`, so no secret is read and a locked keychain cannot
 * turn this into a prompt. Tri-state on purpose: exit 0 = present, 44 (errSecItemNotFound) = absent, anything else
 * (36 = interaction not allowed in a background session) = `undefined`, "could not tell", which must never read as
 * absent.
 */
export async function keychainItemPresent(dir: string, run: CommandRunner) {
  const verdicts = await Promise.all(
    keychainServices(dir).map(async (service) => {
      const result = await run([SECURITY, "find-generic-password", "-s", service, "-a", keychainAccount()], { env: {}, timeoutMs: 5000 })
      if (result.exitCode === 0) return true
      if (result.exitCode === 44) return false
      return undefined
    }),
  )
  if (verdicts.includes(true)) return true
  if (verdicts.includes(undefined)) return undefined
  return false
}

/**
 * Deletes the given keychain items, refusing any name without the 8-hex-digit suffix: that refusal is what makes the
 * user's own `Claude Code-credentials` impossible to delete, whatever a caller passes. Best effort: a missing item
 * exits 44 and is not an error. Returns the services a delete was attempted for.
 */
export async function deleteKeychainItems(services: string[], run: CommandRunner) {
  const allowed = services.filter((service) => SUFFIXED_SERVICE.test(service))
  await Promise.all(allowed.map((service) => run([SECURITY, "delete-generic-password", "-s", service, "-a", keychainAccount()], { env: {}, timeoutMs: 5000 })))
  return allowed
}
