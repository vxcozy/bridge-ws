import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter, once } from "node:events";
import { Readable } from "node:stream";
import { type ChildProcess } from "node:child_process";
import { BaseCliProvider, type RunOptions, type RunHandlers } from "../src/process/base-cli-provider.js";
import { createLogger } from "../src/utils/logger.js";

// Minimal mock ChildProcess — stdout/stderr must be proper Readables for createInterface
function makeMockProcess(): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdin = { write: vi.fn(), end: vi.fn() };
  Object.assign(proc, { stdout, stderr, stdin, pid: 1234, kill: vi.fn() });
  return proc;
}

async function emitStderrLine(proc: ChildProcess, line: string) {
  const stderr = proc.stderr!;
  const drained = once(stderr, "end");
  stderr.push(line + "\n");
  stderr.push(null);
  await drained;
}

// Concrete subclass for testing
class TestProvider extends BaseCliProvider {
  spawnCalled = false;
  linesToEmit: string[] = [];
  failSpawn = false;

  protected spawnProcess(options: RunOptions, handlers: RunHandlers): ChildProcess | null {
    this.spawnCalled = true;
    if (this.failSpawn) {
      handlers.onError("spawn failed", options.requestId);
      return null;
    }
    return makeMockProcess();
  }

  protected parseStreamLine(line: string, handlers: RunHandlers, requestId: string): void {
    if (line === "CHUNK:hello") handlers.onChunk("hello", requestId);
    if (line === "ERROR:oops") handlers.onError("oops", requestId);
  }

  // Expose internal process for testing
  getProcess(): ChildProcess | null { return this.process; }
}

const log = createLogger({ level: "silent", pretty: false });

describe("BaseCliProvider", () => {
  let provider: TestProvider;
  let handlers: RunHandlers;
  const onChunk = vi.fn();
  const onComplete = vi.fn();
  const onError = vi.fn();

  beforeEach(() => {
    provider = new TestProvider(log, 5000);
    onChunk.mockReset();
    onComplete.mockReset();
    onError.mockReset();
    handlers = { onChunk, onComplete, onError };
  });

  it("calls spawnProcess on run()", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    expect(provider.spawnCalled).toBe(true);
  });

  it("calls onError immediately if spawn fails", () => {
    provider.failSpawn = true;
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    expect(onError).toHaveBeenCalledWith("spawn failed", "r1");
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each(["close", "error"])("reports the missing CLI when %s arrives first", (first) => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    const error = new Error("spawn missing-cli ENOENT");

    if (first === "close") proc.emit("close", -2, null);
    proc.emit("error", error);
    if (first === "error") proc.emit("close", -2, null);

    expect(onError).toHaveBeenCalledExactlyOnceWith(error.message, "r1");
    expect(onComplete).not.toHaveBeenCalled();
    expect(provider.isRunning).toBe(false);
  });

  it("logs stderr lines when no MCP servers are supplied", async () => {
    const warn = vi.spyOn(log, "warn");
    try {
      provider.run({ prompt: "hi", requestId: "r1" }, handlers);
      const proc = provider.getProcess()!;
      proc.emit("spawn");
      await emitStderrLine(proc, "diagnostic line");
      proc.emit("close", 0, null);
      expect(warn).toHaveBeenCalledWith({ requestId: "r1", stderr: "diagnostic line" }, "stderr");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps MCP headers out of stderr logs and spawn error metadata", async () => {
    const warn = vi.spyOn(log, "warn");
    const error = vi.spyOn(log, "error");
    try {
      const mcpServers = {
        room: { type: "http" as const, url: "https://example.test/mcp", headers: { X: "private-value" } },
      };
      provider.run({ prompt: "hi", requestId: "r1", mcpServers }, handlers);
      const proc = provider.getProcess()!;
      await emitStderrLine(proc, JSON.stringify(mcpServers));
      proc.emit("error", Object.assign(new Error("spawn ENOENT"), { spawnargs: [JSON.stringify(mcpServers)] }));
      expect(onError).toHaveBeenCalledWith("spawn ENOENT", "r1");
      expect(error).toHaveBeenCalled();
      expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toContain("private-value");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("calls onError if disposed", () => {
    provider.dispose();
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    expect(onError).toHaveBeenCalledWith("Runner has been disposed", "r1");
  });

  it("calls onComplete on exit code 0", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    proc.emit("close", 0, null);
    expect(onComplete).toHaveBeenCalledWith("r1");
    expect(onError).not.toHaveBeenCalled();
  });

  it("delivers a final unterminated line before completion when stdout drains after exit", async () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    const stdout = proc.stdout!;
    const drained = once(stdout, "end");
    stdout.push("CHUNK:hello");
    proc.emit("exit", 0, null);
    stdout.push(null);
    await drained;

    expect(onChunk).toHaveBeenCalledWith("hello", "r1");
    expect(onComplete).not.toHaveBeenCalled();
    proc.emit("close", 0, null);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith("r1");
    expect(onError).not.toHaveBeenCalled();
  });

  it("calls onError on non-zero exit code", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    proc.emit("close", 1, null);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("code 1"), "r1");
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("reports only the exit code when MCP is configured", () => {
    provider.run({ prompt: "hi", requestId: "r1", mcpServers: {} }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    proc.emit("close", 2, null);
    expect(onError).toHaveBeenCalledWith("CLI exited with code 2", "r1");
  });

  it("does not double-fire handlers (error + close both fire)", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    proc.emit("error", new Error("boom"));
    proc.emit("close", 1, null);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("disables the process deadline at zero and still allows completion", () => {
    vi.useFakeTimers();
    try {
      provider = new TestProvider(log, 0);
      provider.run({ prompt: "hi", requestId: "r1" }, handlers);
      const proc = provider.getProcess()!;
      proc.emit("spawn");
      vi.advanceTimersByTime(86_400_000);
      expect(proc.kill).not.toHaveBeenCalled();
      proc.emit("close", 0, null);
      expect(onComplete).toHaveBeenCalledWith("r1");
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the default five-minute deadline after a cancelled process exits", () => {
    vi.useFakeTimers();
    try {
      provider = new TestProvider(log);
      provider.run({ prompt: "first", requestId: "r1" }, handlers);
      const first = provider.getProcess()!;
      first.emit("spawn");
      provider.kill();
      provider.run({ prompt: "second", requestId: "r2" }, handlers);
      const second = provider.getProcess()!;
      second.emit("spawn");
      first.emit("exit", null, "SIGTERM");
      first.emit("close", null, "SIGTERM");
      vi.advanceTimersByTime(299_999);
      expect(second.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(second.kill).toHaveBeenCalledTimes(1);
      second.emit("close", null, "SIGTERM");
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("timed out"), "r2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("kill() terminates and releases the process", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    provider.kill();
    expect((proc.kill as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    expect(provider.getProcess()).toBeNull();
  });

  it.each(["exit", "error"])("can cancel the next prompt after a late %s from the first", async (event) => {
    provider.run({ prompt: "first", requestId: "r1" }, handlers);
    const first = provider.getProcess()!;
    first.emit("spawn");
    provider.kill();
    provider.run({ prompt: "second", requestId: "r2" }, handlers);
    const second = provider.getProcess()!;
    second.emit("spawn");

    if (event === "error") first.emit("error", new Error("late error"));
    first.emit("exit", null, "SIGTERM");
    const drained = once(first.stdout!, "end");
    first.stdout!.push("CHUNK:hello\n");
    first.stdout!.push(null);
    await drained;
    first.emit("close", null, "SIGTERM");
    provider.kill();
    second.emit("close", null, "SIGTERM");

    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(second.kill).toHaveBeenCalledTimes(1);
    expect(onChunk).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("killed process exit does not call onComplete or onError", () => {
    provider.run({ prompt: "hi", requestId: "r1" }, handlers);
    const proc = provider.getProcess()!;
    proc.emit("spawn");
    provider.kill();
    proc.emit("close", 0, null);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
