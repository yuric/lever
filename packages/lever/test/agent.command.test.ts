import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { AgentCommand } from "../src/agent/command.js"
import { isolatedHome, tempDir } from "./fixtures/board/helpers.js"

const home = isolatedHome()

describe("agent command", () => {
  test("a compiled Lever runs itself; bun and node run the entry script", async () => {
    const cwd = await tempDir("lever-cwd-")
    expect(AgentCommand.server({ execPath: "/opt/lever/bin/lever", entry: "/$bunfs/root/lever", cwd })).toEqual({
      name: "lever",
      command: "/opt/lever/bin/lever",
      args: ["board", "mcp", "--home", home.home],
      env: {},
    })
    expect(AgentCommand.server({ execPath: "/usr/bin/node", entry: "/src/lever/cli.js", cwd }).args).toEqual([
      "/src/lever/cli.js",
      "board",
      "mcp",
      "--home",
      home.home,
    ])
    expect(AgentCommand.server({ execPath: "/bin/bun", entry: "/src/cli/src/index.ts", cwd }).args).toEqual([
      "/src/cli/src/index.ts",
      "board",
      "mcp",
      "--home",
      home.home,
    ])
  })

  test("in dev, bun gets the bunfig of the folder this server started in, since agents start it elsewhere", async () => {
    const cwd = await tempDir("lever-cli-")
    await Bun.write(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
    expect(AgentCommand.server({ execPath: "/bin/bun", entry: "src/index.ts", cwd }).args).toEqual([
      `--config=${path.join(cwd, "bunfig.toml")}`,
      path.resolve("src/index.ts"),
      "board",
      "mcp",
      "--home",
      home.home,
    ])
  })

  test("writes Claude Code's per-run config owner-only, and never over an existing file", async () => {
    const file = path.join(home.home, "runs", "run_1.mcp.json")
    const mcp = { name: "lever" as const, command: "/opt/lever/bin/lever", args: ["board", "mcp", "--home", home.home], env: {} }
    await AgentCommand.writeConfig(file, mcp)
    expect(await Bun.file(file).json()).toEqual({ mcpServers: { lever: { command: mcp.command, args: mcp.args, env: {} } } })
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    await expect(AgentCommand.writeConfig(file, mcp)).rejects.toThrow()
  })
})
