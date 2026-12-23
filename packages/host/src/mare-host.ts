import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants, readFileSync, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { syncBundledMarePlugins } from "./bundled-plugins.js";

export type MareHostLifecycleState =
  | "idle"
  | "starting"
  | "ready"
  | "stopped"
  | "error";

export interface MareHostStatus {
  state: MareHostLifecycleState;
  error: string | null;
  stderrTail: string | null;
  mareBin?: string;
}

/** Parsed startup metadata emitted on stderr by `mare --web-listen 127.0.0.1:0`. */
export interface MareBannerInfo {
  httpUrl: string;
  readyzUrl: string;
  wsUrl: string;
  tokenSource: "file" | "static";
  tokenFilePath?: string;
}

/** Fully initialized and ready `mare` host connection details (never serialized to renderers). */
export interface MareHostEndpoint extends MareBannerInfo {
  token: string;
  pid: number;
}

export interface MareHostOptions {
  /** Override path to `mare` binary (defaults to `MARE_BIN`, `mare` on PATH, or `~/.local/bin/mare`). */
  mareBin?: string;
  /** Working directory for the spawned `mare` process. */
  cwd?: string;
  /** Extra CLI arguments appended after `--web-listen 127.0.0.1:0`. */
  extraArgs?: string[];
  /** Environment overrides merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Static token override (defaults to `env.MARE_TOKEN` / `process.env.MARE_TOKEN`). */
  staticToken?: string;
  /** Maximum time to wait for stderr banner + `/readyz` HTTP 200. Defaults to 20_000 ms. */
  startupTimeoutMs?: number;
  /** Grace period after `SIGTERM` before escalating to `SIGKILL`. Defaults to 3_000 ms. */
  shutdownGraceMs?: number;
  /** Called if the child exits unexpectedly after reaching ready state. */
  onUnexpectedExit?: (error: Error) => void;
  /** Optional sanitized logger (never receives tokens). */
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Optional directory containing bundled `mare-gui` Lua plugins (e.g. packaged `Mare.app/Contents/Resources/app/plugins`). */
  bundledPluginsDir?: string;
  /** Override whether bundled Mare Lua plugins are synced before spawn (defaults to `MARE_GUI_BUNDLED_PLUGINS !== "0"`). */
  installBundledPlugins?: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const MAX_STDERR_TAIL_BYTES = 16 * 1024;
const READYZ_POLL_INTERVAL_MS = 100;

/**
 * Validates that a URL targets an explicit loopback address with no embedded credentials,
 * query parameters, or fragments.
 */
export function validateLoopbackUrl(
  rawUrl: string,
  allowedProtocols: readonly string[],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid mare URL: ${rawUrl}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Disallowed protocol "${parsed.protocol}" in mare URL: ${rawUrl}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Credentials are not allowed in mare URL: ${rawUrl}`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Query string or fragment is not allowed in mare URL: ${rawUrl}`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `Non-loopback host "${parsed.hostname}" rejected for local mare listener`,
    );
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Invalid port "${parsed.port}" in mare URL: ${rawUrl}`);
    }
  }
  return parsed;
}

/**
 * Incremental parser for `mare --web-listen 127.0.0.1:0` stderr startup output.
 *
 * Expected banner format from `mare-cli/src/web/mod.rs`:
 *   mare webserver listening on http://127.0.0.1:54321
 *     readyz: http://127.0.0.1:54321/readyz
 *     ws rpc: ws://127.0.0.1:54321/rpc
 *     auth: token file /path/to/host/token (run `mare web url` for login URL)
 *   -- or --
 *     auth: configured static token
 */
export interface MareStderrParseState {
  httpUrl?: string;
  readyzUrl?: string;
  wsUrl?: string;
  tokenSource?: "file" | "static";
  tokenFilePath?: string;
}

export function parseMareStderrLine(
  line: string,
  state: MareStderrParseState = {},
): MareStderrParseState {
  const trimmed = line.trim();
  if (!trimmed) return state;

  if (trimmed.includes("?token=")) {
    throw new Error(
      "mare stderr unexpectedly contained a `?token=` URL; refusing to parse",
    );
  }

  const listeningMatch = /^mare webserver listening on\s+(\S+)$/i.exec(trimmed);
  if (listeningMatch) {
    const validated = validateLoopbackUrl(listeningMatch[1], [
      "http:",
      "https:",
    ]);
    state.httpUrl = validated.origin;
    return state;
  }

  const readyzMatch = /^readyz:\s+(\S+)$/i.exec(trimmed);
  if (readyzMatch) {
    const validated = validateLoopbackUrl(readyzMatch[1], ["http:", "https:"]);
    state.readyzUrl = validated.href;
    return state;
  }

  const wsMatch = /^ws rpc:\s+(\S+)$/i.exec(trimmed);
  if (wsMatch) {
    const validated = validateLoopbackUrl(wsMatch[1], ["ws:", "wss:"]);
    state.wsUrl = validated.href;
    return state;
  }

  const tokenFileMatch =
    /^auth:\s+token file\s+(.+?)(?:\s+\(run\s+`mare web url`.*\))?$/i.exec(
      trimmed,
    );
  if (tokenFileMatch) {
    const filePath = tokenFileMatch[1].trim();
    if (filePath.length > 0) {
      state.tokenSource = "file";
      state.tokenFilePath = filePath;
    }
    return state;
  }

  if (/^auth:\s+configured static token\b/i.test(trimmed)) {
    state.tokenSource = "static";
    state.tokenFilePath = undefined;
    return state;
  }

  return state;
}

/**
 * Parses a full or partial stderr text block and returns a complete `MareBannerInfo`
 * once all required fields have been observed and validated, or `null` if incomplete.
 */
export function parseMareStderrBanner(text: string): MareBannerInfo | null {
  const state: MareStderrParseState = {};
  for (const rawLine of text.split(/\r?\n/)) {
    parseMareStderrLine(rawLine, state);
  }
  return finalizeBannerState(state);
}

export function finalizeBannerState(
  state: MareStderrParseState,
): MareBannerInfo | null {
  if (!state.httpUrl || !state.wsUrl || !state.tokenSource) {
    return null;
  }
  const httpParsed = validateLoopbackUrl(state.httpUrl, ["http:", "https:"]);
  const wsParsed = validateLoopbackUrl(state.wsUrl, ["ws:", "wss:"]);

  // Ensure WS endpoint matches the loopback host/port advertised by HTTP listener.
  if (
    httpParsed.hostname.toLowerCase() !== wsParsed.hostname.toLowerCase() ||
    httpParsed.port !== wsParsed.port
  ) {
    throw new Error(
      `mare stderr mismatch between HTTP (${httpParsed.host}) and WS (${wsParsed.host}) endpoints`,
    );
  }

  const readyzUrl = state.readyzUrl ?? `${httpParsed.origin}/readyz`;
  const readyzParsed = validateLoopbackUrl(readyzUrl, ["http:", "https:"]);
  if (readyzParsed.origin !== httpParsed.origin) {
    throw new Error(
      `mare stderr mismatch between HTTP (${httpParsed.origin}) and readyz (${readyzParsed.origin}) origins`,
    );
  }

  if (state.tokenSource === "file" && !state.tokenFilePath) {
    return null;
  }

  return {
    httpUrl: httpParsed.origin,
    readyzUrl: readyzParsed.href,
    wsUrl: wsParsed.href,
    tokenSource: state.tokenSource,
    tokenFilePath: state.tokenFilePath,
  };
}

/**
 * Reads the mare host authentication token from disk (or falls back to static token).
 * Never logs or returns the token in error messages.
 */
export async function readHostToken(
  info: Pick<MareBannerInfo, "tokenSource" | "tokenFilePath">,
  staticToken?: string,
): Promise<string> {
  const envToken = staticToken?.trim();
  if (info.tokenSource === "static") {
    if (!envToken) {
      throw new Error(
        "mare is configured with a static webserver.token, but MARE_TOKEN is not set",
      );
    }
    return envToken;
  }

  if (envToken && !info.tokenFilePath) {
    return envToken;
  }

  if (!info.tokenFilePath) {
    throw new Error("mare host token file path was not reported on stderr");
  }

  let raw: string;
  try {
    raw = await readFile(info.tokenFilePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
    throw new Error(
      `Failed to read mare host token file (${info.tokenFilePath}): ${code}`,
    );
  }

  const token = raw.trim();
  if (!token) {
    throw new Error(`mare host token file is empty: ${info.tokenFilePath}`);
  }
  return token;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isValidDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isInternalWorkspaceSubpackageDir(dirPath: string): boolean {
  try {
    const raw = readFileSync(path.join(dirPath, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { name?: unknown };
    return pkg.name === "@mare-gui/desktop" || pkg.name === "@mare-gui/web";
  } catch {
    return false;
  }
}

function resolveRepoRootFromSubpackage(dirPath: string): string | null {
  const candidate = path.resolve(dirPath, "..", "..");
  if (!isValidDirectory(candidate)) return null;
  try {
    const raw = readFileSync(path.join(candidate, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { name?: unknown };
    if (pkg.name === "mare-gui") {
      return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolves the user's real launch directory so npm workspace / `npm --prefix`
 * commands (`npm --workspace=@mare-gui/desktop run start`) do not shift `mare`'s
 * working directory into `apps/desktop` or `packages/web`, and standalone macOS
 * `.app` launches from Finder (`cwd === "/"`) land cleanly in the user's home dir.
 *
 * Priority:
 * 1. Explicit `MARE_CWD` (always honored if it is a valid directory)
 * 2. Valid directory `INIT_CWD` (lifting internal `apps/desktop` / `packages/web`
 *    package dirs to the repo root when nested `npm` rewrote `INIT_CWD`)
 * 3. `fallbackCwd` (`process.cwd()`), lifting internal subpackage dirs or `"/"`
 */
export function resolveLaunchCwd(
  env: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
): string {
  const explicit = env.MARE_CWD?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isValidDirectory(resolved)) {
      return resolved;
    }
  }

  const initCwd = env.INIT_CWD?.trim();
  if (initCwd) {
    const resolved = path.resolve(initCwd);
    if (isValidDirectory(resolved)) {
      if (isInternalWorkspaceSubpackageDir(resolved)) {
        const lifted = resolveRepoRootFromSubpackage(resolved);
        if (lifted) return lifted;
      }
      return resolved;
    }
  }

  const resolvedFallback = path.resolve(fallbackCwd);
  if (isValidDirectory(resolvedFallback)) {
    if (isInternalWorkspaceSubpackageDir(resolvedFallback)) {
      const lifted = resolveRepoRootFromSubpackage(resolvedFallback);
      if (lifted) return lifted;
    }
    if (path.parse(resolvedFallback).root === resolvedFallback) {
      const home = path.resolve(homedir());
      if (isValidDirectory(home)) {
        return home;
      }
    }
    return resolvedFallback;
  }

  const home = path.resolve(homedir());
  if (isValidDirectory(home)) {
    return home;
  }
  return resolvedFallback;
}

/**
 * Resolves the local `mare` binary path:
 * 1. Explicit `overrideBin` or `MARE_BIN` environment variable
 * 2. `mare` on `PATH`
 * 3. `~/.local/bin/mare`
 */
export async function resolveMareBinary(
  overrideBin?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const explicit = overrideBin?.trim() || env.MARE_BIN?.trim();
  if (explicit) {
    return explicit;
  }

  const pathEnv = env.PATH ?? "";
  const pathEntries = pathEnv.split(path.delimiter).filter(Boolean);
  const exeName = process.platform === "win32" ? "mare.exe" : "mare";
  for (const dir of pathEntries) {
    const candidate = path.join(dir, exeName);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }

  const fallback = path.join(homedir(), ".local", "bin", exeName);
  if (await isExecutable(fallback)) {
    return fallback;
  }

  return exeName;
}

async function waitForReadyz(
  readyzUrl: string,
  deadlineMs: number,
  isCancelled: () => boolean,
): Promise<void> {
  let lastError = "readyz probe did not succeed";
  while (Date.now() < deadlineMs) {
    if (isCancelled()) {
      throw new Error("mare startup cancelled while probing /readyz");
    }
    const remaining = Math.max(250, Math.min(2000, deadlineMs - Date.now()));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    timer.unref?.();
    try {
      const response = await fetch(readyzUrl, {
        method: "GET",
        signal: controller.signal,
      });
      if (response.status === 200) {
        return;
      }
      lastError = `/readyz returned HTTP ${response.status}`;
    } catch (err) {
      lastError =
        err instanceof Error ? err.message : "readyz network error";
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => {
      const sleepTimer = setTimeout(resolve, READYZ_POLL_INTERVAL_MS);
      sleepTimer.unref?.();
    });
  }
  throw new Error(`Timed out waiting for mare /readyz (${lastError})`);
}

function appendBounded(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined;
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES);
}

/**
 * Single-flight lifecycle manager for a local `mare --web-listen 127.0.0.1:0` child process.
 *
 * Guarantees:
 * - Always passes explicit `--web-listen 127.0.0.1:0` (never bare `--web`, never `--no-session`).
 * - Concurrent `start()` calls coalesce onto one startup attempt.
 * - Continuously drains stdout and stderr so pipe buffers never block the child.
 * - Token rotation (`4001`) refreshes the token directly from the token file on disk.
 * - Clean shutdown (`stdin.end()` + `SIGTERM` -> wait graceMs -> `SIGKILL`) leaves zero orphans.
 */
export class MareHostManager {
  private readonly options: MareHostOptions;
  private child: ChildProcess | null = null;
  private endpoint: MareHostEndpoint | null = null;
  private startingPromise: Promise<MareHostEndpoint> | null = null;
  private stoppingPromise: Promise<void> | null = null;
  private disposed = false;
  private generation = 0;
  private hostState: MareHostLifecycleState = "idle";
  private lastError: string | null = null;
  private lastStderrTail: string | null = null;
  private lastMareBin: string | undefined;

  constructor(options: MareHostOptions = {}) {
    this.options = options;
  }

  getEndpoint(): MareHostEndpoint | null {
    return this.endpoint;
  }

  getStatus(): MareHostStatus {
    return {
      state: this.hostState,
      error: this.lastError,
      stderrTail: this.lastStderrTail,
      ...(this.lastMareBin ? { mareBin: this.lastMareBin } : {}),
    };
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.endpoint !== null;
  }

  async start(): Promise<MareHostEndpoint> {
    if (this.disposed) {
      throw new Error("MareHostManager has been disposed");
    }
    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (this.endpoint && this.child && this.child.exitCode === null) {
      return this.endpoint;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    const gen = ++this.generation;
    const attempt = this.spawnAndWait(gen).finally(() => {
      if (this.startingPromise === attempt) {
        this.startingPromise = null;
      }
    });
    this.startingPromise = attempt;
    return attempt;
  }

  async restart(): Promise<MareHostEndpoint> {
    await this.stop();
    if (this.disposed) {
      throw new Error("MareHostManager has been disposed");
    }
    return this.start();
  }

  /**
   * Re-reads the host token file from disk (e.g. after receiving WS close code `4001`).
   * Checks generation and running state before and after the async read so stale
   * reads can never resurrect a stopped or restarted endpoint.
   */
  async refreshToken(): Promise<string> {
    const gen = this.generation;
    const currentChild = this.child;
    const currentEndpoint = this.endpoint;
    if (
      this.disposed ||
      this.stoppingPromise !== null ||
      !currentEndpoint ||
      !currentChild ||
      currentChild.exitCode !== null
    ) {
      throw new Error("Cannot refresh token while mare host is not running");
    }
    const env = { ...process.env, ...this.options.env };
    const staticToken = this.options.staticToken ?? env.MARE_TOKEN;
    const token = await readHostToken(currentEndpoint, staticToken);
    if (
      this.disposed ||
      this.stoppingPromise !== null ||
      gen !== this.generation ||
      this.child !== currentChild ||
      this.endpoint === null ||
      currentChild.exitCode !== null
    ) {
      throw new Error("mare host stopped or restarted during token refresh");
    }
    this.endpoint = { ...this.endpoint, token };
    return token;
  }

  async stop(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    const stopWork = this.performStop().finally(() => {
      if (this.stoppingPromise === stopWork) {
        this.stoppingPromise = null;
      }
    });
    this.stoppingPromise = stopWork;
    return stopWork;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  private async spawnAndWait(gen: number): Promise<MareHostEndpoint> {
    this.hostState = "starting";
    this.lastError = null;
    this.lastStderrTail = null;
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.options.env };
    const launchCwd = this.options.cwd ?? resolveLaunchCwd(env);

    try {
      await syncBundledMarePlugins({
        env,
        cwd: launchCwd,
        bundledPluginsDir: this.options.bundledPluginsDir,
        enabled: this.options.installBundledPlugins,
        log: (level, message) => this.log(level, message),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log("warn", `Failed to sync bundled Mare plugins: ${msg}`);
    }

    const bin = await resolveMareBinary(this.options.mareBin, env);
    this.lastMareBin = bin;

    // Ensure --web-listen 127.0.0.1:0 and --no-web-ui are explicitly passed
    // (skip auto-installing signalridge/mare-web) and --no-session / bare --web are never added.
    const extraArgs = (this.options.extraArgs ?? []).filter(
      (arg) => arg !== "--no-session" && arg !== "--web" && arg !== "--no-web-ui",
    );
    const args = ["--web-listen", "127.0.0.1:0", "--no-web-ui", ...extraArgs];

    this.log("info", `Spawning mare host (${bin} --web-listen 127.0.0.1:0 --no-web-ui)`);

    const child = spawn(bin, args, {
      cwd: launchCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (this.disposed || gen !== this.generation) {
      await this.terminateProcess(child);
      throw new Error("mare startup cancelled");
    }

    this.child = child;
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 20_000;
    const deadlineMs = Date.now() + startupTimeoutMs;

    // Continuously drain stdout so pipe never fills.
    child.stdout?.on("data", () => {
      // Discarded; RPC traffic runs over authenticated WebSocket /rpc.
    });

    const parseState: MareStderrParseState = {};
    let stderrLineBuffer = "";
    let stderrTail = "";
    let settled = false;

    const banner = await new Promise<MareBannerInfo>((resolve, reject) => {
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        reject(err);
      };
      const succeed = (info: MareBannerInfo) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        resolve(info);
      };

      const timeoutId = setTimeout(() => {
        fail(
          new Error(
            `Timed out waiting for mare startup banner after ${startupTimeoutMs}ms` +
              (stderrTail ? `\nstderr:\n${stderrTail.trim()}` : ""),
          ),
        );
      }, startupTimeoutMs);
      timeoutId.unref?.();

      child.once("error", (err) => {
        fail(new Error(`Failed to spawn mare (${bin}): ${err.message}`));
      });

      child.once("exit", (code, signal) => {
        const desc =
          signal !== null
            ? `signal ${signal}`
            : `exit code ${code ?? "unknown"}`;
        if (!settled) {
          fail(
            new Error(
              `mare exited before ready (${desc})` +
                (stderrTail ? `\nstderr:\n${stderrTail.trim()}` : ""),
            ),
          );
          return;
        }
        // Unexpected exit after ready
        if (this.child === child) {
          this.child = null;
          this.endpoint = null;
          if (!this.disposed && !this.stoppingPromise && gen === this.generation) {
            const exitErr = new Error(`mare host exited unexpectedly (${desc})`);
            this.hostState = "error";
            this.lastError = exitErr.message;
            this.log("error", exitErr.message);
            this.options.onUnexpectedExit?.(exitErr);
          }
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = appendBounded(stderrTail, chunk);
        if (gen === this.generation) {
          this.lastStderrTail = stderrTail.trim() || null;
        }
        if (settled) return;
        stderrLineBuffer += chunk;
        const lines = stderrLineBuffer.split(/\r?\n/);
        stderrLineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          try {
            parseMareStderrLine(line, parseState);
            const maybeBanner = finalizeBannerState(parseState);
            if (maybeBanner) {
              succeed(maybeBanner);
              return;
            }
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }
      });
    }).catch(async (err) => {
      if (this.child === child) {
        this.child = null;
        this.endpoint = null;
      }
      if (!this.disposed && gen === this.generation) {
        this.hostState = "error";
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      await this.terminateProcess(child);
      throw err;
    });

    try {
      await waitForReadyz(
        banner.readyzUrl,
        deadlineMs,
        () =>
          this.disposed ||
          gen !== this.generation ||
          child.exitCode !== null,
      );

      const staticToken = this.options.staticToken ?? env.MARE_TOKEN;
      const token = await readHostToken(banner, staticToken);

      if (
        this.disposed ||
        gen !== this.generation ||
        child.exitCode !== null
      ) {
        throw new Error("mare host stopped before startup completed");
      }

      const readyEndpoint: MareHostEndpoint = {
        ...banner,
        token,
        pid: child.pid ?? -1,
      };
      this.endpoint = readyEndpoint;
      this.hostState = "ready";
      this.lastError = null;
      this.log(
        "info",
        `mare host ready at ${readyEndpoint.httpUrl} (pid ${readyEndpoint.pid})`,
      );
      return readyEndpoint;
    } catch (err) {
      if (this.child === child) {
        this.child = null;
        this.endpoint = null;
      }
      if (!this.disposed && gen === this.generation) {
        this.hostState = "error";
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      await this.terminateProcess(child);
      throw err;
    }
  }

  private async performStop(): Promise<void> {
    this.generation++;
    const child = this.child;
    this.child = null;
    this.endpoint = null;
    this.hostState = "stopped";
    if (!child) return;
    await this.terminateProcess(child);
  }

  private async terminateProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const graceMs = this.options.shutdownGraceMs ?? 3_000;

    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });

    // Closing stdin lets `mare` begin clean shutdown immediately, and SIGTERM backs it up.
    try {
      child.stdin?.end();
    } catch {
      // ignore closed pipe
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // process may have already exited
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => {
        killTimer = setTimeout(() => resolve(true), graceMs);
        killTimer.unref?.();
      }),
    ]);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }

    if (timedOut && child.exitCode === null && child.signalCode === null) {
      this.log("warn", `mare host (pid ${child.pid ?? "?"}) did not exit after ${graceMs}ms; sending SIGKILL`);
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const finalTimer = setTimeout(resolve, 1000);
          finalTimer.unref?.();
        }),
      ]);
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    if (this.options.log) {
      this.options.log(level, message);
      return;
    }
    if (level === "error") console.error(`[mare-host] ${message}`);
    else if (level === "warn") console.warn(`[mare-host] ${message}`);
  }
}
