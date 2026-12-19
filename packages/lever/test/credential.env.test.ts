import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { LeverError, type CredentialKind, type Provider, type SpawnEnv } from "../src/contract.js"
import { antigravity, engineFor, engines } from "../src/credential/engines.js"
import { hostConfig, makeCredentialService } from "../src/credential/index.js"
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
    { provider: "google", kind: "subscription" },
    { provider: "google", kind: "api_key", secret: KEY, secretVar: "GEMINI_API_KEY" },
    { provider: "xai", kind: "subscription" },
    { provider: "xai", kind: "api_key", secret: KEY, secretVar: "XAI_API_KEY" },
  ]

  test.each(cases)("$provider $kind: scrub, then pin the config dir, then the secret", async (input) => {
    const s = service()
    const c = (await s.create({ provider: input.provider, kind: input.kind, label: "x", secret: input.secret })).credential
    const engine = engineFor(input.provider, input.kind)
    const env = await s.spawnEnv(c.id)
    // agy's config dir is HOME itself; every other CLI keeps the user's HOME.
    const pinsHome = engine.configDirVar === "HOME"

    expect(env[engine.configDirVar]).toBe(c.configDir)
    expect(env[engine.configDirVar]).toBe(LeverPaths.credentialDir(c.id))
    // Every scrubbed name is present as `undefined` (removed from the child), except the one secret we set last.
    engine.scrub.filter((name) => name !== input.secretVar).forEach((name) => expect(env).toHaveProperty(name, undefined))
    if (input.secretVar) expect(env[input.secretVar]).toBe(input.secret)
    if (!input.secretVar) expect(Object.values(env)).not.toContain(KEY)
    if (!pinsHome) expect(env).not.toHaveProperty("HOME")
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
    expect(child.HOME).toBe(pinsHome ? c.configDir : os.homedir())
    if (input.secretVar) expect(child[input.secretVar]).toBe(input.secret ?? "")
  })

  test("google subscription: agy keeps its login in the credential's own HOME, in a file, never the keyring", async () => {
    const s = service()
    const c = (await s.create({ provider: "google", kind: "subscription", label: "g" })).credential
    const env = await s.spawnEnv(c.id)
    expect(env.HOME).toBe(LeverPaths.credentialDir(c.id))
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1")
    expect(env.BROWSER).toBe("false")
    // Measured on agy 1.6.1: each of these makes it answer as another identity or send the run elsewhere.
    expect(antigravity.scrub).toEqual(expect.arrayContaining(["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"]))
    expect(Object.keys(env).filter((name) => env[name] !== undefined && antigravity.scrub.includes(name))).toEqual([])
    // A google key still runs Gemini CLI, which never touches HOME.
    expect(engineFor("google", "api_key")).toBe(engines.google)
    expect(engineFor("google", "subscription")).toBe(antigravity)
    // The user's own tool config follows only a pinned HOME (what it holds: hostConfig below). It never overrides
    // the parent, so compare against what this process inherits.
    const host = await hostConfig(os.homedir(), process.env)
    Object.entries(host).forEach(([name, value]) => expect(env[name]).toBe(value))
    const grok = await s.spawnEnv((await s.create({ provider: "xai", kind: "subscription", label: "x" })).credential.id)
    Object.keys(host).forEach((name) => expect(grok).not.toHaveProperty(name))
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
    const agy = (await s.create({ provider: "google", kind: "subscription", label: "a" })).credential
    const home = os.homedir()
    // Hand-edited metadata pointing at the user's own dirs. Nothing may be created or written there: the guard
    // throws before any spawn, and only allocated dirs are ever created.
    const forged = [
      { ...created[0], configDir: path.join(home, ".claude") },
      { ...created[1], configDir: path.join(home, ".codex") },
      { ...created[2], configDir: path.join(home, ".grok") },
      { ...gemini, configDir: home },
      // agy as HOME=~ or HOME=~/.gemini would run on the user's own Antigravity login.
      { ...agy, configDir: home },
      { ...agy, id: "cred_forged_gemini", configDir: path.join(home, ".gemini") },
    ]
    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: forged }))
    for (const c of forged) {
      const error = await s.spawnEnv(c.id).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(LeverError)
      expect(error instanceof LeverError && error.code).toBe("invalid")
    }
    for (const c of [forged[0], forged[4], forged[5]]) {
      const login = await s.login(c.id).catch((e: unknown) => e)
      expect(login instanceof LeverError && login.code).toBe("invalid")
    }

    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: [{ ...created[0], configDir: `${created[0].configDir}/` }] }))
    expect(await s.spawnEnv(created[0].id).catch((e: unknown) => e instanceof LeverError && e.code)).toBe("invalid")
  })
})

describe("hostConfig: the user's own tool config while agy's HOME is the credential's", () => {
  const made: string[] = []
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
  })
  const tempHome = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lever-host-"))
    made.push(dir)
    return dir
  }

  test("points each tool back at the real home, and git at ~/.gitconfig when there is one", async () => {
    const home = await tempHome()
    await Bun.write(path.join(home, ".gitconfig"), "[user]\n\tname = Someone\n")
    await Bun.write(path.join(home, ".config", "git", "config"), "")
    expect(await hostConfig(home, {})).toEqual({
      CARGO_HOME: path.join(home, ".cargo"),
      RUSTUP_HOME: path.join(home, ".rustup"),
      GOPATH: path.join(home, "go"),
      NPM_CONFIG_USERCONFIG: path.join(home, ".npmrc"),
      DOCKER_CONFIG: path.join(home, ".docker"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      GH_CONFIG_DIR: path.join(home, ".config", "gh"),
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    })
  })

  test("an XDG-only git config is kept; with none, GIT_CONFIG_GLOBAL is left unset", async () => {
    const home = await tempHome()
    const xdg = path.join(home, "xdg")
    expect(await hostConfig(home, {})).not.toHaveProperty("GIT_CONFIG_GLOBAL")
    await Bun.write(path.join(xdg, "git", "config"), "")
    const env = await hostConfig(home, { XDG_CONFIG_HOME: xdg })
    expect(env.GIT_CONFIG_GLOBAL).toBe(path.join(xdg, "git", "config"))
    expect(env.GH_CONFIG_DIR).toBe(path.join(xdg, "gh"))
  })

  test("never overrides what the parent already sets", async () => {
    const home = await tempHome()
    await Bun.write(path.join(home, ".gitconfig"), "")
    const env = await hostConfig(home, { GIT_CONFIG_GLOBAL: "/elsewhere/gitconfig", CARGO_HOME: "/opt/cargo", GH_CONFIG_DIR: "/opt/gh" })
    expect(env).not.toHaveProperty("GIT_CONFIG_GLOBAL")
    expect(env).not.toHaveProperty("CARGO_HOME")
    expect(env).not.toHaveProperty("GH_CONFIG_DIR")
    expect(env.RUSTUP_HOME).toBe(path.join(home, ".rustup"))
  })
})
