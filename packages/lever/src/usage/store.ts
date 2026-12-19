/**
 * `usage.json`: the latest reading per credential. Written atomically (0600 temp file, then rename) under one queue, so
 * two reads finishing together never lose each other's result. A file that does not decode is treated as no readings
 * (they are only a cache of what the CLIs can say again), unlike credentials.json, whose loss would be real.
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { Option, Schema } from "effect"
import { CredentialUsage } from "../contract.js"
import { LeverPaths } from "../paths.js"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ usage: Schema.Array(CredentialUsage) })))

let queue: Promise<unknown> = Promise.resolve()
function exclusive<T>(fn: () => Promise<T>) {
  const next = queue.then(fn, fn)
  queue = next.catch(() => {})
  return next
}

async function readAll(): Promise<CredentialUsage[]> {
  const file = Bun.file(LeverPaths.usageFile())
  if (!(await file.exists())) return []
  const decoded = decode(await file.text())
  return Option.isSome(decoded) ? [...decoded.value.usage] : []
}

export const load = () => exclusive(readAll)

/** Stores `reading` and drops every stored reading whose credential is not in `keep`. */
export const save = (reading: CredentialUsage, keep: ReadonlySet<string>) =>
  exclusive(async () => {
    const usage = [...(await readAll()).filter((r) => r.credentialId !== reading.credentialId && keep.has(r.credentialId)), reading]
    await fs.mkdir(LeverPaths.home(), { recursive: true, mode: 0o700 })
    const file = LeverPaths.usageFile()
    const tmp = `${file}.${randomUUID()}.tmp`
    await fs.writeFile(tmp, JSON.stringify({ usage }, null, 2) + "\n", { mode: 0o600 })
    await fs.rename(tmp, file)
  })
