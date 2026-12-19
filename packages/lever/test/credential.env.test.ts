import { afterEach, describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { LeverError, type CredentialKind, type Provider, type SpawnEnv } from "../src/contract.js"
import { engines } from "../src/credential/engines.js"
import { makeCredentialService } from "../src/credential/index.js"
import { LeverPaths } from "../src/paths.js"
import { fakeRunner, tempLeverHome } from "./fixtures/credential/helpers.js"

const KEY = "sk-lever-fake-not-a-key"
const service = () => makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })

/** What a child actually sees: spawnEnv merged over the parent's env, `undefined` removing a variable. */
const childEnv = (parent: Record<string, string>, env: SpawnEnv) =>
  Object.fromEntries(Object.entries({ ...parent, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined))

const savedPath = process.env.PATH
afterEach(() => {
  process.env.PATH = savedPath
})

describe("spawnEnv", () => {
  tempLeverHome()

  const cases: { provider: Provider; kind: CredentialKind; secret?: string; secretVar?: string }[] = [
    { provider: "anthropic", kind: "subscription" },
    { provider: "anthropic", kind: "subscription", secret: "sk-ant-oat-fake", secretVar: "CLAUDE_CODE_OAUTH_TOKEN" },
    { provider: "anthropic", kind: "api_key", secret: KEY, secretVar: "ANTHROPIC_API_KEY" },
    { provider: "openai", kind: "subscription" },
    { provider: "openai", kind: "api_key", secret: KEY, secretVar: "CODEX_API_KEY" },
    { provider: "google", kind: "api_key", secret: KEY, secretVar: "GEMINI_API_KEY" },
    { provider: "xai", kind: "subscription" },
    { provider: "xai", kind: "api_key", secret: KEY, secretVar: "XAI_API_KEY" },
  ]

  test.each(cases)("$provider $kind: scrub, then pin the config dir, then the secret", async (input) => {
    const s = service()
    const c = (await s.create({ provider: input.provider, kind: input.kind, label: "x", secret: input.secret })).credential
    const engine = engines[input.provider]
    const env = await s.spawnEnv(c.id)

    expect(env[engine.configDirVar]).toBe(c.configDir)
    expect(env[engine.configDirVar]).toBe(LeverPaths.credentialDir(c.id))
    // Every scrubbed name is present as `undefined` (removed from the child), except the one secret we set last.
    engine.scrub.filter((name) => name !== input.secretVar).forEach((name) => expect(env).toHaveProperty(name, undefined))
    if (input.secretVar) expect(env[input.secretVar]).toBe(input.secret)
    if (!input.secretVar) expect(Object.values(env)).not.toContain(KEY)
    expect(env).not.toHaveProperty("HOME")
    expect(env).not.toHaveProperty("USER")

    // A hostile parent: inherited keys for every provider, a parent Claude Code session, a foreign config dir.
    const parent = {
      HOME: os.homedir(),
      USER: "someone",
      ...Object.fromEntries(engine.scrub.map((name) => [name, "inherited"])),
      [engine.configDirVar]: path.join(os.homedir(), engine.defaultDirs.at(-1) ?? ""),
    }
    const child = childEnv(parent, env)
    expect(child[engine.configDirVar]).toBe(c.configDir)
    expect(Object.entries(child).filter((entry) => entry[1] === "inherited")).toEqual([])
    expect(child.USER).toBe("someone")
    expect(child.HOME).toBe(os.homedir())
    if (input.secretVar) expect(child[input.secretVar]).toBe(input.secret ?? "")
  })

  test("the variables that forge a Claude login on disk are scrubbed (measured on claude 2.1.325)", () => {
    expect(engines.anthropic.scrub).toEqual(expect.arrayContaining(["CLAUDE_CODE_USER_EMAIL", "CLAUDE_CODE_ACCOUNT_UUID", "CLAUDE_CODE_ORGANIZATION_UUID", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]))
    // codex 0.169.0 reads CODEX_API_KEY for exec; an inherited OPENAI_API_KEY is removed regardless.
    expect(engines.openai.apiKeyVar).toBe("CODEX_API_KEY")
    expect(engines.openai.scrub).toEqual(expect.arrayContaining(["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]))
  })

  test("PATH keeps the inherited entries first and appends the install dirs, absolute and deduplicated", async () => {
    process.env.PATH = "/usr/bin::/bin:/opt/homebrew/bin"
    const s = service()
    const c = (await s.create({ provider: "xai", kind: "subscription", label: "p" })).credential
    const home = os.homedir()
    expect((await s.spawnEnv(c.id)).PATH).toBe(
      ["/usr/bin", "/bin", "/opt/homebrew/bin", `${home}/.local/bin`, `${home}/.grok/bin`, `${home}/.bun/bin`, "/usr/local/bin", `${home}/.npm-global/bin`].join(":"),
    )
  })

  test("never pins a config dir to the user's default or to a path that is not absolute and normalized", async () => {
    const s = service()
    const created = await Promise.all(
      (["anthropic", "openai", "xai"] as const).map(async (provider) => (await s.create({ provider, kind: "subscription", label: provider })).credential),
    )
    const gemini = (await s.create({ provider: "google", kind: "api_key", label: "g", secret: KEY })).credential
    const home = os.homedir()
    // Hand-edited metadata pointing at the user's own dirs. Nothing may be created or written there: the guard
    // throws before any spawn, and only allocated dirs are ever created.
    const forged = [
      { ...created[0], configDir: path.join(home, ".claude") },
      { ...created[1], configDir: path.join(home, ".codex") },
      { ...created[2], configDir: path.join(home, ".grok") },
      { ...gemini, configDir: home },
    ]
    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: forged }))
    for (const c of forged) {
      const error = await s.spawnEnv(c.id).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(LeverError)
      expect(error instanceof LeverError && error.code).toBe("invalid")
    }
    const login = await s.login(forged[0].id).catch((e: unknown) => e)
    expect(login instanceof LeverError && login.code).toBe("invalid")

    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: [{ ...created[0], configDir: `${created[0].configDir}/` }] }))
    expect(await s.spawnEnv(created[0].id).catch((e: unknown) => e instanceof LeverError && e.code)).toBe("invalid")
  })
})
