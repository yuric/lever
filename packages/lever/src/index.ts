/**
 * The Lever server plugin: wires the board, credentials and connectors into the `lever` RPC, the board into every
 * agent as tools (in-process for OpenCode's own agents, over the agent socket for the official CLIs), and each
 * OpenRouter credential into OpenCode as a provider of its own (openrouter/provider.ts).
 *
 * OpenCode starts one instance of this plugin per Location. The services are shared by all of them: a run must outlive
 * the Location that started it, and every Location of a repository shows the same board. Each instance lends the
 * shared services its event publisher, its logger and its session API while it is alive.
 */
import path from "node:path"
import { Plugin } from "@opencode/plugin/effect"
import type { Registration } from "@opencode/plugin/effect/registration"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect, Result, Scope, Stream } from "effect"
import { AgentCommand } from "./agent/command.js"
import { AgentEndpoint } from "./agent/endpoint.js"
import { AgentNative } from "./agent/native.js"
import { AgentTools } from "./agent/tools.js"
import { BoardService } from "./board/service.js"
import { makeHandlers } from "./board/handlers.js"
import { OpencodeAgent } from "./board/opencode.js"
import { makeConnectorService } from "./connector/index.js"
import { Lever, LeverError } from "./contract.js"
import { makeCredentialService } from "./credential/index.js"
import { OpenRouterProvider } from "./openrouter/provider.js"
import { makeUsageService } from "./usage/index.js"

interface Instance {
  readonly directory: string
  readonly emit: (event: BoardService.Changed) => void
  readonly warn: (message: string, cause: unknown) => void
  readonly host: OpencodeAgent.Host
  /** Syncs this Location's OpenRouter key hooks and rebuilds its providers, after the OpenRouter credentials changed. */
  readonly reloadProviders: () => void
}

// Created on first activation rather than at import, so loading the module has no side effects.
let shared: ReturnType<typeof makeShared> | undefined

function makeShared(version: string) {
  const instances: Instance[] = []
  // The most recent live instance serves shared work; any of them reaches the process-wide bus and sessions.
  const latest = () => instances.at(-1)
  const credentials = makeCredentialService()
  const connectors = makeConnectorService()
  const native = OpencodeAgent.make(() => latest()?.host)
  const openrouter = OpenRouterProvider.make({
    credentials,
    reload: () => instances.forEach((instance) => instance.reloadProviders()),
    warn: (message, cause) => latest()?.warn(message, cause),
  })
  const notify = (event: BoardService.Changed) => {
    // Every credential mutation notifies this scope; a create, rename, new key or delete changes the providers.
    if (event.scope === "credentials") void openrouter.refresh()
    // Prefer the repository's own Location, so a board event is not attributed to a card worktree's Location.
    const target = instances.findLast((instance) => instance.directory === event.root) ?? latest()
    target?.emit(event)
  }
  const board = BoardService.make({
    credentials,
    connectors,
    native,
    notify,
    warn: (message, cause) => latest()?.warn(message, cause),
    mcp: AgentCommand.server(),
  })
  const usage = makeUsageService({ credentials, connectors, notify, warn: (message, cause) => latest()?.warn(message, cause) })
  const tools = AgentTools.make({ board, credentials, connectors, usage })
  // One socket per server process, for the life of the process: CLI runs outlive the Location that started them.
  void AgentEndpoint.start({ tools, version }).then(
    (endpoint) => process.once("exit", () => endpoint.close()),
    (cause: unknown) => latest()?.warn("Lever could not open its agent socket; CLI agents run without the board tools", cause),
  )
  return { instances, native, tools, openrouter, services: { board, credentials, connectors, usage, notify } }
}

export default Plugin.define({
  id: "lever",
  effect: Effect.fn("Lever.Plugin")(function* (ctx) {
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const lever = (shared ??= makeShared(ctx.app.version))
    const rpc = yield* ctx.rpc.register(Lever.Definition, makeHandlers(lever.services, ctx.location.directory)).pipe(Effect.orDie)

    // The same tools the CLIs get over MCP, named lever_<name> here too. The caller is the calling session's directory;
    // starting, stopping and deleting work asks first in a person's own chat (see agent/native.ts).
    yield* ctx.tool.transform((editor) => {
      editor.namespace({ name: AgentTools.NAMESPACE, description: AgentTools.INSTRUCTIONS })
      lever.tools.forEach((tool) =>
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.inputSchema,
          options: { namespace: AgentTools.NAMESPACE, ...(tool.readOnly ? { codemode: { idempotent: true } } : {}) },
          execute: AgentNative.execute(tool, {
            directory: (sessionID) =>
              ctx.session.get({ sessionID }).pipe(
                Effect.map((session) => path.join(session.location.directory, session.subpath ?? "")),
                Effect.mapError((cause) => new Tool.Error({ message: "Lever could not look up the calling session", error: cause })),
              ),
            assert: ctx.permission.assert,
          }),
        }),
      )
    })

    // A card on an OpenRouter credential runs OpenCode's own agent on the provider registered here for that key. The
    // key goes into each request from a hook scoped to that provider, one per credential, kept in step with the
    // providers; a hook is registered before its provider exists, so no request leaves without the key.
    yield* ctx.provider.transform((editor) => lever.openrouter.transform(editor))
    const scope = yield* Effect.scope
    const keyHooks = new Map<string, Registration>()
    const syncKeyHooks = Effect.gen(function* () {
      const wanted = new Set(lever.openrouter.ids())
      for (const [id, registration] of keyHooks)
        if (!wanted.has(id)) {
          keyHooks.delete(id)
          yield* registration.dispose
        }
      for (const id of wanted)
        if (!keyHooks.has(id))
          keyHooks.set(
            id,
            yield* ctx.session
              .hook("http.request", (event) => Effect.sync(() => lever.openrouter.authorize(id, event.request.headers)), {
                providerID: OpenRouterProvider.providerId(id),
              })
              .pipe(Scope.provide(scope)),
          )
    })
    // One sync at a time, so two reloads never register a credential's hook twice.
    let synced = Promise.resolve()
    const syncProviders = (reload: boolean) =>
      (synced = synced.then(() =>
        run(
          syncKeyHooks.pipe(
            Effect.andThen(reload ? ctx.provider.reload() : Effect.void),
            Effect.catchCause((cause) => Effect.logWarning("failed to reload Lever's OpenRouter providers", { cause })),
          ),
        ),
      ))

    const instance: Instance = {
      directory: ctx.location.directory,
      emit: (event) =>
        void run(
          rpc.events
            .emit("changed", event)
            .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to publish a Lever change", { event, cause }))),
        ),
      warn: (message, cause) => void run(Effect.logWarning(message, { cause })),
      reloadProviders: () => void syncProviders(true),
      host: {
        create: (input) =>
          run(
            ctx.session.create({
              title: input.title,
              location: { directory: AbsolutePath.make(input.directory) },
              model: input.model === undefined ? undefined : modelRef(input.model),
              // Board agents auto-approve inside their card's worktree, like the CLI connectors' own flags; nobody is
              // watching the session to answer a permission prompt. See SECURITY.md.
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            }),
          ).then((session) => session.id),
        prompt: (sessionId, text) => run(ctx.session.prompt({ sessionID: Session.ID.make(sessionId), text })).then(() => undefined),
        interrupt: (sessionId) =>
          run(ctx.session.interrupt({ sessionID: Session.ID.make(sessionId) })).then((result) => result.interrupted),
      },
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => lever.instances.push(instance)),
      () => Effect.sync(() => lever.instances.splice(lever.instances.indexOf(instance), 1)),
    )
    // Activation waits for the keys: a card's session runs in its worktree's own Location, and OpenCode starts a
    // session's step only once that Location's plugins are active, so the card's provider is there by then.
    yield* Effect.promise(() => lever.openrouter.refresh())
    // A later Location's transform already saw the keys, but its hooks are its own: register them now.
    yield* Effect.promise(() => syncProviders(false))

    yield* ctx.event
      .subscribe({ types: OpencodeAgent.EVENT_TYPES })
      .pipe(
        Stream.runForEach((event) => Effect.sync(() => lever.native.dispatch(event))),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})

function modelRef(model: string) {
  const ref = Result.try(() => Model.Ref.parse(model))
  if (Result.isFailure(ref)) throw new LeverError("invalid", `${model} is not an OpenCode model; use provider/model`)
  return ref.success
}
