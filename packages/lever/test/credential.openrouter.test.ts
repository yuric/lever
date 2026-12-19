/**
 * OpenRouter credentials: API keys only, no CLI. Verify asks OpenRouter's key endpoint, here a local stand-in
 * (fixtures/openrouter), and the key's only environment is OPENROUTER_API_KEY.
 */
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import { LeverError } from "../src/contract.js"
import { engineFor } from "../src/credential/engines.js"
import { makeCredentialService } from "../src/credential/index.js"
import { verifyOpenRouterKey } from "../src/credential/verify.js"
import { LeverPaths } from "../src/paths.js"
import { fakeRunner, tempLeverHome } from "./fixtures/credential/helpers.js"
import { fakeOpenRouter, reply } from "./fixtures/openrouter/helpers.js"

const KEY = "sk-or-v1-lever-fake-not-a-key"
const exists = (p: string) => fs.lstat(p).then(() => true, () => false)
const code = (promise: Promise<unknown>) => promise.then(() => undefined, (e: unknown) => (e instanceof LeverError ? e.code : e))

tempLeverHome()
const endpoint = fakeOpenRouter()

function setup() {
  const fake = fakeRunner({})
  const service = makeCredentialService({ run: fake.run, platform: "darwin", openrouterURL: endpoint.url })
  const create = async () => (await service.create({ provider: "openrouter", kind: "api_key", label: "Router", secret: KEY })).credential
  return { fake, service, create }
}

describe("OpenRouter credentials", () => {
  test("take an API key and nothing else: no subscription, no sign-in, no CLI", async () => {
    const s = setup()
    expect(await code(s.service.create({ provider: "openrouter", kind: "subscription", label: "x" }))).toBe("invalid")
    expect(await code(s.service.create({ provider: "openrouter", kind: "subscription", label: "x", secret: KEY }))).toBe("invalid")
    expect(await code(s.service.create({ provider: "openrouter", kind: "api_key", label: "x" }))).toBe("invalid")
    const created = await s.service.create({ provider: "openrouter", kind: "api_key", label: "Router", secret: KEY })
    expect(created.login).toBeUndefined()
    expect(created.credential).toMatchObject({ provider: "openrouter", kind: "api_key", hasSecret: true, status: "unverified" })
    const login = await s.service.login(created.credential.id).catch((e: unknown) => e)
    expect(login).toBeInstanceOf(LeverError)
    expect(login instanceof LeverError && [login.code, login.message]).toEqual(["invalid", "OpenRouter has no sign-in; it runs on its API key"])
    expect(() => engineFor("openrouter", "api_key")).toThrow(LeverError)
    expect(s.fake.calls).toEqual([])
  })

  test("spawnEnv is the key alone; a new key replaces it, and a missing one is refused", async () => {
    const s = setup()
    const c = await s.create()
    expect(await s.service.spawnEnv(c.id)).toEqual({ OPENROUTER_API_KEY: KEY })
    await s.service.setSecret(c.id, "sk-or-v1-second-fake")
    expect(await s.service.spawnEnv(c.id)).toEqual({ OPENROUTER_API_KEY: "sk-or-v1-second-fake" })
    await fs.rm(LeverPaths.secretFile(c.id))
    expect(await code(s.service.spawnEnv(c.id))).toBe("invalid")
  })

  test("rename and delete work as for any API key; delete removes its dir and never touches the keychain", async () => {
    const s = setup()
    const c = await s.create()
    expect((await s.service.rename(c.id, "Work")).label).toBe("Work")
    expect(await s.service.delete(c.id)).toEqual({ deleted: true, keptDir: undefined })
    expect(await exists(c.configDir)).toBe(false)
    expect(await s.service.list()).toEqual([])
    expect(s.fake.calls).toEqual([])
  })

  test("the key is never in a listing or in credentials.json", async () => {
    const s = setup()
    const c = await s.create()
    endpoint.reply = await reply("key-limited")
    await s.service.verify(c.id)
    expect(JSON.stringify(await s.service.list())).not.toContain(KEY)
    expect(JSON.stringify(await s.service.get(c.id))).not.toContain(KEY)
    expect(await Bun.file(LeverPaths.credentialsFile()).text()).not.toContain(KEY)
  })
})

describe("verify asks OpenRouter's key endpoint", () => {
  const cases = [
    { name: "200 with the key's data: active", reply: () => reply("key-limited"), ok: true, reason: undefined, detail: /accepted/ },
    { name: "401: auth_failed", reply: () => reply("key-unauthorized"), ok: false, reason: "auth_failed", detail: /HTTP 401/ },
    { name: "403: auth_failed", reply: async () => ({ status: 403, body: { error: { code: 403, message: "Forbidden" } } }), ok: false, reason: "auth_failed", detail: /HTTP 403/ },
    { name: "500: unavailable", reply: async () => ({ status: 500, body: { error: { code: 500, message: "Internal" } } }), ok: false, reason: "unavailable", detail: /HTTP 500/ },
    { name: "429: unavailable", reply: async () => ({ status: 429 }), ok: false, reason: "unavailable", detail: /HTTP 429/ },
    { name: "200 without the key's data: unavailable", reply: async () => ({ status: 200, body: { ok: true } }), ok: false, reason: "unavailable", detail: /did not describe/ },
  ] as const

  test.each(cases)("$name", async (input) => {
    const s = setup()
    const c = await s.create()
    endpoint.reply = await input.reply()
    const result = await s.service.verify(c.id)
    expect({ ok: result.ok, reason: result.reason }).toEqual({ ok: input.ok, reason: input.reason })
    expect(result.detail).toMatch(input.detail)
    expect(result.credential.status).toBe(input.ok ? "active" : "unverified")
    // One GET of the key endpoint, the key as a bearer token; no CLI and no keychain.
    expect(endpoint.requests).toEqual([{ method: "GET", path: "/api/v1/key", authorization: `Bearer ${KEY}` }])
    expect(s.fake.calls).toEqual([])
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  test("only a refused key expires an active credential; a 5xx or no answer never does", async () => {
    const s = setup()
    const c = await s.create()
    const seen: string[] = []
    for (const name of ["ok", "500", "ok", "401", "500", "ok"]) {
      endpoint.reply = name === "ok" ? await reply("key-limited") : name === "401" ? await reply("key-unauthorized") : { status: 500 }
      seen.push((await s.service.verify(c.id)).credential.status)
    }
    expect(seen).toEqual(["active", "active", "active", "expired", "expired", "active"])
  })

  test("no key stored: refused like any API key without one, and nothing is sent", async () => {
    const s = setup()
    const c = await s.create()
    await fs.rm(LeverPaths.secretFile(c.id))
    await expect(s.service.verify(c.id)).rejects.toMatchObject({ code: "invalid" })
    expect(endpoint.requests).toEqual([])
  })

  test("a timeout or an unreachable endpoint is unavailable", async () => {
    endpoint.reply = "hang"
    expect(await verifyOpenRouterKey(KEY, { baseURL: endpoint.url, timeoutMs: 100 })).toEqual({
      ok: false,
      reason: "unavailable",
      detail: "OpenRouter did not answer within 0.1s",
    })
    // Port 1 on loopback: nothing listens there, so the connection is refused.
    const refused = await verifyOpenRouterKey(KEY, { baseURL: "http://127.0.0.1:1/api/v1", timeoutMs: 2_000 })
    expect(refused).toMatchObject({ ok: false, reason: "unavailable", detail: expect.stringMatching(/^could not reach OpenRouter/) })
  })

  test("a redirect is not followed, so the key never goes anywhere else", async () => {
    const elsewhere: (string | null)[] = []
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        elsewhere.push(request.headers.get("authorization"))
        return Response.json({ data: { usage: 0 } })
      },
    })
    endpoint.reply = { status: 302, headers: { location: `http://127.0.0.1:${other.port}/api/v1/key` } }
    const verdict = await verifyOpenRouterKey(KEY, { baseURL: endpoint.url, timeoutMs: 2_000 })
    await other.stop(true)
    expect(verdict).toMatchObject({ ok: false, reason: "unavailable" })
    expect(elsewhere).toEqual([])
  })
})
