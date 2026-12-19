import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Credential } from "../src/contract.js"
import { makeCredentialService } from "../src/credential/index.js"
import { deleteKeychainItems, keychainAccount, keychainServices } from "../src/credential/system.js"
import { LeverPaths } from "../src/paths.js"
import { fakeRunner, stage, tempLeverHome } from "./fixtures/credential/helpers.js"

const exists = (p: string) => fs.lstat(p).then(() => true, () => false)
const forge = (credentials: Credential[]) => Bun.write(LeverPaths.credentialsFile(), JSON.stringify({ credentials }))
const deletes = (calls: ReturnType<typeof fakeRunner>["calls"]) =>
  calls.filter((c) => stage(c.argv) === "keychain").map((c) => ({ op: c.argv[1], service: c.argv[c.argv.indexOf("-s") + 1], w: c.argv.includes("-w") }))

describe("delete", () => {
  const state = tempLeverHome()

  test("an owned anthropic dir is purged with exactly its two suffixed keychain items", async () => {
    const fake = fakeRunner({})
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "a", secret: "sk-ant-oat-fake" })).credential
    await Bun.write(path.join(c.configDir, ".claude.json"), "{}")
    expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(c.configDir)).toBe(false)
    expect(await s.list()).toEqual([])
    const suffix = new Bun.CryptoHasher("sha256").update(c.configDir.normalize("NFC")).digest("hex").slice(0, 8)
    expect(deletes(fake.calls)).toEqual([
      { op: "delete-generic-password", service: `Claude Code-credentials-${suffix}`, w: false },
      { op: "delete-generic-password", service: `Claude Code-${suffix}`, w: false },
    ])
    fake.calls.forEach((call) => expect(call.argv[call.argv.indexOf("-a") + 1]).toBe(keychainAccount()))
  })

  test("other providers, and anthropic off macOS, never touch the keychain", async () => {
    const fake = fakeRunner({})
    const mac = makeCredentialService({ run: fake.run, platform: "darwin" })
    const linux = makeCredentialService({ run: fake.run, platform: "linux" })
    const codex = (await mac.create({ provider: "openai", kind: "subscription", label: "c" })).credential
    const claude = (await linux.create({ provider: "anthropic", kind: "subscription", label: "l" })).credential
    expect(await mac.delete(codex.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await linux.delete(claude.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(codex.configDir)).toBe(false)
    expect(await exists(claude.configDir)).toBe(false)
    expect(fake.calls).toEqual([])
  })

  test("an agy credential takes its whole HOME with it, never the keychain; a HOME it was not allocated stays", async () => {
    const fake = fakeRunner({})
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const c = (await s.create({ provider: "google", kind: "subscription", label: "g" })).credential
    // Where agy 1.6.1 wrote under an empty HOME; its file-stored login lives under .gemini too.
    await Bun.write(path.join(c.configDir, ".gemini", "config", "mcp_config.json"), "{}")
    await Bun.write(path.join(c.configDir, ".gemini", "antigravity-cli", "conversations", "x.pb"), "")
    expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(c.configDir)).toBe(false)
    // Hand-pointed at a stand-in for the user's own ~/.gemini.
    const d = (await s.create({ provider: "google", kind: "subscription", label: "h" })).credential
    const foreign = path.join(state.home, ".gemini")
    await Bun.write(path.join(foreign, "antigravity-cli", "settings.json"), "{}")
    await forge([{ ...d, configDir: foreign }])
    expect(await s.delete(d.id)).toEqual({ deleted: true, keptDir: foreign })
    expect(await exists(path.join(foreign, "antigravity-cli", "settings.json"))).toBe(true)
    expect(fake.calls).toEqual([])
  })

  test("a dir another credential also names is kept, with its keychain items; only our secret leaves", async () => {
    const fake = fakeRunner({})
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const a = (await s.create({ provider: "anthropic", kind: "subscription", label: "a", secret: "sk-ant-oat-fake" })).credential
    const b = (await s.create({ provider: "anthropic", kind: "subscription", label: "b" })).credential
    await Bun.write(path.join(a.configDir, ".claude.json"), "{}")
    // b was hand-pointed at a's dir, spelled with a trailing slash.
    await forge([a, { ...b, configDir: `${a.configDir}/` }])
    expect(await s.delete(a.id)).toEqual({ deleted: true, keptDir: a.configDir })
    expect(await exists(path.join(a.configDir, ".claude.json"))).toBe(true)
    expect(await exists(LeverPaths.secretFile(a.id))).toBe(false)
    expect(deletes(fake.calls)).toEqual([])
    expect((await s.list()).map((c) => c.id)).toEqual([b.id])
  })

  test("the same dir spelled with ~ counts as shared too", async () => {
    const s = makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })
    const a = (await s.create({ provider: "openai", kind: "subscription", label: "a" })).credential
    const b = (await s.create({ provider: "openai", kind: "subscription", label: "b" })).credential
    const home = os.homedir()
    const tilde = a.configDir.startsWith(`${home}/`) ? `~${a.configDir.slice(home.length)}` : path.relative(process.cwd(), a.configDir)
    await forge([a, { ...b, configDir: tilde }])
    expect((await s.delete(a.id)).keptDir).toBe(a.configDir)
    expect(await exists(a.configDir)).toBe(true)
  })

  test("a path the credential was not allocated is never purged, and its keychain items are left alone", async () => {
    const fake = fakeRunner({})
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "f" })).credential
    const foreign = path.join(state.home, "someone-elses-claude")
    await fs.mkdir(foreign)
    await Bun.write(path.join(foreign, ".credentials.json"), "{}")
    // Under the credentials root is not ownership either: another credential's dir by another name.
    const sibling = path.join(LeverPaths.credentialsRoot(), "cred_aaaaaaaaaaaa")
    await fs.mkdir(sibling)
    for (const dir of [foreign, sibling]) {
      await forge([{ ...c, configDir: dir }])
      expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: dir })
      expect(await exists(dir)).toBe(true)
    }
    expect(await exists(path.join(foreign, ".credentials.json"))).toBe(true)
    expect(deletes(fake.calls)).toEqual([])
  })

  test("an allocated dir swapped for a symlink keeps what it points at", async () => {
    const s = makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })
    const c = (await s.create({ provider: "xai", kind: "subscription", label: "s" })).credential
    const victim = path.join(state.home, "victim")
    await fs.mkdir(victim)
    await Bun.write(path.join(victim, "auth.json"), "{}")
    await fs.rm(c.configDir, { recursive: true })
    await fs.symlink(victim, c.configDir)
    expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: c.configDir })
    expect(await exists(path.join(victim, "auth.json"))).toBe(true)
  })

  test("a dir already gone is simply deleted, keychain items included", async () => {
    const fake = fakeRunner({})
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "g" })).credential
    await fs.rm(c.configDir, { recursive: true })
    expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(deletes(fake.calls).map((d) => d.service)).toEqual(keychainServices(c.configDir))
  })

  test("unknown ids are not found", async () => {
    const error = await makeCredentialService({ run: fakeRunner({}).run }).delete("cred_aaaaaaaaaaaa").catch((e: unknown) => e)
    expect(error).toMatchObject({ code: "not_found" })
  })
})

describe("delete through a symlinked LEVER_HOME", () => {
  const state = tempLeverHome()

  test("a LEVER_HOME reached through a symlink (/tmp, /var on macOS) still purges its own dirs", async () => {
    const real = path.join(state.home, "real")
    await fs.mkdir(real)
    await fs.symlink(real, path.join(state.home, "link"))
    process.env.LEVER_HOME = path.join(state.home, "link")
    const s = makeCredentialService({ run: fakeRunner({}).run, platform: "linux" })
    const c = (await s.create({ provider: "openai", kind: "subscription", label: "l" })).credential
    expect(c.configDir.startsWith(path.join(state.home, "link"))).toBe(true)
    expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(path.join(real, "credentials", c.id))).toBe(false)
  })
})

describe("keychain name guard", () => {
  test("only suffixed Claude Code services can ever be deleted; the user's own login cannot", async () => {
    const fake = fakeRunner({})
    const attempted = await deleteKeychainItems(
      [
        "Claude Code-credentials",
        "Claude Code",
        "Claude Code-credentials-1234abcd",
        "Claude Code-deadbeef",
        "Claude Code-credentials-DEADBEEF",
        "Claude Code-credentials-1234abcd9",
        "Claude Code-credentials-1234abc",
        "Other-credentials-1234abcd",
        "Claude Code-credentials-1234abcd\nClaude Code-credentials",
      ],
      fake.run,
    )
    expect(attempted).toEqual(["Claude Code-credentials-1234abcd", "Claude Code-deadbeef"])
    expect(fake.calls.map((c) => c.argv)).toEqual(
      attempted.map((service) => ["/usr/bin/security", "delete-generic-password", "-s", service, "-a", expect.any(String)]),
    )
  })

  test("names follow Claude Code's own sha256(NFC(dir)) suffix", () => {
    const decomposed = "/Users/me/.lever/credentials/café"
    const composed = "/Users/me/.lever/credentials/café"
    expect(keychainServices(decomposed)).toEqual(keychainServices(composed))
    expect(keychainServices("/Users/me/x")).not.toEqual(keychainServices("/Users/me/x/"))
    keychainServices("/Users/me/x").forEach((service) => expect(service).toMatch(/^Claude Code(-credentials)?-[0-9a-f]{8}$/))
  })
})
