import { describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ClaudeProvider } from "../src/process/claude-provider.js";
import { CodexProvider } from "../src/process/codex-provider.js";
import { createLogger } from "../src/utils/logger.js";
import type { RunOptions, Runner } from "../src/process/base-cli-provider.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const logger = createLogger({ level: "silent", pretty: false });
const room = {
  type: "http",
  url: "https://example.test/mcp?room=1&other=2",
  headers: { Authorization: "Bearer EXAMPLE", "X.Test": 'a"b\\c, = {}' },
} as const;
const mcpServers = { "room_1-a": room, local: { type: "http", url: "http://localhost/mcp" } } as const;

function spawnRequest(runner: Runner, options: Partial<RunOptions> = {}, threadId?: string) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), stdin: new PassThrough() });
  const onError = vi.fn();
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  runner.run({ requestId: "r1", prompt: "hello", ...options }, { onChunk: vi.fn(), onComplete: vi.fn(), onError });
  child.emit("spawn");
  child.emit("exit", 0, null);
  if (threadId) stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\n");
  child.emit("close", 0, null);
  expect(onError).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  const [, args, settings] = vi.mocked(spawn).mock.calls[0]!;
  vi.mocked(spawn).mockClear();
  return {
    args,
    toolTimeout: settings.env?.["MCP_TOOL_TIMEOUT"],
    idleTimeout: settings.env?.["CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"],
  };
}

function run(...params: Parameters<typeof spawnRequest>) {
  return spawnRequest(...params).args;
}

describe("streaming print arguments", () => {
  const base = ["--print", "--verbose", "--output-format", "stream-json"];

  it("sets both child timeouts only for requests with an MCP configuration", () => {
    const runner = new ClaudeProvider({ logger });
    const timeouts = { toolTimeout: "86400000", idleTimeout: "86400000" };
    expect(spawnRequest(runner, { mcpServers })).toMatchObject(timeouts);
    expect(spawnRequest(runner, { mcpServers: {} })).toMatchObject(timeouts);
    expect(spawnRequest(runner, { tools: [] })).toMatchObject({ toolTimeout: undefined, idleTimeout: undefined });
  });

  it("keeps omitted options distinct from empty selections", () => {
    const runner = new ClaudeProvider({ logger });
    expect(run(runner)).toEqual([...base, "-"]);
    expect(run(runner, { mcpServers: {} })).toEqual([
      ...base, "--mcp-config", '{"mcpServers":{}}', "--strict-mcp-config", "-",
    ]);
    expect(run(runner, { tools: [] })).toEqual([...base, "--tools", "", "--strict-mcp-config", "-"]);
  });

  it("uses the requested names unchanged without an operator allowlist", () => {
    const runner = new ClaudeProvider({ logger });
    expect(run(runner, { tools: ["Read", "Write"] })).toEqual([...base, "--tools", "Read,Write", "-"]);
  });

  it.each(["", "Bash"])("keeps built-ins disabled when no requested name matches %j", (tools) => {
    const runner = new ClaudeProvider({ logger, tools });
    expect(run(runner, { tools: ["Read"] })).toEqual([...base, "--tools", "", "--strict-mcp-config", "-"]);
  });

  it("narrows the operator allowlist for one request, including on continuation", () => {
    const runner = new ClaudeProvider({ logger, tools: "Bash, Read", maxTurns: 3 });
    const args = [...base, "--max-turns", "3", "--tools"];
    expect(run(runner, { tools: ["Read", "Write"] })).toEqual([...args, "Read", "-"]);
    expect(run(runner, { tools: [], mcpServers, projectId: "room" })).toEqual([
      ...args, "", "--allowedTools", "mcp__room_1-a__*,mcp__local__*",
      "--mcp-config", JSON.stringify({ mcpServers }), "--strict-mcp-config", "--continue", "-",
    ]);
    expect(run(runner)).toEqual([...args, "Bash, Read", "-"]);
  });
});

describe("exec arguments", () => {
  const base = ["--json", "--skip-git-repo-check"];
  const isolated = ["--ignore-user-config", "--strict-config"];
  const defaults = ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="on-request"'];
  const restricted = [
    "-c", 'permissions.bridge.filesystem={":minimal"="read"}',
    "-c", 'default_permissions="bridge"',
    "-c", 'approval_policy="never"',
    "-c", "project_doc_max_bytes=0",
    "-c", "features.shell_tool=false",
    "-c", "features.view_image=false",
    "-c", "features.multi_agent=false",
    "-c", "features.goals=false",
    "-c", "features.apps=false",
    "-c", "features.plugins=false",
    "-c", 'web_search="disabled"',
  ];
  const servers = [
    "-c", "mcp_servers={}",
    "-c", 'mcp_servers.room_1-a.url="https://example.test/mcp?room=1&other=2"',
    "-c", "mcp_servers.room_1-a.tool_timeout_sec=86400",
    "-c", 'mcp_servers.room_1-a.default_tools_approval_mode="approve"',
    "-c", String.raw`mcp_servers.room_1-a.http_headers={"Authorization"="Bearer EXAMPLE","X.Test"="a\"b\\c, = {}"}`,
    "-c", 'mcp_servers.local.url="http://localhost/mcp"',
    "-c", "mcp_servers.local.tool_timeout_sec=86400",
    "-c", 'mcp_servers.local.default_tools_approval_mode="approve"',
  ];

  it("quotes TOML values and keys and keeps MCP independent from tool selection", () => {
    const runner = new CodexProvider({ logger });
    expect(run(runner, { mcpServers })).toEqual(["exec", ...base, ...isolated, ...defaults, ...servers, "-"]);
    expect(run(runner, { tools: [] })).toEqual(["exec", ...base, ...isolated, ...restricted, "-"]);
    expect(run(runner)).toEqual(["exec", ...base, ...defaults, "-"]);
  });

  it("rebuilds restrictions and servers for a resumed thread", () => {
    const runner = new CodexProvider({ logger });
    const options = { projectId: "room", tools: [], mcpServers };
    expect(run(runner, options, "thread-1")).toEqual([
      "exec", ...base, ...isolated, ...restricted, ...servers, "-",
    ]);
    expect(run(runner, { ...options, mcpServers: {} })).toEqual([
      "exec", "resume", "thread-1", ...base, ...isolated, ...restricted, "-c", "mcp_servers={}", "-",
    ]);
    expect(run(runner, options)).toEqual([
      "exec", "resume", "thread-1", ...base, ...isolated, ...restricted, ...servers, "-",
    ]);
  });

  it("rejects unsupported named allowlists before spawning", () => {
    const onError = vi.fn();
    new CodexProvider({ logger }).run(
      { requestId: "r1", prompt: "hi", tools: ["Read"] },
      { onChunk: vi.fn(), onComplete: vi.fn(), onError },
    );
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("tools: []"), "r1");
    expect(spawn).not.toHaveBeenCalled();
  });
});
