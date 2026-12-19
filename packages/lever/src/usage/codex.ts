/**
 * Codex usage over `codex app-server` (JSON lines on stdio): initialize, initialized, account/rateLimits/read,
 * account/usage/read, account/read. Adapted from Leverage (MIT): CodexAppServer.swift and CodexUsageParser.swift.
 * Only these read-only methods are ever sent. Leverage's reset-credit count is not carried over: the contract has
 * nowhere to show it.
 */
import fs from "node:fs/promises"
import type { UsageFigure, UsageLimit } from "../contract.js"
import { isObj, type Obj } from "../connector/util.js"
import { converse, type Conversation, type Spec } from "./proc.js"
import { arrange, count, emailAddress, finite, label, limitOf, obj, percent, planName, signedOut, tagged, text, unavailable, type Reading } from "./parse.js"

export const ARGS = ["app-server"]

type Reply = { result: Obj } | { error: Obj }

/** Sends one request and waits for the reply with its id. Server requests and notifications are never answered. */
async function request(c: Conversation, id: number, method: string, params?: unknown): Promise<Reply | undefined> {
  c.send({ id, method, ...(params === undefined ? {} : { params }) })
  const reply = await c.receive((m) => m.method === undefined && m.id === id)
  if (!reply) return undefined
  const result = obj(reply.result)
  return result ? { result } : { error: obj(reply.error) ?? {} }
}

const seconds = (raw: unknown) => {
  const value = finite(raw)
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= 253_402_300_799 ? value * 1000 : undefined
}

/** The reset of a snapshot: `{ at }` for null/absent/integer seconds, undefined for anything else (which drops the limit). */
function resetOf(raw: unknown): { at: number | undefined } | undefined {
  if (raw === undefined || raw === null) return { at: undefined }
  const at = seconds(raw)
  return at === undefined ? undefined : { at }
}

/** The two main windows by length. 300 minutes is the 5-hour window, 10080 the weekly one; anything else is not shown. */
function mainLimit(snapshot: unknown): UsageLimit | undefined {
  const s = obj(snapshot)
  const used = finite(s?.usedPercent)
  if (!s || used === undefined || used < 0 || used > 100) return undefined
  const window = s.windowDurationMins === 300 ? "five_hour" : s.windowDurationMins === 10_080 ? "weekly" : undefined
  const reset = resetOf(s.resetsAt)
  if (!window || !reset) return undefined
  return limitOf(window === "five_hour" ? "5-hour session" : "Weekly", window, Math.round(used * 10) / 10, reset.at)
}

/** Buckets other than the primary one (per-model limits such as Codex Spark), one or two rows each. */
function perModel(byId: Obj | undefined, primaryId: string | undefined): UsageLimit[] {
  if (!byId) return []
  return Object.keys(byId)
    .sort()
    .flatMap((key) => {
      const bucket = obj(byId[key])
      const bucketId = text(bucket?.limitId)
      const isPrimary = (id: string | undefined) => id === "codex" || (primaryId !== undefined && id === primaryId)
      if (!bucket || isPrimary(key) || isPrimary(bucketId)) return []
      const name = [text(bucket.limitName), text(bucket.normalModelSlug)].map((v) => v?.trim()).find(Boolean) ?? key

      const rows = (["primary", "secondary"] as const).flatMap((slot) => {
        const s = obj(bucket[slot])
        const used = percent(finite(s?.usedPercent))
        const reset = resetOf(s?.resetsAt)
        if (!s || used === undefined || !reset) return []
        const tag = s.windowDurationMins === 300 ? "5h" : s.windowDurationMins === 10_080 ? "Weekly" : slot === "secondary" ? "Weekly" : "5h"
        return [{ slot, tag, used, at: reset.at }]
      })
      const distinct = new Set(rows.map((row) => row.tag)).size === rows.length
      return rows.length === 1
        ? [limitOf(label(name, "Per-model limit")!, "per_model", rows[0]!.used, rows[0]!.at)]
        : rows.map((row) => limitOf(tagged(name, distinct ? row.tag : row.slot, "Per-model limit"), "per_model", row.used, row.at))
    })
}

const tokens = (name: string, raw: unknown): UsageFigure[] => {
  const n = finite(raw)
  return n !== undefined && Number.isInteger(n) && n >= 0 ? [{ label: name, value: count(n) }] : []
}

/** `rateLimits` and `usage` are the `result` objects of account/rateLimits/read and account/usage/read. */
export function parse(rateLimits: Obj | undefined, usage: Obj | undefined, account?: Obj): Reading {
  const snapshots = obj(rateLimits?.rateLimits)
  if (!snapshots) return unavailable("Codex did not report rate limits.")
  const summary = usage?.summary
  if (summary !== undefined && summary !== null && !isObj(summary)) return unavailable("Codex returned usage in a shape Lever does not read.")

  const main = [snapshots.primary, snapshots.secondary].flatMap((s) => mainLimit(s) ?? [])
  const limits = arrange([...main, ...perModel(obj(rateLimits?.rateLimitsByLimitId), text(snapshots.limitId))])
  const figures = [...tokens("Lifetime tokens", obj(summary)?.lifetimeTokens), ...tokens("Peak daily tokens", obj(summary)?.peakDailyTokens)]
  const chatgpt = account?.type === "chatgpt" ? account : undefined
  return { state: "ok", plan: planName(chatgpt?.planType), accountEmail: emailAddress(chatgpt?.email), limits, figures }
}

const same = async (a: string, b: string) => {
  const real = (p: string) => fs.realpath(p).catch(() => p)
  return a === b || (await real(a)) === (await real(b))
}

export async function read(spec: Omit<Spec, "args" | "stdin">, configDir: string): Promise<Reading> {
  const result = await converse({ ...spec, args: ARGS, stdin: true }, async (c): Promise<Reading> => {
    const init = await request(c, 1, "initialize", { clientInfo: { name: "lever", version: "0.1.0" } })
    if (!init || !("result" in init)) return unavailable("Codex app-server did not start.")
    // The server must be running as this credential: its own report of CODEX_HOME has to be the dir Lever pinned.
    const home = text(init.result.codexHome)
    if (!home || !(await same(home, configDir))) return unavailable("Codex app-server is not using this credential's config dir.")
    c.send({ method: "initialized" })

    const limits = await request(c, 2, "account/rateLimits/read")
    const usage = limits && "result" in limits ? await request(c, 3, "account/usage/read") : undefined
    const account = await request(c, 4, "account/read", { refreshToken: false })
    const accountInfo = account && "result" in account ? obj(account.result.account) : undefined
    if (!limits || !("result" in limits)) {
      // Rate limits are refused when nothing is signed in; account/read says so (`account: null`).
      return account && "result" in account && account.result.account === null
        ? signedOut("Codex says nothing is signed in to this credential.")
        : unavailable("Codex did not report rate limits.")
    }
    return parse(limits.result, usage && "result" in usage ? usage.result : undefined, accountInfo)
  })
  if (result.spawnError) return unavailable(`Could not start Codex: ${label(result.spawnError, "unknown error", 120)}`)
  if (result.timedOut) return unavailable("Codex did not answer within the time limit.")
  if (result.overflowed) return unavailable("Codex's answer was larger than expected.")
  return result.value ?? unavailable("Codex exited without answering.")
}
