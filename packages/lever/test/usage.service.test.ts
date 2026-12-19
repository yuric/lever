/**
 * The usage service and the process driver under it, against fake CLIs: small bash scripts that speak each provider's
 * protocol, so real process handling (spawn, stdin/stdout lines, timeout, process-group kill) is exercised. OpenRouter
 * keys are read from a local stand-in for OpenRouter's key endpoint instead.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { CliConnectorId, Connector, ConnectorService, Credential, CredentialService, Provider } from "../src/contract.js"
import { LeverError } from "../src/contract.js"
import { LeverPaths } from "../src/paths.js"
import { makeUsageService, MAX_CONCURRENT_READS, STALE_MS } from "../src/usage/index.js"
import { isolatedHome, until } from "./fixtures/board/helpers.js"
import { fakeOpenRouter, reply } from "./fixtures/openrouter/helpers.js"

const home = isolatedHome()
const openrouter = fakeOpenRouter()
let dir: string
let scripts: string
beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lever-usage-")))
  scripts = path.join(dir, "bin")
  await fs.mkdir(scripts)
  const write = async (name: string, body: string) => {
    await Bun.write(path.join(scripts, name), `#!/bin/bash\n${body}\n`)
    await fs.chmod(path.join(scripts, name), 0o755)
  }
  // Every fake logs its start and its running window to $LV_DIR, and obeys $LV_MODE: ok | slow | fail | hang | garbage.
  const prologue = `echo "$LV_ID" >> "$LV_DIR/starts"
echo + >> "$LV_DIR/events"
echo "$LV_INHERITED|$BROWSER|$GROK_DISABLE_AUTOUPDATER" > "$LV_DIR/env-$LV_ID"
case "$LV_MODE" in
  fail) echo boom >&2; echo - >> "$LV_DIR/events"; exit 1;;
  hang) sleep 60 & echo $! > "$LV_DIR/child.pid"; echo $$ > "$LV_DIR/parent.pid"; wait;;
esac`
  const epilogue = `[ "$LV_MODE" = slow ] && sleep 0.4
echo - >> "$LV_DIR/events"`
  const claudeAnswer = `{"type":"control_response","response":{"request_id":"u1","subtype":"success","response":{"subscription_type":"max","rate_limits_available":true,"rate_limits":{"limits":[{"kind":"session","percent_precise":22.4,"resets_at":"2026-12-10T01:00:00+00:00"},{"kind":"weekly_all","percent":50,"resets_at":"2026-12-14T05:59:59+00:00"}]}}}}`
  await write(
    "claude",
    `[ "$1" = "--version" ] && { echo "9.9.9 (Claude Code)"; exit 0; }
if [ "$1" = auth ]; then
  if [ "$LV_MODE" = loggedout ]; then printf '{\\n  "loggedIn": false\\n}\\n'; exit 1; fi
  echo '{"loggedIn":true}'; exit 0
fi
${prologue}
if [ "$LV_MODE" = garbage ]; then echo "not json"; exit 0; fi
IFS= read -r line
echo "$line" > "$LV_DIR/request-$LV_ID"
echo '{"type":"system","subtype":"hook_started"}'
${epilogue}
case "$LV_MODE" in
  loggedout|nolimits) echo '{"type":"control_response","response":{"subtype":"success","request_id":"u1","response":{"subscription_type":null,"rate_limits_available":false,"rate_limits":null}}}';;
  *) echo '${claudeAnswer}';;
esac
cat > /dev/null`,
  )
  const codexLimits = `{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":30,"resetsAt":1767243600},"secondary":{"windowDurationMins":10080,"usedPercent":12,"resetsAt":1767830400}}}`
  await write(
    "codex",
    `[ "$1" = "--version" ] && { echo "codex-cli 9.9.9"; exit 0; }
${prologue}
home="$CODEX_HOME"; [ "$LV_MODE" = otherhome ] && home=/somewhere/else
while IFS= read -r line; do
  echo "$line" >> "$LV_DIR/codex-requests-$LV_ID"
  id=$(echo "$line" | sed -n 's/^{"id":\\([0-9]*\\),.*/\\1/p')
  case "$line" in
    *'"method":"initialized"'*) ;;
    *'"method":"initialize"'*) echo "{\\"id\\":$id,\\"result\\":{\\"codexHome\\":\\"$home\\"}}";;
    *'"method":"account/rateLimits/read"'*)
      if [ "$LV_MODE" = signedout ]; then echo "{\\"id\\":$id,\\"error\\":{\\"code\\":-32000,\\"message\\":\\"Sign-in required\\"}}"
      else echo '{"id":'$id',"result":${codexLimits}}'; fi;;
    *'"method":"account/usage/read"'*) echo "{\\"id\\":$id,\\"error\\":{\\"code\\":-32601,\\"message\\":\\"nope\\"}}";;
    *'"method":"account/read"'*)
      if [ "$LV_MODE" = signedout ]; then echo "{\\"id\\":$id,\\"result\\":{\\"account\\":null,\\"requiresOpenaiAuth\\":true}}"
      else echo "{\\"id\\":$id,\\"result\\":{\\"account\\":{\\"type\\":\\"chatgpt\\",\\"email\\":\\"me@example.com\\",\\"planType\\":\\"pro\\"}}}"; fi;;
  esac
done
${epilogue}`,
  )
  await write(
    "agy",
    `[ "$1" = "--version" ] && { echo "1.6.1"; exit 0; }
${prologue}
if [ "$LV_MODE" = signedout ]; then echo "Please sign in to view account usage" >&2; exit 1; fi
${epilogue}
echo '{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.25},{"id":"gemini-5h","window":"5h","remaining_fraction":0.5}]}]}}}'`,
  )
  await write(
    "grok",
    `[ "$1" = "--version" ] && { echo "grok 9.9.9"; exit 0; }
${prologue}
while IFS= read -r line; do
  echo "$line" >> "$LV_DIR/grok-requests-$LV_ID"
  id=$(echo "$line" | sed -n 's/.*"id":\\([0-9]*\\),.*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      if [ "$LV_MODE" = signedout ]; then echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"protocolVersion\\":1,\\"_meta\\":{\\"defaultAuthMethodId\\":null}}}"
      else echo "{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"session/update\\",\\"params\\":{}}"; echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"protocolVersion\\":1,\\"_meta\\":{\\"defaultAuthMethodId\\":\\"cached_token\\"}}}"; fi;;
    *'"method":"_x.ai/billing"'*) echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"config\\":{\\"currentPeriod\\":{\\"type\\":\\"USAGE_PERIOD_TYPE_MONTHLY\\",\\"end\\":\\"2027-01-01T00:00:00+00:00\\"},\\"creditUsagePercent\\":34.56,\\"prepaidBalance\\":{\\"val\\":1250}},\\"subscription_tier\\":\\"SuperGrok\\"}}";;
    *'"method":"_x.ai/auth/info"'*) echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"email\\":\\"g@example.com\\"}}";;
  esac
done
${epilogue}`,
  )
})
afterAll(() => fs.rm(dir, { recursive: true, force: true }))

const BINS: Record<CliConnectorId, string> = { "claude-code": "claude", codex: "codex", antigravity: "agy", grok: "grok", gemini: "gemini" }

/** Lets a test choose which CLIs exist; the rest report not installed. */
function connectors(installed: CliConnectorId[] = ["claude-code", "codex", "antigravity", "grok"]): ConnectorService {
  return {
    list: async () => [],
    get: (id) =>
      ({
        id,
        label: `Fake ${id}`,
        bin: BINS[id],
        detect: async () => (installed.includes(id) ? { installed: true, path: path.join(scripts, BINS[id]), version: "9.9.9" } : { installed: false }),
      }) as unknown as Connector,
    start: async () => Promise.reject(new Error("unused")),
  }
}

let counter = 0
function credential(provider: Provider, kind: Credential["kind"] = "subscription"): Credential {
  const id = `cred_${String(++counter).padStart(12, "a")}`
  return { id, provider, kind, label: id, status: "active", configDir: path.join(dir, "config", id), hasSecret: kind === "api_key", createdAt: 0 }
}

function credentialsOf(list: Credential[], modes: Record<string, string> = {}): CredentialService & { list: () => Promise<Credential[]> } {
  const todo = async (): Promise<never> => {
    throw new LeverError("failed", "not part of this fake")
  }
  return {
    list: async () => list,
    get: async (id) => list.find((c) => c.id === id),
    create: todo,
    rename: todo,
    setSecret: todo,
    login: todo,
    verify: todo,
    delete: todo,
    spawnEnv: async (id) => {
      const found = list.find((c) => c.id === id)
      if (!found) throw new LeverError("not_found", `no credential ${id}`)
      if (found.provider === "openrouter") return { OPENROUTER_API_KEY: orKey(id) }
      return { LV_DIR: dir, LV_ID: id, LV_MODE: modes[id] ?? "ok", CODEX_HOME: found.configDir, ANTHROPIC_API_KEY: undefined }
    },
  }
}

const orKey = (id: string) => `sk-or-v1-fake-${id}`
const lines = async (file: string) => ((await Bun.file(path.join(dir, file)).text().catch(() => "")) as string).split("\n").filter(Boolean)
const started = (id: string) => lines("starts").then((all) => all.filter((l) => l === id).length)
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

beforeEach(async () => {
  for (const name of await fs.readdir(dir)) if (name !== "bin" && name !== "config") await fs.rm(path.join(dir, name), { recursive: true, force: true })
})

function setup(list: Credential[], options: { modes?: Record<string, string>; installed?: CliConnectorId[]; now?: () => number; timeoutMs?: number } = {}) {
  const events: unknown[] = []
  const warnings: string[] = []
  const credentials = credentialsOf(list, options.modes)
  const service = makeUsageService({
    credentials,
    connectors: connectors(options.installed),
    notify: (event) => void events.push(event),
    warn: (message) => void warnings.push(message),
    now: options.now,
    timeoutMs: options.timeoutMs,
    openrouterURL: openrouter.url,
  })
  return { service, events, warnings, credentials }
}

describe("reading through each CLI", () => {
  test("claude: sends the get_usage request and maps the answer; plan and tool version are filled", async () => {
    process.env.LV_INHERITED = "from-server"
    const c = credential("anthropic")
    const { service } = setup([c])
    const [usage] = await service.refresh()
    expect(usage).toMatchObject({ credentialId: c.id, state: "ok", plan: "Max", toolVersion: "claude 9.9.9" })
    expect(usage!.limits.map((l) => [l.label, l.window, l.percent])).toEqual([["Weekly", "weekly", 50], ["5-hour session", "five_hour", 22.4]])
    expect(JSON.parse((await lines(`request-${c.id}`))[0]!)).toEqual({ type: "control_request", request_id: "u1", request: { subtype: "get_usage", skip_behaviors: true, detached: true } })
    // The credential's env is merged over the server's.
    expect((await lines(`env-${c.id}`))[0]).toMatch(/^from-server\|/)
    delete process.env.LV_INHERITED
  })

  test("claude: a no-limits answer is signed out only when `auth status` says loggedIn false", async () => {
    const [out, plain] = [credential("anthropic"), credential("anthropic")]
    const [a, b] = await setup([out, plain], { modes: { [out.id]: "loggedout", [plain.id]: "nolimits" } }).service.refresh()
    expect(a).toMatchObject({ state: "signed_out", detail: "Claude Code says nothing is signed in to this credential." })
    expect(b).toMatchObject({ state: "unavailable", detail: "Claude Code reports no usage limits for this account." })
  })

  test("codex: handshake, the three reads, and plan/email from account/read", async () => {
    const c = credential("openai")
    const [usage] = await setup([c]).service.refresh()
    expect(usage).toMatchObject({ state: "ok", plan: "Pro", accountEmail: "me@example.com", toolVersion: "codex 9.9.9" })
    expect(usage!.limits.map((l) => [l.label, l.percent])).toEqual([["Weekly", 12], ["5-hour session", 30]])
    const methods = (await lines(`codex-requests-${c.id}`)).map((l) => JSON.parse(l).method)
    expect(methods).toEqual(["initialize", "initialized", "account/rateLimits/read", "account/usage/read", "account/read"])
    expect(JSON.parse((await lines(`codex-requests-${c.id}`))[4]!).params).toEqual({ refreshToken: false })
  })

  test("codex: a server running in another CODEX_HOME is unavailable and gets no further requests", async () => {
    const c = credential("openai")
    const [usage] = await setup([c], { modes: { [c.id]: "otherhome" } }).service.refresh()
    expect(usage).toMatchObject({ state: "unavailable" })
    expect(usage!.detail).toContain("config dir")
    expect((await lines(`codex-requests-${c.id}`)).map((l) => JSON.parse(l).method)).toEqual(["initialize"])
  })

  test("codex: refused rate limits with no account is signed out", async () => {
    const c = credential("openai")
    const [usage] = await setup([c], { modes: { [c.id]: "signedout" } }).service.refresh()
    expect(usage).toMatchObject({ state: "signed_out" })
    expect(usage!.limits).toEqual([])
  })

  test("agy: runs `usage --json` with BROWSER=false; a refusal on stderr is signed out", async () => {
    const [a, b] = [credential("google"), credential("google")]
    const [ok, out] = await setup([a, b], { modes: { [b.id]: "signedout" } }).service.refresh()
    expect(ok!.state).toBe("ok")
    expect(ok!.limits.map((l) => [l.label, l.percent])).toEqual([["Weekly", 75], ["5-hour session", 50]])
    expect((await lines(`env-${a.id}`))[0]).toBe("|false|")
    expect(out).toMatchObject({ state: "signed_out" })
  })

  test("grok: initialize, billing, auth info; server notifications are ignored; a null auth method is signed out", async () => {
    const [a, b] = [credential("xai"), credential("xai")]
    const [ok, out] = await setup([a, b], { modes: { [b.id]: "signedout" } }).service.refresh()
    expect(ok).toMatchObject({ state: "ok", plan: "SuperGrok", accountEmail: "g@example.com" })
    expect(ok!.limits).toEqual([{ label: "Monthly", window: "monthly", percent: 34.6, resetsAt: Date.parse("2027-01-01T00:00:00Z") }])
    expect(ok!.figures).toEqual([{ label: "Credits remaining", value: "$12.50" }])
    expect((await lines(`grok-requests-${a.id}`)).map((l) => JSON.parse(l).method)).toEqual(["initialize", "_x.ai/billing", "_x.ai/auth/info"])
    expect((await lines(`env-${a.id}`))[0]).toBe("|false|1")
    expect(out).toMatchObject({ state: "signed_out" })
    expect((await lines(`grok-requests-${b.id}`)).map((l) => JSON.parse(l).method)).toEqual(["initialize"])
  })

  test("a CLI that is not installed is unavailable with a sentence for the page", async () => {
    const c = credential("google")
    const [usage] = await setup([c], { installed: ["claude-code"] }).service.refresh()
    expect(usage).toMatchObject({ state: "unavailable", detail: "Fake antigravity is not installed, so its usage cannot be read." })
    expect(usage!.toolVersion).toBeUndefined()
  })

  test("OpenRouter keys are read at OpenRouter's key endpoint with their own key; nothing is started", async () => {
    const c = credential("openrouter", "api_key")
    const { service, events } = setup([c])
    openrouter.reply = await reply("key-limited")
    const [usage] = await service.refresh()
    expect(usage).toMatchObject({ credentialId: c.id, state: "ok", limits: [{ label: "Credit limit", window: "spend", percent: 12.5 }] })
    expect(usage!.figures).toEqual([{ label: "Credits used", value: "$12.50" }, { label: "Credits remaining", value: "$87.50" }])
    expect(usage!.toolVersion).toBeUndefined()
    expect(openrouter.requests).toEqual([{ method: "GET", path: "/api/v1/key", authorization: `Bearer ${orKey(c.id)}` }])
    expect(await lines("starts")).toEqual([])
    // Stored and listed like any reading, and the key is in neither.
    expect(await service.list()).toEqual([usage!])
    expect(await Bun.file(LeverPaths.usageFile()).text()).not.toContain(orKey(c.id))
    expect(JSON.stringify(events)).not.toContain(orKey(c.id))
  })

  test("OpenRouter: a refused key is signed out, a 5xx or a timeout unavailable, and the last good limits stay", async () => {
    const c = credential("openrouter", "api_key")
    const { service } = setup([c], { timeoutMs: 200 })
    openrouter.reply = await reply("key-unauthorized")
    expect((await service.refresh())[0]).toMatchObject({ state: "signed_out", detail: "OpenRouter refused this credential's key (HTTP 401).", limits: [] })
    openrouter.reply = { status: 403, body: { error: { code: 403, message: "Forbidden" } } }
    expect((await service.refresh())[0]).toMatchObject({ state: "signed_out", detail: "OpenRouter refused this credential's key (HTTP 403)." })
    openrouter.reply = { status: 502 }
    expect((await service.refresh())[0]).toMatchObject({ state: "unavailable", detail: "OpenRouter usage could not be read: OpenRouter answered HTTP 502.", limits: [] })
    openrouter.reply = "hang"
    expect((await service.refresh())[0]).toMatchObject({ state: "unavailable", detail: "OpenRouter usage could not be read: OpenRouter did not answer within 0.2s." })
    openrouter.reply = await reply("key-limited")
    expect((await service.refresh())[0]!.state).toBe("ok")
    openrouter.reply = { status: 502 }
    expect((await service.refresh())[0]).toMatchObject({ state: "ok", detail: "OpenRouter usage could not be read: OpenRouter answered HTTP 502.", limits: [{ percent: 12.5 }] })
  })

  test("API keys are unsupported and nothing is started", async () => {
    const keys = [credential("anthropic", "api_key"), credential("openai", "api_key"), credential("google", "api_key"), credential("xai", "api_key")]
    const { service } = setup(keys)
    for (const usage of [...(await service.refresh()), ...(await service.list())]) {
      expect(usage).toMatchObject({ state: "unsupported", limits: [], figures: [] })
      expect(usage.detail).toContain("billed per token")
    }
    expect(await lines("starts")).toEqual([])
    expect(await Bun.file(LeverPaths.usageFile()).exists()).toBe(false)
  })
})

describe("list, refresh and the store", () => {
  test("list answers at once, reads the missing ones in the background, then notifies once", async () => {
    const [a, b] = [credential("anthropic"), credential("openai")]
    const { service, events } = setup([a, b])
    expect(await service.list()).toEqual([])
    await until(() => events.length > 0)
    expect(events).toEqual([{ scope: "credentials" }])
    const stored = await service.list()
    expect(stored.map((u) => [u.credentialId, u.state])).toEqual([[a.id, "ok"], [b.id, "ok"]])
    expect(await started(a.id)).toBe(1)
  })

  test("a reading is stale after 9 minutes: older ones are returned and re-read, fresher ones are left alone", async () => {
    const c = credential("anthropic")
    let clock = 1_000_000
    const { service, events } = setup([c], { now: () => clock })
    await service.list()
    await until(() => events.length === 1)

    clock += STALE_MS - 1
    expect((await service.list())[0]!.readAt).toBe(1_000_000)
    await Bun.sleep(100)
    expect(await started(c.id)).toBe(1)

    clock += 2
    expect((await service.list())[0]!.readAt).toBe(1_000_000)
    await until(() => events.length === 2)
    expect(await started(c.id)).toBe(2)
    expect((await service.list())[0]!.readAt).toBe(clock)
  })

  test("a read already in flight is joined, not started twice, by list and refresh alike", async () => {
    const c = credential("anthropic")
    const { service, events } = setup([c], { modes: { [c.id]: "slow" } })
    await service.list()
    await service.list()
    const [refreshed] = await service.refresh()
    expect(refreshed!.state).toBe("ok")
    await until(() => events.length > 0)
    expect(await started(c.id)).toBe(1)
    expect(events).toHaveLength(1)
  })

  test("at most four reads run at once", async () => {
    const list = Array.from({ length: 7 }, () => credential("anthropic"))
    const { service } = setup(list, { modes: Object.fromEntries(list.map((c) => [c.id, "slow"])) })
    const all = await service.refresh()
    expect(all).toHaveLength(7)
    expect(all.every((u) => u.state === "ok")).toBe(true)
    let running = 0
    let peak = 0
    for (const mark of await lines("events")) {
      running += mark === "+" ? 1 : -1
      peak = Math.max(peak, running)
    }
    expect(peak).toBe(MAX_CONCURRENT_READS)
    expect(running).toBe(0)
  })

  test("a read that outlasts its time is ended, with everything it started", async () => {
    const c = credential("anthropic")
    const began = Date.now()
    const [usage] = await setup([c], { modes: { [c.id]: "hang" }, timeoutMs: 500 }).service.refresh()
    expect(Date.now() - began).toBeLessThan(5_000)
    expect(usage).toMatchObject({ state: "unavailable", detail: "Claude Code did not answer within the time limit." })
    const [parent, child] = [Number((await lines("parent.pid"))[0]), Number((await lines("child.pid"))[0])]
    expect(parent).toBeGreaterThan(1)
    expect(child).toBeGreaterThan(1)
    await until(() => !alive(parent) && !alive(child), 2_000)
  })

  test("a re-read that cannot find out keeps the last good figures and their age, and is not retried on every list", async () => {
    const c = credential("anthropic")
    let clock = 1_000_000
    const modes: Record<string, string> = {}
    const { service, events } = setup([c], { now: () => clock, modes })
    const first = (await service.refresh())[0]!
    expect(first.state).toBe("ok")

    modes[c.id] = "fail"
    clock += STALE_MS + 1
    await service.list()
    await until(() => events.length === 1)
    const kept = (await service.list())[0]!
    expect(kept).toMatchObject({ state: "ok", readAt: 1_000_000, limits: first.limits })
    expect(kept.detail).toBeString()
    await Bun.sleep(100)
    // Tried once just now; the old reading stays stale but is not read again until another 9 minutes pass.
    expect(await started(c.id)).toBe(2)
  })

  test("one failing read leaves the others: a crash, a missing credential, and a garbled answer", async () => {
    const [good, crash, garbled, ghost] = [credential("anthropic"), credential("openai"), credential("anthropic"), credential("xai")]
    const { service, warnings, credentials } = setup([good, crash, garbled, ghost], { modes: { [crash.id]: "fail", [garbled.id]: "garbage" } })
    const spawnEnv = credentials.spawnEnv
    credentials.spawnEnv = async (id) => (id === ghost.id ? Promise.reject(new LeverError("not_found", "no such credential")) : spawnEnv(id))
    const byId = new Map((await service.refresh()).map((u) => [u.credentialId, u]))
    expect(byId.get(good.id)!.state).toBe("ok")
    expect(byId.get(crash.id)).toMatchObject({ state: "unavailable" })
    expect(byId.get(garbled.id)).toMatchObject({ state: "unavailable" })
    expect(byId.get(ghost.id)).toMatchObject({ state: "unavailable", detail: "Could not read usage: no such credential" })
    expect(warnings).toEqual([`could not read usage of ${ghost.id}`])
    // The good reading was stored beside the failures.
    expect((await service.list()).map((u) => u.state)).toEqual(["ok", "unavailable", "unavailable", "unavailable"])
  })

  test("readings persist in usage.json (0600) and a new service picks them up without reading again", async () => {
    const c = credential("anthropic")
    const first = setup([c])
    const [reading] = await first.service.refresh()
    const file = LeverPaths.usageFile()
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    expect((await fs.readdir(path.dirname(file))).filter((n) => n.endsWith(".tmp"))).toEqual([])

    const second = setup([c])
    expect(await second.service.list()).toEqual([reading!])
    await Bun.sleep(100)
    expect(await started(c.id)).toBe(1)
    expect(second.events).toEqual([])
  })

  test("deleted credentials drop out of list, refresh and the file", async () => {
    const [keep, gone] = [credential("anthropic"), credential("openai")]
    const list = [keep, gone]
    const { service } = setup(list)
    await service.refresh()
    expect((await service.list()).map((u) => u.credentialId)).toEqual([keep.id, gone.id])

    list.splice(1, 1)
    expect((await service.list()).map((u) => u.credentialId)).toEqual([keep.id])
    expect((await service.refresh([gone.id, keep.id])).map((u) => u.credentialId)).toEqual([keep.id])
    const stored = JSON.parse(await Bun.file(LeverPaths.usageFile()).text()).usage as { credentialId: string }[]
    expect(stored.map((u) => u.credentialId)).toEqual([keep.id])
  })

  test("ids narrow both calls", async () => {
    const [a, b] = [credential("anthropic"), credential("openai")]
    const { service } = setup([a, b])
    expect((await service.refresh([b.id])).map((u) => u.credentialId)).toEqual([b.id])
    expect((await service.list([a.id])).map((u) => u.credentialId)).toEqual([])
    expect((await service.list([b.id])).map((u) => u.credentialId)).toEqual([b.id])
  })

  test("a damaged usage.json is no readings, not a crash", async () => {
    const c = credential("anthropic")
    await fs.mkdir(home.home, { recursive: true })
    await Bun.write(LeverPaths.usageFile(), "{ nope")
    const { service } = setup([c])
    expect(await service.list()).toEqual([])
    expect((await service.refresh())[0]!.state).toBe("ok")
  })
})
