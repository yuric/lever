import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LeverError } from "../src/contract.js"
import { boardFile, boardsRoot } from "../src/paths.js"
import { BoardStore, type MutableBoard } from "../src/board/store.js"
import { isolatedHome } from "./fixtures/board/helpers.js"

isolatedHome()

const root = "/repos/demo"

function store(reconcile: (board: MutableBoard) => boolean = () => false) {
  return BoardStore.make({ initial: async (dir) => ({ root: dir, baseBranch: "main", cards: [] }), reconcile })
}

function card(id: string, status: MutableBoard["cards"][number]["status"], order: number): MutableBoard["cards"][number] {
  return { id, title: id, description: "", status, order, agent: { connector: "opencode" }, runs: [], createdAt: 0, updatedAt: 0 }
}

function ids(board: MutableBoard, status: MutableBoard["cards"][number]["status"]) {
  return BoardStore.column(board, status).map((candidate) => candidate.id)
}

describe("board store", () => {
  test("creates the board file on first read and persists updates", async () => {
    const boards = store()
    expect(await boards.read(root)).toEqual({ root, baseBranch: "main", cards: [] })
    expect(await Bun.file(boardFile(root)).exists()).toBe(true)

    await boards.update(root, (board) => void board.cards.push(card("card_a", "todo", 0)))
    const reread = await store().read(root)
    expect(reread.cards.map((candidate) => candidate.id)).toEqual(["card_a"])
  })

  test("serializes concurrent updates of one board and leaves no temp files", async () => {
    const boards = store()
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        boards.update(root, async (board) => {
          await Bun.sleep(1)
          board.cards.push(card(`card_${index}`, "todo", index))
        }),
      ),
    )
    expect((await boards.read(root)).cards).toHaveLength(20)
    expect((await fs.readdir(boardsRoot())).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("a failed update writes nothing and does not block the next one", async () => {
    const boards = store()
    await boards.read(root)
    const failed = boards.update(root, (board) => {
      board.cards.push(card("card_lost", "todo", 0))
      throw new LeverError("invalid", "nope")
    })
    await expect(failed).rejects.toThrow("nope")
    await boards.update(root, (board) => void board.cards.push(card("card_kept", "todo", 0)))
    expect((await boards.read(root)).cards.map((candidate) => candidate.id)).toEqual(["card_kept"])
  })

  test("reconcile runs on load and its repairs are written back", async () => {
    await store().update(root, (board) => void board.cards.push(card("card_a", "in_progress", 0)))
    const repaired = await store((board) => {
      board.cards.forEach((candidate) => (candidate.status = "in_review"))
      return true
    }).read(root)
    expect(repaired.cards[0].status).toBe("in_review")
    expect((await store().read(root)).cards[0].status).toBe("in_review")
  })

  test("a corrupt board file is a failed error, not a silent reset", async () => {
    await fs.mkdir(path.dirname(boardFile(root)), { recursive: true })
    await Bun.write(boardFile(root), "{ not json")
    const error = await store()
      .read(root)
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(LeverError)
    expect((error as LeverError).code).toBe("failed")
  })
})

describe("card ordering", () => {
  function board(): MutableBoard {
    return {
      root,
      baseBranch: "main",
      cards: [card("a", "todo", 0), card("b", "todo", 1), card("c", "todo", 2), card("x", "in_review", 0)],
    }
  }

  test("moves to the end of a column when no `before` is given", () => {
    const current = board()
    expect(BoardStore.place(current, current.cards[0], "todo")).toBe(true)
    expect(ids(current, "todo")).toEqual(["b", "c", "a"])
    expect(BoardStore.column(current, "todo").map((candidate) => candidate.order)).toEqual([0, 1, 2])
  })

  test("inserts before a given card and renumbers the column", () => {
    const current = board()
    expect(BoardStore.place(current, current.cards[2], "todo", "a")).toBe(true)
    expect(ids(current, "todo")).toEqual(["c", "a", "b"])
    expect(BoardStore.column(current, "todo").map((candidate) => candidate.order)).toEqual([0, 1, 2])
  })

  test("moves across columns", () => {
    const current = board()
    expect(BoardStore.place(current, current.cards[1], "in_review", "x")).toBe(true)
    expect(ids(current, "in_review")).toEqual(["b", "x"])
    expect(ids(current, "todo")).toEqual(["a", "c"])
    expect(current.cards[1].status).toBe("in_review")
  })

  test("renumbers a column whose orders collided", () => {
    const current = board()
    current.cards.forEach((candidate) => (candidate.order = 5))
    BoardStore.place(current, current.cards.find((candidate) => candidate.id === "c")!, "todo", "b")
    expect(BoardStore.column(current, "todo").map((candidate) => candidate.order)).toEqual([0, 1, 2])
    expect(ids(current, "todo").indexOf("c")).toBe(ids(current, "todo").indexOf("b") - 1)
  })

  test("refuses a `before` card that is not in the target column", () => {
    const current = board()
    expect(BoardStore.place(current, current.cards[0], "in_review", "b")).toBe(false)
    expect(BoardStore.place(current, current.cards[0], "todo", "a")).toBe(false)
    expect(BoardStore.place(current, current.cards[0], "todo", "missing")).toBe(false)
    expect(current.cards[0].status).toBe("todo")
  })
})
