import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LeverError } from "../src/contract.js"
import { boardKey, worktreesRoot } from "../src/paths.js"
import { BoardGit } from "../src/board/git.js"
import { initRepo, isolatedHome, run, tempDir } from "./fixtures/board/helpers.js"

isolatedHome()

const card = { id: "card_abcdefghijkl", title: "Fix the login bug!" }

describe("repository resolution", () => {
  test("resolves the main worktree from its root, a subdirectory and a card worktree", async () => {
    const root = await initRepo()
    await fs.mkdir(path.join(root, "src", "deep"), { recursive: true })
    const worktree = await BoardGit.createWorktree(root, BoardGit.worktreeFor(root, card, "main"))

    expect(await BoardGit.resolveRoot(root)).toBe(root)
    expect(await BoardGit.resolveRoot(path.join(root, "src", "deep"))).toBe(root)
    expect(await BoardGit.resolveRoot(worktree.path)).toBe(root)
  })

  test("a directory outside any repository is invalid", async () => {
    const dir = await tempDir("lever-plain-")
    const error = await BoardGit.resolveRoot(dir).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(LeverError)
    expect((error as LeverError).code).toBe("invalid")
    expect(typeof (error as LeverError).cause).toBe("string")
  })

  test("the default base is the main worktree's branch, else main", async () => {
    const root = await initRepo()
    await run(root, ["checkout", "--quiet", "-b", "develop"])
    expect(await BoardGit.currentBranch(root)).toBe("develop")
    await run(root, ["checkout", "--quiet", "--detach"])
    expect(await BoardGit.currentBranch(root)).toBe("main")
  })
})

describe("card worktrees", () => {
  test("names the branch and path after the card", async () => {
    const root = await initRepo()
    const target = BoardGit.worktreeFor(root, card, "main")
    expect(target.branch).toBe("lever/efghijkl-fix-the-login-bu")
    expect(target.path).toBe(
      path.join(worktreesRoot(), `${path.basename(root)}-${boardKey(root).slice(0, 6)}`, "efghijkl-fix-the-login-bu"),
    )
    expect(target.base).toBe("main")
  })

  test("creates the worktree on a new branch cut from the base and adopts it on the next call", async () => {
    const root = await initRepo()
    const base = await run(root, ["rev-parse", "main"])
    const target = BoardGit.worktreeFor(root, card, "main")
    expect(await BoardGit.createWorktree(root, target)).toEqual(target)
    expect(await run(target.path, ["symbolic-ref", "--short", "HEAD"])).toBe(target.branch)
    expect(await run(target.path, ["rev-parse", "HEAD"])).toBe(base)
    expect(await BoardGit.createWorktree(root, target)).toEqual(target)
  })

  test("recreates a removed worktree on its kept branch", async () => {
    const root = await initRepo()
    const target = await BoardGit.createWorktree(root, BoardGit.worktreeFor(root, card, "main"))
    await Bun.write(path.join(target.path, "work.txt"), "work\n")
    await run(target.path, ["add", "work.txt"])
    await run(target.path, ["commit", "--quiet", "-m", "work"])

    expect(await BoardGit.removeWorktree(root, target.path)).toBe(true)
    expect(await BoardGit.exists(target.path)).toBe(false)
    expect(await run(root, ["branch", "--list", target.branch])).toContain(target.branch)

    await BoardGit.createWorktree(root, target)
    expect(await Bun.file(path.join(target.path, "work.txt")).text()).toBe("work\n")
  })

  test("retries after a stale directory blocks `worktree add`", async () => {
    const root = await initRepo()
    const target = BoardGit.worktreeFor(root, card, "main")
    await fs.mkdir(target.path, { recursive: true })
    await Bun.write(path.join(target.path, "leftover.txt"), "stale\n")
    await BoardGit.createWorktree(root, target)
    expect(await run(target.path, ["symbolic-ref", "--short", "HEAD"])).toBe(target.branch)
    expect(await BoardGit.exists(path.join(target.path, "leftover.txt"))).toBe(false)
  })

  test("fails with git's message when the base does not exist", async () => {
    const root = await initRepo()
    const error = await BoardGit.createWorktree(root, BoardGit.worktreeFor(root, card, "no-such-branch")).catch((cause: unknown) => cause)
    expect((error as LeverError).code).toBe("failed")
    expect(String((error as LeverError).cause)).toContain("no-such-branch")
  })

  test("never removes a path outside the worktrees root", async () => {
    const root = await initRepo()
    const outside = path.join(await tempDir("lever-outside-"), "wt")
    await run(root, ["worktree", "add", "--quiet", "-b", "mine", outside, "main"])
    expect(await BoardGit.removeWorktree(root, outside)).toBe(false)
    expect(await BoardGit.exists(outside)).toBe(true)
  })

  test("diff reports committed changes against the base and uncommitted files", async () => {
    const root = await initRepo()
    const target = await BoardGit.createWorktree(root, BoardGit.worktreeFor(root, card, "main"))
    await Bun.write(path.join(target.path, "README.md"), "hello\nworld\n")
    await run(target.path, ["commit", "--quiet", "-am", "edit"])
    await Bun.write(path.join(target.path, "new.txt"), "new\n")

    const result = await BoardGit.diff(target)
    expect(result.stat).toContain("README.md")
    expect(result.stat).toContain("1 file changed")
    expect(result.files).toEqual(["?? new.txt"])
  })
})
