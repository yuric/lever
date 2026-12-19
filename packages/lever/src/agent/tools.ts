/**
 * Lever's board as tools for agents: one table, served to the official CLIs over MCP (`mcp.ts`, through the
 * `lever board mcp` bridge) and to OpenCode's own agents in-process (`index.ts`). Both sides get the same JSON text.
 *
 * A tool acts for a caller, known only by its working directory: that picks the board (a card worktree maps to its
 * repository) and the caller's own card, which it may not delete or stop. Credentials are listed without their
 * secrets, and nothing here creates, signs in, re-keys or deletes one.
 */
export * as AgentTools from "./tools.js"

import fs from "node:fs/promises"
import path from "node:path"
import { type JsonSchema, Result, Schema } from "effect"
import {
  AgentChoice,
  type Card,
  CardStatus,
  type ConnectorService,
  type CredentialService,
  LeverError,
  type UsageService,
} from "../contract.js"
import { OPENCODE } from "../board/handlers.js"
import type { BoardService } from "../board/service.js"

/** OpenCode registers the tools under this namespace; MCP names them `lever_<name>`, so both see `lever_board`. */
export const NAMESPACE = "lever"

/** How the tools describe themselves to OpenCode's Code Mode, and in MCP's `initialize`. */
export const INSTRUCTIONS =
  "Lever's Kanban board for the repository you are working in. Every card has its own git worktree and branch and is " +
  "worked on by the agent it names. Start with lever_board; it also tells you which card is yours."

export interface Caller {
  /** Absolute working directory of the agent calling the tool. */
  readonly directory: string
}

export interface Dependencies {
  readonly board: BoardService.Interface
  readonly credentials: Pick<CredentialService, "list">
  readonly connectors: Pick<ConnectorService, "list">
  /** Absent until usage readings are wired up; the usage tool is left out then. */
  readonly usage?: UsageService
}

export interface AgentTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonSchema.JsonSchema
  /** Reads only. MCP announces it as `readOnlyHint`; OpenCode may repeat it on a Code Mode resume. */
  readonly readOnly: boolean
  /**
   * Starts, stops or deletes an agent's work. In an OpenCode chat it asks the person first (see native.ts); a board
   * run's own session allows everything, so its agent is not held up.
   */
  readonly asks: boolean
  /** Decodes `input` and runs the tool. Expected failures are `LeverError`s. */
  call(input: unknown, caller: Caller): Promise<unknown>
}

const LOG_LIMIT = 100
const LOG_LIMIT_MAX = 500

const id = Schema.String.annotate({ description: "The card's id (card_...), from lever_board." })
const agent = AgentChoice.annotate({
  description:
    "Who works on the card: connector `opencode` (OpenCode's own agent, no credential) or an official CLI " +
    "(`claude-code`, `codex`, `gemini`, `antigravity`, `grok`) with the id of a saved credential of its provider. " +
    "model is optional: for opencode an OpenCode provider/model on the providers connected in OpenCode itself, such " +
    "as openrouter/anthropic/claude-sonnet-4.5 on the OpenRouter key connected there; the CLI's own model name otherwise.",
})
const status = CardStatus.annotate({ description: "The column: todo, in_progress, in_review or done." })

export function make(deps: Dependencies): AgentTool[] {
  const board = deps.board
  const usage = deps.usage

  const tools = [
    define({
      name: "board",
      description:
        "Read the board: the repository root, the base branch new worktrees are cut from, and every card with its " +
        "column, agent, branch and latest run. yourCardId is the card whose worktree you are working in (null if none).",
      input: Schema.Struct({}),
      readOnly: true,
      run: async (_, caller) => {
        const current = await board.get(caller.directory)
        const own = await ownCard(current.cards, caller.directory)
        const columns = CardStatus.literals
        const cards = [...current.cards].sort((a, b) => columns.indexOf(a.status) - columns.indexOf(b.status) || a.order - b.order)
        return { root: current.root, baseBranch: current.baseBranch, yourCardId: own?.id ?? null, cards: cards.map(summary) }
      },
    }),
    define({
      name: "card",
      description: "Read one card in full: its description, agent, worktree and every run, oldest first.",
      input: Schema.Struct({ id }),
      readOnly: true,
      run: async (input, caller) => {
        const current = await board.get(caller.directory)
        const card = current.cards.find((candidate) => candidate.id === input.id)
        if (!card) throw new LeverError("not_found", `Card ${input.id} not found`)
        return { card, yours: (await ownCard([card], caller.directory)) !== undefined }
      },
    }),
    define({
      name: "card_create",
      description:
        "Create a card, in To do unless you give a status. It does not run until lever_card_start. Without an " +
        "agent it gets OpenCode's own agent on OpenCode's own providers.",
      input: Schema.Struct({
        title: Schema.String,
        description: Schema.optionalKey(Schema.String),
        status: Schema.optionalKey(status),
        agent: Schema.optionalKey(agent),
      }),
      readOnly: false,
      run: async (input, caller) => ({
        card: await board.create(caller.directory, { ...input, agent: input.agent ?? { connector: "opencode" } }),
      }),
    }),
    define({
      name: "card_update",
      description: "Change a card's title, description or agent. A new agent takes over from the card's next start.",
      input: Schema.Struct({
        id,
        title: Schema.optionalKey(Schema.String),
        description: Schema.optionalKey(Schema.String),
        agent: Schema.optionalKey(agent),
      }),
      readOnly: false,
      run: async (input, caller) => ({ card: await board.update(caller.directory, input) }),
    }),
    define({
      name: "card_move",
      description:
        "Move a card to a column, before another card of that column or at its end. Moving never starts or stops " +
        "its agent.",
      input: Schema.Struct({
        id,
        status,
        before: Schema.optionalKey(Schema.String.annotate({ description: "Put it before this card id; absent puts it last." })),
      }),
      readOnly: false,
      run: async (input, caller) => ({ card: await board.move(caller.directory, input) }),
    }),
    define({
      name: "card_delete",
      description:
        "Delete a card and its run logs. A running card must be stopped first. Its worktree is kept unless " +
        "removeWorktree is true; its branch is always kept. You cannot delete your own card.",
      input: Schema.Struct({ id, removeWorktree: Schema.optionalKey(Schema.Boolean) }),
      readOnly: false,
      asks: true,
      run: async (input, caller) => {
        await refuseOwn(input.id, caller, "delete")
        return { deleted: await board.remove(caller.directory, { id: input.id, removeWorktree: input.removeWorktree ?? false }) }
      },
    }),
    define({
      name: "card_start",
      description:
        "Start a card's agent in the card's own git worktree (made on first start, on branch lever/<id>-<slug>) " +
        "and move the card to In progress. agent, when given, is saved on the card first: this is how you pick the " +
        "CLI and credential that work on it (see lever_connectors and lever_credentials), or OpenCode's own agent " +
        "and a model of OpenCode's own providers, such as openrouter/anthropic/claude-sonnet-4.5 on the OpenRouter " +
        "key connected in OpenCode. prompt defaults to the card's title and description. Returns once the agent is " +
        "running; follow it with lever_card and lever_card_log.",
      input: Schema.Struct({ id, prompt: Schema.optionalKey(Schema.String), agent: Schema.optionalKey(agent) }),
      readOnly: false,
      asks: true,
      run: (input, caller) => board.start(caller.directory, input),
    }),
    define({
      name: "card_follow_up",
      description: "Give a card whose agent has finished a new prompt, resuming the same agent session in the same worktree.",
      input: Schema.Struct({ id, prompt: Schema.String }),
      readOnly: false,
      asks: true,
      run: (input, caller) => board.followUp(caller.directory, input),
    }),
    define({
      name: "card_stop",
      description: "Stop a card's running agent; the card moves to In review. You cannot stop your own card.",
      input: Schema.Struct({ id }),
      readOnly: false,
      asks: true,
      run: async (input, caller) => {
        await refuseOwn(input.id, caller, "stop")
        return { card: await board.stop(caller.directory, input.id) }
      },
    }),
    define({
      name: "card_log",
      description:
        "Read a run's output as entries (text, thinking, tool calls, usage, errors, the final result), each with a " +
        "seq. Defaults to the card's latest run. Without after: the last `limit` entries; with after: up to `limit` " +
        "entries after that seq. done is false while the run is still going.",
      input: Schema.Struct({
        id,
        runId: Schema.optionalKey(Schema.String),
        after: Schema.optionalKey(Schema.Int.annotate({ description: "Return entries after this seq." })),
        limit: Schema.optionalKey(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: LOG_LIMIT_MAX })).annotate({ description: `At most this many entries (default ${LOG_LIMIT}).` }),
        ),
      }),
      readOnly: true,
      run: async (input, caller) => {
        const log = await board.log(caller.directory, input)
        const limit = input.limit ?? LOG_LIMIT
        const entries = input.after === undefined ? log.entries.slice(-limit) : log.entries.slice(0, limit)
        return { runId: log.runId, done: log.done, entries, more: entries.length < log.entries.length }
      },
    }),
    define({
      name: "card_diff",
      description: "What a card's worktree changed: git diff --stat against its base branch, plus uncommitted files.",
      input: Schema.Struct({ id }),
      readOnly: true,
      run: (input, caller) => board.diff(caller.directory, input.id),
    }),
    define({
      name: "connectors",
      description:
        "The agents a card can run: OpenCode's own agent, which takes no credential and runs on the providers " +
        "connected in OpenCode itself (an OpenRouter key there gives models such as " +
        "openrouter/anthropic/claude-sonnet-4.5), and each official CLI, with its provider, the credential kinds it " +
        "accepts and whether it is installed.",
      input: Schema.Struct({}),
      readOnly: true,
      run: async () => ({ connectors: [OPENCODE, ...(await deps.connectors.list())] }),
    }),
    define({
      name: "credentials",
      description:
        "The saved credentials a CLI agent can run under: id, provider, kind (subscription or api_key), label, " +
        "status and account email. Secrets are never shown.",
      input: Schema.Struct({}),
      readOnly: true,
      run: async () => ({
        credentials: (await deps.credentials.list()).map((credential) => ({
          id: credential.id,
          provider: credential.provider,
          kind: credential.kind,
          label: credential.label,
          status: credential.status,
          email: credential.accountEmail ?? null,
        })),
      }),
    }),
  ]
  if (!usage) return tools
  return [
    ...tools,
    define({
      name: "usage",
      description:
        "usage: each subscription credential's usage limits as its own CLI reports them (share used, when it " +
        "resets); ids narrows it to those credentials. opencode: the credit use of the OpenRouter key connected in " +
        "OpenCode itself (source names where that key comes from, never the key). Answers from the stored readings " +
        "unless refresh is true, which reads them now and takes longer.",
      input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String)), refresh: Schema.optionalKey(Schema.Boolean) }),
      readOnly: true,
      run: async (input) => {
        const [credentials, opencode] = await Promise.all([
          input.refresh ? usage.refresh(input.ids) : usage.list(input.ids),
          usage.opencode({ refresh: input.refresh }),
        ])
        return { usage: credentials, opencode }
      },
    }),
  ]

  async function refuseOwn(cardId: string, caller: Caller, action: string) {
    const own = await ownCard((await board.get(caller.directory)).cards, caller.directory)
    if (own?.id === cardId) throw new LeverError("conflict", `You cannot ${action} your own card ${cardId}: you are working in its worktree`)
  }
}

/** Runs a tool and renders what both MCP and OpenCode return: one JSON text, and whether it is an error. */
export async function invoke(tool: AgentTool, input: unknown, caller: Caller) {
  return tool.call(input, caller).then(
    (value) => ({ isError: false, text: JSON.stringify(value) }),
    (error: unknown) => ({ isError: true, text: JSON.stringify({ error: describe(error) }) }),
  )
}

function define<S extends Schema.ConstraintDecoder<unknown> & Schema.Top & { readonly fields: Schema.Struct.Fields }>(tool: {
  readonly name: string
  readonly description: string
  readonly input: S
  readonly readOnly: boolean
  readonly asks?: boolean
  readonly run: (input: S["Type"], caller: Caller) => Promise<unknown>
}): AgentTool {
  const decode = Schema.decodeUnknownResult(tool.input)
  return {
    name: tool.name,
    description: tool.description,
    // Effect writes an empty struct as `{ not: { type: "null" } }`; tool parameters must describe an object.
    inputSchema:
      Object.keys(tool.input.fields).length === 0
        ? { type: "object", properties: {}, additionalProperties: false }
        : Schema.toJsonSchemaDocument(tool.input).schema,
    readOnly: tool.readOnly,
    asks: tool.asks ?? false,
    call: async (input, caller) => {
      const decoded = decode(input ?? {})
      if (Result.isFailure(decoded)) throw new LeverError("invalid", `Invalid arguments for ${NAMESPACE}_${tool.name}: ${decoded.failure.message}`)
      return tool.run(decoded.success, caller)
    },
  }
}

function summary(card: Card) {
  const run = card.runs.at(-1)
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    agent: card.agent,
    branch: card.worktree?.branch ?? null,
    latestRun: run
      ? { id: run.id, state: run.state, connector: run.connector, startedAt: run.startedAt, endedAt: run.endedAt ?? null, error: run.error ?? null }
      : null,
  }
}

/** The card whose worktree holds `directory`. Paths are compared resolved: macOS reports /private/tmp for /tmp. */
async function ownCard(cards: readonly Card[], directory: string) {
  const here = await real(directory)
  const owners = await Promise.all(
    cards.map(async (card) => (card.worktree && isWithin(await real(card.worktree.path), here) ? card : undefined)),
  )
  return owners.find((card) => card !== undefined)
}

const real = (file: string) => fs.realpath(file).catch(() => path.resolve(file))

function isWithin(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return !relative.startsWith("..") && !path.isAbsolute(relative)
}

function describe(error: unknown) {
  if (error instanceof LeverError)
    return { code: error.code, message: error.message, detail: typeof error.cause === "string" ? error.cause : undefined }
  return { code: "failed", message: error instanceof Error ? error.message : String(error) }
}
