/**
 * Shared by the credential tests. Fixture files in this folder are real CLI output recorded on macOS against an empty
 * temp config dir (claude 2.1.325, codex-cli 0.169.0, gemini 0.68.0, grok 1.0.106, agy 1.6.1; fake key
 * `sk-lever-fake-not-a-key`; temp paths, request ids and uuids replaced). Files named `*.synthetic.*` were written by
 * hand for paths that need a real login to record. `agy.*` files were recorded with outbound HTTP sent to a closed
 * local proxy port, so nothing reached Google: `*.stand-in.*` is agy's real output in its own API-key mode against a
 * loopback stand-in for the model API, the closest to a signed-in answer that needs no account; `agy.probe.offline.*`
 * is that mode with no stand-in; the OAuth `state` and `code_challenge` in `agy.probe.signed-out.stderr` are redacted.
 */
import { afterEach, beforeEach } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SpawnEnv } from "../../../src/contract.js"
import type { CommandResult, CommandRunner } from "../../../src/credential/index.js"

export const fixture = (name: string) => Bun.file(path.join(import.meta.dir, name)).text()

/** A fresh LEVER_HOME per test, restored and removed afterwards. Pass `prefix` to put awkward characters in the path. */
export function tempLeverHome(prefix = "lever-cred-") {
  const state = { home: "" }
  const previous = process.env.LEVER_HOME
  beforeEach(async () => {
    state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
    process.env.LEVER_HOME = state.home
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.LEVER_HOME
    else process.env.LEVER_HOME = previous
    await fs.rm(state.home, { recursive: true, force: true })
  })
  return state
}

export type Call = { argv: string[]; env: SpawnEnv; cwd?: string }
export type Reply = Partial<CommandResult>

/** Which stage of a verify an argv belongs to. */
export function stage(argv: string[]) {
  if (argv[0] === "/usr/bin/security") return "keychain"
  const rest = argv.slice(1).join(" ")
  if (rest === "auth status" || rest === "login status" || rest === "login --status" || rest === "models")
    return "status"
  return "probe"
}

/** A CommandRunner that records every call and answers from canned replies; nothing is ever spawned. */
export function fakeRunner(replies: { status?: Reply; probe?: Reply; keychain?: Reply }) {
  const calls: Call[] = []
  const run: CommandRunner = async (argv, options) => {
    calls.push({ argv, env: options.env, cwd: options.cwd })
    const reply = replies[stage(argv)] ?? (stage(argv) === "keychain" ? { exitCode: 44 } : {})
    return { stdout: "", stderr: "", exitCode: 0, timedOut: false, missing: false, ...reply }
  }
  return { run, calls }
}
