/**
 * Git CLI plumbing for the board: repository resolution, card worktrees and diffs.
 *
 * Worktree mechanics adapted from Vibe Kanban (Apache-2.0): `crates/worktree-manager/src/worktree_manager.rs` and
 * `crates/git/src/cli.rs`. The git CLI, not a library, owns every worktree mutation, and a failed `worktree add` is
 * retried once after pruning stale metadata and removing a leftover directory.
 */
export * as BoardGit from "./git.js"

import fs from "node:fs/promises"
import path from "node:path"
import { LeverError, type CardWorktree } from "../contract.js"
import { boardKey, slug, worktreesRoot } from "../paths.js"

export async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Never block on a credential prompt nobody can answer.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

/** A `LeverError` whose `cause` carries the detail (usually git's stderr) the RPC layer reports as `detail`. */
export function leverError(code: LeverError["code"], message: string, detail?: string) {
  const error = new LeverError(code, message)
  if (detail) error.cause = detail.trim()
  return error
}

/**
 * The repository's main worktree for any directory inside it, including a card worktree, so every worktree of one
 * repository shares one board.
 */
export async function resolveRoot(directory: string) {
  const common = await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (common.code !== 0) throw leverError("invalid", `${directory} is not inside a git repository`, common.stderr)
  const dir = common.stdout.trim()
  if (path.basename(dir) === ".git") return path.dirname(dir)
  // A submodule or a separate git dir: its common dir is not `<root>/.git`, so ask for the work tree instead.
  const top = await git(directory, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) throw leverError("invalid", `${directory} has no work tree (bare repository?)`, top.stderr)
  return top.stdout.trim()
}

/** The main worktree's current branch, or `main` when HEAD is detached or unborn. */
export async function currentBranch(root: string) {
  const head = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  const branch = head.stdout.trim()
  return head.code === 0 && branch.length > 0 ? branch : "main"
}

export async function hasCommit(root: string, ref: string) {
  return (await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0
}

/** Where a card's worktree lives and which branch it checks out. Pure. */
export function worktreeFor(root: string, card: { id: string; title: string }, base: string): CardWorktree {
  const name = `${card.id.slice(-8)}-${slug(card.title)}`
  return {
    path: path.join(worktreesRoot(), `${path.basename(root)}-${boardKey(root).slice(0, 6)}`, name),
    branch: `lever/${name}`,
    base,
  }
}

/**
 * Creates the card's worktree on a new branch cut from `target.base`, or on the existing branch when an earlier
 * worktree of the card was removed and its branch kept. A directory that already checks out the branch is adopted.
 */
export async function createWorktree(root: string, target: CardWorktree) {
  if (await checksOut(target.path, target.branch)) return target
  // The retry below deletes a leftover directory, so only ever work inside Lever's own worktrees root.
  if (!isInside(worktreesRoot(), target.path)) throw leverError("invalid", `${target.path} is outside Lever's worktrees folder`)
  await fs.mkdir(path.dirname(target.path), { recursive: true })
  const first = await addWorktree(root, target)
  if (first.code === 0) return target
  // Stale metadata or a leftover directory from an interrupted attempt. The path is Lever's own, under worktreesRoot.
  await git(root, ["worktree", "prune"])
  await fs.rm(target.path, { recursive: true, force: true })
  const second = await addWorktree(root, target)
  if (second.code === 0) return target
  throw leverError("failed", `git worktree add failed for ${target.branch}`, second.stderr || first.stderr)
}

/** Removes a card worktree Lever created. Paths outside `worktreesRoot()` are never touched. The branch is kept. */
export async function removeWorktree(root: string, worktreePath: string) {
  if (!isInside(worktreesRoot(), worktreePath)) return false
  const removed = await git(root, ["worktree", "remove", "--force", worktreePath])
  const gone = !(await exists(worktreePath))
  await git(root, ["worktree", "prune"])
  if (removed.code !== 0 && !gone) throw leverError("failed", `git worktree remove failed for ${worktreePath}`, removed.stderr)
  return true
}

/** `git diff --stat <base>...HEAD` plus the porcelain status lines of uncommitted changes. */
export async function diff(worktree: CardWorktree) {
  const [stat, status] = await Promise.all([
    git(worktree.path, ["diff", "--stat", `${worktree.base}...HEAD`]),
    git(worktree.path, ["status", "--porcelain"]),
  ])
  if (stat.code !== 0) throw leverError("failed", `git diff against ${worktree.base} failed`, stat.stderr)
  if (status.code !== 0) throw leverError("failed", "git status failed", status.stderr)
  return { stat: stat.stdout.trimEnd(), files: status.stdout.split("\n").filter((line) => line.trim().length > 0) }
}

export async function exists(file: string) {
  return fs.stat(file).then(
    () => true,
    () => false,
  )
}

async function addWorktree(root: string, target: CardWorktree) {
  const branchExists = (await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${target.branch}`])).code === 0
  return git(
    root,
    branchExists
      ? ["worktree", "add", target.path, target.branch]
      : ["worktree", "add", "-b", target.branch, target.path, target.base],
  )
}

async function checksOut(dir: string, branch: string) {
  if (!(await exists(path.join(dir, ".git")))) return false
  const head = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  return head.code === 0 && head.stdout.trim() === branch
}

function isInside(parent: string, child: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
}
