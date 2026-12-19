/**
 * The runs that are live in this process. One registry is shared by every plugin instance (one per Location), so a
 * run outlives the Location that started it and any Location of the repository can stop it or read its log.
 */
export * as BoardRuns from "./runs.js"

import { LeverError, type RunEntry, type RunHandle } from "../contract.js"

export interface LiveRun {
  readonly runId: string
  readonly cardId: string
  readonly root: string
  readonly handle: RunHandle
  /** Every entry so far, for `card.log` while the run is live. The run file has them too. */
  readonly entries: RunEntry[]
  stopRequested: boolean
  /** Resolves once the run's final state is on the board. */
  readonly finished: Promise<void>
}

export function makeRegistry() {
  const live = new Map<string, LiveRun>()
  // Cards between `card.start` and their run going live: the worktree and the agent are still being set up.
  const starting = new Set<string>()

  return {
    get: (cardId: string) => live.get(cardId),
    isLive: (cardId: string, runId: string) => live.get(cardId)?.runId === runId,
    busy: (cardId: string) => starting.has(cardId) || live.has(cardId),
    /** Claims the card for a new run. Synchronous, so two concurrent starts cannot both pass. */
    reserve(cardId: string) {
      if (starting.has(cardId) || live.has(cardId)) throw new LeverError("conflict", "This card is already running")
      starting.add(cardId)
    },
    release: (cardId: string) => void starting.delete(cardId),
    add(run: LiveRun) {
      live.set(run.cardId, run)
      starting.delete(run.cardId)
    },
    remove(run: LiveRun) {
      if (live.get(run.cardId) === run) live.delete(run.cardId)
    },
  }
}

export type Registry = ReturnType<typeof makeRegistry>

/** The process-wide registry. Tests pass their own. */
export const registry = makeRegistry()
