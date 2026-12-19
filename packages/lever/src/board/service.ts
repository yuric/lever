/**
 * The board: cards, their worktrees and their runs. Plain async TypeScript; `handlers.ts` adapts it to RPC.
 *
 * Every method takes the RPC's Location directory and resolves the repository from it, so a window opened on the
 * repository and one opened inside a card's worktree share one board.
 */
export * as BoardService from "./service.js"

import fs from "node:fs/promises"
import { Option, Schema } from "effect"
import { AgentCommand } from "../agent/command.js"
import {
  type AgentChoice,
  type CardStatus,
  type Connector,
  type ConnectorService,
  type CredentialService,
  Lever,
  LeverError,
  type McpServer,
  type Run,
  RunEntry,
  type SpawnEnv,
} from "../contract.js"
import { runCommand, type CommandRunner } from "../credential/system.js"
import { OpenRouterProvider } from "../openrouter/provider.js"
import { newId, runFile, runMcpFile, runsRoot } from "../paths.js"
import { BoardGit } from "./git.js"
import type { OpencodeAgent } from "./opencode.js"
import { BoardRuns, type LiveRun } from "./runs.js"
import { BoardStore, type MutableBoard } from "./store.js"

export type Changed = (typeof Lever.Definition.events.changed.schema)["Type"]

export const RESTARTED = "Lever restarted while this run was active"
/** At most this many `changed` events per card per second while a run streams. */
const PROGRESS_PER_SECOND = 4
/** How long a CLI's own `mcp add` may take before it is ended and the run goes ahead without board tools. */
const REGISTER_TIMEOUT_MS = 20_000

const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(RunEntry))

interface Launch {
  readonly cwd: string
  readonly title: string
  readonly prompt: string
  readonly resumeSessionId?: string
}

export interface Dependencies {
  readonly credentials: CredentialService
  readonly connectors: ConnectorService
  readonly native: Pick<OpencodeAgent.Interface, "start">
  readonly notify: (event: Changed) => void
  /** Failures nobody awaits (recording the end of a run). */
  readonly warn: (message: string, cause: unknown) => void
  readonly registry?: BoardRuns.Registry
  /** Lever's board tools for CLI runs (`lever board mcp`). Absent: runs get none. */
  readonly mcp?: McpServer
  /** Runs a CLI's own `mcp add`. Tests pass their own. */
  readonly run?: CommandRunner
}

export function make(deps: Dependencies) {
  const registry = deps.registry ?? BoardRuns.registry
  const runRegistration = deps.run ?? runCommand
  const roots = new Map<string, string>()
  // Per connector and credential: the board tools are in that credential's own CLI config for this server's lifetime.
  const registrations = new Map<string, Promise<boolean>>()
  const progress = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>()
  const store = BoardStore.make({
    initial: async (root) => ({ root, baseBranch: await BoardGit.currentBranch(root), cards: [] }),
    reconcile: (board) => {
      // A run the board calls running that no process in here owns was cut short by a restart.
      const stale = board.cards.flatMap((card) =>
        card.runs.filter((run) => run.state === "running" && !registry.isLive(card.id, run.id)).map((run) => ({ card, run })),
      )
      stale.forEach((item) => {
        item.run.state = "failed"
        item.run.endedAt = Date.now()
        item.run.error = RESTARTED
        if (item.card.status !== "done") BoardStore.place(board, item.card, "in_review")
      })
      return stale.length > 0
    },
  })

  async function resolve(directory: string) {
    const cached = roots.get(directory)
    if (cached) return cached
    const root = await BoardGit.resolveRoot(directory)
    roots.set(directory, root)
    return root
  }

  function changed(root: string, cardId?: string, runId?: string) {
    deps.notify({ scope: "board", root, cardId, runId })
  }

  async function edit<A>(directory: string, change: (board: MutableBoard, root: string) => A | Promise<A>, cardId?: string) {
    const root = await resolve(directory)
    const result = await store.update(root, (board) => change(board, root))
    changed(root, cardId)
    return result
  }

  async function launch(directory: string, id: string, input: { prompt?: string; followUp: boolean; agent?: AgentChoice }) {
    const root = await resolve(directory)
    registry.reserve(id)
    return start(root, id, input).finally(() => registry.release(id))
  }

  async function start(root: string, id: string, input: { prompt?: string; followUp: boolean; agent?: AgentChoice }) {
    const board = await store.read(root)
    const card = find(board, id)
    const choice = input.agent ?? card.agent
    const resumeSessionId = input.followUp ? resumable(card) : undefined
    const prompt = input.prompt ?? (card.description.trim() ? `${card.title}\n\n${card.description}` : card.title)
    if (prompt.trim().length === 0) throw new LeverError("invalid", "The prompt is empty")
    // Known before the agent starts: Claude Code's MCP config file is named after it.
    const runId = newId("run")
    const agent = await prepare(choice, runId)
    const worktree = await BoardGit.createWorktree(root, card.worktree ?? BoardGit.worktreeFor(root, card, board.baseBranch))
    await fs.mkdir(runsRoot(), { recursive: true })
    const started = await agent({ cwd: worktree.path, title: card.title, prompt, resumeSessionId })
    const handle = started.handle
    const run: Run = {
      id: runId,
      cardId: id,
      connector: choice.connector,
      credentialId: choice.credentialId,
      prompt,
      state: "running",
      startedAt: Date.now(),
      opencodeSessionId: started.opencodeSessionId,
    }
    const finished = Promise.withResolvers<void>()
    const live: LiveRun = { runId: run.id, cardId: id, root, handle, entries: [], stopRequested: false, finished: finished.promise }
    // Live before it is persisted as running, so no reader ever reconciles it as a leftover of a restart.
    registry.add(live)
    const saved = await store
      .update(root, (current) => {
        const started = find(current, id)
        // A start that names an agent keeps it, so a follow-up resumes the same CLI and credential.
        if (input.agent) started.agent = { ...input.agent }
        started.worktree = worktree
        started.runs.push(run)
        if (started.status !== "in_progress") BoardStore.place(current, started, "in_progress")
        started.updatedAt = run.startedAt
        return { card: started, run }
      })
      .catch(async (error: unknown) => {
        await handle.stop().catch(() => undefined)
        registry.remove(live)
        await forgetConfig(run.id)
        finished.resolve()
        throw error
      })
    void consume(live).then(finished.resolve, (cause: unknown) => {
      deps.warn("Lever could not record the end of a run", cause)
      finished.resolve()
    })
    changed(root, id, run.id)
    return saved
  }

  /** Validates the card's agent and returns how to start it. CLI agents run as their credential and nobody else. */
  async function prepare(agent: AgentChoice, runId: string) {
    const model = agent.model
    if (agent.connector === "opencode") {
      const native = agent.credentialId === undefined ? model : await openRouterModel(agent.credentialId, model)
      return async (input: Launch) => {
        const handle = await deps.native.start({ ...input, model: native })
        return { handle, opencodeSessionId: handle.sessionId }
      }
    }
    if (!agent.credentialId) throw new LeverError("invalid", `Pick a credential for ${agent.connector}`)
    const credential = await deps.credentials.get(agent.credentialId)
    if (!credential) throw new LeverError("not_found", `Credential ${agent.credentialId} no longer exists`)
    const connector = deps.connectors.get(agent.connector)
    if (connector.provider !== credential.provider)
      throw new LeverError("invalid", `${connector.label} runs ${connector.provider} credentials, not ${credential.provider}`)
    if (!connector.kinds.includes(credential.kind))
      throw new LeverError("invalid", `${connector.label} cannot run under a ${credential.kind} credential`)
    const env = await deps.credentials.spawnEnv(credential.id)
    const id = agent.connector
    return async (input: Launch) => {
      const mcp = await boardTools(connector, credential.id, env, runId)
      const handle = await deps.connectors
        .start(id, { cwd: input.cwd, prompt: input.prompt, env, resumeSessionId: input.resumeSessionId, model, mcp })
        .catch(async (error: unknown) => {
          await forgetConfig(runId)
          throw error
        })
      return { handle, opencodeSessionId: undefined }
    }
  }

  /**
   * OpenCode's own agent on an OpenRouter key runs on the OpenCode provider Lever registers for that credential, with
   * an OpenRouter model id (`anthropic/claude-sonnet-4.5`) as the model.
   */
  async function openRouterModel(credentialId: string, model: string | undefined) {
    const credential = await deps.credentials.get(credentialId)
    if (!credential) throw new LeverError("not_found", `Credential ${credentialId} no longer exists`)
    if (credential.provider !== "openrouter" || credential.kind !== "api_key")
      throw new LeverError("invalid", `OpenCode runs on an OpenRouter API key, not a ${credential.provider} ${credential.kind} credential`)
    if (!credential.hasSecret) throw new LeverError("invalid", `${credential.label} has no key stored; set its OpenRouter key first`)
    const id = model?.trim()
    if (!id) throw new LeverError("invalid", "Pick an OpenRouter model for this card, such as anthropic/claude-sonnet-4.5")
    return `${OpenRouterProvider.providerId(credential.id)}/${id}`
  }

  /**
   * The board tools for one CLI run. A CLI that takes MCP servers on its command line gets them with a per-run config
   * file; one that only reads its own config has them registered there first. A registration that fails does not fail
   * the run: without the tools the agent still does its work.
   */
  async function boardTools(connector: Connector, credentialId: string, env: SpawnEnv, runId: string): Promise<McpServer | undefined> {
    const mcp = deps.mcp
    if (!mcp) return undefined
    if (connector.mcpRegister) return (await register(connector, credentialId, env, mcp)) ? mcp : undefined
    // Codex takes the server as `-c` overrides; only Claude Code reads it from a file.
    if (connector.id !== "claude-code") return mcp
    const configFile = runMcpFile(runId)
    await AgentCommand.writeConfig(configFile, mcp)
    return { ...mcp, configFile }
  }

  /** Once per connector and credential while this server lives; a failure is retried by the next run. */
  async function register(connector: Connector, credentialId: string, env: SpawnEnv, mcp: McpServer) {
    const key = `${connector.id}:${credentialId}`
    const pending = registrations.get(key) ?? registerNow(connector, env, mcp)
    registrations.set(key, pending)
    const ok = await pending
    if (!ok && registrations.get(key) === pending) registrations.delete(key)
    return ok
  }

  async function registerNow(connector: Connector, env: SpawnEnv, mcp: McpServer) {
    const argv = [connector.bin, ...(connector.mcpRegister?.(mcp) ?? [])]
    // How it went wrong, never what the CLI said: its output may echo its environment, which holds the credential's key.
    const failure = await runRegistration(argv, { env, timeoutMs: REGISTER_TIMEOUT_MS }).then(
      (result) => {
        if (result.missing) return "not installed"
        if (result.timedOut) return "timed out"
        return result.exitCode === 0 ? undefined : `exit ${result.exitCode}`
      },
      (error: unknown) => message(error),
    )
    if (failure === undefined) return true
    deps.warn(`${connector.label} could not add Lever's board tools to its config (${failure}); the run goes ahead without them`, failure)
    return false
  }

  async function consume(live: LiveRun) {
    const failure = await drain(live).then(
      () => undefined,
      (error: unknown) => message(error),
    )
    // The output could not be read or recorded: do not leave the agent running unobserved.
    if (failure !== undefined) await live.handle.stop().catch(() => undefined)
    const result = await live.handle.done.catch((error: unknown) => ({
      exitCode: null,
      ok: false,
      agentSessionId: undefined,
      error: message(error),
    }))
    const pending = progress.get(live.cardId)
    if (pending?.timer) clearTimeout(pending.timer)
    progress.delete(live.cardId)
    await store
      .update(live.root, (board) => {
        const card = board.cards.find((candidate) => candidate.id === live.cardId)
        const run = card?.runs.find((candidate) => candidate.id === live.runId)
        if (!card || !run) return
        run.state = live.stopRequested ? "stopped" : result.ok && failure === undefined ? "succeeded" : "failed"
        run.endedAt = Date.now()
        run.exitCode = result.exitCode
        run.agentSessionId = result.agentSessionId ?? run.agentSessionId
        run.error = failure ?? result.error
        if (card.status !== "done") BoardStore.place(board, card, "in_review")
        card.updatedAt = run.endedAt
      })
      .finally(async () => {
        registry.remove(live)
        changed(live.root, live.cardId, live.runId)
        await forgetConfig(live.runId)
      })
  }

  async function drain(live: LiveRun) {
    for await (const entry of live.handle.entries) {
      live.entries.push(entry)
      await fs.appendFile(runFile(live.runId), JSON.stringify(entry) + "\n")
      // Saved as soon as it is known, so a follow-up can resume even if this process dies mid-run.
      if (entry.event.type === "session") await recordSession(live, entry.event.sessionId)
      streamed(live)
    }
  }

  async function recordSession(live: LiveRun, sessionId: string) {
    await store.update(live.root, (board) => {
      const run = board.cards.find((card) => card.id === live.cardId)?.runs.find((candidate) => candidate.id === live.runId)
      if (run) run.agentSessionId = sessionId
    })
  }

  // Leading and trailing edge: the first entry notifies at once, a burst at most PROGRESS_PER_SECOND times a second.
  function streamed(live: LiveRun) {
    const state = progress.get(live.cardId) ?? { last: 0 }
    progress.set(live.cardId, state)
    if (state.timer) return
    const fire = () => {
      state.timer = undefined
      state.last = Date.now()
      changed(live.root, live.cardId, live.runId)
    }
    const wait = state.last + 1000 / PROGRESS_PER_SECOND - Date.now()
    if (wait <= 0) return fire()
    state.timer = setTimeout(fire, wait)
  }

  return {
    resolve,

    get: async (directory: string) => store.read(await resolve(directory)),

    setBase: async (directory: string, baseBranch: string) => {
      const root = await resolve(directory)
      if (!(await BoardGit.hasCommit(root, baseBranch))) throw new LeverError("invalid", `${baseBranch} is not a branch or commit of this repository`)
      return edit(directory, (board) => {
        board.baseBranch = baseBranch
        return board
      })
    },

    create: (directory: string, input: { title: string; description?: string; agent: AgentChoice; status?: CardStatus }) => {
      const id = newId("card")
      return edit(
        directory,
        (board) => {
          const now = Date.now()
          const card = {
            id,
            title: title(input.title),
            description: input.description ?? "",
            status: input.status ?? "todo",
            order: 0,
            agent: { ...input.agent },
            runs: [],
            createdAt: now,
            updatedAt: now,
          }
          board.cards.push(card)
          BoardStore.place(board, card, card.status)
          return card
        },
        id,
      )
    },

    update: (directory: string, input: { id: string; title?: string; description?: string; agent?: AgentChoice }) =>
      edit(
        directory,
        (board) => {
          const card = find(board, input.id)
          if (input.title !== undefined) card.title = title(input.title)
          if (input.description !== undefined) card.description = input.description
          if (input.agent !== undefined) card.agent = { ...input.agent }
          card.updatedAt = Date.now()
          return card
        },
        input.id,
      ),

    move: (directory: string, input: { id: string; status: CardStatus; before?: string }) =>
      edit(
        directory,
        (board) => {
          const card = find(board, input.id)
          if (!BoardStore.place(board, card, input.status, input.before))
            throw new LeverError("invalid", `Card ${input.before} is not in ${input.status}`)
          card.updatedAt = Date.now()
          return card
        },
        input.id,
      ),

    remove: async (directory: string, input: { id: string; removeWorktree: boolean }) => {
      const runs = await edit(
        directory,
        async (board, root) => {
          const card = find(board, input.id)
          if (registry.busy(card.id)) throw new LeverError("conflict", "Stop the card's run before deleting it")
          if (input.removeWorktree && card.worktree) await BoardGit.removeWorktree(root, card.worktree.path)
          board.cards.splice(board.cards.indexOf(card), 1)
          return card.runs.map((run) => run.id)
        },
        input.id,
      )
      await Promise.all(runs.map((runId) => fs.rm(runFile(runId), { force: true })))
      return true
    },

    /** `agent`, when given, replaces the card's agent for this run and after it. */
    start: (directory: string, input: { id: string; prompt?: string; agent?: AgentChoice }) =>
      launch(directory, input.id, { prompt: input.prompt, followUp: false, agent: input.agent }),

    followUp: (directory: string, input: { id: string; prompt: string }) => launch(directory, input.id, { prompt: input.prompt, followUp: true }),

    stop: async (directory: string, id: string) => {
      const root = await resolve(directory)
      find(await store.read(root), id)
      const live = registry.get(id)
      if (live) {
        live.stopRequested = true
        await live.handle.stop()
        await live.finished
      }
      return find(await store.read(root), id)
    },

    log: async (directory: string, input: { id: string; runId?: string; after?: number }) => {
      const card = find(await store.read(await resolve(directory)), input.id)
      const run = input.runId === undefined ? card.runs.at(-1) : card.runs.find((candidate) => candidate.id === input.runId)
      if (!run) throw new LeverError("not_found", input.runId === undefined ? "This card has not run yet" : `Run ${input.runId} not found`)
      const live = registry.get(card.id)
      const entries = live?.runId === run.id ? live.entries : await readLog(run.id)
      const after = input.after ?? -1
      return { runId: run.id, entries: entries.filter((entry) => entry.seq > after), done: live?.runId !== run.id }
    },

    diff: async (directory: string, id: string) => {
      const card = find(await store.read(await resolve(directory)), id)
      if (!card.worktree || !(await BoardGit.exists(card.worktree.path)))
        throw new LeverError("not_found", "This card has no worktree yet; start it first")
      return BoardGit.diff(card.worktree)
    },
  }
}

export type Interface = ReturnType<typeof make>

function find(board: MutableBoard, id: string) {
  const card = board.cards.find((candidate) => candidate.id === id)
  if (!card) throw new LeverError("not_found", `Card ${id} not found`)
  return card
}

function title(text: string) {
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new LeverError("invalid", "A card needs a title")
  return trimmed
}

/** The agent session a follow-up resumes: the last run's, when it ran under the card's current agent. */
function resumable(card: MutableBoard["cards"][number]) {
  const last = card.runs.at(-1)
  if (!last) throw new LeverError("invalid", "This card has not run yet; start it first")
  // A CLI keeps its sessions in the credential's config dir, so another connector or credential cannot resume it.
  if (last.connector !== card.agent.connector || last.credentialId !== card.agent.credentialId)
    throw new LeverError("invalid", "The card's agent changed since its last run; start it again instead")
  const sessionId = last.agentSessionId ?? last.opencodeSessionId
  if (!sessionId) throw new LeverError("invalid", "The last run has no agent session to resume; start it again instead")
  return sessionId
}

/** A run's Claude Code MCP config, if it had one, lives only as long as the run. */
function forgetConfig(runId: string) {
  return fs.rm(runMcpFile(runId), { force: true })
}

async function readLog(runId: string) {
  const file = Bun.file(runFile(runId))
  if (!(await file.exists())) return []
  // A line cut short by a crash does not decode and is skipped.
  return (await file.text()).split("\n").flatMap((line) => Option.toArray(decodeEntry(line)))
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
