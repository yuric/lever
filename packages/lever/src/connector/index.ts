// Placeholder. Owned by the connectors track, which replaces this file with the real implementation.
import { LeverError, type ConnectorService } from "../contract.js"

export function makeConnectorService(): ConnectorService {
  const todo = (): never => {
    throw new LeverError("failed", "connectors are not implemented yet")
  }
  return { list: async () => [], get: todo, start: todo }
}
