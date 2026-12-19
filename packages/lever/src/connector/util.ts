import type { RunEvent } from "../contract.js"

export type Obj = Record<string, unknown>

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)
export const str = (v: unknown) => (typeof v === "string" ? v : undefined)
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Parses one stdout line as a JSON object; anything else (prose, arrays, scalars) is `undefined`. */
export function readJson(line: string): Obj | undefined {
  const t = line.trim()
  if (!t.startsWith("{")) return undefined
  const parsed: unknown = (() => {
    try {
      return JSON.parse(t)
    } catch {
      return undefined
    }
  })()
  return isObj(parsed) ? parsed : undefined
}

export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")

/** At most `max` characters including the ellipsis. */
export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** Tool output as the contract wants it: ANSI stripped, at most 2000 characters. Empty becomes undefined. */
export const output = (s: string | undefined) => {
  const t = s === undefined ? "" : clip(stripAnsi(s), 2000)
  return t.length > 0 ? t : undefined
}

export const raw = (line: string, stream: "stdout" | "stderr" = "stdout"): RunEvent => ({ type: "raw", stream, line })

// CommandLine and Path are Antigravity's (`run_command`, `read_file`, `write_file`, `edit_file`, as agy 1.6.1 declares
// them to the model). Last, so no other CLI's summary changes.
const SUMMARY_KEYS = ["command", "cmd", "file_path", "filePath", "path", "pattern", "query", "url", "description", "prompt", "CommandLine", "Path"]

/** A short human summary of a tool's arguments: the command line or file path when there is one, else compact JSON. */
export function summarize(args: unknown): string | undefined {
  if (typeof args === "string") return clip(args, 300)
  if (!isObj(args)) return undefined
  const key = SUMMARY_KEYS.find((k) => typeof args[k] === "string" || Array.isArray(args[k]))
  if (key) {
    const v = args[key]
    return clip(Array.isArray(v) ? v.map(String).join(" ") : String(v), 300)
  }
  return Object.keys(args).length === 0 ? undefined : clip(JSON.stringify(args), 300)
}

/** Per-run map of tool call id to tool name, kept in the parser state. */
export const toolNames = (state: Record<string, unknown>) => (state.tools ??= new Map<string, string>()) as Map<string, string>

export const withModel = (model: string | undefined) => (model ? ["--model", model] : [])
