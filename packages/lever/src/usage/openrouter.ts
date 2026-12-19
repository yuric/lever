/**
 * OpenRouter key usage, from OpenRouter's key endpoint (openrouter/key.ts) rather than a CLI: the credits the key
 * connected in OpenCode itself has used and, when the key has a credit limit of its own, how much of that limit. The
 * usage service asks OpenCode for that key on each read (OpencodeKeys in contract.ts). Adapted from Leverage (MIT):
 * its OpenRouter reader (TokenReaders.swift), whose limit share is likewise taken from what is left of the limit.
 */
export * as OpenRouterUsage from "./openrouter.js"

import type { UsageFigure, UsageLimit } from "../contract.js"
import { list, type Obj } from "../connector/util.js"
import { OpenRouterKey } from "../openrouter/key.js"
import { dollars, finite, limitOf, obj, parseIso, percent, signedOut, tagged, text, unavailable, type Reading } from "./parse.js"

/** `limit_reset` names the limit's window, counted in UTC; null is a limit that never resets. */
const WINDOWS: Record<string, { readonly label: string; readonly window: UsageLimit["window"] }> = {
  daily: { label: "Daily credit limit", window: "other" },
  weekly: { label: "Weekly credit limit", window: "weekly" },
  monthly: { label: "Monthly credit limit", window: "monthly" },
}

/**
 * The key endpoint's `data` object. Money is in US dollars (an OpenRouter credit is a dollar). The key's own `label`
 * is never shown: OpenRouter fills it with the key's masked prefix.
 */
export function parse(data: Obj): Reading {
  const used = finite(data.usage)
  const cap = finite(data.limit)
  const remaining = cap !== undefined && cap > 0 ? finite(data.limit_remaining) : undefined
  // What is left of the limit is what the limit itself counts: its window, and whether BYOK spend counts, are OpenRouter's.
  const share = cap !== undefined && remaining !== undefined ? percent(((cap - remaining) / cap) * 100) : undefined
  const plan = data.is_free_tier === true ? "Free tier" : undefined

  const limits: UsageLimit[] = share === undefined ? [] : [limitOf(...window(text(data.limit_reset)), share, resetsAt(data))]
  const figures: UsageFigure[] = [
    ...(used !== undefined && used >= 0 ? [{ label: "Credits used", value: dollars(used) }] : []),
    ...(share !== undefined && remaining !== undefined ? [{ label: "Credits remaining", value: dollars(Math.max(0, remaining)) }] : []),
  ]
  if (limits.length === 0 && figures.length === 0 && !plan) return unavailable("OpenRouter reported no usage figures for this key.")
  return { state: "ok", plan, limits, figures }
}

/** A window OpenRouter has not documented keeps its name, as `other`. */
function window(reset: string | undefined): [string, UsageLimit["window"]] {
  if (reset === undefined) return ["Credit limit", "spend"]
  const known = WINDOWS[reset]
  return known ? [known.label, known.window] : [tagged("Credit limit", reset, "Credit limit"), "other"]
}

/**
 * When the key's own limit resets: the `resets_at` of its `key_limit` budget, the layer OpenRouter documents as the
 * key's own limit. Absent or unreadable, there is no reset time rather than a guessed one.
 */
function resetsAt(data: Obj) {
  const budget = [data.effective_budget, ...list(data.budgets)].map(obj).find((entry) => entry?.scope === "key_limit")
  const at = text(budget?.resets_at)
  return at === undefined ? undefined : parseIso(at)
}

export async function read(key: string, options: { readonly baseURL?: string; readonly timeoutMs: number }): Promise<Reading> {
  const answer = await OpenRouterKey.read(key, options)
  if (answer.type === "ok") return parse(answer.data)
  if (answer.type === "failed") return unavailable(`OpenRouter usage could not be read: ${answer.detail}.`)
  return signedOut(`OpenRouter refused this key (HTTP ${answer.status}).`)
}
