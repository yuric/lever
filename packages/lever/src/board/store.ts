/**
 * One JSON file per repository at `boardFile(root)`. Every read and write of a board runs under that board's async
 * mutex, and writes are atomic (temp file + rename), so concurrent RPCs and run completions never lose an update.
 */
export * as BoardStore from "./store.js"

import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { Result, Schema, type Types } from "effect"
import { Board, type CardStatus } from "../contract.js"
import { boardFile } from "../paths.js"
import { leverError } from "./git.js"

export type MutableBoard = Types.DeepMutable<Board>
export type MutableCard = MutableBoard["cards"][number]

const decodeBoard = Schema.decodeUnknownResult(Schema.fromJsonString(Board))

export function make(options: {
  /** The board to start from when none is stored yet. */
  readonly initial: (root: string) => Promise<MutableBoard>
  /** Repairs a loaded board in place (stale runs); returns true when it changed and must be written back. */
  readonly reconcile: (board: MutableBoard) => boolean
}) {
  const locks = new Map<string, Promise<unknown>>()

  function locked<A>(root: string, run: () => Promise<A>) {
    const previous = locks.get(root) ?? Promise.resolve()
    const current = previous.then(run, run)
    const tail = current.then(
      () => undefined,
      () => undefined,
    )
    locks.set(root, tail)
    void tail.then(() => {
      if (locks.get(root) === tail) locks.delete(root)
    })
    return current
  }

  async function load(root: string) {
    const file = Bun.file(boardFile(root))
    if (!(await file.exists())) {
      const board = await options.initial(root)
      await write(root, board)
      return board
    }
    const decoded = decodeBoard(await file.text())
    if (Result.isFailure(decoded))
      throw leverError("failed", `The board file ${boardFile(root)} is not valid`, decoded.failure.message)
    // Freshly decoded, so nothing else holds a reference to it.
    const board = decoded.success as MutableBoard
    if (options.reconcile(board)) await write(root, board)
    return board
  }

  return {
    read: (root: string) => locked(root, () => load(root)),
    /** Runs `change` on the current board under the lock and writes the board back unless `change` throws. */
    update: <A>(root: string, change: (board: MutableBoard) => A | Promise<A>) =>
      locked(root, async () => {
        const board = await load(root)
        const result = await change(board)
        await write(root, board)
        return result
      }),
  }
}

export type Interface = ReturnType<typeof make>

async function write(root: string, board: MutableBoard) {
  const file = boardFile(root)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await Bun.write(temp, JSON.stringify(board, null, 2) + "\n")
  await fs.rename(temp, file)
}

/** Cards of one column, lowest `order` first. */
export function column(board: MutableBoard, status: CardStatus) {
  return board.cards.filter((card) => card.status === status).sort((a, b) => a.order - b.order)
}

/**
 * Puts `card` into `status` before the card `before`, or at the end of the column, and renumbers that column densely.
 * Returns false when `before` is not a card of that column.
 */
export function place(board: MutableBoard, card: MutableCard, status: CardStatus, before?: string) {
  const cards = column(board, status).filter((candidate) => candidate.id !== card.id)
  const index = before === undefined ? cards.length : cards.findIndex((candidate) => candidate.id === before)
  if (index === -1) return false
  cards.splice(index, 0, card)
  card.status = status
  cards.forEach((candidate, order) => (candidate.order = order))
  return true
}
