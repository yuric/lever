// Placeholder. Owned by the credentials track, which replaces this file with the real implementation.
import { LeverError, type CredentialService } from "../contract.js"

export function makeCredentialService(): CredentialService {
  const todo = (): never => {
    throw new LeverError("failed", "credentials are not implemented yet")
  }
  return { list: async () => [], get: async () => undefined, create: todo, rename: todo, setSecret: todo, login: todo, verify: todo, delete: todo, spawnEnv: todo }
}
