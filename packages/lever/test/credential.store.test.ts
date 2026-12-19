import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LeverError } from "../src/contract.js"
import { makeCredentialService } from "../src/credential/index.js"
import { LeverPaths } from "../src/paths.js"
import { fakeRunner, tempLeverHome } from "./fixtures/credential/helpers.js"

const KEY = "sk-lever-fake-not-a-key"
const service = () => makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })
const mode = async (file: string) => (await fs.stat(file)).mode & 0o777

async function rejects(promise: Promise<unknown>, code: LeverError["code"], pattern?: RegExp) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(LeverError)
  if (!(error instanceof LeverError)) return
  expect(error.code).toBe(code)
  if (pattern) expect(error.message).toMatch(pattern)
}

describe("credential store", () => {
  const state = tempLeverHome()

  test("a subscription gets its own 0700 dir under LEVER_HOME and a login command", async () => {
    const created = await service().create({ provider: "anthropic", kind: "subscription", label: "  Work Max  " })
    const c = created.credential
    expect(c.id).toMatch(/^cred_[a-z2-7]{12}$/)
    expect(c.configDir).toBe(path.join(state.home, "credentials", c.id))
    expect(c.configDir.endsWith("/")).toBe(false)
    expect(c).toMatchObject({ provider: "anthropic", kind: "subscription", label: "Work Max", status: "unverified", hasSecret: false })
    expect(await mode(c.configDir)).toBe(0o700)
    expect(await Bun.file(LeverPaths.secretFile(c.id)).exists()).toBe(false)
    expect(created.login?.command).toBe(`CLAUDE_CONFIG_DIR='${c.configDir}' claude auth login --claudeai`)
    expect(await service().list()).toEqual([c])
    expect(await service().get(c.id)).toEqual(c)
  })

  test("an API key is stored 0600 in the dir and never in credentials.json or any returned object", async () => {
    const created = await service().create({ provider: "openai", kind: "api_key", label: "CI key", secret: `  ${KEY}\n` })
    const c = created.credential
    expect(created.login).toBeUndefined()
    expect(c.hasSecret).toBe(true)
    expect(await Bun.file(LeverPaths.secretFile(c.id)).text()).toBe(KEY)
    expect(await mode(LeverPaths.secretFile(c.id))).toBe(0o600)
    expect(await Bun.file(LeverPaths.credentialsFile()).text()).not.toContain(KEY)
    expect(JSON.stringify([created, await service().list(), await service().get(c.id)])).not.toContain(KEY)
  })

  test("writes go through a temp file and leave none behind", async () => {
    const s = service()
    const c = (await s.create({ provider: "xai", kind: "api_key", label: "a", secret: KEY })).credential
    await s.rename(c.id, "b")
    await s.setSecret(c.id, "sk-lever-fake-second")
    const names = [...(await fs.readdir(state.home)), ...(await fs.readdir(c.configDir))]
    expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([])
  })

  test("refuses what cannot work", async () => {
    const s = service()
    // agy signs in through the browser; there is no token to hand it.
    await rejects(s.create({ provider: "google", kind: "subscription", label: "g", secret: KEY }), "invalid", /take no secret/)
    await rejects(s.create({ provider: "openai", kind: "api_key", label: "k" }), "invalid")
    await rejects(s.create({ provider: "openai", kind: "api_key", label: "k", secret: "   " }), "invalid")
    await rejects(s.create({ provider: "openai", kind: "subscription", label: "k", secret: KEY }), "invalid")
    await rejects(s.create({ provider: "anthropic", kind: "subscription", label: "   " }), "invalid")
    expect(await s.list()).toEqual([])
  })

  test("tolerates a missing file but refuses a corrupt one instead of overwriting it", async () => {
    const s = service()
    expect(await s.list()).toEqual([])
    expect(await s.get("cred_aaaaaaaaaaaa")).toBeUndefined()
    await rejects(s.rename("cred_aaaaaaaaaaaa", "x"), "not_found")
    await Bun.write(LeverPaths.credentialsFile(), "{ not json")
    await rejects(s.list(), "failed")
    await rejects(s.create({ provider: "xai", kind: "subscription", label: "x" }), "failed")
    expect(await Bun.file(LeverPaths.credentialsFile()).text()).toBe("{ not json")
  })

  test("rename persists; an empty label is refused", async () => {
    const s = service()
    const c = (await s.create({ provider: "xai", kind: "subscription", label: "old" })).credential
    expect((await s.rename(c.id, " new ")).label).toBe("new")
    expect((await s.get(c.id))?.label).toBe("new")
    await rejects(s.rename(c.id, " "), "invalid")
  })

  test("setSecret stores a setup-token on an anthropic subscription and resets it to unverified", async () => {
    const s = service()
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "headless" })).credential
    const all = await s.list()
    // An active credential with a new token: the old verdict says nothing about the token.
    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: all.map((x) => ({ ...x, status: "active", verifiedAt: 1, lastDetail: "x" })) }))
    const updated = await s.setSecret(c.id, " sk-ant-oat-fake ")
    expect(updated).toMatchObject({ hasSecret: true, status: "unverified" })
    expect(updated.verifiedAt).toBeUndefined()
    expect(await Bun.file(LeverPaths.secretFile(c.id)).text()).toBe("sk-ant-oat-fake")
    expect(await mode(LeverPaths.secretFile(c.id))).toBe(0o600)
    await rejects(s.setSecret(c.id, "  "), "invalid")
    const codex = (await s.create({ provider: "openai", kind: "subscription", label: "c" })).credential
    await rejects(s.setSecret(codex.id, KEY), "invalid")
  })
})

describe("login command", () => {
  // A dir with a space and a single quote: the command must still name it exactly once pasted into a shell.
  const state = tempLeverHome("lever cred it's-")

  test("survives a real shell with spaces and quotes in the path", async () => {
    const s = service()
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "q" })).credential
    expect(c.configDir).toContain("it's")
    const login = await s.login(c.id)
    const bin = path.join(state.home, "bin")
    await fs.mkdir(bin)
    await Bun.write(path.join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$CLAUDE_CONFIG_DIR" "$@"\n`)
    await fs.chmod(path.join(bin, "claude"), 0o755)
    const proc = Bun.spawn(["/bin/bash", "-c", login.command], { env: { PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe" })
    expect((await new Response(proc.stdout).text()).split("\n")).toEqual([c.configDir, "auth", "login", "--claudeai", ""])
    expect(login.note).toContain("claude setup-token")
    expect(login.note).toContain(`CLAUDE_CONFIG_DIR='`)
  })

  test("agy: HOME is the credential's dir and the login goes to a file there, in a real shell", async () => {
    const s = service()
    const c = (await s.create({ provider: "google", kind: "subscription", label: "a" })).credential
    const login = await s.login(c.id)
    const bin = path.join(state.home, "bin-agy")
    await fs.mkdir(bin)
    await Bun.write(path.join(bin, "agy"), `#!/bin/sh\nprintf '%s\\n' "$HOME" "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "\${BROWSER-unset}" "$@"\n`)
    await fs.chmod(path.join(bin, "agy"), 0o755)
    const proc = Bun.spawn(["/bin/bash", "-c", login.command], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: "/Users/someone" }, stdout: "pipe" })
    // The user's own browser stays: BROWSER=false is for runs and verify only.
    expect((await new Response(proc.stdout).text()).split("\n")).toEqual([c.configDir, "1", "unset", "login", ""])
    expect(login.note).toContain("agy login --no-browser")
    expect(login.note).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1")
  })

  test("one command per provider, the dir always single-quoted", async () => {
    const s = service()
    const codex = (await s.create({ provider: "openai", kind: "subscription", label: "c" })).credential
    const grok = (await s.create({ provider: "xai", kind: "subscription", label: "g" })).credential
    const agy = (await s.create({ provider: "google", kind: "subscription", label: "a" })).credential
    const quoted = (dir: string) => `'${dir.replaceAll("'", `'\\''`)}'`
    expect((await s.login(codex.id)).command).toBe(`CODEX_HOME=${quoted(codex.configDir)} codex login`)
    expect((await s.login(grok.id)).command).toBe(`GROK_HOME=${quoted(grok.configDir)} grok login --oauth`)
    expect((await s.login(agy.id)).command).toBe(`HOME=${quoted(agy.configDir)} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login`)
  })

  test("a known account email pre-fills the Claude login page", async () => {
    const s = service()
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "e" })).credential
    await Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials: [{ ...c, accountEmail: "first+max@example.com" }] }))
    expect((await s.login(c.id)).command).toEndWith("claude auth login --claudeai --email first+max@example.com")
  })

  test("API keys have no login", async () => {
    const s = service()
    const key = (await s.create({ provider: "google", kind: "api_key", label: "k", secret: KEY })).credential
    await rejects(s.login(key.id), "invalid")
    await rejects(s.login("cred_aaaaaaaaaaaa"), "not_found")
  })
})
