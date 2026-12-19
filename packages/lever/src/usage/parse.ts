/**
 * Shared by every usage reader: the percent, timestamp and label rules, and the Reading each parser returns.
 * Adapted from Leverage (MIT): UsageParsing.swift.
 */
import type { UsageFigure, UsageLimit, UsageState } from "../contract.js"
import { isObj, type Obj } from "../connector/util.js"

export const MAX_LIMITS = 32
const MAX_LABEL = 80

/** What one provider's CLI said, before the service adds the credential id, the time and the tool version. */
export interface Reading {
  readonly state: UsageState
  readonly plan?: string
  readonly accountEmail?: string
  readonly limits: readonly UsageLimit[]
  readonly figures: readonly UsageFigure[]
  readonly detail?: string
}

export const outcome = (state: UsageState, detail?: string): Reading => ({ state, limits: [], figures: [], ...(detail ? { detail } : {}) })
export const unavailable = (detail: string) => outcome("unavailable", detail)
export const signedOut = (detail: string) => outcome("signed_out", detail)

/** Drops non-finite and negative values, rounds to 0.1 and caps at 100. */
export function percent(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined
  return Math.min(100, Math.round(raw * 10) / 10)
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:?\d{2})$/

/** RFC 3339 to epoch ms. Rejects impossible calendar dates, hours, minutes and offsets. */
export function parseIso(value: string): number | undefined {
  const m = ISO.exec(value.trim())
  if (!m) return undefined
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number]
  if (year < 1970 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return undefined
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return undefined
  const zone = m[8]!
  const utc = zone.toUpperCase() === "Z"
  const offsetHours = utc ? 0 : Number(zone.slice(1, 3))
  const offsetMinutes = utc ? 0 : Number(zone.slice(-2))
  if (offsetHours > 23 || offsetMinutes > 59) return undefined
  const offset = (zone[0] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes)
  const millis = Number(((m[7] ?? "") + "000").slice(0, 3))
  return Date.UTC(year, month - 1, day, hour, minute, second, millis) - offset * 60_000
}

/**
 * A reset time that may be absent. `{ at: undefined }` is "no reset time"; `undefined` is "present but unreadable",
 * which drops the limit it belongs to rather than showing a figure with a made-up clock.
 */
export function optionalReset(raw: unknown): { at: number | undefined } | undefined {
  if (raw === undefined || raw === null) return { at: undefined }
  if (typeof raw !== "string") return undefined
  if (raw.trim() === "") return { at: undefined }
  const at = parseIso(raw)
  return at === undefined ? undefined : { at }
}

const SECRET_SHAPES = [/(?:sk|xai|npm|ghp|gho)[-_][A-Za-z0-9_-]{16,}/g, /AIza[0-9A-Za-z_-]{20,}/g, /AKIA[0-9A-Z]{12,}/g]

/** A string safe to show: ANSI and control characters gone, emails and key-shaped runs redacted (even when ANSI had split them from the text before), one line, at most `max`. */
export function label(raw: string, fallback?: string, max = MAX_LABEL): string | undefined {
  const flat = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
  const redacted = SECRET_SHAPES.reduce((acc, shape) => acc.replace(shape, "[removed]"), flat.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email removed]"))
  const clipped = Array.from(redacted.split(/\s+/).filter(Boolean).join(" ")).slice(0, max).join("").trim()
  if (clipped) return clipped
  return fallback === undefined ? undefined : label(fallback, undefined, max)
}

/** `"<base> (<tag>)"`, trimming the base so the whole stays within the label limit. */
export function tagged(base: string, tag: string, fallback: string) {
  const cleanTag = label(tag) ?? ""
  const safeBase = label(base, fallback) ?? fallback
  if (!cleanTag) return safeBase
  const suffix = ` (${cleanTag})`
  return `${Array.from(safeBase).slice(0, Math.max(1, MAX_LABEL - suffix.length)).join("").trim()}${suffix}`
}

const WINDOW_RANK: Record<UsageLimit["window"], number> = { weekly: 0, five_hour: 1, monthly: 2, spend: 3, other: 3, per_model: 4 }

/** Main windows first (weekly, five_hour, monthly), then spend/other, then per_model; the CLI's own order within each. */
export const arrange = (limits: readonly UsageLimit[]) =>
  limits
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => WINDOW_RANK[a.entry.window] - WINDOW_RANK[b.entry.window] || a.index - b.index)
    .map((item) => item.entry)
    .slice(0, MAX_LIMITS)

export function limitOf(labelText: string, window: UsageLimit["window"], used: number, resetsAt?: number): UsageLimit {
  return { label: labelText, window, percent: used, ...(resetsAt === undefined ? {} : { resetsAt }) }
}

/** A plan name as the CLI reports it, capitalised and bounded. */
export function planName(raw: unknown) {
  if (typeof raw !== "string") return undefined
  const clean = label(raw, undefined, 40)
  return clean ? clean[0]!.toUpperCase() + clean.slice(1) : undefined
}

export function emailAddress(raw: unknown) {
  return typeof raw === "string" && raw.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(raw) ? raw : undefined
}

/** 1234567 as "1.2M". */
export function count(n: number) {
  const unit = ([[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const).find(([size]) => n >= size)
  return unit ? `${Math.round((n / unit[0]) * 10) / 10}${unit[1]}` : String(n)
}

export const dollars = (amount: number) => `$${amount.toFixed(2)}`

/** One JSON object per line; lines that are not objects are skipped. */
export function objects(value: string): Obj[] {
  return value.split(/[\r\n]+/).flatMap((line) => {
    const t = line.trim()
    if (!t.startsWith("{")) return []
    try {
      const parsed: unknown = JSON.parse(t)
      return isObj(parsed) ? [parsed] : []
    } catch {
      return []
    }
  })
}

export const obj = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined)
export const text = (v: unknown) => (typeof v === "string" ? v : undefined)
export const finite = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
