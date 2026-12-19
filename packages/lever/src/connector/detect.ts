import os from "node:os"
import path from "node:path"

const extraDirs = () => {
  const home = os.homedir()
  return [path.join(home, ".local/bin"), path.join(home, ".grok/bin"), path.join(home, ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".npm-global/bin")]
}

/** PATH first, then the usual install dirs. */
export async function resolveBinary(bin: string) {
  const onPath = Bun.which(bin)
  if (onPath) return onPath
  for (const dir of extraDirs()) {
    const candidate = path.join(dir, bin)
    if (await Bun.file(candidate).exists()) return candidate
  }
  return undefined
}

/** Resolves a CLI and asks it `--version` (10s cap). Never throws; a binary that will not report a version is still installed. */
export async function detectBinary(bin: string): Promise<{ installed: boolean; path?: string; version?: string }> {
  const found = await resolveBinary(bin).catch(() => undefined)
  if (!found) return { installed: false }
  const version = await (async () => {
    const proc = Bun.spawn([found, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL" })
    const text = await new Response(proc.stdout).text()
    await proc.exited
    return /\d+\.\d+\.\d+[\w.+-]*/.exec(text)?.[0] ?? (text.trim().split("\n")[0] || undefined)
  })().catch(() => undefined)
  return { installed: true, path: found, version }
}
