import { describe, expect, test } from "bun:test"
import type { McpServer } from "../src/contract.js"
import { antigravity, claude, codex, gemini, grok } from "../src/connector/index.js"
import { CONTINUE_NOTE } from "../src/connector/gemini.js"

const base = { cwd: "/work/wt", env: {}, prompt: "fix the bug" }
const mcp: McpServer = { name: "lever", command: "/opt/lever/bin/lever", args: ["board", "mcp", "--home", "/h/.lever"], env: {} }

describe("claude argv", () => {
  test("fresh run", () => {
    expect(claude.argv(base)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--", "fix the bug"])
  })
  test("model and resume", () => {
    const argv = claude.argv({ ...base, model: "opus", resumeSessionId: "sess-1" })
    expect(argv).toContain("--resume")
    expect(argv[argv.indexOf("--resume") + 1]).toBe("sess-1")
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus")
    expect(argv.at(-1)).toBe("fix the bug")
  })
  test("a prompt starting with - comes after --", () => {
    const argv = claude.argv({ ...base, prompt: "--help me" })
    expect(argv.slice(-2)).toEqual(["--", "--help me"])
  })
  test("the board's MCP config file goes right before --, and only when there is one", () => {
    expect(claude.argv({ ...base, mcp: { ...mcp, configFile: "/h/.lever/runs/run_1.mcp.json" } }).slice(-4)).toEqual([
      "--mcp-config",
      "/h/.lever/runs/run_1.mcp.json",
      "--",
      "fix the bug",
    ])
    expect(claude.argv({ ...base, mcp })).not.toContain("--mcp-config")
    expect(claude.argv({ ...base, mcp: { ...mcp, configFile: "/c.json" } })).not.toContain("--strict-mcp-config")
  })
})

describe("codex argv", () => {
  test("fresh run", () => {
    expect(codex.argv(base)).toEqual(["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "-C", "/work/wt", "--", "fix the bug"])
  })
  test("resume uses `exec resume <id>`", () => {
    const argv = codex.argv({ ...base, resumeSessionId: "thread-1", model: "gpt-5" })
    expect(argv.slice(0, 2)).toEqual(["exec", "resume"])
    expect(argv).not.toContain("-C")
    expect(argv.slice(-3)).toEqual(["thread-1", "--", "fix the bug"])
    expect(argv[argv.indexOf("--model") + 1]).toBe("gpt-5")
  })
  test("a prompt starting with - comes after --", () => {
    expect(codex.argv({ ...base, prompt: "-rf" }).slice(-2)).toEqual(["--", "-rf"])
    expect(codex.argv({ ...base, prompt: "-rf", resumeSessionId: "t" }).slice(-2)).toEqual(["--", "-rf"])
  })
  test("the board's MCP server as -c overrides, on fresh and resumed runs", () => {
    const overrides = [
      "-c",
      'mcp_servers.lever.command="/opt/lever/bin/lever"',
      "-c",
      'mcp_servers.lever.args=["board","mcp","--home","/h/.lever"]',
    ]
    expect(codex.argv({ ...base, mcp }).slice(0, 6)).toEqual(["exec", ...overrides, "--json"])
    expect(codex.argv({ ...base, mcp, resumeSessionId: "t" }).slice(0, 7)).toEqual(["exec", "resume", ...overrides, "--json"])
  })
  test("override values are TOML strings, whatever the path holds", () => {
    const awkward = { ...mcp, command: '/opt/le ver/"q"/back\\slash', args: ["C:\\Users\\me", "tab\there"], env: { LEVER_X: 'a "b"' } }
    expect(codex.argv({ ...base, mcp: awkward }).slice(1, 7)).toEqual([
      "-c",
      'mcp_servers.lever.command="/opt/le ver/\\"q\\"/back\\\\slash"',
      "-c",
      'mcp_servers.lever.args=["C:\\\\Users\\\\me","tab\\there"]',
      "-c",
      'mcp_servers.lever.env={"LEVER_X"="a \\"b\\""}',
    ])
  })
})

describe("gemini argv", () => {
  test("fresh run", () => {
    expect(gemini.argv(base)).toEqual(["--skip-trust", "--approval-mode", "yolo", "-o", "stream-json", "--prompt=fix the bug"])
  })
  test("follow-up starts a fresh session with a continue note", () => {
    const argv = gemini.argv({ ...base, resumeSessionId: "ignored" })
    expect(argv).not.toContain("--resume")
    expect(argv.at(-1)).toBe(`--prompt=${CONTINUE_NOTE}fix the bug`)
  })
  test("model, and a prompt starting with - is bound to --prompt=", () => {
    const argv = gemini.argv({ ...base, prompt: "-x", model: "gemini-3-pro" })
    expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-3-pro")
    expect(argv.at(-1)).toBe("--prompt=-x")
  })
})

describe("grok argv", () => {
  test("fresh run", () => {
    expect(grok.argv(base)).toEqual(["--single=fix the bug", "--output-format", "stream-json", "--always-approve"])
  })
  test("model and resume", () => {
    const argv = grok.argv({ ...base, model: "grok-4.7", resumeSessionId: "s-1" })
    expect(argv).toContain("--resume=s-1")
    expect(argv).toContain("--model=grok-4.7")
  })
  test("a prompt starting with - is bound to --single=", () => {
    expect(grok.argv({ ...base, prompt: "-p" })[0]).toBe("--single=-p")
  })
})

describe("antigravity argv", () => {
  test("fresh run", () => {
    expect(antigravity.argv(base)).toEqual(["--print=fix the bug", "--output-format", "stream-json", "--dangerously-skip-permissions"])
  })
  test("model and resume by conversation id", () => {
    const argv = antigravity.argv({ ...base, model: "gemini-3.1-pro-preview", resumeSessionId: "conversation-1" })
    expect(argv).toContain("--model=gemini-3.1-pro-preview")
    expect(argv).toContain("--conversation=conversation-1")
    expect(argv[0]).toBe("--print=fix the bug")
  })
  test("a prompt starting with - is bound to --print=", () => {
    // Measured on agy 1.6.1: `--print=--help me` reaches the model as `--help me`.
    expect(antigravity.argv({ ...base, prompt: "--help me" })[0]).toBe("--print=--help me")
  })
})

describe("antigravity mcpRegister", () => {
  const server: McpServer = {
    name: "lever",
    command: "/Applications/Lever App.app/Contents/MacOS/lever",
    args: ["board", "mcp", "--flag-like"],
    env: { LEVER_HOME: "/Users/me/Library/Application Support/Lever Home", LEVER_AGENT_SOCKET: "/tmp/lv-x/agent.sock" },
  }
  test("flags before the name, `--` before the command, one -e per variable", () => {
    // Run as-is against agy 1.6.1 with an empty HOME: "Added MCP server "lever" (stdio)", and mcp_config.json held
    // exactly this command, args and env.
    expect(antigravity.mcpRegister?.(server)).toEqual([
      "mcp",
      "add",
      "-e",
      "LEVER_HOME=/Users/me/Library/Application Support/Lever Home",
      "-e",
      "LEVER_AGENT_SOCKET=/tmp/lv-x/agent.sock",
      "lever",
      "--",
      "/Applications/Lever App.app/Contents/MacOS/lever",
      "board",
      "mcp",
      "--flag-like",
    ])
  })
  test("no env, no -e", () => {
    expect(antigravity.mcpRegister?.({ ...server, env: {}, args: [] })).toEqual(["mcp", "add", "lever", "--", server.command])
  })
})

describe("mcpRegister", () => {
  test("Gemini and Grok add the board as a user-scope stdio server; env flags come after the positionals", () => {
    const withEnv = { ...mcp, env: { LEVER_HOME: "/h/.lever" } }
    for (const connector of [gemini, grok]) {
      expect(connector.mcpRegister?.(mcp)).toEqual(["mcp", "add", "-s", "user", "lever", "/opt/lever/bin/lever", "--", "board", "mcp", "--home", "/h/.lever"])
      expect(connector.mcpRegister?.(withEnv).slice(5, 9)).toEqual(["/opt/lever/bin/lever", "-e", "LEVER_HOME=/h/.lever", "--"])
    }
  })
  test("Claude Code and Codex take the server per run instead", () => {
    expect(claude.mcpRegister).toBeUndefined()
    expect(codex.mcpRegister).toBeUndefined()
  })
})

test("ids, providers and kinds", () => {
  expect([claude, codex, gemini, antigravity, grok].map((c) => [c.id, c.provider, c.bin, [...c.kinds]])).toEqual([
    ["claude-code", "anthropic", "claude", ["subscription", "api_key"]],
    ["codex", "openai", "codex", ["subscription", "api_key"]],
    ["gemini", "google", "gemini", ["api_key"]],
    // Google subscriptions run Antigravity; Google keys run Gemini CLI.
    ["antigravity", "google", "agy", ["subscription"]],
    ["grok", "xai", "grok", ["subscription", "api_key"]],
  ])
})
