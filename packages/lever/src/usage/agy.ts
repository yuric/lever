/**
 * Google subscription usage through Antigravity: `agy usage --json`, one JSON document. A bucket reports the fraction
 * still remaining; the share used is its complement. Adapted from Leverage (MIT): GeminiUsageParser.swift and
 * GeminiUsageReader.swift.
 */
import type { UsageLimit } from "../contract.js"
import { list } from "../connector/util.js"
import { runOnce, type Spec } from "./proc.js"
import { arrange, finite, label, limitOf, obj, optionalReset, signedOut, tagged, text, unavailable, type Reading } from "./parse.js"

export const ARGS = ["usage", "--json"]

const SIGNED_OUT = "please sign in to view account usage"
export const isSignedOutText = (value: string) => value.toLowerCase().includes(SIGNED_OUT)
const SIGNED_OUT_DETAIL = "Antigravity says nothing is signed in to this credential."

const word = (v: unknown) => text(v)?.trim().toLowerCase()

export function parse(stdout: string): Reading {
  if (!stdout.trim()) return unavailable("Antigravity printed no usage.")
  if (isSignedOutText(stdout)) return signedOut(SIGNED_OUT_DETAIL)
  const root = (() => {
    try {
      return obj(JSON.parse(stdout))
    } catch {
      return undefined
    }
  })()
  if (!root) return unavailable("Antigravity's usage output was not JSON.")
  if (text(root.status) && root.status !== "SUCCESS") {
    const said = [text(root.error), text(obj(root.error)?.message), text(root.message)].filter(Boolean).join(" ")
    return isSignedOutText(said) ? signedOut(SIGNED_OUT_DETAIL) : unavailable(`Antigravity could not report usage${said ? `: ${label(said, "", 120)}` : "."}`)
  }

  const groups = list(obj(obj(root.command)?.data)?.groups).length ? list(obj(obj(root.command)?.data)?.groups) : list(root.groups)
  if (groups.length === 0) return unavailable("Antigravity reported no usage groups.")
  const primary = groups.findIndex((g) => text(obj(g)?.name)?.toLowerCase().includes("gemini"))
  const primaryIndex = primary >= 0 ? primary : groups.length === 1 ? 0 : -1

  const limits: UsageLimit[] = []
  groups.forEach((rawGroup, index) => {
    const group = obj(rawGroup)
    for (const rawBucket of list(group?.buckets)) {
      const bucket = obj(rawBucket)
      const remaining = finite(bucket?.remaining_fraction)
      if (!bucket || bucket.disabled === true || remaining === undefined || remaining < 0 || remaining > 1) continue
      const reset = optionalReset(bucket.reset_time)
      if (!reset) continue
      const used = Math.max(0, Math.min(100, Math.round((1 - remaining) * 1000) / 10))
      const window = word(bucket.window)
      const id = word(bucket.id)
      const name = text(bucket.name) ?? ""
      if (index === primaryIndex) {
        if (window === "weekly" || id === "gemini-weekly") limits.push(limitOf("Weekly", "weekly", used, reset.at))
        else if (window === "5h" || id === "gemini-5h") limits.push(limitOf("5-hour session", "five_hour", used, reset.at))
        else limits.push(limitOf(label(name, "Per-model quota")!, "per_model", used, reset.at))
      } else {
        limits.push(limitOf(secondaryLabel(text(group?.name) ?? "", window, id, name), "per_model", used, reset.at))
      }
    }
  })
  if (limits.length === 0) return unavailable("Antigravity reported no usable usage buckets.")
  return { state: "ok", limits: arrange(limits), figures: [] }
}

function secondaryLabel(groupName: string, window: string | undefined, id: string | undefined, bucketName: string) {
  const group = (() => {
    const trimmed = groupName.trim().replace(/ models$/i, "").trim().replace(/ and /g, " & ")
    return label(trimmed)
  })()
  const tag =
    window === "weekly" || id?.endsWith("-weekly")
      ? "Weekly"
      : window === "5h" || id?.endsWith("-5h")
        ? "5h"
        : (label(bucketName) ?? window ?? id ?? "")
  if (group && tag) return tagged(group, tag, "Per-model quota")
  return label(bucketName || group || tag, "Per-model quota")!
}

export async function read(spec: Omit<Spec, "args" | "stdin">): Promise<Reading> {
  const result = await runOnce({ ...spec, args: ARGS, env: { ...spec.env, BROWSER: "false" } })
  if (result.spawnError) return unavailable(`Could not start Antigravity: ${label(result.spawnError, "unknown error", 120)}`)
  if (result.timedOut) return unavailable("Antigravity did not answer within the time limit.")
  if (result.overflowed) return unavailable("Antigravity's answer was larger than expected.")
  // A refusal exits non-zero with its message on either stream.
  if (isSignedOutText(result.stdout) || isSignedOutText(result.stderr)) return signedOut(SIGNED_OUT_DETAIL)
  if (result.exitCode !== 0) return unavailable(`Antigravity exited with status ${result.exitCode ?? "unknown"} and printed no usage.`)
  return parse(result.stdout)
}
