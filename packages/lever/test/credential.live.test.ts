/**
 * The real CLIs against an EMPTY temp config dir: every verify must stop at "not logged in" without signing anything
 * in, reading a token, or (for the subscription CLIs) reaching the live prompt. Skipped when a CLI is not installed.
 */
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { makeCredentialService } from "../src/credential/index.js"
import { runCommand, searchPath, type CommandRunner } from "../src/credential/system.js"
import { stage, tempLeverHome } from "./fixtures/credential/helpers.js"

const installed = (bin: string) => Bun.which(bin, { PATH: searchPath() }) !== null
const recording = (calls: string[][], run: CommandRunner = runCommand): CommandRunner => (argv, options) => {
  calls.push(argv)
  return run(argv, options)
}
// Each test starts one or two CLIs (node or a large native binary): well over a second on a cold cache.
const LIVE = { timeout: 30_000 }

describe("live CLIs against an empty config dir", () => {
  tempLeverHome()

  test.skipIf(!installed("claude"))(
    "claude subscription → not_logged_in, and a parent session's identity does not leak into the dir",
    async () => {
      const calls: string[][] = []
      const s = makeCredentialService({ run: recording(calls) })
      const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "live" })).credential
      const result = await s.verify(c.id)
      expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "not_logged_in" })
      expect(result.credential.status).toBe("unverified")
      expect(calls.filter((argv) => stage(argv) === "probe")).toEqual([])
      calls.filter((argv) => stage(argv) === "keychain").forEach((argv) => expect(argv).not.toContain("-w"))
      // Without the scrub, CLAUDE_CODE_USER_EMAIL & co. from a parent Claude Code session land here as oauthAccount.
      const written = await Bun.file(path.join(c.configDir, ".claude.json")).text().catch(() => "{}")
      expect(written).not.toContain("oauthAccount")
      // Purges the dir; on macOS also asks `security` to delete this temp dir's suffixed items, which do not exist.
      expect(await s.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
      expect(await fs.lstat(c.configDir).then(() => true, () => false)).toBe(false)
    },
    LIVE,
  )

  test.skipIf(!installed("codex"))(
    "codex subscription → not_logged_in",
    async () => {
      const calls: string[][] = []
      const s = makeCredentialService({ run: recording(calls) })
      const c = (await s.create({ provider: "openai", kind: "subscription", label: "live" })).credential
      const result = await s.verify(c.id)
      expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "not_logged_in" })
      expect(calls.filter((argv) => stage(argv) === "probe")).toEqual([])
    },
    LIVE,
  )

  test.skipIf(!installed("grok"))(
    "grok subscription → not_logged_in",
    async () => {
      const calls: string[][] = []
      const s = makeCredentialService({ run: recording(calls) })
      const c = (await s.create({ provider: "xai", kind: "subscription", label: "live" })).credential
      const result = await s.verify(c.id)
      expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "not_logged_in" })
      expect(calls.filter((argv) => stage(argv) === "probe")).toEqual([])
    },
    LIVE,
  )

  test.skipIf(!installed("agy"))(
    "agy (google subscription) → not_logged_in, from the credential's own empty HOME",
    async () => {
      const calls: string[][] = []
      const s = makeCredentialService({ run: recording(calls) })
      const c = (await s.create({ provider: "google", kind: "subscription", label: "live" })).credential
      const result = await s.verify(c.id)
      expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "not_logged_in" })
      expect(calls.filter((argv) => stage(argv) === "probe")).toEqual([])
      // agy keeps everything under $HOME/.gemini; anything else here would be a leak from somewhere unexpected.
      expect((await fs.readdir(c.configDir)).filter((name) => name !== ".gemini")).toEqual([])
    },
    LIVE,
  )

  test.skipIf(!installed("gemini"))(
    "gemini (API key only) with the key withheld → not_logged_in, from the pinned empty GEMINI_CLI_HOME",
    async () => {
      // The key is removed on the way to the process so nothing is sent anywhere: gemini stops at "no auth method".
      const withheld: CommandRunner = (argv, options) => runCommand(argv, { ...options, env: { ...options.env, GEMINI_API_KEY: undefined } })
      const s = makeCredentialService({ run: withheld })
      const c = (await s.create({ provider: "google", kind: "api_key", label: "live", secret: "sk-lever-fake-not-a-key" })).credential
      const result = await s.verify(c.id)
      expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: false, reason: "not_logged_in" })
      // The CLI names the settings file it looked in: the credential's own dir, not ~/.gemini.
      expect(result.detail).toContain(path.join(c.configDir, ".gemini"))
    },
    LIVE,
  )
})

describe("runCommand", () => {
  const state = tempLeverHome()
  const script = async (name: string, body: string) => {
    const file = path.join(state.home, name)
    await Bun.write(file, `#!/bin/sh\n${body}\n`)
    await fs.chmod(file, 0o755)
    return file
  }

  test("captures both streams and the exit code; `undefined` removes an inherited variable", async () => {
    process.env.LEVER_TEST_INHERITED = "inherited"
    const file = await script("echo", `echo "out:$LEVER_TEST_INHERITED:$LEVER_TEST_SET"; echo err >&2; exit 3`)
    const result = await runCommand([file], { env: { LEVER_TEST_INHERITED: undefined, LEVER_TEST_SET: "set" }, timeoutMs: 5000 })
    delete process.env.LEVER_TEST_INHERITED
    expect(result).toEqual({ stdout: "out::set\n", stderr: "err\n", exitCode: 3, timedOut: false, missing: false })
  })

  test("resolves the name against the env's PATH, and reports a missing binary without spawning", async () => {
    await script("lever-fake-cli", "echo found")
    expect((await runCommand(["lever-fake-cli"], { env: { PATH: `/usr/bin:${state.home}` }, timeoutMs: 5000 })).stdout).toBe("found\n")
    expect(await runCommand(["lever-fake-cli"], { env: { PATH: "/usr/bin" }, timeoutMs: 5000 })).toMatchObject({ missing: true, exitCode: null })
  })

  test("a hung CLI and its children are killed at the deadline", async () => {
    const marker = path.join(state.home, "child.pid")
    const file = await script("hang", `sleep 30 & echo $! > '${marker}'; wait`)
    const result = await runCommand([file], { env: {}, timeoutMs: 300 })
    expect(result.timedOut).toBe(true)
    const child = Number((await Bun.file(marker).text()).trim())
    // The background `sleep` was in the CLI's process group, so it went too (signal 0 only asks whether it exists).
    const alive = () => {
      try {
        process.kill(child, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + 5000
    while (alive() && Date.now() < deadline) await Bun.sleep(20)
    expect(alive()).toBe(false)
  })
})
