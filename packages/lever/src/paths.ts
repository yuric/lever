/**
 * Lever's on-disk layout. Everything lives under LEVER_HOME (default `~/.lever`), apart from OpenCode's own data.
 *
 *   <home>/credentials.json            credential metadata (no secrets)              — credential/**
 *   <home>/credentials/<id>/           one isolated CLI config dir per credential     — credential/**
 *   <home>/credentials/<id>/.lever-secret   the credential's API key or setup-token (0600) — credential/**
 *   <home>/boards/<key>.json           one board per repository                       — board/**
 *   <home>/runs/<runId>.jsonl          every RunEntry of a run, one JSON per line     — board/**
 *   <home>/worktrees/<repo>-<key6>/<card-short-id>-<slug>/   card worktrees           — board/**
 *   <home>/usage.json                  the latest usage reading per credential         — usage/**
 *   <home>/agent/                      0700: the board's agent socket(s) and agent.json — agent/**
 *   <home>/agent/agent.json            { socket, pid } of the newest live Lever server   — agent/**
 *   <home>/runs/<runId>.mcp.json       Claude Code's per-run MCP config (0600)          — agent/**
 *
 * Paths are always absolute and never contain `~`: Claude Code hashes the raw CLAUDE_CONFIG_DIR string into its
 * keychain service name, so `~/x`, `/Users/me/x` and `/Users/me/x/` are three different logins.
 */
export * as LeverPaths from "./paths.js"

import { createHash, randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"

export function home() {
  const fromEnv = process.env.LEVER_HOME
  if (!fromEnv) return path.join(os.homedir(), ".lever")
  // A quoted `LEVER_HOME="~/x"` reaches us unexpanded; read `~` as the home directory, not a folder named `~`.
  return path.resolve(fromEnv === "~" || fromEnv.startsWith("~/") ? path.join(os.homedir(), fromEnv.slice(1)) : fromEnv)
}

export const credentialsFile = () => path.join(home(), "credentials.json")
export const credentialsRoot = () => path.join(home(), "credentials")
export const credentialDir = (id: string) => path.join(credentialsRoot(), id)
export const secretFile = (id: string) => path.join(credentialDir(id), ".lever-secret")
export const boardsRoot = () => path.join(home(), "boards")
export const runsRoot = () => path.join(home(), "runs")
export const runFile = (runId: string) => path.join(runsRoot(), `${runId}.jsonl`)
export const worktreesRoot = () => path.join(home(), "worktrees")
export const usageFile = () => path.join(home(), "usage.json")
export const agentDir = () => path.join(home(), "agent")
export const agentFile = () => path.join(agentDir(), "agent.json")
export const runMcpFile = (runId: string) => path.join(runsRoot(), `${runId}.mcp.json`)

/** Stable key for a repository root: first 16 hex chars of sha256 of its absolute path. */
export const boardKey = (root: string) => createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16)
export const boardFile = (root: string) => path.join(boardsRoot(), `${boardKey(root)}.json`)

const alphabet = "abcdefghijklmnopqrstuvwxyz234567"

/** `<prefix>_` + 12 lowercase base32 chars, e.g. `cred_k3x9...`. */
export function newId(prefix: "cred" | "card" | "run") {
  const bytes = randomBytes(12)
  return `${prefix}_${Array.from(bytes, (b) => alphabet[b % 32]).join("")}`
}

/** Lowercase, non-alphanumerics to `-`, trimmed, at most 16 chars (Vibe Kanban's branch slug rule). */
export function slug(text: string) {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "")
  return s.length > 0 ? s : "task"
}
