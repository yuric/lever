/**
 * Lever's shared contract. Every Lever module and the desktop plugin build against this file.
 *
 * Owned by the integrator. Tracks may not change a name, field or method here; propose a change instead.
 *
 * Layout of `packages/lever/src`:
 *   contract.ts          — this file (schemas, RPC definition, module interfaces)
 *   paths.ts             — Lever's on-disk layout under LEVER_HOME
 *   credential/**        — credentials: engines, store, spawn env, verify, login command, delete
 *   connector/**         — one connector per outside CLI: argv, line parser, detect; plus the process runner
 *   board/**             — cards, worktrees, runs, the native OpenCode agent, RPC handlers
 *   index.ts             — the server plugin that wires board + credential + connector into RPC
 */
export * as Lever from "./contract.js"

import { Schema } from "effect"
import { Rpc } from "@opencode/schema/rpc"
import { optional } from "@opencode/schema/schema"

// ─── Providers and credentials ──────────────────────────────────────────────────────────────────────────────────────

export const Provider = Schema.Literals(["anthropic", "openai", "google", "xai"])
export type Provider = typeof Provider.Type

/** `subscription`: the provider's own CLI login (or a `claude setup-token`). `api_key`: a metered key. */
export const CredentialKind = Schema.Literals(["subscription", "api_key"])
export type CredentialKind = typeof CredentialKind.Type

/** `unverified` never becomes `expired`: it never worked. Only a definite auth failure expires an active credential. */
export const CredentialStatus = Schema.Literals(["unverified", "active", "expired"])
export type CredentialStatus = typeof CredentialStatus.Type

/**
 * Why a verify said no. `unavailable` and `unsupported` never change a credential's status.
 *   not_logged_in — nothing ever signed in to this config dir
 *   auth_failed   — a stored login or key exists and the provider rejected it
 *   wrong_auth    — something answered, but not this credential (an inherited key, another account's login)
 *   unavailable   — could not find out (CLI missing, timeout, offline, unparseable output, locked keychain)
 *   unsupported   — this provider/kind has no CLI login (google subscription)
 */
export const VerifyReason = Schema.Literals(["not_logged_in", "auth_failed", "wrong_auth", "unavailable", "unsupported"])
export type VerifyReason = typeof VerifyReason.Type

/** What the server returns about a credential. The secret itself never leaves the server. */
export const Credential = Schema.Struct({
  id: Schema.String, // "cred_" + 12 lowercase base32 chars
  provider: Provider,
  kind: CredentialKind,
  label: Schema.String,
  status: CredentialStatus,
  accountEmail: optional(Schema.String),
  /** Absolute path, allocated as `<LEVER_HOME>/credentials/<id>`. The credential owns it. */
  configDir: Schema.String,
  /** An API key, or for anthropic subscriptions an optional `claude setup-token` token, is stored. */
  hasSecret: Schema.Boolean,
  createdAt: Schema.Number, // epoch ms
  verifiedAt: optional(Schema.Number),
  lastReason: optional(VerifyReason),
  lastDetail: optional(Schema.String),
})
export type Credential = typeof Credential.Type

/** A shell command the user runs in their own terminal to sign a subscription credential in. */
export const LoginCommand = Schema.Struct({
  command: Schema.String, // e.g. `CLAUDE_CONFIG_DIR='/Users/me/.lever/credentials/cred_x' claude auth login --claudeai`
  note: Schema.String,
})
export type LoginCommand = typeof LoginCommand.Type

// ─── Connectors (outside CLIs) and runs ─────────────────────────────────────────────────────────────────────────────

/** `opencode` is Lever's own built-in agent (an OpenCode session in the card's worktree), not a subprocess. */
export const ConnectorId = Schema.Literals(["opencode", "claude-code", "codex", "gemini", "grok"])
export type ConnectorId = typeof ConnectorId.Type
export type CliConnectorId = Exclude<ConnectorId, "opencode">

export const ConnectorInfo = Schema.Struct({
  id: ConnectorId,
  label: Schema.String, // "Claude Code", "Codex", "Gemini CLI", "Grok Build", "OpenCode"
  provider: optional(Provider), // absent for opencode
  installed: Schema.Boolean,
  version: optional(Schema.String),
  path: optional(Schema.String),
  /** Credential kinds this connector can run under. Empty for opencode, which uses OpenCode's own providers. */
  kinds: Schema.Array(CredentialKind),
})
export type ConnectorInfo = typeof ConnectorInfo.Type

/** Normalized run output. Every connector maps its CLI's stream into these. */
export const RunEvent = Schema.Union([
  /** The CLI's own session id, used to resume for a follow-up. */
  Schema.Struct({ type: Schema.Literal("session"), sessionId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("thinking"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool"),
    id: optional(Schema.String),
    name: Schema.String,
    status: Schema.Literals(["started", "succeeded", "failed"]),
    input: optional(Schema.String), // short human summary (command line, file path), not the full JSON
    output: optional(Schema.String), // truncated to 2000 chars
  }),
  Schema.Struct({
    type: Schema.Literal("usage"),
    inputTokens: optional(Schema.Number),
    outputTokens: optional(Schema.Number),
    costUsd: optional(Schema.Number),
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  /** The CLI's own end-of-turn verdict. A run is never judged by exit code alone. */
  Schema.Struct({ type: Schema.Literal("result"), ok: Schema.Boolean, summary: optional(Schema.String) }),
  /** A line no parser understood (stdout or stderr). Kept so nothing is lost. */
  Schema.Struct({ type: Schema.Literal("raw"), stream: Schema.Literals(["stdout", "stderr"]), line: Schema.String }),
])
export type RunEvent = typeof RunEvent.Type

export const RunEntry = Schema.Struct({
  seq: Schema.Number, // 0-based, dense, per run
  at: Schema.Number, // epoch ms
  event: RunEvent,
})
export type RunEntry = typeof RunEntry.Type

export const RunState = Schema.Literals(["running", "succeeded", "failed", "stopped"])
export type RunState = typeof RunState.Type

export const Run = Schema.Struct({
  id: Schema.String, // "run_" + 12 base32
  cardId: Schema.String,
  connector: ConnectorId,
  credentialId: optional(Schema.String),
  prompt: Schema.String,
  state: RunState,
  startedAt: Schema.Number,
  endedAt: optional(Schema.Number),
  /** The CLI's session id (from a `session` event), passed back on follow-up. */
  agentSessionId: optional(Schema.String),
  /** For connector `opencode`: the OpenCode session id, so the desktop can open it. */
  opencodeSessionId: optional(Schema.String),
  exitCode: optional(Schema.NullOr(Schema.Number)),
  error: optional(Schema.String),
})
export type Run = typeof Run.Type

// ─── Board ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const CardStatus = Schema.Literals(["todo", "in_progress", "in_review", "done"])
export type CardStatus = typeof CardStatus.Type

export const AgentChoice = Schema.Struct({
  connector: ConnectorId,
  /** Required for every connector except `opencode`. Must match the connector's provider. */
  credentialId: optional(Schema.String),
  model: optional(Schema.String),
})
export type AgentChoice = typeof AgentChoice.Type

export const CardWorktree = Schema.Struct({
  path: Schema.String, // absolute
  branch: Schema.String, // "lever/<short-id>-<slug>"
  base: Schema.String, // branch the worktree was cut from
})
export type CardWorktree = typeof CardWorktree.Type

export const Card = Schema.Struct({
  id: Schema.String, // "card_" + 12 base32
  title: Schema.String,
  description: Schema.String,
  status: CardStatus,
  /** Sort key within a column; lower first. */
  order: Schema.Number,
  agent: AgentChoice,
  worktree: optional(CardWorktree),
  /** Oldest first. The last one is the current run. */
  runs: Schema.Array(Run),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type Card = typeof Card.Type

export const Board = Schema.Struct({
  /** Absolute path of the repository's main worktree; the board belongs to the repository, not a worktree. */
  root: Schema.String,
  /** The branch new card worktrees are cut from unless a card says otherwise. */
  baseBranch: Schema.String,
  cards: Schema.Array(Card),
})
export type Board = typeof Board.Type

// ─── RPC ────────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// Desktop: `Server.RpcAsync("lever", "<method>", input, { directory })`, where `directory` is the window's project.
// Board methods resolve the repository from that location. Credential and connector methods ignore it.
// Events reach the desktop as `Server.OnEvent("rpc.lever.changed")`.

const failure = Schema.Struct({ detail: optional(Schema.String) })
const errors = {
  not_found: failure,
  invalid: failure, // bad input the schema cannot express (provider/connector mismatch, empty title, not a git repo)
  conflict: failure, // the card is running, the worktree has changes, a CLI is missing
  failed: failure, // the operation was attempted and did not succeed (git, CLI spawn)
}

const id = Schema.Struct({ id: Schema.String })

export const Definition = Rpc.define({
  id: "lever",
  methods: {
    // Connectors
    "connectors.list": { input: Schema.Struct({}), output: Schema.Struct({ connectors: Schema.Array(ConnectorInfo) }), errors },

    // Credentials
    "credentials.list": { input: Schema.Struct({}), output: Schema.Struct({ credentials: Schema.Array(Credential) }), errors },
    "credentials.create": {
      input: Schema.Struct({
        provider: Provider,
        kind: CredentialKind,
        label: Schema.String,
        /** API key for `api_key`; optional `claude setup-token` token for an anthropic `subscription`. */
        secret: optional(Schema.String),
      }),
      output: Schema.Struct({ credential: Credential, login: optional(LoginCommand) }),
      errors,
    },
    "credentials.rename": { input: Schema.Struct({ id: Schema.String, label: Schema.String }), output: Schema.Struct({ credential: Credential }), errors },
    "credentials.setSecret": {
      input: Schema.Struct({ id: Schema.String, secret: Schema.String }),
      output: Schema.Struct({ credential: Credential }),
      errors,
    },
    "credentials.login": { input: id, output: LoginCommand, errors },
    "credentials.verify": {
      input: id,
      output: Schema.Struct({ credential: Credential, ok: Schema.Boolean, reason: optional(VerifyReason), detail: Schema.String }),
      errors,
    },
    "credentials.delete": {
      input: id,
      /** `keptDir` is set when the config dir was not provably owned and was left on disk. */
      output: Schema.Struct({ deleted: Schema.Boolean, keptDir: optional(Schema.String) }),
      errors,
    },

    // Board
    "board.get": { input: Schema.Struct({}), output: Schema.Struct({ board: Board }), errors },
    "board.setBase": { input: Schema.Struct({ baseBranch: Schema.String }), output: Schema.Struct({ board: Board }), errors },
    "card.create": {
      input: Schema.Struct({ title: Schema.String, description: optional(Schema.String), agent: AgentChoice, status: optional(CardStatus) }),
      output: Schema.Struct({ card: Card }),
      errors,
    },
    "card.update": {
      input: Schema.Struct({ id: Schema.String, title: optional(Schema.String), description: optional(Schema.String), agent: optional(AgentChoice) }),
      output: Schema.Struct({ card: Card }),
      errors,
    },
    "card.move": {
      input: Schema.Struct({ id: Schema.String, status: CardStatus, /** Insert before this card; absent = end of column. */ before: optional(Schema.String) }),
      output: Schema.Struct({ card: Card }),
      errors,
    },
    "card.delete": {
      input: Schema.Struct({ id: Schema.String, removeWorktree: Schema.Boolean }),
      output: Schema.Struct({ deleted: Schema.Boolean }),
      errors,
    },
    /** Creates the card's worktree if it has none, starts its agent there, moves it to in_progress. */
    "card.start": {
      input: Schema.Struct({ id: Schema.String, /** Defaults to title + description. */ prompt: optional(Schema.String) }),
      output: Schema.Struct({ card: Card, run: Run }),
      errors,
    },
    /** Resumes the agent's session with a new prompt (same worktree). */
    "card.followUp": { input: Schema.Struct({ id: Schema.String, prompt: Schema.String }), output: Schema.Struct({ card: Card, run: Run }), errors },
    "card.stop": { input: id, output: Schema.Struct({ card: Card }), errors },
    /** Run output after `after` (exclusive seq). Defaults to the card's latest run and from the start. */
    "card.log": {
      input: Schema.Struct({ id: Schema.String, runId: optional(Schema.String), after: optional(Schema.Number) }),
      output: Schema.Struct({ runId: Schema.String, entries: Schema.Array(RunEntry), done: Schema.Boolean }),
      errors,
    },
    /** `git diff --stat <base>...HEAD` plus uncommitted changes in the card's worktree. */
    "card.diff": { input: id, output: Schema.Struct({ stat: Schema.String, files: Schema.Array(Schema.String) }), errors },
  },
  events: {
    /** Something on a board or a credential changed. Clients refetch what they show. */
    changed: {
      schema: Schema.Struct({
        scope: Schema.Literals(["board", "credentials"]),
        root: optional(Schema.String),
        cardId: optional(Schema.String),
        runId: optional(Schema.String),
      }),
    },
  },
})

// ─── Module interfaces (plain TypeScript, no Effect) ────────────────────────────────────────────────────────────────
//
// credential/** and connector/** are plain async TypeScript on Bun APIs so they are easy to test with `bun test`.
// board/** and index.ts adapt them to Effect at the RPC boundary with `Effect.tryPromise`.

/** Thrown by any module for an expected failure; `index.ts` maps `code` to the RPC error of the same name. */
export class LeverError extends Error {
  constructor(
    readonly code: keyof typeof errors,
    message: string,
  ) {
    super(message)
  }
}

/** Environment for a child process. `undefined` removes an inherited variable. */
export type SpawnEnv = Record<string, string | undefined>

export interface CredentialService {
  list(): Promise<Credential[]>
  get(id: string): Promise<Credential | undefined>
  create(input: { provider: Provider; kind: CredentialKind; label: string; secret?: string }): Promise<{ credential: Credential; login?: LoginCommand }>
  rename(id: string, label: string): Promise<Credential>
  setSecret(id: string, secret: string): Promise<Credential>
  login(id: string): Promise<LoginCommand>
  verify(id: string): Promise<{ credential: Credential; ok: boolean; reason?: VerifyReason; detail: string }>
  delete(id: string): Promise<{ deleted: boolean; keptDir?: string }>
  /**
   * The full environment a CLI needs to run as this credential and nobody else: pins the config dir, scrubs every
   * inherited variable that could outrank it, then sets the credential's own secret. Verify and runs share it.
   */
  spawnEnv(id: string): Promise<SpawnEnv>
}

export interface StartInput {
  cwd: string // the card's worktree, absolute
  prompt: string
  env: SpawnEnv // from CredentialService.spawnEnv, merged over process.env by the runner
  resumeSessionId?: string // a previous run's agentSessionId
  model?: string
}

/** Per-line parser state a connector may keep between lines of one run (tool ids, partial text). */
export type ParseState = Record<string, unknown>

export interface Connector {
  readonly id: CliConnectorId
  readonly label: string
  readonly provider: Provider
  readonly bin: string
  readonly kinds: readonly CredentialKind[]
  /** Pure: the argv after the binary. Unit-tested. */
  argv(input: StartInput): string[]
  /** Pure: zero or more events for one stdout line. Unknown lines become `raw`. Unit-tested with recorded fixtures. */
  parse(line: string, state: ParseState): RunEvent[]
  /** Resolves the binary (PATH first, then common install dirs) and its version, without side effects. */
  detect(): Promise<{ installed: boolean; path?: string; version?: string }>
}

export interface RunHandle {
  /** Every entry, in order, as it happens. Ends when the process exits and all output is drained. */
  readonly entries: AsyncIterable<RunEntry>
  /** SIGTERM to the process group, SIGKILL after 5s. Resolves once the process has exited. */
  stop(): Promise<void>
  /** Resolves once the process has exited and output is drained. `ok` comes from the last `result` event. */
  readonly done: Promise<{ exitCode: number | null; ok: boolean; agentSessionId?: string; error?: string }>
}

export interface ConnectorService {
  list(): Promise<ConnectorInfo[]> // the four CLI connectors; board adds `opencode`
  get(id: CliConnectorId): Connector
  start(id: CliConnectorId, input: StartInput): Promise<RunHandle>
}
