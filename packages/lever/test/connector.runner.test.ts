import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { LeverError, type Connector, type RunEntry, type RunEvent } from "../src/contract.js"
import { makeConnectorService } from "../src/connector/index.js"
import { startRun } from "../src/connector/runner.js"

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "lever-runner-"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

/** A fake CLI: a bash script whose stdout lines are `session:<id>`, `text:<t>`, `error:<m>`, `result:ok|fail`; anything else is raw. */
async function fake(name: string, script: string): Promise<Connector> {
  const file = path.join(dir, name)
  await Bun.write(file, `#!/bin/bash\n${script}\n`)
  await Bun.$`chmod +x ${file}`
  return {
    id: "codex",
    label: "Fake",
    provider: "openai",
    bin: name,
    kinds: [],
    argv: () => [],
    parse(line): RunEvent[] {
      const [kind, ...rest] = line.split(":")
      const value = rest.join(":")
      if (kind === "session") return [{ type: "session", sessionId: value }]
      if (kind === "text") return [{ type: "text", text: value }]
      if (kind === "error") return [{ type: "error", message: value }]
      if (kind === "result") return [{ type: "result", ok: value === "ok" }]
      return [{ type: "raw", stream: "stdout", line }]
    },
    detect: async () => ({ installed: true, path: file }),
  }
}
const input = (extra: Partial<Parameters<typeof startRun>[1]> = {}) => ({ cwd: dir, prompt: "p", env: {}, ...extra })
const collect = async (entries: AsyncIterable<RunEntry>) => {
  const out: RunEntry[] = []
  for await (const e of entries) out.push(e)
  return out
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // On Linux a killed orphan stays a zombie until its new parent reaps it, and a zombie still answers signal 0.
  const stat = (() => {
    try {
      return readFileSync(`/proc/${pid}/stat`, "utf8")
    } catch {
      return undefined
    }
  })()
  // Reaped between the signal and the read, so it is gone. Other systems have no /proc to ask.
  if (stat === undefined) return process.platform !== "linux"
  return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z"
}

/** Gives the OS a moment to finish a kill before calling the process alive. */
async function gone(pid: number) {
  const deadline = Date.now() + 1000
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(20)
  return !alive(pid)
}

describe("runner", () => {
  test("orders entries, assigns dense seq, and takes ok/session/error from events", async () => {
    const c = await fake("ordered", `echo session:abc; echo err-line >&2; echo text:one; echo "plain words"; echo error:oops; echo result:ok`)
    const run = await startRun(c, input())
    const entries = await collect(run.entries)
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i))
    const stdout = entries.filter((e) => !(e.event.type === "raw" && e.event.stream === "stderr")).map((e) => e.event)
    expect(stdout).toEqual([
      { type: "session", sessionId: "abc" },
      { type: "text", text: "one" },
      { type: "raw", stream: "stdout", line: "plain words" },
      { type: "error", message: "oops" },
      { type: "result", ok: true },
    ])
    expect(entries.map((e) => e.event)).toContainEqual({ type: "raw", stream: "stderr", line: "err-line" })
    expect(entries.every((e, i) => e.at > 0 && (i === 0 || e.at >= entries[i - 1]!.at))).toBe(true)
    expect(await run.done).toEqual({ exitCode: 0, ok: true, agentSessionId: "abc", error: "oops" })
  })

  test("ok is false without a result event, even on exit 0; and false for a failing result", async () => {
    const none = await startRun(await fake("noresult", `echo text:hi`), input())
    expect(await none.done).toMatchObject({ exitCode: 0, ok: false })
    const bad = await startRun(await fake("badresult", `echo result:fail; exit 3`), input())
    expect(await bad.done).toMatchObject({ exitCode: 3, ok: false })
  })

  test("a late consumer misses nothing, and consumers are independent", async () => {
    const run = await startRun(await fake("late", `echo text:a; echo text:b; echo text:c`), input())
    await run.done
    const first = await collect(run.entries)
    const second = await collect(run.entries)
    expect(first.map((e) => e.seq)).toEqual([0, 1, 2])
    expect(second).toEqual(first)
  })

  test("a consumer attached mid-run sees earlier and later entries", async () => {
    const run = await startRun(await fake("mid", `echo text:a; sleep 0.4; echo text:b`), input())
    await Bun.sleep(150)
    expect((await collect(run.entries)).map((e) => (e.event.type === "text" ? e.event.text : ""))).toEqual(["a", "b"])
  })

  test("cwd, env overlay with undefined deletion, closed stdin", async () => {
    const c = await fake("env", `echo "text:$PWD|$LEVER_T|\${LEVER_GONE-unset}"; cat; echo text:stdin-closed`)
    process.env.LEVER_GONE = "inherited"
    const run = await startRun(c, input({ env: { LEVER_T: "set", LEVER_GONE: undefined } }))
    delete process.env.LEVER_GONE
    const texts = (await collect(run.entries)).flatMap((e) => (e.event.type === "text" ? [e.event.text] : []))
    expect(texts[0]).toBe(`${await realpath(dir)}|set|unset`)
    expect(texts[1]).toBe("stdin-closed")
  })

  test("a final line without a newline is delivered", async () => {
    const run = await startRun(await fake("nonl", `printf 'text:a\\ntext:tail'`), input())
    expect((await collect(run.entries)).map((e) => e.event)).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "tail" },
    ])
  })

  test("a parser that throws degrades to raw", async () => {
    const c = { ...(await fake("throws", `echo boom`)), parse: (): RunEvent[] => { throw new Error("bad") } }
    expect((await collect((await startRun(c, input())).entries)).map((e) => e.event)).toEqual([{ type: "raw", stream: "stdout", line: "boom" }])
  })

  test("stop kills the process group, child included, within 6s", async () => {
    const c = await fake("sleeper", `sleep 100 & echo text:child=$!; wait`)
    const run = await startRun(c, input())
    let childPid = 0
    for await (const e of run.entries) {
      if (e.event.type === "text") {
        childPid = Number(e.event.text.split("=")[1])
        break
      }
    }
    expect(alive(childPid)).toBe(true)
    const t0 = Date.now()
    await run.stop()
    expect(Date.now() - t0).toBeLessThan(6000)
    const done = await run.done
    expect(done.ok).toBe(false)
    expect(await gone(childPid)).toBe(true)
    await run.stop() // idempotent
  })

  test("stop escalates to SIGKILL when SIGTERM is ignored", async () => {
    const c = await fake("stubborn", `trap '' TERM; echo text:ready; while true; do sleep 1; done`)
    const run = await startRun(c, input())
    for await (const e of run.entries) if (e.event.type === "text") break
    const t0 = Date.now()
    await run.stop()
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(4500)
    expect(took).toBeLessThan(6500)
    expect((await run.done).exitCode).not.toBe(0)
  }, 15000)

  test("a missing binary rejects start with a conflict", async () => {
    const c = { ...(await fake("gone", "true")), detect: async () => ({ installed: false }) }
    const err = await startRun(c, input()).catch((e) => e)
    expect(err).toBeInstanceOf(LeverError)
    expect(err.code).toBe("conflict")
  })

  test("a spawn failure (missing cwd) resolves done with an error instead of throwing", async () => {
    const run = await startRun(await fake("nocwd", "true"), input({ cwd: path.join(dir, "does-not-exist") }))
    const done = await run.done
    expect(done.ok).toBe(false)
    expect(done.exitCode).toBeNull()
    expect(done.error).toBeTruthy()
    expect((await collect(run.entries)).map((e) => e.event.type)).toEqual(["error"])
  })
})

describe("service", () => {
  test("list reports the CLI connectors and never throws", async () => {
    const list = await makeConnectorService().list()
    expect(list.map((c) => c.id)).toEqual(["claude-code", "codex", "gemini", "antigravity", "grok"])
    expect(list.find((c) => c.id === "gemini")?.kinds).toEqual(["api_key"])
    list.forEach((c) => expect(c.installed ? typeof c.path : c.path).toBe(c.installed ? "string" : undefined))
  })
  test("get returns the connector; unknown ids are not_found", () => {
    const svc = makeConnectorService()
    expect(svc.get("grok").bin).toBe("grok")
    expect(() => svc.get("nope" as never)).toThrow(LeverError)
  })
})
