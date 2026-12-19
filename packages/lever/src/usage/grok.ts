/**
 * Grok Build usage over `grok agent stdio` (JSON-RPC 2.0 lines): initialize, `_x.ai/billing`, and `_x.ai/auth/info` for
 * the email. Adapted from Leverage (MIT): GrokAgentStdio.swift and GrokUsageParser.swift.
 */
import type { UsageFigure, UsageLimit } from "../contract.js"
import type { Obj } from "../connector/util.js"
import { converse, type Conversation, type Spec } from "./proc.js"
import { arrange, dollars, emailAddress, finite, label, limitOf, obj, parseIso, percent, planName, signedOut, text, unavailable, type Reading } from "./parse.js"

export const ARGS = ["agent", "stdio"]

const SIGNED_OUT_DETAIL = "Grok says nothing is signed in to this credential."

type Reply = { result: Obj } | { error: Obj }

async function request(c: Conversation, id: number, method: string, params: unknown): Promise<Reply | undefined> {
  c.send({ jsonrpc: "2.0", id, method, params })
  const reply = await c.receive((m) => m.method === undefined && m.id === id)
  if (!reply) return undefined
  const result = obj(reply.result)
  return result ? { result } : { error: obj(reply.error) ?? {} }
}

/** -32000, or a message that says authentication is missing. */
const refusedSignIn = (error: Obj) => {
  const message = (text(error.message) ?? "").toLowerCase()
  return error.code === -32000 || message.includes("authentication required") || message.includes("not authenticated")
}

const validMethod = (v: unknown) => {
  const id = text(v)?.trim().toLowerCase()
  return Boolean(id) && id !== "none" && id !== "null"
}

/** Whether `initialize` says an auth method is in use. `_meta.defaultAuthMethodId`, when present, decides alone. */
function authenticated(result: Obj) {
  const meta = obj(result._meta)
  if (meta && "defaultAuthMethodId" in meta) return validMethod(meta.defaultAuthMethodId)
  if (validMethod(result.defaultAuthMethodId)) return true
  return (Array.isArray(result.authMethods) ? result.authMethods : []).some((m) => {
    const entry = obj(m)
    return entry?.active === true || entry?.isActive === true || entry?.authenticated === true || entry?.status === "active"
  })
}

/** The reply to `_x.ai/billing`: a JSON-RPC message, or its bare `result`. */
export function parse(message: Obj): Reading {
  if (message.error !== undefined && message.error !== null) {
    const error = obj(message.error) ?? {}
    return refusedSignIn(error) ? signedOut(SIGNED_OUT_DETAIL) : unavailable(`Grok could not report usage: ${label(text(error.message) ?? "", "unknown error", 120)}`)
  }
  const body = obj(message.result) ?? message
  const config = obj(body.config)
  if (!config) return unavailable("Grok did not report billing.")

  const period = obj(config.currentPeriod)
  const end = [text(period?.end), text(config.billingPeriodEnd)].map((v) => (v?.trim() ? parseIso(v) : undefined)).find((v) => v !== undefined)
  const monthly = (text(period?.type) ?? "").endsWith("MONTHLY")
  const plan = planName(body.subscription_tier ?? body.subscriptionTier)

  const limits: UsageLimit[] = []
  const figures: UsageFigure[] = []
  // A tier with no percentage (the free plan) is a plan, not "0% used"; nothing is invented for it.
  const credit = percent(finite(config.creditUsagePercent))
  if (credit !== undefined) limits.push(limitOf(monthly ? "Monthly" : "Weekly", monthly ? "monthly" : "weekly", credit, end))

  const cap = finite(obj(config.onDemandCap)?.val)
  const used = finite(obj(config.onDemandUsed)?.val)
  const spend = cap !== undefined && cap > 0 && used !== undefined && used >= 0 ? percent((used / cap) * 100) : undefined
  if (spend !== undefined) limits.push(limitOf("On-demand spend", "spend", spend, end))

  // The balance is in cents.
  const balance = finite(obj(config.prepaidBalance)?.val)
  if (balance !== undefined && balance > 0) figures.push({ label: "Credits remaining", value: dollars(balance / 100) })

  if (limits.length === 0 && figures.length === 0 && !plan) return unavailable("Grok reported no usage figures.")
  return { state: "ok", plan, limits: arrange(limits), figures }
}

export async function read(spec: Omit<Spec, "args" | "stdin">): Promise<Reading> {
  const result = await converse({ ...spec, args: ARGS, stdin: true, env: { ...spec.env, BROWSER: "false", GROK_DISABLE_AUTOUPDATER: "1" } }, async (c): Promise<Reading> => {
    const init = await request(c, 1, "initialize", { protocolVersion: 1, clientInfo: { name: "lever", version: "0.1.0" } })
    if (!init) return unavailable("Grok did not answer.")
    if ("error" in init) return refusedSignIn(init.error) ? signedOut(SIGNED_OUT_DETAIL) : unavailable("Grok could not start its agent session.")
    if (!authenticated(init.result)) return signedOut(SIGNED_OUT_DETAIL)

    const billing = await request(c, 2, "_x.ai/billing", {})
    if (!billing) return unavailable("Grok did not report billing.")
    const reading = parse("result" in billing ? { result: billing.result } : { error: billing.error })
    if (reading.state !== "ok") return reading
    const auth = await request(c, 3, "_x.ai/auth/info", {})
    const info = auth && "result" in auth ? auth.result : undefined
    return { ...reading, accountEmail: emailAddress(info?.email) ?? emailAddress(obj(info?.user)?.email) }
  })
  if (result.spawnError) return unavailable(`Could not start Grok: ${label(result.spawnError, "unknown error", 120)}`)
  if (result.timedOut) return unavailable("Grok did not answer within the time limit.")
  if (result.overflowed) return unavailable("Grok's answer was larger than expected.")
  return result.value ?? unavailable("Grok exited without answering.")
}
