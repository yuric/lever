/**
 * A local stand-in for OpenRouter's key endpoint, `GET /api/v1/key`. The `key-*.json` replies were written from
 * OpenRouter's API reference ("Get current API key") and Leverage's OpenRouter stand-ins, which were made the same way:
 * none is a recording, since nothing here holds a real OpenRouter key. `label` carries the masked key prefix the
 * reference shows there.
 */
import { afterEach, beforeEach } from "bun:test"
import path from "node:path"

export type Reply = { readonly status: number; readonly body?: unknown; readonly headers?: Record<string, string> } | "hang"

const file = (name: string): Promise<{ status: number; body: { data?: Record<string, unknown> } }> => Bun.file(path.join(import.meta.dir, `${name}.json`)).json()

export const reply = async (name: string): Promise<Reply> => {
  const answer = await file(name)
  return { status: answer.status, body: answer.body }
}

/** The key's `data` object, from a reply that has one. */
export const keyData = async (name: string) => (await file(name)).body.data ?? {}

/** One server per test on a free loopback port; `url` is the API root to hand Lever, `requests` what reached it. */
export function fakeOpenRouter() {
  const state = {
    url: "",
    reply: { status: 500 } as Reply,
    requests: [] as { method: string; path: string; authorization: string | null }[],
  }
  const servers: { stop: (closeActive?: boolean) => unknown }[] = []
  const hung: (() => void)[] = []
  beforeEach(() => {
    state.reply = { status: 500 }
    state.requests = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        state.requests.push({ method: request.method, path: new URL(request.url).pathname, authorization: request.headers.get("authorization") })
        const current = state.reply
        if (current === "hang") {
          // Answers only once the test is over, long after any timeout under test.
          await new Promise<void>((resolve) => hung.push(resolve))
          return new Response(null, { status: 503 })
        }
        return current.body === undefined
          ? new Response(null, { status: current.status, headers: current.headers })
          : Response.json(current.body, { status: current.status, headers: current.headers })
      },
    })
    servers.push(server)
    state.url = `http://127.0.0.1:${server.port}/api/v1`
  })
  afterEach(async () => {
    hung.splice(0).forEach((resolve) => resolve())
    await Promise.all(servers.splice(0).map((server) => server.stop(true)))
  })
  return state
}
