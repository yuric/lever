/**
 * Lever's built-in agent (connector `opencode`): an OpenCode session whose Location is the card's worktree.
 *
 * Plain TypeScript over a small `Host` (create, prompt, interrupt) that `index.ts` builds from the plugin context's
 * session API, so tests drive it with a fake host and recorded events. Every plugin instance forwards the session
 * events it receives to `dispatch`; the bus is process-wide, so each event arrives once per instance and is deduped.
 */
export * as OpencodeAgent from "./opencode.js"

import { LeverError, type RunEntry, type RunEvent, type RunHandle } from "../contract.js"

export interface Host {
  /** Creates a session in `directory` and returns its id. */
  create(input: { directory: string; title: string; model?: string }): Promise<string>
  prompt(sessionId: string, text: string): Promise<void>
  /** True when an execution was running and is being interrupted. */
  interrupt(sessionId: string): Promise<boolean>
}

export interface StartInput {
  cwd: string
  title: string
  prompt: string
  resumeSessionId?: string
  model?: string
}

export type Handle = RunHandle & { readonly sessionId: string }

/** The bus events a run reads. `index.ts` subscribes to exactly these. */
export const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.step.ended",
] as const

type Base<Type extends (typeof EVENT_TYPES)[number], Data> = {
  readonly id: string
  readonly type: Type
  readonly data: { readonly sessionID: string } & Data
}

/** The fields Lever reads from those events (a structural subset of OpenCode's event payloads). */
export type Event =
  | Base<"session.execution.succeeded", {}>
  | Base<"session.execution.failed", { readonly error: { readonly message: string } }>
  | Base<"session.execution.interrupted", { readonly reason: string }>
  | Base<"session.text.ended", { readonly text: string }>
  | Base<"session.reasoning.ended", { readonly text: string }>
  | Base<"session.tool.input.started", { readonly id: string; readonly name: string }>
  | Base<"session.tool.called", { readonly id: string; readonly input: Readonly<Record<string, unknown>> }>
  | Base<"session.tool.success", { readonly id: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }>
  | Base<"session.tool.failed", { readonly id: string; readonly error: { readonly message: string } }>
  | Base<"session.step.ended", { readonly cost: number; readonly tokens: { readonly input: number; readonly output: number } }>

/** How long a stop waits for OpenCode to report the interrupted execution before it ends the run itself. */
const STOP_GRACE_MS = 10_000
const SEEN_LIMIT = 2_000

export function make(host: () => Host | undefined) {
  const listeners = new Map<string, (event: Event) => void>()
  const seen = new Set<string>()

  function dispatch(event: Event) {
    if (seen.has(event.id)) return
    seen.add(event.id)
    if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value ?? "")
    listeners.get(event.data.sessionID)?.(event)
  }

  async function start(input: StartInput): Promise<Handle> {
    const current = host()
    if (!current) throw new LeverError("failed", "OpenCode's session API is not available yet")
    const sessionId =
      input.resumeSessionId ?? (await current.create({ directory: input.cwd, title: input.title, model: input.model }))
    const entries = queue<RunEntry>()
    const done = Promise.withResolvers<Awaited<RunHandle["done"]>>()
    const tools = new Map<string, string>()
    let seq = 0
    let lastText: string | undefined
    let ended = false
    const emit = (event: RunEvent) => entries.push({ seq: seq++, at: Date.now(), event })
    const finish = (result: { ok: boolean; summary?: string; error?: string }) => {
      if (ended) return
      ended = true
      listeners.delete(sessionId)
      emit({ type: "result", ok: result.ok, summary: result.summary })
      entries.close()
      done.resolve({ exitCode: null, ok: result.ok, agentSessionId: sessionId, error: result.error })
    }

    // Listen before prompting: the execution can finish before `prompt` returns.
    listeners.set(sessionId, (event) => {
      if (event.type === "session.text.ended") {
        if (event.data.text.trim().length === 0) return
        lastText = event.data.text
        return emit({ type: "text", text: event.data.text })
      }
      if (event.type === "session.reasoning.ended") {
        if (event.data.text.trim().length === 0) return
        return emit({ type: "thinking", text: event.data.text })
      }
      if (event.type === "session.tool.input.started") return void tools.set(event.data.id, event.data.name)
      if (event.type === "session.tool.called")
        return emit({ type: "tool", id: event.data.id, name: tools.get(event.data.id) ?? "tool", status: "started", input: summarize(event.data.input) })
      if (event.type === "session.tool.success")
        return emit({
          type: "tool",
          id: event.data.id,
          name: tools.get(event.data.id) ?? "tool",
          status: "succeeded",
          output: truncate(event.data.content.flatMap((part) => (part.text === undefined ? [] : [part.text])).join("\n"), 2000),
        })
      if (event.type === "session.tool.failed")
        return emit({ type: "tool", id: event.data.id, name: tools.get(event.data.id) ?? "tool", status: "failed", output: truncate(event.data.error.message, 2000) })
      if (event.type === "session.step.ended")
        return emit({ type: "usage", inputTokens: event.data.tokens.input, outputTokens: event.data.tokens.output, costUsd: event.data.cost })
      if (event.type === "session.execution.succeeded") return finish({ ok: true, summary: lastText })
      if (event.type === "session.execution.failed") {
        emit({ type: "error", message: event.data.error.message })
        return finish({ ok: false, error: event.data.error.message })
      }
      finish({
        ok: false,
        summary: "Interrupted",
        error: event.data.reason === "user" ? undefined : `OpenCode interrupted the session (${event.data.reason})`,
      })
    })
    emit({ type: "session", sessionId })
    await current.prompt(sessionId, input.prompt).catch((error: unknown) => {
      listeners.delete(sessionId)
      throw error
    })

    return {
      sessionId,
      entries,
      done: done.promise,
      async stop() {
        // An idle session has nothing to interrupt and will never report one.
        const interrupted = await current.interrupt(sessionId).catch(() => false)
        if (interrupted) await Promise.race([done.promise, Bun.sleep(STOP_GRACE_MS)])
        finish({ ok: false, summary: "Stopped" })
      },
    }
  }

  return { dispatch, start }
}

export type Interface = ReturnType<typeof make>

/** An async iterable fed by `push` and ended by `close`; a single consumer. */
function queue<T>() {
  const items: T[] = []
  let closed = false
  let wake: (() => void) | undefined
  return {
    push(item: T) {
      items.push(item)
      wake?.()
    },
    close() {
      closed = true
      wake?.()
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        const item = items.shift()
        if (item !== undefined) {
          yield item
          continue
        }
        if (closed) return
        await new Promise<void>((resolve) => (wake = resolve))
        wake = undefined
      }
    },
  }
}

// The contract wants a short human summary of a tool's input, not its JSON.
function summarize(input: Readonly<Record<string, unknown>>) {
  const key = ["command", "filePath", "path", "pattern", "url", "query", "description"].find((name) => typeof input[name] === "string")
  return truncate(key ? String(input[key]) : JSON.stringify(input), 200)
}

function truncate(text: string, length: number) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text
}
