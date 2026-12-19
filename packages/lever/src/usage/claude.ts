/**
 * Claude Code usage: `claude -p` in stream-json mode answers a `get_usage` control request on stdin with the account's
 * rate limits. Adapted from Leverage (MIT): ClaudeUsageParser.swift and ClaudeUsageReader.swift. Leverage's reset-credit
 * cache (`cedar_ember`) is not carried over: the contract has nowhere to show it.
 */
import type { UsageLimit } from "../contract.js"
import { isObj, list, type Obj } from "../connector/util.js"
import { converse, runOnce, type Spec } from "./proc.js"
import { arrange, finite, label, limitOf, objects, obj, optionalReset, percent, planName, signedOut, text, unavailable, type Reading } from "./parse.js"

/** The request id Lever asks with; a response for any other id is somebody else's. */
const REQUEST_ID = "u1"
const REQUEST = { type: "control_request", request_id: REQUEST_ID, request: { subtype: "get_usage", skip_behaviors: true, detached: true } }

export const ARGS = [
  "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
  "--no-session-persistence", "--permission-mode", "dontAsk", "--strict-mcp-config", "--setting-sources", "user", "--tools", "",
]

const SIGNED_OUT = [
  "not logged in", "logged out", "please run /login", "please sign in", "please log in", "sign in required",
  "login required", "authentication required", "authentication failed", "authentication_error", "unauthenticated", "unauthorized",
]
export const isSignedOutText = (value: string) => SIGNED_OUT.some((phrase) => value.toLowerCase().includes(phrase))

const SIGNED_OUT_DETAIL = "Claude Code says nothing is signed in to this credential."

export function parse(stdout: string): Reading {
  for (const object of objects(stdout)) {
    const reading = controlResponse(object)
    if (reading) return reading
  }
  // A bare payload (no stream envelope) is also read.
  try {
    const whole: unknown = JSON.parse(stdout)
    if (isObj(whole)) {
      const reading = controlResponse(whole)
      if (reading) return reading
      if (whole.rate_limits_available !== undefined || whole.rate_limits !== undefined) return payload(whole)
    }
  } catch {
    // not one JSON document
  }
  return unavailable("Claude Code did not answer the usage request.")
}

function controlResponse(object: Obj): Reading | undefined {
  const response = obj(object.response)
  if (object.type !== "control_response" || !response) return undefined
  const requestId = response.request_id
  if (requestId !== undefined && requestId !== null && requestId !== REQUEST_ID) return undefined
  if (response.subtype !== "success") {
    const error = text(response.error) ?? text(obj(response.error)?.message) ?? text(response.message) ?? ""
    return isSignedOutText(error) ? signedOut(SIGNED_OUT_DETAIL) : unavailable(`Claude Code could not report usage${error ? `: ${label(error, "", 120)}` : "."}`)
  }
  const inner = obj(response.response)
  return inner ? payload(inner) : unavailable("Claude Code's usage answer was empty.")
}

function payload(body: Obj): Reading {
  const rateLimits = obj(body.rate_limits)
  if (body.rate_limits_available !== true || !rateLimits) return unavailable("Claude Code reports no usage limits for this account.")

  const limits: UsageLimit[] = []
  let hasWeekly = false
  let hasSession = false
  let hasScoped = false

  // Preferred: the `limits` array.
  for (const item of list(rateLimits.limits)) {
    const entry = obj(item)
    const kind = text(entry?.kind)
    const used = percent(finite(entry?.percent_precise) ?? finite(entry?.percent))
    const reset = optionalReset(entry?.resets_at)
    if (!entry || !kind || used === undefined || !reset) continue
    if (kind === "weekly_all" && !hasWeekly) {
      limits.push(limitOf("Weekly", "weekly", used, reset.at))
      hasWeekly = true
    } else if (kind === "session" && !hasSession) {
      limits.push(limitOf("5-hour session", "five_hour", used, reset.at))
      hasSession = true
    } else if (kind === "weekly_scoped") {
      const scope = obj(entry.scope)
      const name = text(obj(scope?.model)?.display_name) ?? text(obj(scope?.surface)?.display_name) ?? ""
      limits.push(limitOf(label(name, "Weekly, per model")!, "per_model", used, reset.at))
      hasScoped = true
    }
  }

  // Fallback: the classic named fields, for whatever the array did not cover.
  const classic = (entry: unknown, name: string, window: UsageLimit["window"]) => {
    const e = obj(entry)
    const used = percent(finite(e?.utilization_precise) ?? finite(e?.utilization))
    const reset = optionalReset(e?.resets_at)
    if (e && used !== undefined && reset) limits.push(limitOf(name, window, used, reset.at))
  }
  if (!hasWeekly) classic(rateLimits.seven_day, "Weekly", "weekly")
  if (!hasSession) classic(rateLimits.five_hour, "5-hour session", "five_hour")
  if (!hasScoped) {
    const seen = new Set<string>()
    for (const item of list(rateLimits.model_scoped)) {
      const name = label(text(obj(item)?.display_name) ?? "", "Weekly, per model")!
      const before = limits.length
      classic(item, name, "per_model")
      if (limits.length > before) seen.add(name.toLowerCase())
    }
    if (!seen.has("sonnet")) classic(rateLimits.seven_day_sonnet, "Sonnet", "per_model")
    if (!seen.has("opus")) classic(rateLimits.seven_day_opus, "Opus", "per_model")
  }

  const extra = obj(rateLimits.extra_usage)
  const extraUsed = percent(finite(extra?.utilization))
  if (extra?.is_enabled === true && extraUsed !== undefined) limits.push(limitOf("Extra usage", "spend", extraUsed))

  return { state: "ok", plan: planName(body.subscription_type), limits: arrange(limits), figures: [] }
}

/**
 * A signed-out Claude Code answers get_usage with `rate_limits_available: false`, exactly as a plan with no limits does,
 * so that answer alone proves nothing. `claude auth status` saying `loggedIn: false` does.
 */
async function signedOutPerStatus(spec: Omit<Spec, "args" | "stdin">, budgetMs: number) {
  if (budgetMs < 1000) return false
  const status = await runOnce({ ...spec, args: ["auth", "status"], timeoutMs: budgetMs })
  try {
    return obj(JSON.parse(status.stdout))?.loggedIn === false
  } catch {
    return false
  }
}

export async function read(spec: Omit<Spec, "args" | "stdin">): Promise<Reading> {
  const began = Date.now()
  const result = await converse({ ...spec, args: ARGS, stdin: true }, async (c) => {
    c.send(REQUEST)
    return c.receive((m) => m.type === "control_response" && obj(m.response)?.request_id === REQUEST_ID)
  })
  if (result.spawnError) return unavailable(`Could not start Claude Code: ${label(result.spawnError, "unknown error", 120)}`)
  if (result.timedOut) return unavailable("Claude Code did not answer within the time limit.")
  if (result.overflowed) return unavailable("Claude Code's answer was larger than expected.")
  if (!result.value) {
    // No answer line: the CLI may have said why (it exits at once when signed out).
    return isSignedOutText(`${result.stdout}\n${result.stderr}`) ? signedOut(SIGNED_OUT_DETAIL) : unavailable("Claude Code exited without answering the usage request.")
  }
  const reading = parse(JSON.stringify(result.value))
  return reading.state === "unavailable" && (await signedOutPerStatus(spec, spec.timeoutMs - (Date.now() - began))) ? signedOut(SIGNED_OUT_DETAIL) : reading
}
