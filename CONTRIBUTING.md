# Contributing to Lever

Thanks for helping. Lever is OpenCode plus a board, worktrees, CLI connectors and credentials.

- **Lever's own code** lives in `packages/lever` (server plugin) and `packages/desktop/plugins/lever` (desktop UI).
  Changes there are the easiest to review. Read `docs/lever/PRD.md` first.
- **Upstream code** (everything else) comes from [OpenCode](https://github.com/anomalyco/opencode). Fix bugs there
  upstream when you can; Lever merges OpenCode's `dev` branch regularly, and small local diffs keep that easy.
- Branch from `main` and open PRs against `main`. Use conventional commit titles: `type(scope): summary`
  (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`).
- Before opening a PR: `cd packages/lever && bunx tsc --noEmit -p tsconfig.json && bun test`.
- Use the Bun version in the root `package.json` (`packageManager`). Older Bun versions rewrite `bun.lock`.

## Merging upstream

```bash
git remote add upstream https://github.com/anomalyco/opencode.git   # once
git fetch upstream dev
git merge upstream/dev
```

Lever changes only a few upstream files (branding, data-dir names, the built-in plugin list in
`packages/core/src/plugin/internal.ts`), so conflicts stay small.
