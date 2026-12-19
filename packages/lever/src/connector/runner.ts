import { LeverError, type Connector, type RunEntry, type RunEvent, type RunHandle, type StartInput } from "../contract.js"
import { raw } from "./util.js"

/** Splits a byte stream into lines and hands each non-empty one to `onLine`. Resolves when the stream ends or is cancelled. */
type Reader = { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }

async function pump(reader: Reader, onLine: (line: string) => void) {
  const decoder = new TextDecoder()
  let tail = ""
  const flush = (text: string) =>
    text.split("\n").forEach((l) => l.trim() && onLine(l.replace(/\r$/, "")))
  while (true) {
    const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
    if (done) break
    tail += decoder.decode(value, { stream: true })
    const cut = tail.lastIndexOf("\n")
    if (cut >= 0) {
      flush(tail.slice(0, cut))
      tail = tail.slice(cut + 1)
    }
  }
  flush(tail + decoder.decode())
}

export async function startRun(connector: Connector, input: StartInput): Promise<RunHandle> {
  const found = await connector.detect()
  if (!found.installed || !found.path) throw new LeverError("conflict", `${connector.label} is not installed: \`${connector.bin}\` was not found on PATH or in the usual install directories`)

  const env: Record<string, string | undefined> = { ...process.env, ...input.env }
  Object.keys(env).forEach((k) => env[k] === undefined && delete env[k])

  const entries: RunEntry[] = []
  const waiters = new Set<() => void>()
  let finished = false
  const wake = () => {
    waiters.forEach((w) => w())
    waiters.clear()
  }
  const push = (event: RunEvent) => {
    entries.push({ seq: entries.length, at: Date.now(), event })
    wake()
  }
  const entriesIterable: AsyncIterable<RunEntry> = {
    async *[Symbol.asyncIterator]() {
      for (let i = 0; ; ) {
        if (i < entries.length) yield entries[i++]!
        else if (finished) return
        else await new Promise<void>((r) => waiters.add(r))
      }
    },
  }
  const summary = () => {
    const events = entries.map((e) => e.event)
    const last = <T extends RunEvent["type"]>(type: T) => events.findLast((e): e is Extract<RunEvent, { type: T }> => e.type === type)
    return { ok: last("result")?.ok ?? false, agentSessionId: last("session")?.sessionId, error: last("error")?.message }
  }

  const proc = (() => {
    try {
      // `detached` puts the child in its own process group so stop() can signal it and everything it spawned.
      return Bun.spawn([found.path, ...connector.argv(input)], { cwd: input.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true })
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e))
    }
  })()

  if (proc instanceof Error) {
    push({ type: "error", message: `Could not start ${connector.label}: ${proc.message}` })
    finished = true
    wake()
    const result = Promise.resolve({ exitCode: null, ...summary() })
    return { entries: entriesIterable, stop: async () => {}, done: result }
  }

  const state: Record<string, unknown> = {}
  const outReader = proc.stdout.getReader()
  const errReader = proc.stderr.getReader()
  const pumped = Promise.all([
    pump(outReader, (line) => {
      const events = (() => {
        try {
          return connector.parse(line, state)
        } catch {
          return [raw(line)]
        }
      })()
      events.forEach(push)
    }),
    pump(errReader, (line) => push(raw(line, "stderr"))),
  ])

  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, sig)
    } catch {
      proc.kill(sig)
    }
  }

  const done = (async () => {
    await proc.exited
    // A grandchild that inherited the pipes can hold them open after the CLI exits; give the drain a moment, then cut it.
    await Promise.race([pumped, Bun.sleep(2000)])
    await Promise.all([outReader.cancel().catch(() => {}), errReader.cancel().catch(() => {})])
    await pumped
    finished = true
    wake()
    return { exitCode: proc.exitCode, ...summary() }
  })()

  return {
    entries: entriesIterable,
    done,
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return void (await proc.exited)
      signal("SIGTERM")
      const timer = setTimeout(() => signal("SIGKILL"), 5000)
      await proc.exited
      clearTimeout(timer)
      signal("SIGKILL") // reap anything the CLI left in its group
      await done
    },
  }
}
