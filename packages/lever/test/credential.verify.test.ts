import { describe, expect, test } from "bun:test"
import path from "node:path"
import type { CredentialKind, Provider, VerifyReason } from "../src/contract.js"
import { makeCredentialService } from "../src/credential/index.js"
import { keychainServices } from "../src/credential/system.js"
import { LeverPaths } from "../src/paths.js"
import { fakeRunner, fixture, stage, tempLeverHome, type Reply } from "./fixtures/credential/helpers.js"

const KEY = "sk-lever-fake-not-a-key"
const TOKEN = "sk-ant-oat-lever-fake"

const out = async (name: string, extra: Reply = {}): Promise<Reply> => ({ stdout: await fixture(name), ...extra })
const err = async (name: string, extra: Reply = {}): Promise<Reply> => ({ stderr: await fixture(name), ...extra })
const both = async (name: string, extra: Reply = {}): Promise<Reply> => ({ stdout: await fixture(`${name}.json`), stderr: await fixture(`${name}.stderr`), ...extra })
const signedInClaudeJson = JSON.stringify({ oauthAccount: { emailAddress: "first@example.com", accountUuid: "0" } })

type Case = {
  name: string
  provider: Provider
  kind: CredentialKind
  secret?: string
  status?: Reply
  probe?: Reply
  keychain?: Reply
  macos?: boolean
  files?: Record<string, string>
  ok: boolean
  reason?: VerifyReason
  detail?: RegExp
  /** Whether the live prompt ran. */
  probed: boolean
  email?: string
}

const fakeJwt = (claims: object) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".")

const cases: Case[] = [
  // ── anthropic subscription ──
  { name: "claude: nothing signed in, keychain item absent (44)", provider: "anthropic", kind: "subscription", status: await out("claude.status.logged-out.json", { exitCode: 1 }), keychain: { exitCode: 44 }, macos: true, ok: false, reason: "not_logged_in", probed: false },
  { name: "claude: signed out on Linux, no keychain to ask", provider: "anthropic", kind: "subscription", status: await out("claude.status.logged-out.json", { exitCode: 1 }), macos: false, ok: false, reason: "not_logged_in", probed: false },
  { name: "claude: reads as signed out but the keychain item exists (locked keychain)", provider: "anthropic", kind: "subscription", status: await out("claude.status.logged-out.json", { exitCode: 1 }), keychain: { exitCode: 0 }, macos: true, ok: false, reason: "unavailable", detail: /keychain is locked/, probed: false },
  { name: "claude: keychain lookup could not tell (36)", provider: "anthropic", kind: "subscription", status: await out("claude.status.logged-out.json", { exitCode: 1 }), keychain: { exitCode: 36 }, macos: true, ok: false, reason: "unavailable", probed: false },
  { name: "claude: a completed login on disk outranks the 'signed out' answer", provider: "anthropic", kind: "subscription", status: await out("claude.status.logged-out.json", { exitCode: 1 }), keychain: { exitCode: 44 }, macos: true, files: { ".claude.json": signedInClaudeJson }, ok: false, reason: "unavailable", probed: false },
  { name: "claude: subscription signed in here, live prompt answers", provider: "anthropic", kind: "subscription", status: await out("claude.status.claudeai.synthetic.json"), probe: await out("claude.probe.ok.synthetic.json", { exitCode: 0 }), files: { ".claude.json": signedInClaudeJson }, ok: true, probed: true, email: "first@example.com" },
  { name: "claude: an inherited API key answering is not this subscription", provider: "anthropic", kind: "subscription", status: await out("claude.status.api-key.json"), ok: false, reason: "wrong_auth", detail: /API key/, probed: false },
  { name: "claude: an OAuth token Lever did not supply is not this subscription", provider: "anthropic", kind: "subscription", status: await out("claude.status.oauth-token.json"), ok: false, reason: "wrong_auth", detail: /did not supply/, probed: false },
  { name: "claude: Bedrock is not a subscription", provider: "anthropic", kind: "subscription", status: await out("claude.status.bedrock.synthetic.json"), ok: false, reason: "wrong_auth", probed: false },
  { name: "claude: prose instead of JSON is no verdict", provider: "anthropic", kind: "subscription", status: { stdout: "Claude configuration file not found at /x\n", exitCode: 1 }, ok: false, reason: "unavailable", probed: false },
  { name: "claude: binary missing", provider: "anthropic", kind: "subscription", status: { missing: true, exitCode: null }, ok: false, reason: "unavailable", detail: /could not find the `claude` executable/, probed: false },
  { name: "claude: status timed out", provider: "anthropic", kind: "subscription", status: { timedOut: true, exitCode: null }, ok: false, reason: "unavailable", detail: /timed out after 15s/, probed: false },
  { name: "claude: subscription signed in, live check timed out: the login itself stands", provider: "anthropic", kind: "subscription", status: await out("claude.status.claudeai.synthetic.json"), probe: { timedOut: true, exitCode: null }, ok: true, detail: /timed out after 30s/, probed: true },
  { name: "claude: subscription signed in, live check offline: inconclusive, the login stands", provider: "anthropic", kind: "subscription", status: await out("claude.status.claudeai.synthetic.json"), probe: { stdout: JSON.stringify({ type: "result", is_error: true, api_error_status: null, result: "API Error: Connection error." }), exitCode: 1 }, ok: true, detail: /inconclusive/, probed: true },
  { name: "claude: probe could not read the stored login and the keychain item exists", provider: "anthropic", kind: "subscription", status: await out("claude.status.claudeai.synthetic.json"), probe: await out("claude.probe.not-logged-in.json", { exitCode: 1 }), keychain: { exitCode: 0 }, macos: true, ok: false, reason: "unavailable", probed: true },
  // ── anthropic subscription with a Lever-supplied setup-token ──
  { name: "claude token: status echoes the token, the probe decides (ok)", provider: "anthropic", kind: "subscription", secret: TOKEN, status: await out("claude.status.oauth-token.json"), probe: await out("claude.probe.ok.synthetic.json"), ok: true, probed: true },
  { name: "claude token: a refused token says 'Not logged in' with HTTP 401, which is a rejection", provider: "anthropic", kind: "subscription", secret: TOKEN, status: await out("claude.status.oauth-token.json"), probe: await out("claude.probe.token-401.json", { exitCode: 1 }), keychain: { exitCode: 0 }, macos: true, ok: false, reason: "auth_failed", detail: /HTTP 401/, probed: true },
  { name: "claude token: live check timed out: the probe decides, so unavailable", provider: "anthropic", kind: "subscription", secret: TOKEN, status: await out("claude.status.oauth-token.json"), probe: { timedOut: true, exitCode: null }, ok: false, reason: "unavailable", probed: true },
  // ── anthropic api key: probe only ──
  { name: "claude key: refused key", provider: "anthropic", kind: "api_key", secret: KEY, probe: await out("claude.probe.api-key-401.json", { exitCode: 1 }), ok: false, reason: "auth_failed", probed: true },
  { name: "claude key: the key never reached the CLI", provider: "anthropic", kind: "api_key", secret: KEY, probe: await out("claude.probe.not-logged-in.json", { exitCode: 1 }), ok: false, reason: "not_logged_in", probed: true },
  { name: "claude key: answers", provider: "anthropic", kind: "api_key", secret: KEY, probe: await out("claude.probe.ok.synthetic.json", { exitCode: 1 }), ok: true, probed: true },
  // ── openai ──
  { name: "codex: nothing signed in", provider: "openai", kind: "subscription", status: await out("codex.status.not-logged-in.txt", { exitCode: 1 }), ok: false, reason: "not_logged_in", probed: false },
  { name: "codex: the dir holds an API key login, not a subscription", provider: "openai", kind: "subscription", status: await out("codex.status.api-key.txt"), ok: false, reason: "wrong_auth", probed: false },
  { name: "codex: 'Logged in' is only hopeful; the probe answers", provider: "openai", kind: "subscription", status: await out("codex.status.chatgpt.txt"), probe: await out("codex.exec.ok.synthetic.jsonl", { exitCode: 1 }), files: { "auth.json": JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: fakeJwt({ email: "second@example.com" }), access_token: "FAKE-ACCESS" } }) }, ok: true, probed: true, email: "second@example.com" },
  { name: "codex: stored login cannot be refreshed", provider: "openai", kind: "subscription", status: await out("codex.status.chatgpt.txt"), probe: await out("codex.exec.refresh-failed.jsonl", { exitCode: 1 }), ok: false, reason: "auth_failed", detail: /refreshed/, probed: true },
  { name: "codex: live check timed out: the probe decides", provider: "openai", kind: "subscription", status: await out("codex.status.chatgpt.txt"), probe: { timedOut: true, exitCode: null }, ok: false, reason: "unavailable", probed: true },
  { name: "codex: status prints something unknown", provider: "openai", kind: "subscription", status: { stderr: "Error checking login status: something new", exitCode: 1 }, ok: false, reason: "unavailable", probed: false },
  { name: "codex key: refused key", provider: "openai", kind: "api_key", secret: KEY, probe: await out("codex.exec.invalid-key.jsonl", { exitCode: 1 }), ok: false, reason: "auth_failed", detail: /Incorrect API key/, probed: true },
  { name: "codex key: no credential reached OpenAI", provider: "openai", kind: "api_key", secret: KEY, probe: await out("codex.exec.missing-bearer.jsonl", { exitCode: 1 }), ok: false, reason: "not_logged_in", probed: true },
  { name: "codex key: answers", provider: "openai", kind: "api_key", secret: KEY, probe: await out("codex.exec.ok.synthetic.jsonl"), ok: true, probed: true },
  { name: "codex key: exit 0 alone proves nothing", provider: "openai", kind: "api_key", secret: KEY, probe: { stdout: "", exitCode: 0 }, ok: false, reason: "unavailable", probed: true },
  // ── google subscription: agy ──
  { name: "agy: nothing signed in to this HOME (real 1.6.1, exit 1)", provider: "google", kind: "subscription", status: await err("agy.status.not-signed-in.stderr", { exitCode: 1 }), ok: false, reason: "not_logged_in", probed: false },
  { name: "agy: an AGY_ADC_AUTH answers with gcloud's credentials instead", provider: "google", kind: "subscription", status: await err("agy.status.adc.stderr", { exitCode: 1 }), ok: false, reason: "wrong_auth", detail: /Application Default Credentials/, probed: false },
  { name: "agy: exit 0 for a Gemini API key is not this Google sign-in", provider: "google", kind: "subscription", status: await out("agy.status.api-key.txt", { exitCode: 0 }), ok: false, reason: "wrong_auth", detail: /Gemini API key/, probed: false },
  { name: "agy: settings select a Gemini API key that is not there", provider: "google", kind: "subscription", status: await err("agy.status.model-provider.stderr", { exitCode: 1 }), ok: false, reason: "wrong_auth", probed: false },
  { name: "agy: signed in, live prompt answers SUCCESS", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: await out("agy.probe.ok.stand-in.json"), ok: true, probed: true },
  { name: "agy: exit 0 alone proves nothing; offline is inconclusive", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: await both("agy.probe.offline", { exitCode: 3 }), ok: false, reason: "unavailable", detail: /network issue/, probed: true },
  { name: "agy: the probe outlasting 30s (agy waiting on a browser sign-in) never expires", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: { timedOut: true, exitCode: null }, ok: false, reason: "unavailable", probed: true },
  { name: "agy: status hopeful, but the run asks for a new sign-in", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: await both("agy.probe.signed-out", { exitCode: 1 }), ok: false, reason: "not_logged_in", probed: true },
  { name: "agy: signed in, but Google refuses this account Antigravity", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: { stdout: JSON.stringify({ status: "ERROR", response: "", error: "Personal plans are not allowed for this Google Account. Contact your administrator or choose another plan." }), exitCode: 1 }, ok: false, reason: "auth_failed", probed: true },
  { name: "agy: a SUCCESS with no response is not an answer", provider: "google", kind: "subscription", status: await out("agy.status.signed-in.synthetic.txt"), probe: { stdout: JSON.stringify({ status: "SUCCESS" }) }, ok: false, reason: "unavailable", probed: true },
  { name: "agy: a status that names Google's refusal says so", provider: "google", kind: "subscription", status: { stderr: "Error: This Google Account doesn't have access to Antigravity. If this is a work or school account, contact your administrator, or sign in with another account.\n", exitCode: 1 }, ok: false, reason: "auth_failed", detail: /refused it Antigravity/, probed: false },
  { name: "agy: status prints something unknown", provider: "google", kind: "subscription", status: { stderr: "Error: something new\n", exitCode: 2 }, ok: false, reason: "unavailable", probed: false },
  { name: "agy: binary missing", provider: "google", kind: "subscription", status: { missing: true, exitCode: null }, ok: false, reason: "unavailable", detail: /could not find the `agy` executable/, probed: false },
  // ── google api key: Gemini CLI ──
  { name: "gemini key: refused key (JSON on stderr, stdout empty, exit 144)", provider: "google", kind: "api_key", secret: KEY, probe: await err("gemini.probe.invalid-key.stderr", { exitCode: 144 }), ok: false, reason: "auth_failed", probed: true },
  { name: "gemini key: no key reached the CLI", provider: "google", kind: "api_key", secret: KEY, probe: await err("gemini.probe.no-auth.stderr", { exitCode: 41 }), ok: false, reason: "not_logged_in", probed: true },
  { name: "gemini key: a Google account login answered instead", provider: "google", kind: "api_key", secret: KEY, probe: await err("gemini.probe.ineligible.synthetic.stderr", { exitCode: 1 }), ok: false, reason: "wrong_auth", probed: true },
  { name: "gemini key: answers", provider: "google", kind: "api_key", secret: KEY, probe: await out("gemini.probe.ok.synthetic.json"), ok: true, probed: true },
  // ── xai ──
  { name: "grok: not authenticated (exit 0, cached model list)", provider: "xai", kind: "subscription", status: await out("grok.models.not-authenticated.txt"), ok: false, reason: "not_logged_in", probed: false },
  { name: "grok: an inherited API key is answering", provider: "xai", kind: "subscription", status: await out("grok.models.api-key.txt"), ok: false, reason: "wrong_auth", probed: false },
  { name: "grok: signed in, live prompt answers", provider: "xai", kind: "subscription", status: await out("grok.models.logged-in.synthetic.txt"), probe: await out("grok.probe.ok.synthetic.json"), ok: true, probed: true },
  { name: "grok: signed in per status, but the live prompt is refused", provider: "xai", kind: "subscription", status: await out("grok.models.logged-in.synthetic.txt"), probe: await out("grok.probe.not-signed-in.json", { exitCode: 1 }), ok: false, reason: "auth_failed", probed: true },
  { name: "grok: status line unrecognised", provider: "xai", kind: "subscription", status: { stdout: "Default model: grok-4.6\n" }, ok: false, reason: "unavailable", probed: false },
  { name: "grok key: a refused key ends in 'Not signed in'", provider: "xai", kind: "api_key", secret: KEY, probe: await out("grok.probe.not-signed-in.json", { exitCode: 1 }), ok: false, reason: "auth_failed", probed: true },
  { name: "grok key: an error payload with text is still an error", provider: "xai", kind: "api_key", secret: KEY, probe: { stdout: JSON.stringify({ type: "error", text: "OK", message: "rate limited" }) }, ok: false, reason: "unavailable", probed: true },
]

describe("verify verdicts", () => {
  tempLeverHome()

  test.each(cases)("$name", async (input) => {
    const fake = fakeRunner({ status: input.status, probe: input.probe, keychain: input.keychain })
    const s = makeCredentialService({ run: fake.run, platform: input.macos ? "darwin" : "linux" })
    const c = (await s.create({ provider: input.provider, kind: input.kind, label: "v", secret: input.secret })).credential
    await Promise.all(Object.entries(input.files ?? {}).map(([name, text]) => Bun.write(path.join(c.configDir, name), text)))

    const result = await s.verify(c.id)
    expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: input.ok, reason: input.reason })
    if (input.detail) expect(result.detail).toMatch(input.detail)
    expect(fake.calls.some((call) => stage(call.argv) === "probe")).toBe(input.probed)
    expect(fake.calls.some((call) => stage(call.argv) === "status")).toBe(input.kind === "subscription")
    // Every CLI call runs inside the credential's own dir, with the dir pinned.
    fake.calls.filter((call) => stage(call.argv) !== "keychain").forEach((call) => expect(call.cwd).toBe(c.configDir))
    // Keychain lookups are metadata only, never `-w`, and only ever for this dir's suffixed names.
    fake.calls
      .filter((call) => stage(call.argv) === "keychain")
      .forEach((call) => {
        expect(call.argv).not.toContain("-w")
        expect(call.argv[1]).toBe("find-generic-password")
        expect(keychainServices(c.configDir)).toContain(call.argv[call.argv.indexOf("-s") + 1])
      })
    if (!input.macos) expect(fake.calls.filter((call) => stage(call.argv) === "keychain")).toEqual([])
    expect(result.credential.status).toBe(input.ok ? "active" : "unverified")
    expect(result.credential.accountEmail).toBe(input.email)
    expect(result.credential.lastReason).toBe(input.reason)
    expect(result.credential.lastDetail).toBe(result.detail)
    expect(result.credential.verifiedAt).toBeNumber()
    expect(await s.get(c.id)).toEqual(result.credential)
  })

  test("a google subscription asks agy, in the credential's own HOME, and never the keychain", async () => {
    const fake = fakeRunner({ status: await out("agy.status.signed-in.synthetic.txt"), probe: await out("agy.probe.ok.stand-in.json") })
    const s = makeCredentialService({ run: fake.run, platform: "darwin" })
    const c = (await s.create({ provider: "google", kind: "subscription", label: "g" })).credential
    expect((await s.verify(c.id)).ok).toBe(true)
    expect(fake.calls.map((call) => call.argv)).toEqual([
      ["agy", "login", "--status"],
      ["agy", "--print=Reply with the single word OK.", "--output-format", "json"],
    ])
    fake.calls.forEach((call) => expect(call.env).toMatchObject({ HOME: c.configDir, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", BROWSER: "false" }))
    // Leverage reports no Gemini account email, and neither does Lever.
    expect((await s.get(c.id))?.accountEmail).toBeUndefined()
  })

  test("the secret never appears in a stored or returned detail, even when the CLI echoes it", async () => {
    const s = makeCredentialService({ run: fakeRunner({ probe: { stderr: `Error: 401 Unauthorized for key ${KEY}`, exitCode: 1 } }).run, platform: "linux" })
    const c = (await s.create({ provider: "xai", kind: "api_key", label: "k", secret: KEY })).credential
    const result = await s.verify(c.id)
    expect(result.reason).toBe("auth_failed")
    expect(result.detail).toContain("[redacted]")
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(await Bun.file(LeverPaths.credentialsFile()).text()).not.toContain(KEY)
  })

  test("verify hands the CLI the same environment as spawnEnv", async () => {
    const fake = fakeRunner({ status: await out("claude.status.oauth-token.json"), probe: await out("claude.probe.ok.synthetic.json") })
    const s = makeCredentialService({ run: fake.run, platform: "linux" })
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "t", secret: TOKEN })).credential
    await s.verify(c.id)
    const env = await s.spawnEnv(c.id)
    fake.calls.forEach((call) => expect(call.env).toEqual(env))
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
  })
})

const ok = { status: await out("grok.models.logged-in.synthetic.txt"), probe: await out("grok.probe.ok.synthetic.json") }
const signedOut = { status: await out("grok.models.not-authenticated.txt") }
const refused = { status: ok.status, probe: await out("grok.probe.not-signed-in.json", { exitCode: 1 }) }
const offline = { status: ok.status, probe: { timedOut: true, exitCode: null } }
const missing = { status: { missing: true, exitCode: null } }
const good = { status: await out("claude.status.claudeai.synthetic.json"), probe: await out("claude.probe.ok.synthetic.json") }
const unreadableProbe = await out("claude.probe.not-logged-in.json")

describe("status transitions", () => {
  tempLeverHome()

  const sequence = async (steps: Parameters<typeof fakeRunner>[0][]) => {
    const c = (await makeCredentialService({ run: fakeRunner({}).run }).create({ provider: "xai", kind: "subscription", label: "t" })).credential
    const seen: string[] = []
    for (const replies of steps) seen.push((await makeCredentialService({ run: fakeRunner(replies).run, platform: "linux" }).verify(c.id)).credential.status)
    return seen
  }

  test("unverified never becomes expired: it never worked", async () => {
    expect(await sequence([signedOut, refused, offline])).toEqual(["unverified", "unverified", "unverified"])
  })

  test("only a definite failure expires an active credential; 'could not tell' never does", async () => {
    expect(await sequence([ok, offline, missing, ok, refused, offline, ok])).toEqual(["active", "active", "active", "active", "expired", "expired", "active"])
    expect(await sequence([ok, signedOut])).toEqual(["active", "expired"])
  })

  test("a later success clears the last reason but keeps a known email", async () => {
    const s = makeCredentialService({ run: fakeRunner({}).run })
    const c = (await s.create({ provider: "anthropic", kind: "subscription", label: "e" })).credential
    await Bun.write(path.join(c.configDir, ".claude.json"), signedInClaudeJson)
    const first = await makeCredentialService({ run: fakeRunner(good).run, platform: "linux" }).verify(c.id)
    expect(first.credential).toMatchObject({ status: "active", accountEmail: "first@example.com" })
    // The probe could not read the login, but .claude.json proves one completed here: unavailable, still active.
    const unreadable = await makeCredentialService({ run: fakeRunner({ status: good.status, probe: unreadableProbe }).run, platform: "linux" }).verify(c.id)
    expect(unreadable).toMatchObject({ ok: false, reason: "unavailable", credential: { status: "active", accountEmail: "first@example.com", lastReason: "unavailable" } })
    const again = await makeCredentialService({ run: fakeRunner(good).run, platform: "linux" }).verify(c.id)
    expect(again.credential.lastReason).toBeUndefined()
    expect(again.credential.status).toBe("active")
  })
})
