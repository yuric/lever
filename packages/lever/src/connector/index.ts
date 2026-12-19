import { LeverError, type CliConnectorId, type Connector, type ConnectorService } from "../contract.js"
import { antigravity } from "./antigravity.js"
import { claude } from "./claude.js"
import { codex } from "./codex.js"
import { gemini } from "./gemini.js"
import { grok } from "./grok.js"
import { startRun } from "./runner.js"

export { antigravity, claude, codex, gemini, grok }

export function makeConnectorService(): ConnectorService {
  const all: Record<CliConnectorId, Connector> = { "claude-code": claude, codex, gemini, antigravity, grok }
  const get = (id: CliConnectorId) => {
    const connector = all[id]
    if (!connector) throw new LeverError("not_found", `No connector named ${id}`)
    return connector
  }
  return {
    list: () =>
      Promise.all(
        Object.values(all).map(async (c) => {
          const found = await c.detect().catch(() => ({ installed: false as boolean, path: undefined, version: undefined }))
          return { id: c.id, label: c.label, provider: c.provider, installed: found.installed, version: found.version, path: found.path, kinds: [...c.kinds] }
        }),
      ),
    get,
    start: (id, input) => startRun(get(id), input),
  }
}
