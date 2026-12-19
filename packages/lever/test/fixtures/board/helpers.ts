// Shared fixtures for the board tests: temp git repos, an isolated LEVER_HOME and controllable fakes for the
// credential and connector services (tracks A and B are tested on their own).
import { afterEach, beforeEach } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type {
  CliConnectorId,
  Connector,
  ConnectorService,
  Credential,
  CredentialService,
  Provider,
  RunEntry,
  RunEvent,
  RunHandle,
  StartInput,
} from "../../../src/contract.js"
import { LeverError } from "../../../src/contract.js"
import { BoardGit } from "../../../src/board/git.js"

export async function tempDir(prefix: string) {
  // realpath: macOS hands out /var/... for /private/var/..., and git reports the real path.
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
}

/** A fresh LEVER_HOME per test, restored afterwards. */
export function isolatedHome() {
  const previous = process.env.LEVER_HOME
  const state = { home: "" }
  beforeEach(async () => {
    state.home = await tempDir("lever-home-")
    process.env.LEVER_HOME = state.home
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.LEVER_HOME
    else process.env.LEVER_HOME = previous
    await fs.rm(state.home, { recursive: true, force: true })
  })
  return state
}

// Repo-local identity and no signing, appended in one write instead of one `git config` per key.
const repositoryConfig = `[core]
\tfsmonitor = false
[commit]
\tgpgsign = false
[user]
\temail = test@lever.test
\tname = Test
`

/** A repository on `main` with one commit. */
export async function initRepo(prefix = "lever-repo-") {
  const dir = await tempDir(prefix)
  await run(dir, ["init", "--quiet", "-b", "main"])
  await fs.appendFile(path.join(dir, ".git", "config"), repositoryConfig)
  await Bun.write(path.join(dir, "README.md"), "hello\n")
  await run(dir, ["add", "README.md"])
  await run(dir, ["commit", "--quiet", "-m", "initial"])
  return dir
}

export async function run(cwd: string, args: string[]) {
  const result = await BoardGit.git(cwd, args)
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

export function credential(id: string, provider: Provider, kind: Credential["kind"] = "subscription"): Credential {
  return { id, provider, kind, label: id, status: "active", configDir: `/lever/credentials/${id}`, hasSecret: false, createdAt: 0 }
}

export function fakeCredentials(credentials: Credential[]): CredentialService & { readonly created: string[] } {
  const created: string[] = []
  const todo = (): never => {
    throw new LeverError("failed", "not part of this fake")
  }
  return {
    created,
    list: async () => credentials,
    get: async (id) => credentials.find((candidate) => candidate.id === id),
    create: async (input) => {
      const made = credential(`cred_${created.length}`, input.provider, input.kind)
      created.push(made.id)
      return { credential: made }
    },
    rename: todo,
    setSecret: todo,
    login: todo,
    verify: todo,
    delete: todo,
    spawnEnv: async (id) => ({ LEVER_TEST_CREDENTIAL: id }),
  }
}

/** A run the test drives: `emit` streams an entry, `end` finishes it, `stop` behaves like the process runner's. */
export function controllableRun(input: StartInput) {
  const entries = queue<RunEntry>()
  const done = Promise.withResolvers<Awaited<RunHandle["done"]>>()
  const state = { seq: 0, stopped: false, input }
  const end = (result: Awaited<RunHandle["done"]>) => {
    entries.close()
    done.resolve(result)
  }
  const handle: RunHandle = {
    entries,
    done: done.promise,
    stop: async () => {
      state.stopped = true
      end({ exitCode: 143, ok: false, error: "terminated" })
    },
  }
  return {
    state,
    handle,
    emit: (event: RunEvent) => entries.push({ seq: state.seq++, at: Date.now(), event }),
    end,
  }
}

const connectorInfo: Record<CliConnectorId, { label: string; provider: Provider; kinds: Connector["kinds"] }> = {
  "claude-code": { label: "Claude Code", provider: "anthropic", kinds: ["subscription", "api_key"] },
  codex: { label: "Codex", provider: "openai", kinds: ["subscription", "api_key"] },
  gemini: { label: "Gemini CLI", provider: "google", kinds: ["api_key"] },
  antigravity: { label: "Antigravity", provider: "google", kinds: ["subscription"] },
  grok: { label: "Grok Build", provider: "xai", kinds: ["subscription", "api_key"] },
}

/** `hooks` adds per-connector extras, such as an `mcpRegister`, to the fake connectors `get` returns. */
export function fakeConnectors(hooks: Partial<Record<CliConnectorId, Pick<Connector, "mcpRegister">>> = {}) {
  const runs: ReturnType<typeof controllableRun>[] = []
  const service: ConnectorService = {
    list: async () =>
      Object.entries(connectorInfo).map(([id, info]) => ({
        id: id as CliConnectorId,
        label: info.label,
        provider: info.provider,
        installed: true,
        kinds: [...info.kinds],
      })),
    get: (id) => ({
      id,
      bin: id,
      ...connectorInfo[id],
      argv: () => [],
      parse: () => [],
      detect: async () => ({ installed: true }),
      ...hooks[id],
    }),
    start: async (_id, input) => {
      const started = controllableRun(input)
      runs.push(started)
      return started.handle
    },
  }
  return { service, runs }
}

/** Polls until `check` holds, for at most `ms` of real time. */
export async function until(check: () => boolean | Promise<boolean>, ms = 5_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await Bun.sleep(5)
  }
}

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
