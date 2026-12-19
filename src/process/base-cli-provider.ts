import { type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Logger } from "../utils/logger.js";
import type { PromptMessage } from "../server/protocol.js";

export type RunOptions = Omit<PromptMessage, "type" | "provider">;

export interface RunHandlers {
  onChunk: (content: string, requestId: string, thinking?: boolean) => void;
  onComplete: (requestId: string) => void;
  onError: (message: string, requestId: string) => void;
}

export interface Runner {
  run(options: RunOptions, handlers: RunHandlers): void;
  kill(): void;
  dispose(): void;
}

export type RunnerFactory = (log: Logger) => Runner;

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
export const MCP_TOOL_TIMEOUT_SECONDS = 86_400; // Room owners may need time to approve a call.

/**
 * Abstract base for CLI-based providers (Claude, Codex).
 * Handles the shared mechanics: timeout, stderr capture, kill, dispose,
 * and close/error events.
 *
 * Subclasses implement:
 *   - spawnProcess(): spawn the child process and write to stdin
 *   - parseStreamLine(): parse a single line of CLI output
 */
export abstract class BaseCliProvider implements Runner {
  private active: { proc: ChildProcess; finish: () => boolean } | null = null;
  private disposed = false;
  protected readonly log: Logger;
  protected readonly timeoutMs: number;

  constructor(log: Logger, timeoutMs?: number) {
    this.log = log;
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  protected get process(): ChildProcess | null {
    return this.active?.proc ?? null;
  }

  get isRunning(): boolean {
    return this.process !== null;
  }

  run(options: RunOptions, handlers: RunHandlers): void {
    if (this.disposed) {
      handlers.onError("Runner has been disposed", options.requestId);
      return;
    }

    this.kill();

    const { requestId } = options;

    // Subclass spawns the process and writes to stdin
    const proc = this.spawnProcess(options, handlers);
    if (!proc) return; // subclass already called handlers.onError

    // A cancelled child can emit both error and close after the next prompt starts.
    let timeout: NodeJS.Timeout | undefined;
    const finish = () => {
      if (this.process !== proc) return false;
      this.active = null;
      clearTimeout(timeout);
      this.onProcessExit(options);
      return true;
    };
    this.active = { proc, finish };

    if (this.timeoutMs > 0) {
      timeout = setTimeout(() => {
        if (this.process !== proc) return;
        this.log.warn({ requestId }, "Process timed out");
        this.kill();
        handlers.onError("Process timed out. Increase --timeout or set it to 0 and retry.", requestId);
      }, this.timeoutMs);
    }

    // Parse stdout line by line
    if (proc.stdout) {
      const rl = createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        if (this.process === proc) this.parseStreamLine(line, handlers, requestId);
      });
    }

    // Capture stderr
    if (proc.stderr) {
      const stderrRl = createInterface({ input: proc.stderr });
      stderrRl.on("line", (line) => {
        // CLI diagnostics can echo configuration arguments, including MCP credentials.
        if (options.mcpServers === undefined && line.trim()) {
          this.log.warn({ requestId, stderr: line }, "stderr");
        }
      });
    }

    // If startup fails, leave the request for the error handler even if close arrives first.
    let spawned = false;
    proc.once("spawn", () => {
      spawned = true;
    });

    // stdout can still deliver buffered lines after exit. Keep this child active until close.
    proc.on("close", (exitCode, signal) => {
      if (!spawned || !finish()) return;

      if (exitCode === 0) {
        this.log.info({ requestId }, "Process completed successfully");
        handlers.onComplete(requestId);
      } else {
        const reason = exitCode !== null
          ? `CLI exited with code ${exitCode}`
          : `CLI killed by signal ${signal ?? "unknown"}`;
        this.log.warn({ requestId, exitCode, signal }, reason);
        handlers.onError(reason, requestId);
      }
    });

    proc.on("error", (err) => {
      if (!finish()) return;
      // Spawn errors can include the entire argument vector in spawnargs.
      this.log.error({ requestId, message: err.message }, "Process error");
      handlers.onError(err.message, requestId);
    });
  }

  kill(): void {
    if (!this.active) return;
    const { proc, finish } = this.active;
    finish();
    this.log.debug({ pid: proc.pid }, "Killing process");
    try {
      proc.kill();
    } catch {
      // Process may already be dead
    }
  }

  dispose(): void {
    this.disposed = true;
    this.kill();
  }

  /**
   * Spawn the child process and write prompt to stdin.
   * Return the ChildProcess on success, or null after calling handlers.onError.
   */
  protected abstract spawnProcess(options: RunOptions, handlers: RunHandlers): ChildProcess | null;

  /**
   * Parse a single line of stdout output and call handlers as appropriate.
   */
  protected abstract parseStreamLine(line: string, handlers: RunHandlers, requestId: string): void;

  /**
   * Called once on close, error or cancellation. Subclasses can override to do cleanup
   * (e.g. Codex runner deletes temp image files).
   */
  protected onProcessExit(_options: RunOptions): void {
    // no-op by default
  }
}
