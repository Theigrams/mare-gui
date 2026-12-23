import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  TerminalChunkEvent,
  TerminalExitEvent,
} from "@mare-gui/contracts";

export interface TerminalRunCallbacks {
  onChunk: (ev: TerminalChunkEvent) => void;
  onExit: (ev: TerminalExitEvent) => void;
}

export interface WorkspaceTerminalRunnerOptions {
  /** Maximum concurrent running commands (default: 4). */
  maxConcurrentRuns?: number;
  /** Maximum combined stdout+stderr bytes per run before truncating & killing (default: 2 MiB). */
  maxOutputBytes?: number;
  /** Grace period after SIGTERM before escalating to SIGKILL (default: 1500 ms). */
  killGraceMs?: number;
}

interface ActiveRun {
  runId: string;
  child: ChildProcess;
  detachedGroup: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  killTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_500;
const MAX_COMMAND_CHARS = 16 * 1024;

function resolvePosixShell(): string {
  const candidate = process.env.SHELL?.trim();
  if (candidate && existsSync(candidate)) {
    return candidate;
  }
  if (existsSync("/bin/zsh")) return "/bin/zsh";
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function resolveShellInvocation(command: string): {
  file: string;
  args: string[];
} {
  if (process.platform === "win32") {
    return {
      file: process.env.ComSpec?.trim() || "cmd.exe",
      args: ["/d", "/s", "/c", command],
    };
  }
  return {
    file: resolvePosixShell(),
    args: ["-lc", command],
  };
}

function sendProcessSignal(
  child: ChildProcess,
  detachedGroup: boolean,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (detachedGroup && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if process group no longer exists.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Bounded, zero-orphan workspace command runner shared by Electron Main and the Web Gateway.
 * Streams ANSI-enabled stdout/stderr chunks and tears down full process groups on kill/dispose.
 */
export class WorkspaceTerminalRunner {
  private readonly maxConcurrentRuns: number;
  private readonly maxOutputBytes: number;
  private readonly killGraceMs: number;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(options: WorkspaceTerminalRunnerOptions = {}) {
    this.maxConcurrentRuns =
      options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  getActiveCount(): number {
    return this.activeRuns.size;
  }

  async runCommand(
    cwd: string,
    command: string,
    callbacks: TerminalRunCallbacks,
  ): Promise<{ runId: string }> {
    if (typeof command !== "string" || command.trim().length === 0) {
      throw new Error("Command must be a non-empty string");
    }
    if (command.length > MAX_COMMAND_CHARS) {
      throw new Error(
        `Command exceeds maximum length of ${MAX_COMMAND_CHARS} characters`,
      );
    }
    if (typeof cwd !== "string" || cwd.trim().length === 0) {
      throw new Error("Working directory (cwd) must be a non-empty string");
    }

    const resolvedCwd = path.resolve(cwd);
    let cwdStat;
    try {
      cwdStat = await stat(resolvedCwd);
    } catch {
      throw new Error(`Working directory does not exist: ${resolvedCwd}`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolvedCwd}`);
    }

    if (this.activeRuns.size >= this.maxConcurrentRuns) {
      throw new Error(
        `Too many concurrent terminal commands (limit: ${this.maxConcurrentRuns})`,
      );
    }

    const runId = randomUUID();
    const { file, args } = resolveShellInvocation(command);
    const detachedGroup = process.platform !== "win32";

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      CLICOLOR: "1",
      CLICOLOR_FORCE: "1",
      FORCE_COLOR: "1",
    };
    delete childEnv.NO_COLOR;

    const child = spawn(file, args, {
      cwd: resolvedCwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: detachedGroup,
      windowsHide: true,
      env: childEnv,
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const run: ActiveRun = {
      runId,
      child,
      detachedGroup,
      exited: false,
      exitPromise,
      killTimer: null,
    };
    this.activeRuns.set(runId, run);

    let totalBytes = 0;
    let truncated = false;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const emitChunkSafe = (
      stream: "stdout" | "stderr" | "system",
      data: string,
    ) => {
      if (!data) return;
      try {
        callbacks.onChunk({ runId, stream, data });
      } catch {
        // Never allow subscriber errors to crash runner teardown.
      }
    };

    const handleStreamData = (
      stream: "stdout" | "stderr",
      decoder: StringDecoder,
      chunk: Buffer,
    ) => {
      if (truncated || run.exited) return;
      const remaining = this.maxOutputBytes - totalBytes;
      if (chunk.byteLength <= remaining) {
        totalBytes += chunk.byteLength;
        const text = decoder.write(chunk);
        emitChunkSafe(stream, text);
        return;
      }

      truncated = true;
      if (remaining > 0) {
        totalBytes += remaining;
        const prefix = decoder.write(chunk.subarray(0, remaining));
        const flushed = decoder.end();
        emitChunkSafe(stream, prefix + flushed);
      }
      const limitLabel =
        this.maxOutputBytes >= 1024 * 1024
          ? `${(this.maxOutputBytes / (1024 * 1024)).toFixed(0)} MiB`
          : `${this.maxOutputBytes} bytes`;
      emitChunkSafe(
        "system",
        `\n[Output truncated at ${limitLabel}; terminating command]\n`,
      );
      void this.killCommand(runId);
    };

    const finalize = (exitCode: number | null, signal: string | null) => {
      if (run.exited) return;
      run.exited = true;
      if (run.killTimer !== null) {
        clearTimeout(run.killTimer);
        run.killTimer = null;
      }
      this.activeRuns.delete(runId);

      if (!truncated) {
        emitChunkSafe("stdout", stdoutDecoder.end());
        emitChunkSafe("stderr", stderrDecoder.end());
      }

      try {
        callbacks.onExit({ runId, exitCode, signal });
      } catch {
        // Ignore callback exceptions.
      }
      resolveExit();
    };

    child.stdout?.on("data", (buf: Buffer) => {
      handleStreamData("stdout", stdoutDecoder, buf);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      handleStreamData("stderr", stderrDecoder, buf);
    });

    child.once("error", (err) => {
      emitChunkSafe("stderr", `Failed to start shell: ${err.message}\n`);
      finalize(127, null);
    });

    child.once("close", (code, signal) => {
      finalize(code, signal);
    });

    return { runId };
  }

  async killCommand(runId: string): Promise<void> {
    const run = this.activeRuns.get(runId);
    if (!run || run.exited) return;

    sendProcessSignal(run.child, run.detachedGroup, "SIGTERM");

    if (run.killTimer === null) {
      run.killTimer = setTimeout(() => {
        run.killTimer = null;
        if (!run.exited) {
          sendProcessSignal(run.child, run.detachedGroup, "SIGKILL");
        }
      }, this.killGraceMs);
      run.killTimer.unref?.();
    }

    await Promise.race([
      run.exitPromise,
      new Promise<void>((resolve) => {
        const waitTimer = setTimeout(resolve, this.killGraceMs + 500);
        waitTimer.unref?.();
      }),
    ]);
  }

  async disposeAll(): Promise<void> {
    const ids = Array.from(this.activeRuns.keys());
    if (ids.length === 0) return;
    await Promise.all(ids.map((id) => this.killCommand(id)));
  }
}
