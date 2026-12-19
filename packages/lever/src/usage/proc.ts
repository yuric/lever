/**
 * The process driver every usage reader shares: start a CLI in its own process group, let a script talk to it line by
 * line, and make sure nothing of it survives the read. Adapted from Leverage (MIT): the Subprocess session it reads with.
 */
import { isObj, type Obj } from "../connector/util.js"

const MAX_OUTPUT = 4 << 20
const MAX_STDERR = 64 << 10
const GRACE_MS = 250

export interface Spec {
  readonly bin: string
  readonly args: readonly string[]
  /** Full child environment; `undefined` values are dropped. */
  readonly env: Record<string, string | undefined>
  readonly cwd: string
  /** Whole-read budget: when it runs out the process group is killed. */
  readonly timeoutMs: number
  /** Whether the script writes to the CLI. When false stdin is closed from the start. */
  readonly stdin: boolean
}

export interface Conversation {
  /** One JSON line to the CLI. A CLI that already exited is not an error here; the next `receive` sees the end. */
  send(message: unknown): void
  /** The next stdout JSON object `accept` takes; undefined when the output ends or the time runs out. */
  receive(accept: (message: Obj) => boolean): Promise<Obj | undefined>
  /** Everything on stdout until it ends (or the time runs out). */
  readAll(): Promise<string>
  /** Every stdout line seen so far, for a verdict when no line matched. */
  stdout(): string
  stderr(): string
}

export interface Outcome<T> {
  readonly value?: T
  readonly timedOut: boolean
  readonly overflowed: boolean
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  /** Set when the process could not be started at all. */
  readonly spawnError?: string
}

export async function converse<T>(spec: Spec, script: (conversation: Conversation) => Promise<T>): Promise<Outcome<T>> {
  const env: Record<string, string | undefined> = { ...spec.env }
  Object.keys(env).forEach((key) => env[key] === undefined && delete env[key])
  const proc = (() => {
    try {
      // `detached` makes the child its own process group leader, so one signal reaches everything it spawns.
      return Bun.spawn([spec.bin, ...spec.args], {
        cwd: spec.cwd,
        env: env as Record<string, string>,
        stdin: spec.stdin ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      })
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e))
    }
  })()
  if (proc instanceof Error) {
    return { timedOut: false, overflowed: false, exitCode: null, stdout: "", stderr: "", spawnError: proc.message }
  }

  const group = (signal: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, signal)
    } catch {
      try {
        proc.kill(signal)
      } catch {
        // already gone
      }
    }
  }

  let timedOut = false
  let overflowed = false
  let ended = false
  let errText = ""
  const lines: string[] = []
  const seen: string[] = []
  const waiters = new Set<() => void>()
  const wake = () => {
    waiters.forEach((w) => w())
    waiters.clear()
  }
  const timer = setTimeout(() => {
    timedOut = true
    group("SIGKILL")
    wake()
  }, spec.timeoutMs)

  const pumpOut = (async () => {
    const decoder = new TextDecoder()
    let tail = ""
    let bytes = 0
    const reader = proc.stdout.getReader()
    while (true) {
      const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (done) break
      bytes += value.length
      if (bytes > MAX_OUTPUT) {
        overflowed = true
        group("SIGKILL")
        break
      }
      tail += decoder.decode(value, { stream: true })
      const cut = tail.lastIndexOf("\n")
      if (cut >= 0) {
        tail
          .slice(0, cut)
          .split("\n")
          .forEach((l) => {
            const line = l.replace(/\r$/, "")
            seen.push(line)
            if (line.trim()) lines.push(line)
          })
        tail = tail.slice(cut + 1)
        wake()
      }
    }
    const last = (tail + decoder.decode()).replace(/\r$/, "")
    if (last) {
      seen.push(last)
      if (last.trim()) lines.push(last)
    }
    ended = true
    wake()
  })()
  const pumpErr = (async () => {
    const decoder = new TextDecoder()
    const reader = proc.stderr.getReader()
    while (errText.length < MAX_STDERR) {
      const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (done) break
      errText += decoder.decode(value, { stream: true })
    }
    await reader.cancel().catch(() => {})
  })()

  const stdinSink = spec.stdin ? proc.stdin : undefined
  const conversation: Conversation = {
    send(message) {
      try {
        stdinSink?.write(JSON.stringify(message) + "\n")
        void Promise.resolve(stdinSink?.flush()).catch(() => {})
      } catch {
        // the CLI is gone; reading finds out
      }
    },
    async receive(accept) {
      while (true) {
        const line = lines.shift()
        if (line !== undefined) {
          const parsed = (() => {
            try {
              return JSON.parse(line) as unknown
            } catch {
              return undefined
            }
          })()
          if (isObj(parsed) && accept(parsed)) return parsed
        } else if (ended || timedOut || overflowed) return undefined
        else await new Promise<void>((resolve) => waiters.add(resolve))
      }
    },
    async readAll() {
      while (!ended && !timedOut && !overflowed) await new Promise<void>((resolve) => waiters.add(resolve))
      return seen.join("\n")
    },
    stdout: () => seen.join("\n"),
    stderr: () => errText,
  }

  let value: T | undefined
  try {
    value = await script(conversation)
  } catch {
    value = undefined
  }

  // Close stdin and give the CLI a moment to leave on its own; a server that waits for EOF forever is cut down.
  try {
    await Promise.resolve(stdinSink?.end())
  } catch {
    // already closed
  }
  const left = await Promise.race([proc.exited.then(() => true), Bun.sleep(GRACE_MS).then(() => false)])
  if (!left) {
    group("SIGTERM")
    await Promise.race([proc.exited, Bun.sleep(1000)])
  }
  // Whatever the CLI left in its group (a helper holding the pipes open) goes too.
  group("SIGKILL")
  await proc.exited
  clearTimeout(timer)
  await Promise.race([Promise.all([pumpOut, pumpErr]), Bun.sleep(500)])
  ended = true
  return { value, timedOut, overflowed, exitCode: proc.exitCode, stdout: seen.join("\n"), stderr: errText }
}

/** Runs a CLI that answers once and exits. */
export const runOnce = (spec: Omit<Spec, "stdin">) => converse({ ...spec, stdin: false }, (c) => c.readAll())
