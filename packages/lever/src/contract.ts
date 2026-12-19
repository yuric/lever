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
 *   usage/**             — reads each subscription credential's usage limits through its own CLI, and the credit use
 *                          of the OpenRouter key connected in OpenCode itself, at OpenRouter's key endpoint
 *   openrouter/**        — OpenRouter's key endpoint (`GET /api/v1/key`)
 *   agent/**             — the board as MCP tools for agents: socket endpoint, MCP handler, per-CLI wiring, bridge
 *   board/**             — cards, worktrees, runs, the native OpenCode agent, RPC handlers
 *   index.ts             — the server plugin that wires board + credential + connector + usage + agent into RPC
 */
export * as Lever from "./contract.js"

import { Schema } from "effect"
import { Rpc } from "@opencode/schema/rpc"
import { optional } from "@opencode/schema/schema"

// ─── Providers and credentials ──────────────────────────────────────────────────────────────────────────────────────

/**
 * `openrouter` is retired: Lever 0.1.1 saved OpenRouter API keys as credentials of its own, and OpenRouter now runs on
 * the key connected in OpenCode itself (see `OpencodeUsage`). A saved one still lists, so the user can see it and
 * delete it (which removes its stored key); it cannot be created, re-keyed, signed in, verified or run, and its usage
 * reads `unsupported` with a note saying so. No other provider may be retired without the same care: a provider
 * dropped from this list makes every credentials.json that holds one unreadable.
 */
export const Provider = Schema.Literals(["anthropic", "openai", "google", "xai", "openrouter"])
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
 *   unsupported   — this provider/kind has no CLI login Lever can check
 *
 * A google subscription signs in through Google's Antigravity CLI (`agy`); a google API key runs the Gemini CLI.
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

// ─── Usage (subscription limits, read through each provider's own CLI) ──────────────────────────────────────────────

/** Which limit a figure belongs to. `per_model` rows sit under the main windows; `spend` is pay-as-you-go on top. */
export const UsageWindow = Schema.Literals(["five_hour", "weekly", "monthly", "per_model", "spend", "other"])
export type UsageWindow = typeof UsageWindow.Type

export const UsageLimit = Schema.Struct({
  label: Schema.String, // "5-hour session", "Weekly", "Claude Opus", "Extra usage", "On-demand spend"
  window: UsageWindow,
  /** Share of the limit used, 0..100, rounded to 0.1. Only what the provider reported; never estimated. */
  percent: Schema.Number,
  resetsAt: optional(Schema.Number), // epoch ms
})
export type UsageLimit = typeof UsageLimit.Type

/** A number that is not a share of a limit: "Lifetime tokens" → "12.3M", "Credits remaining" → "$4.20". */
export const UsageFigure = Schema.Struct({ label: Schema.String, value: Schema.String })
export type UsageFigure = typeof UsageFigure.Type

/**
 *   ok          — the CLI answered with figures (`limits` may still be empty when the plan has none)
 *   signed_out  — the CLI says nothing is signed in to this credential's config dir
 *   unavailable — could not find out (CLI missing, timeout, unparseable answer); never blanks other credentials
 *   unsupported — nothing to read: API keys are billed per token and publish no limit windows
 */
export const UsageState = Schema.Literals(["ok", "signed_out", "unavailable", "unsupported"])
export type UsageState = typeof UsageState.Type

export const CredentialUsage = Schema.Struct({
  credentialId: Schema.String,
  state: UsageState,
  readAt: Schema.Number, // epoch ms
  plan: optional(Schema.String), // "Max", "Pro", "Plus", "SuperGrok", as the CLI names it
  accountEmail: optional(Schema.String),
  /** Main windows first (weekly, five_hour, monthly), then spend/other, then per_model rows. */
  limits: Schema.Array(UsageLimit),
  figures: Schema.Array(UsageFigure),
  /** Why it is signed_out / unavailable / unsupported, in a sentence for the page. Never contains a secret. */
  detail: optional(Schema.String),
  toolVersion: optional(Schema.String), // "claude 2.1.325"
})
export type CredentialUsage = typeof CredentialUsage.Type

/**
 * A provider connected in OpenCode itself (Settings → Providers) whose usage Lever reads. Only OpenRouter today: its
 * key endpoint (`GET https://openrouter.ai/api/v1/key`) reports the key's credits used against its own limit. Lever
 * never stores, copies or shows that key: it asks OpenCode for the active connection on each read, in OpenCode's own
 * order (the active saved connection, which may be an env var such as OPENROUTER_API_KEY, then a key in OpenCode's
 * config). Cards use it through OpenCode's own `openrouter` provider, as model `openrouter/<OpenRouter model id>`.
 */
export const OpencodeProviderId = Schema.Literals(["openrouter"])
export type OpencodeProviderId = typeof OpencodeProviderId.Type

export const OpencodeUsage = Schema.Struct({
  provider: OpencodeProviderId,
  label: Schema.String, // "OpenRouter"
  /**
   * Where OpenCode's active key comes from, for the page: the saved connection's label, the env var's name, or
   * "OpenCode config". Absent when OpenCode has no key for this provider; then `usage` is absent too.
   */
  source: optional(Schema.String),
  /** `credentialId` is `opencode:<provider>`. `unsupported` for a connection that is not an API key (OAuth). */
  usage: optional(CredentialUsage),
})
export type OpencodeUsage = typeof OpencodeUsage.Type

// ─── Connectors (outside CLIs) and runs ─────────────────────────────────────────────────────────────────────────────

/**
 * `opencode` is Lever's own built-in agent (an OpenCode session in the card's worktree), not a subprocess.
 * `gemini` runs a google API key through the Gemini CLI; `antigravity` runs a google subscription through `agy`.
 */
export const ConnectorId = Schema.Literals(["opencode", "claude-code", "codex", "gemini", "antigravity", "grok"])
export type ConnectorId = typeof ConnectorId.Type
export type CliConnectorId = Exclude<ConnectorId, "opencode">

export const ConnectorInfo = Schema.Struct({
  id: ConnectorId,
  label: Schema.String, // "Claude Code", "Codex", "Gemini CLI", "Antigravity", "Grok Build", "OpenCode"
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
  /**
   * The CLI's own model name, or for `opencode` an OpenCode `provider/model`, such as
   * `openrouter/anthropic/claude-sonnet-4.5` on the OpenRouter key connected in OpenCode's Settings → Providers.
   */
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
    /**
     * The latest usage reading of each credential (all when `ids` is absent). Without `refresh` it answers from the
     * stored readings at once and re-reads, in the background, every one that is missing or older than 9 minutes; a
     * `changed` event with scope `credentials` follows when those finish. With `refresh` it reads the given ones now.
     */
    "credentials.usage": {
      input: Schema.Struct({ ids: optional(Schema.Array(Schema.String)), refresh: optional(Schema.Boolean) }),
      output: Schema.Struct({ usage: Schema.Array(CredentialUsage) }),
      errors,
    },
    /** Usage of providers connected in OpenCode itself (OpenRouter). `refresh` reads now; otherwise stale (>9 min) re-reads in the background. */
    "opencode.usage": {
      input: Schema.Struct({ refresh: optional(Schema.Boolean) }),
      output: Schema.Struct({ providers: Schema.Array(OpencodeUsage) }),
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
  /** Lever's board tools for this run. Connectors that take MCP servers on the command line add them from here. */
  mcp?: McpServer
}

/**
 * Lever's board as a stdio MCP server (`lever board mcp`), the same for every run. The server finds the board and the
 * caller's card from its working directory, so nothing here is per run except `configFile`.
 */
export interface McpServer {
  readonly name: "lever"
  /** Absolute path of the executable: the running lever CLI (in dev, the runtime that runs its entry script). */
  readonly command: string
  /** Ends in `board mcp --home <LEVER_HOME>`; the bridge finds the server's socket from `<home>/agent/agent.json`. */
  readonly args: readonly string[]
  /** Static values only, never a credential's secret. Empty today: everything the bridge needs is in `args`. */
  readonly env: Readonly<Record<string, string>>
  /** Claude Code: a 0600 `{"mcpServers":{"lever":{...}}}` file written for this run, passed with `--mcp-config`. */
  readonly configFile?: string
}

export interface UsageService {
  /** Stored readings of existing credentials; starts a background re-read of every missing or stale (>9 min) one. */
  list(ids?: readonly string[]): Promise<CredentialUsage[]>
  /** Reads now (at most 4 at a time, 15 s each), stores and returns the readings. */
  refresh(ids?: readonly string[]): Promise<CredentialUsage[]>
  /**
   * Providers connected in OpenCode itself, with their stored reading. `refresh` reads now; otherwise a missing or
   * stale (>9 min) reading, or one read from another connection than the active one, is re-read in the background.
   */
  opencode(options?: { readonly refresh?: boolean }): Promise<OpencodeUsage[]>
}

/** OpenCode's active key for a provider connected in OpenCode itself, read fresh on each call. */
export interface OpencodeKey {
  /** An API key, or `undefined` for a connection that is not one (OAuth): usage reads `unsupported` then. */
  readonly key: string | undefined
  /** For the page: the connection's label, the env var's name, or "OpenCode config". Never the key. */
  readonly source: string
  /** Identifies the connection (`credential:<id>`, `env:<name>` or `config`), so a switch makes the reading stale. Never the key. */
  readonly connection: string
}

/** How the usage service reaches OpenCode's connections; the plugin implements it through `ctx.integration`. */
export interface OpencodeKeys {
  /** `undefined` when OpenCode has no OpenRouter key. */
  openrouter(): Promise<OpencodeKey | undefined>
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
  /**
   * How this CLI is given Lever's board tools. A CLI that takes MCP servers on its command line (Claude Code, Codex)
   * leaves this out and adds them in `argv` when `input.mcp` is set. A CLI that only reads them from its own config
   * (Gemini CLI, Antigravity, Grok Build) returns the argv of its own `mcp add` for a user-scope server named
   * `lever`; the board runs it once per credential (per server lifetime) under that credential's env, before the
   * credential's first run, so it lands in the credential's own config dir and nowhere else.
   */
  mcpRegister?(server: McpServer): string[]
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
  list(): Promise<ConnectorInfo[]> // the CLI connectors; board adds `opencode`
  get(id: CliConnectorId): Connector
  start(id: CliConnectorId, input: StartInput): Promise<RunHandle>
}
