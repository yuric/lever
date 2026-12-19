/**
 * The `lever` RPC handlers for one Location. The services are plain async TypeScript; this is the one place that
 * turns their promises into Effects and their `LeverError`s into the RPC's declared errors.
 */
import type { RpcCallContext, RpcHandlers } from "@opencode/plugin/effect/rpc"
import { Effect } from "effect"
import { type ConnectorInfo, type ConnectorService, type CredentialService, Lever, LeverError, type UsageService } from "../contract.js"
import type { BoardService } from "./service.js"

export interface Services {
  readonly board: BoardService.Interface
  readonly credentials: CredentialService
  readonly connectors: ConnectorService
  readonly usage: UsageService
  readonly notify: (event: BoardService.Changed) => void
}

/**
 * Lever's built-in agent, listed with the CLI connectors. It runs on OpenCode's own providers, or on an OpenRouter API
 * key credential through the provider Lever registers for it (openrouter/provider.ts).
 */
export const OPENCODE: ConnectorInfo = { id: "opencode", label: "OpenCode", provider: "openrouter", installed: true, kinds: ["api_key"] }

export function makeHandlers(services: Services, directory: string): RpcHandlers<typeof Lever.Definition> {
  const board = services.board
  const credentials = services.credentials
  // Credential mutations change what every board's agent pickers show.
  const credentialsChanged = <A>(value: A) => {
    services.notify({ scope: "credentials" })
    return value
  }

  return {
    "connectors.list": (_, context) =>
      call(context, async () => ({ connectors: [OPENCODE, ...(await services.connectors.list())] })),

    "credentials.list": (_, context) => call(context, async () => ({ credentials: await credentials.list() })),
    "credentials.create": (input, context) => call(context, () => credentials.create(input).then(credentialsChanged)),
    "credentials.rename": (input, context) =>
      call(context, async () => credentialsChanged({ credential: await credentials.rename(input.id, input.label) })),
    "credentials.setSecret": (input, context) =>
      call(context, async () => credentialsChanged({ credential: await credentials.setSecret(input.id, input.secret) })),
    "credentials.login": (input, context) => call(context, () => credentials.login(input.id)),
    "credentials.verify": (input, context) => call(context, () => credentials.verify(input.id).then(credentialsChanged)),
    "credentials.delete": (input, context) => call(context, () => credentials.delete(input.id).then(credentialsChanged)),
    "credentials.usage": (input, context) =>
      call(context, async () => ({ usage: input.refresh ? await services.usage.refresh(input.ids) : await services.usage.list(input.ids) })),

    "board.get": (_, context) => call(context, async () => ({ board: await board.get(directory) })),
    "board.setBase": (input, context) => call(context, async () => ({ board: await board.setBase(directory, input.baseBranch) })),
    "card.create": (input, context) => call(context, async () => ({ card: await board.create(directory, input) })),
    "card.update": (input, context) => call(context, async () => ({ card: await board.update(directory, input) })),
    "card.move": (input, context) => call(context, async () => ({ card: await board.move(directory, input) })),
    "card.delete": (input, context) => call(context, async () => ({ deleted: await board.remove(directory, input) })),
    "card.start": (input, context) => call(context, () => board.start(directory, input)),
    "card.followUp": (input, context) => call(context, () => board.followUp(directory, input)),
    "card.stop": (input, context) => call(context, async () => ({ card: await board.stop(directory, input.id) })),
    "card.log": (input, context) => call(context, () => board.log(directory, input)),
    "card.diff": (input, context) => call(context, () => board.diff(directory, input.id)),
  }
}

// Every method declares the same errors, so one method's context stands for all of them.
type Context = RpcCallContext<(typeof Lever.Definition.methods)["board.get"]>

/** Runs a service call: a `LeverError` becomes the RPC error of the same code, anything else `failed`. */
function call<A>(context: Context, run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.mapError((error) => {
      if (error instanceof LeverError)
        return context.error(error.code, error.message, { detail: typeof error.cause === "string" ? error.cause : undefined })
      return context.error("failed", error instanceof Error ? error.message : String(error), {})
    }),
  )
}
