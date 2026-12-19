import { describe, expect, test } from "bun:test"
import { LeverError } from "../src/contract.js"
import { BoardRuns } from "../src/board/runs.js"
import { BoardService } from "../src/board/service.js"
import { fakeConnectors, fakeCredentials, initRepo, isolatedHome, run } from "./fixtures/board/helpers.js"

isolatedHome()

async function setup() {
  const root = await initRepo()
  const events: BoardService.Changed[] = []
  const board = BoardService.make({
    credentials: fakeCredentials([]),
    connectors: fakeConnectors().service,
    native: { start: async () => Promise.reject(new Error("unused")) },
    notify: (event) => events.push(event),
    warn: () => undefined,
    registry: BoardRuns.makeRegistry(),
  })
  return { root, board, events }
}

const agent = { connector: "opencode" } as const

async function code(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(LeverError)
  return (error as LeverError).code
}

describe("board cards", () => {
  test("a new board belongs to the repository and starts from its current branch", async () => {
    const t = await setup()
    await run(t.root, ["checkout", "--quiet", "-b", "trunk"])
    expect(await t.board.get(t.root)).toEqual({ root: t.root, baseBranch: "trunk", cards: [] })
  })

  test("creates cards at the end of their column and notifies the board", async () => {
    const t = await setup()
    const first = await t.board.create(t.root, { title: "  First  ", agent })
    const second = await t.board.create(t.root, { title: "Second", description: "more", agent })
    const review = await t.board.create(t.root, { title: "Review", agent, status: "in_review" })
    expect([first.title, first.description, first.status, first.order]).toEqual(["First", "", "todo", 0])
    expect([second.order, review.order, review.status]).toEqual([1, 0, "in_review"])
    expect(first.id).toMatch(/^card_[a-z2-7]{12}$/)
    expect(t.events).toEqual([first, second, review].map((card) => ({ scope: "board", root: t.root, cardId: card.id, runId: undefined })))
  })

  test("refuses an empty title", async () => {
    const t = await setup()
    expect(await code(t.board.create(t.root, { title: "   ", agent }))).toBe("invalid")
    const card = await t.board.create(t.root, { title: "Ok", agent })
    expect(await code(t.board.update(t.root, { id: card.id, title: "" }))).toBe("invalid")
  })

  test("updates title, description and agent", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Old", agent })
    const updated = await t.board.update(t.root, {
      id: card.id,
      title: "New",
      description: "Details",
      agent: { connector: "claude-code", credentialId: "cred_x" },
    })
    expect(updated).toMatchObject({ title: "New", description: "Details", agent: { connector: "claude-code", credentialId: "cred_x" } })
    expect((await t.board.get(t.root)).cards[0].title).toBe("New")
    expect(t.events.at(-1)).toMatchObject({ scope: "board", cardId: card.id })
  })

  test("moves before a card or to the end of a column", async () => {
    const t = await setup()
    const a = await t.board.create(t.root, { title: "A", agent })
    const b = await t.board.create(t.root, { title: "B", agent })
    const c = await t.board.create(t.root, { title: "C", agent })
    await t.board.move(t.root, { id: c.id, status: "todo", before: a.id })
    await t.board.move(t.root, { id: a.id, status: "in_progress" })
    const order = (cards: Awaited<ReturnType<typeof t.board.get>>["cards"], status: string) =>
      cards.filter((card) => card.status === status).sort((x, y) => x.order - y.order).map((card) => card.title)
    const board = await t.board.get(t.root)
    expect(order(board.cards, "todo")).toEqual(["C", "B"])
    expect(order(board.cards, "in_progress")).toEqual(["A"])
    expect(await code(t.board.move(t.root, { id: b.id, status: "done", before: c.id }))).toBe("invalid")
    expect(await code(t.board.move(t.root, { id: "card_missing", status: "done" }))).toBe("not_found")
  })

  test("deletes a card", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Delete me", agent })
    expect(await t.board.remove(t.root, { id: card.id, removeWorktree: true })).toBe(true)
    expect((await t.board.get(t.root)).cards).toEqual([])
    expect(await code(t.board.remove(t.root, { id: card.id, removeWorktree: false }))).toBe("not_found")
  })

  test("sets the base branch only to something that exists", async () => {
    const t = await setup()
    await run(t.root, ["branch", "release"])
    expect((await t.board.setBase(t.root, "release")).baseBranch).toBe("release")
    expect(await code(t.board.setBase(t.root, "nope"))).toBe("invalid")
    expect((await t.board.get(t.root)).baseBranch).toBe("release")
  })

  test("log of a card that never ran is not found", async () => {
    const t = await setup()
    const card = await t.board.create(t.root, { title: "Idle", agent })
    expect(await code(t.board.log(t.root, { id: card.id }))).toBe("not_found")
  })
})
