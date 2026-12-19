/**
 * A retired OpenRouter credential (see Provider in contract.ts), as Lever 0.1.1 left it on disk: credentials.json, its
 * own 0700 dir and a 0600 `.lever-secret`. It loads and lists unchanged and is removed with its key; everything else
 * refuses it without touching its key. Its usage reads `unsupported` with a note, and the Credentials RPC, the agent
 * tools and the board all still work with it present.
 */
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit } from "effect"
import { AgentTools } from "../src/agent/tools.js"
import { makeHandlers } from "../src/board/handlers.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { type Credential, LeverError } from "../src/contract.js"
import { RETIRED } from "../src/credential/engines.js"
import { makeCredentialService } from "../src/credential/index.js"
import { LeverPaths } from "../src/paths.js"
import { makeUsageService } from "../src/usage/index.js"
import { fakeConnectors, initRepo } from "./fixtures/board/helpers.js"
import { fakeRunner, tempLeverHome } from "./fixtures/credential/helpers.js"

tempLeverHome()

const KEY = "sk-or-v1-lever-fake-retired-key"
const NOTE = "No longer used: OpenRouter now runs on the key connected in Settings → Providers. Remove this saved key."
const exists = (file: string) => fs.lstat(file).then(() => true, () => false)
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => "accepted",
    (e: unknown) => (e instanceof LeverError ? [e.code, e.message] : e),
  )

/** What 0.1.1 wrote after adding and verifying an OpenRouter key, beside a Claude subscription added later. */
async function saved() {
  const routerId = LeverPaths.newId("cred")
  const claudeId = LeverPaths.newId("cred")
  const router: Credential = {
    id: routerId,
    provider: "openrouter",
    kind: "api_key",
    label: "Router",
    status: "active",
    configDir: LeverPaths.credentialDir(routerId),
    hasSecret: true,
    createdAt: 1_797_000_000_000,
    verifiedAt: 1_797_000_100_000,
    lastDetail: "OpenRouter accepted the key",
  }
  const claude: Credential = {
    id: claudeId,
    provider: "anthropic",
    kind: "subscription",
    label: "Claude",
    status: "unverified",
    configDir: LeverPaths.credentialDir(claudeId),
    hasSecret: false,
    createdAt: 1_797_000_200_000,
  }
  await fs.mkdir(LeverPaths.credentialsRoot(), { recursive: true, mode: 0o700 })
  await fs.mkdir(router.configDir, { mode: 0o700 })
  await fs.mkdir(claude.configDir, { mode: 0o700 })
  await fs.writeFile(LeverPaths.secretFile(router.id), KEY, { mode: 0o600 })
  await fs.writeFile(LeverPaths.credentialsFile(), JSON.stringify({ credentials: [router, claude] }, null, 2) + "\n", { mode: 0o600 })
  const fake = fakeRunner({})
  return { router, claude, fake, service: makeCredentialService({ run: fake.run, platform: "darwin" }) }
}

/** Everything on disk under LEVER_HOME's credentials, with the file contents, to show a refusal changed nothing. */
async function snapshot() {
  const entries = await fs.readdir(LeverPaths.credentialsRoot(), { recursive: true })
  const secrets = await Promise.all(
    entries.filter((entry) => entry.endsWith(".lever-secret")).map((entry) => Bun.file(path.join(LeverPaths.credentialsRoot(), entry)).text()),
  )
  return { entries: entries.sort(), secrets, file: await Bun.file(LeverPaths.credentialsFile()).text() }
}

describe("a retired OpenRouter credential from 0.1.1", () => {
  test("loads and lists unchanged, beside the others", async () => {
    const t = await saved()
    expect(await t.service.list()).toEqual([t.router, t.claude])
    expect(await t.service.get(t.router.id)).toEqual(t.router)
  })

  test("cannot be created, re-keyed, signed in, verified or run, and a refusal touches nothing", async () => {
    const t = await saved()
    const before = await snapshot()
    const refused = ["invalid", RETIRED]
    expect(await refusal(t.service.create({ provider: "openrouter", kind: "api_key", label: "New", secret: KEY }))).toEqual(refused)
    expect(await refusal(t.service.setSecret(t.router.id, "sk-or-v1-lever-fake-new-key"))).toEqual(refused)
    expect(await refusal(t.service.login(t.router.id))).toEqual(refused)
    expect(await refusal(t.service.verify(t.router.id))).toEqual(refused)
    expect(await refusal(t.service.spawnEnv(t.router.id))).toEqual(refused)
    expect(RETIRED).toBe("OpenRouter now uses the key connected in OpenCode's Settings → Providers; remove this saved key")
    expect(await snapshot()).toEqual(before)
    expect(before.secrets).toEqual([KEY])
    expect(t.fake.calls).toEqual([])
  })

  test("remove takes its dir and stored key with it, and leaves the others", async () => {
    const t = await saved()
    expect(await t.service.delete(t.router.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(t.router.configDir)).toBe(false)
    expect(await exists(LeverPaths.secretFile(t.router.id))).toBe(false)
    expect(await t.service.list()).toEqual([t.claude])
    expect(await exists(t.claude.configDir)).toBe(true)
    // Not an anthropic credential, so the keychain is never asked.
    expect(t.fake.calls).toEqual([])
  })

  test("its usage is unsupported with a note to remove it, and nothing is started for it", async () => {
    const t = await saved()
    const started: string[] = []
    const usage = makeUsageService({
      credentials: t.service,
      connectors: fakeConnectors().service,
      notify: () => undefined,
      warn: () => undefined,
      run: async (job) => (started.push(job.credential.id), { state: "ok", limits: [], figures: [] }),
    })
    const expected = { credentialId: t.router.id, state: "unsupported" as const, readAt: expect.any(Number), limits: [], figures: [], detail: NOTE }
    expect(await usage.refresh([t.router.id])).toEqual([expected])
    expect(await usage.list([t.router.id])).toEqual([expected])
    expect((await usage.list()).find((reading) => reading.credentialId === t.router.id)).toEqual(expected)
    expect(started).toEqual([])
  })

  test("the Credentials RPC, the agent tools and the board still work with it present; no answer holds its key", async () => {
    const t = await saved()
    const connectors = fakeConnectors().service
    const board = BoardService.make({
      credentials: t.service,
      connectors,
      native: { start: async () => Promise.reject(new Error("unused")) },
      notify: () => undefined,
      warn: () => undefined,
      registry: BoardRuns.makeRegistry(),
    })
    const usage = makeUsageService({ credentials: t.service, connectors, notify: () => undefined, warn: () => undefined })
    const root = await initRepo()
    const handlers = makeHandlers({ board, credentials: t.service, connectors, usage, notify: () => undefined }, root)
    const context = { error: (type: string, message: string) => ({ type, message }) } as unknown as Parameters<(typeof handlers)["board.get"]>[1]

    const listed = await Effect.runPromise(handlers["credentials.list"]({}, context))
    expect(listed.credentials).toEqual([t.router, t.claude])
    const readings = await Effect.runPromise(handlers["credentials.usage"]({ ids: [t.router.id] }, context))
    expect(readings.usage).toMatchObject([{ credentialId: t.router.id, state: "unsupported", detail: NOTE }])
    const verified = await Effect.runPromiseExit(handlers["credentials.verify"]({ id: t.router.id }, context))
    const failures: unknown[] = Exit.isFailure(verified) ? verified.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : [])) : []
    expect(failures).toEqual([{ type: "invalid", message: RETIRED }])

    const tools = AgentTools.make({ board, credentials: t.service, connectors, usage })
    const credentials = await AgentTools.invoke(tools.find((tool) => tool.name === "credentials")!, {}, { directory: root })
    expect(JSON.parse(credentials.text).credentials[0]).toEqual({
      id: t.router.id,
      provider: "openrouter",
      kind: "api_key",
      label: "Router",
      status: "active",
      email: null,
    })

    // A CLI card on it is refused before any worktree, with the same advice.
    const card = await board.create(root, { title: "Routed", agent: { connector: "claude-code", credentialId: t.router.id } })
    expect(await refusal(board.start(root, { id: card.id }))).toEqual(["invalid", `Router: ${RETIRED}`])
    expect((await board.get(root)).cards[0]!.worktree).toBeUndefined()

    expect(JSON.stringify([listed, readings, credentials])).not.toContain(KEY)
  })
})
