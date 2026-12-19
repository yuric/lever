/**
 * Lever's board tools as OpenCode tools, for OpenCode's own agents.
 *
 * The tools that start, stop or delete work (`AgentTool.asks`) go through OpenCode's permission prompt first, like
 * OpenCode's own tools: in a person's own chat the default rules ask them, and "Always allow" saves a rule for that
 * tool in the project. A board run's session is created allowing everything (see index.ts), so the agent working on a
 * card is never held up by a prompt nobody is watching. The CLIs reach the same tools over MCP and ask, or not, by
 * their own rules.
 */
import type { Agent } from "@opencode/schema/agent"
import type { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { AgentTools } from "./tools.js"

export * as AgentNative from "./native.js"

/** What OpenCode's `ctx.permission.assert` takes. */
export interface PermissionRequest {
  readonly sessionID: Session.ID
  readonly agent?: Agent.ID
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly save?: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
}

export interface Dependencies {
  /** The calling session's working directory: the caller every tool acts for. */
  readonly directory: (sessionID: Session.ID) => Effect.Effect<string, Tool.Error>
  /** OpenCode's `ctx.permission.assert`: succeeds when allowed, asking the person when the rules say ask. */
  readonly assert: (request: PermissionRequest) => Effect.Effect<void, Tool.Error>
}

export type Context = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">

/** The permission a tool call needs, or undefined for a tool that runs without asking. */
export function permission(tool: AgentTools.AgentTool, input: unknown, context: Context): PermissionRequest | undefined {
  if (!tool.asks) return undefined
  const fields = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}
  return {
    sessionID: context.sessionID,
    agent: context.agent,
    source: { type: "tool", messageID: context.messageID, id: context.id },
    // The model-facing name, as OpenCode's own tools use theirs, so a rule written for the tool matches.
    action: `${AgentTools.NAMESPACE}_${tool.name}`,
    resources: [typeof fields.id === "string" ? fields.id : "*"],
    save: ["*"],
    metadata: fields,
  }
}

/** The `execute` of one board tool: ask when the tool asks, then run it as the calling session's directory. */
export function execute(tool: AgentTools.AgentTool, deps: Dependencies) {
  return (input: unknown, context: Context) =>
    Effect.gen(function* () {
      const request = permission(tool, input, context)
      if (request) yield* deps.assert(request)
      const directory = yield* deps.directory(context.sessionID)
      const result = yield* Effect.promise(() => AgentTools.invoke(tool, input, { directory }))
      if (result.isError) return yield* new Tool.Error({ message: result.text })
      return { content: result.text }
    })
}
