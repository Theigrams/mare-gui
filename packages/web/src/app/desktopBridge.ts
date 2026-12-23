import type {
  ChangeSection,
  ChangesSource,
  DesktopBridge,
  DesktopTerminalBridge,
  ResolvedTheme,
  TerminalChunkEvent,
  TerminalExitEvent,
  TerminalPtyCallbacks,
  TerminalPtyOpenOptions,
  TerminalPtySessionInfo,
  ThemePreference,
  WorkspaceFsEntry,
  WorkspaceFsReadResult,
  WorkspaceFsSearchMatch,
  WorkspaceFsSource,
  WorkspaceFsStatResult,
} from "@mare-gui/contracts";

const THEME_STORAGE_KEY = "mare-gui.theme";
export const MARE_RUN_IN_TERMINAL_EVENT = "mare:run-in-terminal" as const;

const MAX_PENDING_TERMINAL_COMMANDS = 8;
const PENDING_TERMINAL_COMMAND_TTL_MS = 30_000;

export interface TerminalRunCommandPayload {
  command: string;
  cwd?: string;
}

interface QueuedTerminalCommand extends TerminalRunCommandPayload {
  enqueuedAtMs: number;
}

const pendingTerminalCommands: QueuedTerminalCommand[] = [];
const terminalCommandSubscribers = new Set<
  (payload: TerminalRunCommandPayload) => void
>();
let terminalCommandListenerInstalled = false;

function handleRunInTerminalEvent(event: Event): void {
  const detail = (
    event as CustomEvent<{ command?: unknown; cwd?: unknown }>
  ).detail;
  const raw = typeof detail?.command === "string" ? detail.command : "";
  const trimmed = raw.trim();
  if (!trimmed) return;
  const cwd =
    typeof detail?.cwd === "string" && detail.cwd.trim().length > 0
      ? detail.cwd.trim()
      : undefined;
  const payload: TerminalRunCommandPayload = cwd
    ? { command: raw, cwd }
    : { command: raw };

  if (terminalCommandSubscribers.size > 0) {
    for (const subscriber of terminalCommandSubscribers) {
      subscriber(payload);
    }
    return;
  }

  const now = Date.now();
  while (
    pendingTerminalCommands.length > 0 &&
    (pendingTerminalCommands.length >= MAX_PENDING_TERMINAL_COMMANDS ||
      now - pendingTerminalCommands[0]!.enqueuedAtMs >
        PENDING_TERMINAL_COMMAND_TTL_MS)
  ) {
    pendingTerminalCommands.shift();
  }
  pendingTerminalCommands.push({ ...payload, enqueuedAtMs: now });
}

function ensureTerminalCommandListener(): void {
  if (terminalCommandListenerInstalled || typeof window === "undefined") return;
  terminalCommandListenerInstalled = true;
  window.addEventListener(MARE_RUN_IN_TERMINAL_EVENT, handleRunInTerminalEvent);
}

ensureTerminalCommandListener();

/**
 * Subscribes `TerminalView` to `mare:run-in-terminal` commands and immediately
 * drains any non-expired commands dispatched while the lazy Terminal chunk was
 * still closed or loading.
 */
export function subscribeTerminalRunCommands(
  handler: (payload: TerminalRunCommandPayload) => void,
): () => void {
  ensureTerminalCommandListener();
  terminalCommandSubscribers.add(handler);

  if (pendingTerminalCommands.length > 0) {
    const now = Date.now();
    const toRun = pendingTerminalCommands
      .splice(0, pendingTerminalCommands.length)
      .filter((item) => now - item.enqueuedAtMs <= PENDING_TERMINAL_COMMAND_TTL_MS);
    for (const item of toRun) {
      handler(item.cwd ? { command: item.command, cwd: item.cwd } : { command: item.command });
    }
  }

  return () => {
    terminalCommandSubscribers.delete(handler);
  };
}

function readSystemTheme(): ResolvedTheme {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function readStoredPreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // ignore storage failures
  }
  return "system";
}

export function applyResolvedTheme(resolved: ResolvedTheme): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.mode = resolved;
  }
}

/**
 * Infers the user's home directory from a known absolute workspace path
 * (e.g. `/Users/alice/Desktop/proj` -> `/Users/alice`, `/home/alice/proj` -> `/home/alice`).
 */
export function inferHomeDirFromPath(
  candidatePath: string | null | undefined,
): string | null {
  if (!candidatePath) return null;
  const trimmed = candidatePath.trim();
  const posixMatch = trimmed.match(/^(\/(?:Users|home)\/[^/]+)(?:\/|$)/);
  if (posixMatch) return posixMatch[1];
  if (trimmed === "/root" || trimmed.startsWith("/root/")) return "/root";
  const winMatch = trimmed.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)(?:[\\/]|$)/);
  if (winMatch) return winMatch[1];
  return null;
}

function normalizePosixSegments(rawPath: string): string {
  const isAbs = rawPath.startsWith("/");
  const parts = rawPath.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return `${isAbs ? "/" : ""}${stack.join("/")}` || (isAbs ? "/" : ".");
}

/**
 * Resolves a file path against the active workspace root (or user home directory
 * for `~/` paths) before handing it to `fs.read` or `DesktopBridge.openInEditor`.
 * Absolute paths (POSIX `/...`, UNC `\\...`, or Windows drive `C:\...`) are returned
 * cleanly normalized without prepending `workspaceRoot`.
 */
export function resolveWorkspaceFilePath(
  workspaceRoot: string | null | undefined,
  filePath: string,
  explicitHomeDir?: string | null,
): string {
  const trimmed = filePath.trim();
  if (!trimmed) return trimmed;

  // Handle home-relative paths (`~` or `~/...`) — NEVER prepend workspaceRoot.
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const resolvedHome =
      explicitHomeDir?.trim() || inferHomeDirFromPath(workspaceRoot);
    if (!resolvedHome) return trimmed;
    const normHome = resolvedHome.replace(/[\\/]+$/, "");
    if (trimmed === "~") return normHome;
    const rel = trimmed.slice(2);
    const joined = `${normHome}/${rel}`;
    return normHome.startsWith("/") ? normalizePosixSegments(joined) : joined;
  }

  if (trimmed.startsWith("/")) {
    return normalizePosixSegments(trimmed);
  }
  if (trimmed.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  if (!workspaceRoot) return trimmed;
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  const normalizedRel = trimmed.replace(/^\.\/+/, "");
  const joined = `${normalizedRoot}/${normalizedRel}`;
  return normalizedRoot.startsWith("/") ? normalizePosixSegments(joined) : joined;
}

async function readHttpErrorMessage(res: Response): Promise<string> {
  try {
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const payload = (await res.json()) as { error?: unknown; message?: unknown };
      if (typeof payload.error === "string" && payload.error.trim()) {
        return payload.error;
      }
      if (typeof payload.message === "string" && payload.message.trim()) {
        return payload.message;
      }
    } else {
      const text = (await res.text()).trim();
      if (text) return text.slice(0, 200);
    }
  } catch {
    // ignore body parsing failure
  }
  return `HTTP ${res.status}`;
}

let cachedGatewayToken: string | null = null;
let gatewayTokenPromise: Promise<string> | null = null;

async function fetchGatewaySessionToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedGatewayToken) {
    return cachedGatewayToken;
  }
  if (!forceRefresh && gatewayTokenPromise) {
    return gatewayTokenPromise;
  }
  const req = (async () => {
    const res = await fetch("/api/gateway/session", {
      method: "GET",
      credentials: "same-origin",
      headers: {
        "X-Mare-Gateway-Bootstrap": "1",
      },
    });
    if (!res.ok) {
      const detail = await readHttpErrorMessage(res);
      throw new Error(`Gateway session bootstrap failed: ${detail}`);
    }
    const payload = (await res.json()) as { token?: unknown };
    if (typeof payload.token !== "string" || !payload.token.trim()) {
      throw new Error("Gateway session bootstrap returned no token");
    }
    cachedGatewayToken = payload.token.trim();
    return cachedGatewayToken;
  })().finally(() => {
    if (gatewayTokenPromise === req) {
      gatewayTokenPromise = null;
    }
  });
  gatewayTokenPromise = req;
  return req;
}

async function fetchGatewayAuthenticated(
  input: string,
  init: RequestInit = {},
): Promise<Response> {
  const send = async (token: string) => {
    const headers = new Headers(init.headers);
    headers.set("X-Mare-Gateway-Token", token);
    return fetch(input, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  };

  const token = await fetchGatewaySessionToken(false);
  const first = await send(token);
  if (first.status === 401) {
    cachedGatewayToken = null;
    const refreshed = await fetchGatewaySessionToken(true);
    return send(refreshed);
  }
  return first;
}

function createBrowserChangesSource(): ChangesSource {
  return {
    async listChanges(workspaceRoot: string) {
      const res = await fetch(
        `/api/changes?workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
      );
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        return {
          workspaceRoot,
          isGitRepo: false,
          notGitRepo: true,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: Date.now(),
          error: `Changes endpoint returned ${detail}`,
        };
      }
      return res.json();
    },
    async getFilePatch(workspaceRoot: string, filePath: string, staged = false) {
      const params = new URLSearchParams({
        workspaceRoot,
        filePath,
        staged: staged ? "1" : "0",
      });
      const res = await fetch(`/api/changes/patch?${params.toString()}`);
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(
          `Failed to load diff patch for ${filePath}: ${detail}`,
        );
      }
      return res.json();
    },
    async discardFile(
      workspaceRoot: string,
      filePath: string,
      section?: ChangeSection,
    ): Promise<void> {
      const res = await fetchGatewayAuthenticated("/api/changes/discard-file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceRoot,
          filePath,
          ...(section ? { section } : {}),
        }),
      });
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to discard ${filePath}: ${detail}`);
      }
    },
    async discardHunk(
      workspaceRoot: string,
      filePath: string,
      patch: string,
      staged = false,
    ): Promise<void> {
      const res = await fetchGatewayAuthenticated("/api/changes/discard-hunk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceRoot, filePath, patch, staged }),
      });
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to discard hunk in ${filePath}: ${detail}`);
      }
    },
  };
}

function createBrowserFsSource(): WorkspaceFsSource {
  return {
    async listDir(dirPath: string): Promise<WorkspaceFsEntry[]> {
      const res = await fetchGatewayAuthenticated(
        `/api/fs/list?path=${encodeURIComponent(dirPath)}`,
      );
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to list directory: ${detail}`);
      }
      return (await res.json()) as WorkspaceFsEntry[];
    },
    async readFile(
      filePath: string,
      opts?: { maxBytes?: number },
    ): Promise<WorkspaceFsReadResult> {
      const params = new URLSearchParams({ path: filePath });
      if (typeof opts?.maxBytes === "number" && Number.isFinite(opts.maxBytes)) {
        params.set("maxBytes", String(Math.floor(opts.maxBytes)));
      }
      const res = await fetchGatewayAuthenticated(
        `/api/fs/read?${params.toString()}`,
      );
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to read file: ${detail}`);
      }
      return (await res.json()) as WorkspaceFsReadResult;
    },
    async statFile(filePath: string): Promise<WorkspaceFsStatResult> {
      const res = await fetchGatewayAuthenticated(
        `/api/fs/stat?path=${encodeURIComponent(filePath)}`,
      );
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to stat file: ${detail}`);
      }
      return (await res.json()) as WorkspaceFsStatResult;
    },
    async searchFiles(
      dirPath: string,
      query: string,
      opts?: { limit?: number },
    ): Promise<WorkspaceFsSearchMatch[]> {
      const params = new URLSearchParams({ dirPath, query });
      if (typeof opts?.limit === "number" && Number.isFinite(opts.limit)) {
        params.set("limit", String(Math.floor(opts.limit)));
      }
      const res = await fetchGatewayAuthenticated(
        `/api/fs/search?${params.toString()}`,
      );
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Failed to search files: ${detail}`);
      }
      return (await res.json()) as WorkspaceFsSearchMatch[];
    },
  };
}

function createBrowserTerminalBridge(): DesktopTerminalBridge {
  const activeControllers = new Map<string, AbortController>();
  const ptySockets = new Map<string, WebSocket>();

  return {
    async runCommand(
      cwd: string,
      command: string,
      callbacks: {
        onChunk: (ev: TerminalChunkEvent) => void;
        onExit: (ev: TerminalExitEvent) => void;
      },
    ): Promise<{ runId: string }> {
      const controller = new AbortController();
      const res = await fetch("/api/terminal/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, command }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await readHttpErrorMessage(res);
        throw new Error(`Terminal command failed: ${detail}`);
      }
      if (!res.body) {
        throw new Error("Terminal response stream is unavailable");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let lineBuffer = "";
      let resolvedRunId: string | null = null;
      let exitEmitted = false;
      let resolveStarted!: (val: { runId: string }) => void;
      let rejectStarted!: (err: Error) => void;
      const startedPromise = new Promise<{ runId: string }>((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
      });

      const handleLine = (rawLine: string) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = parsed.type;
        if (type === "started" && typeof parsed.runId === "string") {
          resolvedRunId = parsed.runId;
          activeControllers.set(resolvedRunId, controller);
          resolveStarted({ runId: resolvedRunId });
        } else if (
          type === "chunk" &&
          typeof parsed.runId === "string" &&
          typeof parsed.data === "string"
        ) {
          const stream =
            parsed.stream === "stderr" || parsed.stream === "system"
              ? parsed.stream
              : "stdout";
          callbacks.onChunk({
            runId: parsed.runId,
            stream,
            data: parsed.data,
          });
        } else if (type === "exit" && typeof parsed.runId === "string") {
          exitEmitted = true;
          activeControllers.delete(parsed.runId);
          callbacks.onExit({
            runId: parsed.runId,
            exitCode:
              typeof parsed.exitCode === "number" ? parsed.exitCode : null,
            signal: typeof parsed.signal === "string" ? parsed.signal : null,
          });
        }
      };

      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            lineBuffer += decoder.decode(value, { stream: true });
            const lines = lineBuffer.split("\n");
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) {
              handleLine(line);
            }
          }
          lineBuffer += decoder.decode();
          if (lineBuffer.trim()) {
            handleLine(lineBuffer);
          }
          if (!resolvedRunId) {
            rejectStarted(new Error("Terminal stream ended before command started"));
          } else if (!exitEmitted) {
            activeControllers.delete(resolvedRunId);
            callbacks.onExit({
              runId: resolvedRunId,
              exitCode: null,
              signal: null,
            });
          }
        } catch (err) {
          if (!resolvedRunId) {
            rejectStarted(
              err instanceof Error ? err : new Error("Terminal stream error"),
            );
          } else if (!exitEmitted) {
            activeControllers.delete(resolvedRunId);
            callbacks.onExit({
              runId: resolvedRunId,
              exitCode: null,
              signal: "ABORTED",
            });
          }
        } finally {
          reader.releaseLock();
        }
      })();

      return startedPromise;
    },

    async killCommand(runId: string): Promise<void> {
      try {
        await fetch("/api/terminal/kill", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runId }),
        });
      } finally {
        const controller = activeControllers.get(runId);
        if (controller) {
          activeControllers.delete(runId);
          controller.abort();
        }
      }
    },

    async openPty(
      cwd: string,
      opts: TerminalPtyOpenOptions,
      callbacks: TerminalPtyCallbacks,
    ): Promise<TerminalPtySessionInfo> {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams({ cwd });
      if (typeof opts.cols === "number" && Number.isFinite(opts.cols)) {
        params.set("cols", String(Math.floor(opts.cols)));
      }
      if (typeof opts.rows === "number" && Number.isFinite(opts.rows)) {
        params.set("rows", String(Math.floor(opts.rows)));
      }
      const wsUrl = `${protocol}//${window.location.host}/api/terminal/pty?${params.toString()}`;
      const ws = new WebSocket(wsUrl);

      let resolvedSessionId: string | null = null;
      let exitEmitted = false;
      let settled = false;

      const onError = (
        callbacks as TerminalPtyCallbacks & {
          onError?: (ev: { sessionId: string; error: string }) => void;
        }
      ).onError;

      const PTY_READY_TIMEOUT_MS = 15_000;

      return new Promise<TerminalPtySessionInfo>((resolve, reject) => {
        const readyTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            ws.close(1000, "PTY ready timeout");
          } catch {
            // ignore
          }
          reject(new Error("Timed out waiting for terminal PTY to become ready"));
        }, PTY_READY_TIMEOUT_MS);

        const clearReadyTimer = () => {
          clearTimeout(readyTimer);
        };

        ws.onmessage = (event) => {
          if (typeof event.data !== "string") return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }

          if (
            msg.type === "ready" &&
            typeof msg.sessionId === "string" &&
            !settled
          ) {
            settled = true;
            clearReadyTimer();
            resolvedSessionId = msg.sessionId;
            ptySockets.set(resolvedSessionId, ws);
            resolve({
              sessionId: msg.sessionId,
              shell: typeof msg.shell === "string" ? msg.shell : "shell",
              cwd: typeof msg.cwd === "string" ? msg.cwd : cwd,
            });
          } else if (
            msg.type === "data" &&
            typeof msg.sessionId === "string" &&
            typeof msg.data === "string"
          ) {
            callbacks.onData({ sessionId: msg.sessionId, data: msg.data });
          } else if (msg.type === "exit" && typeof msg.sessionId === "string") {
            exitEmitted = true;
            ptySockets.delete(msg.sessionId);
            callbacks.onExit({
              sessionId: msg.sessionId,
              exitCode:
                typeof msg.exitCode === "number" ? msg.exitCode : null,
              signal: typeof msg.signal === "string" ? msg.signal : null,
            });
          } else if (msg.type === "error") {
            const errMsg =
              typeof msg.error === "string" && msg.error.trim()
                ? msg.error
                : "Terminal PTY error";
            if (!settled) {
              settled = true;
              clearReadyTimer();
              reject(new Error(errMsg));
            } else {
              const sid =
                typeof msg.sessionId === "string"
                  ? msg.sessionId
                  : (resolvedSessionId ?? "");
              if (onError) {
                onError({ sessionId: sid, error: errMsg });
              } else if (sid) {
                callbacks.onData({
                  sessionId: sid,
                  data: `\r\n\x1b[31m[PTY error: ${errMsg}]\x1b[0m\r\n`,
                });
              }
            }
          }
        };

        ws.onerror = () => {
          if (!settled) {
            settled = true;
            clearReadyTimer();
            reject(new Error("Terminal PTY WebSocket connection failed"));
          }
        };

        ws.onclose = () => {
          clearReadyTimer();
          if (!settled) {
            settled = true;
            reject(new Error("Terminal PTY connection closed before ready"));
            return;
          }
          if (resolvedSessionId) {
            ptySockets.delete(resolvedSessionId);
            if (!exitEmitted) {
              exitEmitted = true;
              callbacks.onExit({
                sessionId: resolvedSessionId,
                exitCode: null,
                signal: null,
              });
            }
          }
        };
      });
    },

    async writePty(sessionId: string, data: string): Promise<void> {
      const ws = ptySockets.get(sessionId);
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const byteLength = new TextEncoder().encode(data).byteLength;
      const maxInputBytes = 4 * 1024 * 1024;
      if (byteLength > maxInputBytes) {
        throw new Error(
          `PTY input exceeds maximum allowed size of ${maxInputBytes} bytes`,
        );
      }
      ws.send(JSON.stringify({ type: "input", data }));
    },

    async resizePty(
      sessionId: string,
      cols: number,
      rows: number,
    ): Promise<void> {
      const ws = ptySockets.get(sessionId);
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "resize", cols, rows }));
    },

    async closePty(sessionId: string): Promise<void> {
      const ws = ptySockets.get(sessionId);
      if (!ws) return;
      ptySockets.delete(sessionId);
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "close" }));
        }
        ws.close(1000, "Client closed terminal");
      } catch {
        // Ignore already-closed WebSocket.
      }
    },
  };
}

export function resolveDesktopBridge(): DesktopBridge {
  if (typeof window !== "undefined" && window.mareDesktop) {
    return window.mareDesktop;
  }

  let preference: ThemePreference = readStoredPreference();
  let resolved: ResolvedTheme =
    preference === "system" ? readSystemTheme() : preference;
  const themeListeners = new Set<(next: ResolvedTheme) => void>();

  applyResolvedTheme(resolved);

  const recompute = () => {
    const next: ResolvedTheme =
      preference === "system" ? readSystemTheme() : preference;
    if (next !== resolved) {
      resolved = next;
      applyResolvedTheme(resolved);
      for (const listener of themeListeners) listener(resolved);
    } else {
      applyResolvedTheme(resolved);
    }
  };

  let mediaQuery: MediaQueryList | null = null;
  let mediaAttached = false;

  const ensureMediaListener = () => {
    if (
      mediaAttached ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    mediaQuery.addEventListener("change", recompute);
    mediaAttached = true;
  };

  const releaseMediaListenerIfUnused = () => {
    if (!mediaAttached || !mediaQuery || themeListeners.size > 0) return;
    mediaQuery.removeEventListener("change", recompute);
    mediaAttached = false;
    mediaQuery = null;
  };

  let browserBusy = false;
  let beforeUnloadListener: ((event: BeforeUnloadEvent) => void) | null = null;

  const setBrowserBusyState = (busy: boolean) => {
    const next = Boolean(busy);
    if (next === browserBusy) return;
    browserBusy = next;
    if (typeof window === "undefined") return;
    if (next && !beforeUnloadListener) {
      beforeUnloadListener = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = "";
      };
      window.addEventListener("beforeunload", beforeUnloadListener);
    } else if (!next && beforeUnloadListener) {
      window.removeEventListener("beforeunload", beforeUnloadListener);
      beforeUnloadListener = null;
    }
  };

  const fallbackBridge: DesktopBridge & {
    setBusyState?: (busy: boolean) => void;
  } = {
    platform: "web",
    isElectron: false,
    async pickDirectory() {
      const entered = window.prompt("Enter workspace folder path:");
      return entered && entered.trim().length > 0 ? entered.trim() : null;
    },
    async openExternal(url: string) {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    async openInEditor(_filePath: string) {
      // Browser mode has no native editor launcher.
    },
    getPathForFile(_file: File) {
      return null;
    },
    async rpcInvoke() {
      // Browser mode uses same-origin WebSocket `/rpc`, not Electron IPC.
    },
    onRpcMessage() {
      return () => {};
    },
    setBusyState: setBrowserBusyState,
    async setKeepAwake(_enabled: boolean) {
      return { active: false };
    },
    async getKeepAwake() {
      return { active: false };
    },
    changes: createBrowserChangesSource(),
    fs: createBrowserFsSource(),
    terminal: createBrowserTerminalBridge(),
    theme: {
      getPreference: () => preference,
      getResolved: () => resolved,
      setPreference(nextPref: ThemePreference) {
        preference = nextPref;
        try {
          window.localStorage.setItem(THEME_STORAGE_KEY, nextPref);
        } catch {
          // ignore
        }
        recompute();
      },
      onResolvedChange(handler) {
        themeListeners.add(handler);
        ensureMediaListener();
        return () => {
          themeListeners.delete(handler);
          releaseMediaListenerIfUnused();
        };
      },
    },
    windowControls: {
      async minimize() {},
      async toggleMaximize() {},
      async close() {},
      async isMaximized() {
        return false;
      },
      async isFullScreen() {
        return false;
      },
    },
  };

  return fallbackBridge;
}
