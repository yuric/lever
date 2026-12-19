/**
 * Antigravity connector (`agy`): runs a google subscription through Google's Antigravity CLI.
 * Placeholder until the connector lands: not installed, so the board never offers it.
 */
import { LeverError, type Connector } from "../contract.js"
import { raw } from "./util.js"

export const antigravity: Connector = {
  id: "antigravity",
  label: "Antigravity",
  provider: "google",
  bin: "agy",
  kinds: ["subscription"],
  argv: () => {
    throw new LeverError("invalid", "Antigravity is not wired up yet")
  },
  parse: (line) => [raw(line)],
  detect: async () => ({ installed: false }),
}
