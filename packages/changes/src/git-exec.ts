import { execFile } from "node:child_process";

export type ExecFileFn = typeof execFile;

/**
 * Thrown when spawning or waiting on `git` fails at the OS/signal layer
 * (e.g. `ENOENT`, `EAGAIN`, `EACCES`, `EMFILE`, or signal termination),
 * never coercing such failures into a synthetic numeric exit code.
 */
export class GitExecError extends Error {
  readonly code?: string;
  readonly signal?: NodeJS.Signals | null;
  override readonly cause?: unknown;

  constructor(
    message: string,
    details?: {
      code?: string;
      signal?: NodeJS.Signals | null;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "GitExecError";
    this.code = details?.code;
    this.signal = details?.signal;
    this.cause = details?.cause;
  }
}

export interface GitExecOptions {
  cwd: string;
  gitBin?: string;
  maxBuffer?: number;
  timeoutMs?: number;
  /** Additional `-c key=val` pairs injected before the git subcommand. */
  extraConfigArgs?: readonly string[];
  /**
   * Omit the default `-c filter.lfs.*=` command-line overrides.
   * Used only by read-only `git config --get-regexp` inspection so command-line
   * overrides don't echo back as matched repository filter keys.
   */
  omitDefaultFilterOverrides?: boolean;
  /** Optional `execFile` override for unit testing OS/spawn error paths. */
  execFileFn?: ExecFileFn;
  /** Optional stdin payload piped to the child process (e.g. `git apply --reverse -`). */
  stdin?: string | Buffer;
  /**
   * When true, omits `--no-optional-locks` for explicit mutating operations
   * (`git reset`, `git checkout`, `git rm`, `git apply`).
   */
  allowWriteLocks?: boolean;
}

export interface GitExecResult {
  /** Numeric process exit code when git exited normally; `null` on maxBuffer or timeout. */
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  maxBufferExceeded: boolean;
  timedOut: boolean;
  signal: NodeJS.Signals | null;
}

const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Git environment variables that could redirect repository state, inject config,
 * or execute arbitrary external diff helpers if inherited from the caller.
 */
const STRIPPED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_EXTERNAL_DIFF",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
] as const;

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_PAGER = "cat";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  return env;
}

/**
 * Executes a read-only git command with fixed argv (NEVER via a shell).
 * Passes `--no-optional-locks`, `-c core.quotepath=false`, `-c core.attributesfile=/dev/null`,
 * `-c diff.external=`, `-c core.fsmonitor=false`, `-c diff.ignoreSubmodules=dirty`,
 * `-c status.submoduleSummary=false`, `-c submodule.recurse=false`, and neutralized LFS filter keys
 * while stripping dangerous `GIT_*` env overrides and disabling system/global configs.
 */
export function execGit(
  args: readonly string[],
  options: GitExecOptions,
): Promise<GitExecResult> {
  const gitBin = options.gitBin ?? "git";
  const execFileImpl = options.execFileFn ?? execFile;
  const defaultFilterArgs = options.omitDefaultFilterOverrides
    ? []
    : [
        "-c",
        "filter.lfs.clean=",
        "-c",
        "filter.lfs.smudge=",
        "-c",
        "filter.lfs.process=",
      ];

  const fullArgs = [
    ...(options.allowWriteLocks ? [] : ["--no-optional-locks"]),
    "-c",
    "core.quotepath=false",
    "-c",
    `core.attributesfile=${NULL_DEVICE}`,
    "-c",
    "core.pager=cat",
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    "-c",
    "diff.external=",
    "-c",
    "diff.submodule=short",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.ignoreSubmodules=dirty",
    "-c",
    "status.submoduleSummary=false",
    "-c",
    "submodule.recurse=false",
    ...defaultFilterArgs,
    ...(options.extraConfigArgs ?? []),
    ...args,
  ];

  return new Promise((resolve, reject) => {
    const child = execFileImpl(
      gitBin,
      fullArgs,
      {
        cwd: options.cwd,
        encoding: "buffer",
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        env: buildSanitizedGitEnv(),
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout)
          ? stdout
          : Buffer.from(stdout ?? "");
        const errBuf = Buffer.isBuffer(stderr)
          ? stderr
          : Buffer.from(stderr ?? "");

        if (!error) {
          resolve({
            exitCode: 0,
            stdout: outBuf,
            stderr: errBuf,
            maxBufferExceeded: false,
            timedOut: false,
            signal: null,
          });
          return;
        }

        const errWithCode = error as NodeJS.ErrnoException & {
          code?: string | number | null;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };

        if (errWithCode.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({
            exitCode: null,
            stdout: outBuf,
            stderr: errBuf,
            maxBufferExceeded: true,
            timedOut: false,
            signal: errWithCode.signal ?? null,
          });
          return;
        }

        if (errWithCode.killed && errWithCode.signal) {
          resolve({
            exitCode: null,
            stdout: outBuf,
            stderr: errBuf,
            maxBufferExceeded: false,
            timedOut: true,
            signal: errWithCode.signal,
          });
          return;
        }

        // Only treat an explicit numeric exit code (with no signal) as a normal process exit.
        if (typeof errWithCode.code === "number" && !errWithCode.signal) {
          resolve({
            exitCode: errWithCode.code,
            stdout: outBuf,
            stderr: errBuf,
            maxBufferExceeded: false,
            timedOut: false,
            signal: null,
          });
          return;
        }

        // Reject ALL OS/spawn errors (ENOENT, EAGAIN, EACCES, EMFILE, ...) and signaled/unknown errors.
        const errCodeStr =
          typeof errWithCode.code === "string" ? errWithCode.code : undefined;
        const signal = errWithCode.signal ?? null;
        const reason = errCodeStr ?? signal ?? "unknown error";
        reject(
          new GitExecError(
            `Git execution failed (${reason}): ${error.message || gitBin}`,
            {
              code: errCodeStr,
              signal,
              cause: error,
            },
          ),
        );
      },
    );

    if (options.stdin !== undefined && child && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when git exits before consuming full stdin
      });
      child.stdin.end(options.stdin);
    }
  });
}
