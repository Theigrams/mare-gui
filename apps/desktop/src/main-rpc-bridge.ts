import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type {
  ChangeSection,
  ConnectionState,
  FilePatchResult,
  JsonRpcId,
  JsonRpcMessage,
  ResolvedTheme,
  ThemePreference,
  UserStyleStatus,
  WorkspaceChangesSnapshot,
  WorkspaceFsEntry,
  WorkspaceFsReadResult,
  WorkspaceFsSearchMatch,
  WorkspaceFsStatResult,
} from "@mare-gui/contracts";
import { createGitChangesSource } from "@mare-gui/changes";
import {
  dialog,
  ipcMain,
  nativeTheme,
  powerSaveBlocker,
  shell,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import type WebSocketType from "ws";
import {
  CorrelatedWorkspaceAuthorizer,
  MARE_IPC,
  assertDesktopSender,
  isAllowedExternalUrl,
  isAllowedRendererOrigin,
  resolveAuthorizedFilePath,
  safelyDisposeSocket,
  type IpcSenderEventLike,
} from "./ipc.js";
import {
  WorkspacePtyManager,
  WorkspaceTerminalRunner,
  ensureUserGuiStyleDir,
  getUserStyleStatus,
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
  statWorkspaceFile,
  type MareHostManager,
  type MareHostStatus,
} from "@mare-gui/host";

// Load `ws` via Node's runtime require so esbuild's ESM bundle does not fail on
// dynamic `require("events")` inside the CJS `ws` package.
const nodeRequire = createRequire(import.meta.url);
const WS_MODULE_ID = "ws";
const WebSocketCtor = nodeRequire(WS_MODULE_ID) as typeof WebSocketType;

export interface MainRpcBridgeOptions {
  hostManager: MareHostManager;
  getMainWindow: () => BrowserWindow | null;
  devOrigin: string | null;
  initialWorkspaces?: string[];
  onThemePreferenceChanged?: (preference: ThemePreference) => void;
  initialThemePreference?: ThemePreference;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

const WS_CLOSE_TOKEN_ROTATED = 4001;
const RECONNECT_BASE_MS = 350;
const RECONNECT_MAX_MS = 8_000;
const MAX_AUTH_RETRIES = 1;

function isJsonRpcObject(value: unknown): value is JsonRpcMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).jsonrpc === "2.0"
  );
}

function isReverseRequestMessage(
  msg: JsonRpcMessage,
): msg is JsonRpcMessage & { id: JsonRpcId; method: string } {
  return (
    "method" in msg &&
    typeof msg.method === "string" &&
    "id" in msg &&
    msg.id !== undefined &&
    msg.id !== null
  );
}

function isResponseMessage(
  msg: JsonRpcMessage,
): msg is JsonRpcMessage & { id: JsonRpcId } {
  return (
    !("method" in msg) &&
    "id" in msg &&
    msg.id !== undefined &&
    msg.id !== null &&
    ("result" in msg || "error" in msg)
  );
}

function serializeRpcId(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Owns the authenticated WebSocket connection from Electron Main to local `mare`
 * (`Authorization: Bearer <token>`) and exposes narrow, sender-validated IPC handlers
 * for RPC messaging, read-only Git changes, directory picking, editor opening,
 * theme sync, and window controls.
 */
export class MainRpcBridge {
  private readonly options: MainRpcBridgeOptions;
  private socket: WebSocketType | null = null;
  private connectionState: ConnectionState = "disconnected";
  private connectionGeneration = 0;
  private rendererGeneration = 0;
  private hasAttachedAnyWindow = false;
  private socketUsedByRenderer = false;
  private rendererBusy = false;
  private powerSaveBlockerId: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private authRefreshAttempts = 0;
  private disposed = false;

  /**
   * Maps serialized reverse-request id -> connectionGeneration that delivered it,
   * so stale renderer replies after a reconnect are dropped cleanly.
   */
  private readonly pendingReverseRequests = new Map<string, number>();

  /** Authorized workspace roots (absolute, normalized) permitted for Git changes queries. */
  private readonly authorizedRoots = new Set<string>();
  private readonly workspaceAuthorizer = new CorrelatedWorkspaceAuthorizer();
  private readonly terminalRunner = new WorkspaceTerminalRunner();
  private readonly ptyManager = new WorkspacePtyManager();
  private readonly runGenerations = new Map<string, number>();
  private readonly ptyGenerations = new Map<string, number>();
  private readonly attachedWebContents = new WeakSet<WebContents>();
  private themePreference: ThemePreference;
  private readonly registeredInvokeChannels: string[] = [];
  private readonly registeredSyncChannels: string[] = [];
  private readonly registeredOnChannels: string[] = [];

  constructor(options: MainRpcBridgeOptions) {
    this.options = options;
    this.themePreference = options.initialThemePreference ?? "system";
    for (const root of options.initialWorkspaces ?? [process.cwd()]) {
      this.authorizeWorkspaceRoot(root);
    }
  }

  authorizeWorkspaceRoot(rootPath: string): void {
    const trimmed = rootPath.trim();
    if (!trimmed) return;
    this.authorizedRoots.add(path.resolve(trimmed));
  }

  getAuthorizedRoots(): string[] {
    return Array.from(this.authorizedRoots);
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  getResolvedTheme(): ResolvedTheme {
    if (this.themePreference === "light" || this.themePreference === "dark") {
      return this.themePreference;
    }
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  }

  setInitialThemePreference(preference: ThemePreference): void {
    this.themePreference = preference;
  }

  isRendererBusy(): boolean {
    return this.rendererBusy;
  }

  isKeepAwakeActive(): boolean {
    if (this.powerSaveBlockerId === null) return false;
    try {
      return powerSaveBlocker.isStarted(this.powerSaveBlockerId);
    } catch {
      return false;
    }
  }

  releaseKeepAwake(): void {
    if (this.powerSaveBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(this.powerSaveBlockerId)) {
          powerSaveBlocker.stop(this.powerSaveBlockerId);
        }
      } catch {
        // ignore
      }
      this.powerSaveBlockerId = null;
    }
  }

  getRendererGeneration(): number {
    return this.rendererGeneration;
  }

  /**
   * Tracks per-WebContents navigation/lifecycle generation so Cmd+R reload,
   * Cmd+W + reopen, and renderer crashes immediately dispose old PTYs/runs and
   * recycle the upstream Mare WebSocket (preventing `connection already initialized`).
   */
  attachWebContents(wc: WebContents): void {
    if (this.attachedWebContents.has(wc)) return;
    this.attachedWebContents.add(wc);

    if (this.hasAttachedAnyWindow) {
      void this.resetRendererGeneration("window-reopen", {
        resetBusy: true,
        reconnect: true,
      });
    }
    this.hasAttachedAnyWindow = true;

    let mainFrameNavCount = 0;
    wc.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      mainFrameNavCount++;
      // Preserve an unused cold-start socket on the very first document load;
      // recycle immediately on any reload or if the renderer already sent RPCs.
      if (mainFrameNavCount > 1 || this.socketUsedByRenderer) {
        void this.resetRendererGeneration("navigation", {
          resetBusy: true,
          reconnect: true,
        });
      }
    });

    wc.once("destroyed", () => {
      void this.resetRendererGeneration("destroyed", {
        resetBusy: true,
        reconnect: false,
      });
    });
  }

  async handleRendererGone(_wc?: WebContents): Promise<void> {
    await this.resetRendererGeneration("render-process-gone", {
      resetBusy: true,
      reconnect: true,
    });
  }

  private async disposeStaleGenerationResources(
    nextGen: number,
  ): Promise<void> {
    const staleRunIds: string[] = [];
    for (const [runId, gen] of this.runGenerations) {
      if (gen < nextGen) {
        staleRunIds.push(runId);
      }
    }
    for (const runId of staleRunIds) {
      this.runGenerations.delete(runId);
    }

    const stalePtyIds: string[] = [];
    for (const [sessionId, gen] of this.ptyGenerations) {
      if (gen < nextGen) {
        stalePtyIds.push(sessionId);
      }
    }
    for (const sessionId of stalePtyIds) {
      this.ptyGenerations.delete(sessionId);
    }

    await Promise.all([
      ...staleRunIds.map((id) =>
        this.terminalRunner.killCommand(id).catch(() => {}),
      ),
      ...stalePtyIds.map((id) =>
        this.ptyManager.closePty(id).catch(() => {}),
      ),
    ]);
  }

  async resetRendererGeneration(
    reason: string,
    opts: { resetBusy?: boolean; reconnect: boolean; waitForOpen?: boolean },
  ): Promise<void> {
    if (this.disposed) return;
    const nextGen = ++this.rendererGeneration;
    if (opts.resetBusy) {
      this.rendererBusy = false;
    }
    this.log("info", `Resetting renderer generation -> ${nextGen} (${reason})`);

    const cleanupPromise = this.disposeStaleGenerationResources(nextGen);

    if (opts.reconnect) {
      await Promise.all([
        cleanupPromise,
        this.recycleSocket({ waitForOpen: opts.waitForOpen }),
      ]);
    } else {
      await Promise.all([
        cleanupPromise,
        this.socket || this.socketUsedByRenderer
          ? this.disconnect()
          : Promise.resolve(),
      ]);
    }
  }

  async recycleSocket(opts?: { waitForOpen?: boolean }): Promise<void> {
    if (this.disposed) return;
    this.clearReconnectTimer();
    this.connectionGeneration++;
    this.socketUsedByRenderer = false;
    this.pendingReverseRequests.clear();
    this.workspaceAuthorizer.clear();
    this.reconnectAttempts = 0;
    this.authRefreshAttempts = 0;

    const sock = this.socket;
    this.socket = null;
    if (sock) {
      safelyDisposeSocket(sock, "close", 1000, "client reload");
    }

    this.setConnectionState("connecting");
    await this.connect({ waitForOpen: opts?.waitForOpen });
  }

  async restartHostAndReconnect(): Promise<void> {
    if (this.disposed) return;
    await this.disconnect();
    this.reconnectAttempts = 0;
    this.authRefreshAttempts = 0;
    this.setConnectionState("connecting");
    await this.options.hostManager.restart();
    if (this.disposed) return;
    await this.connect({ waitForOpen: true });
  }

  installIpcHandlers(): void {
    const registerInvoke = <TArgs extends unknown[], TResult>(
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
    ) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (event, ...args) => {
        this.assertSender(event);
        return handler(event, ...(args as TArgs));
      });
      this.registeredInvokeChannels.push(channel);
    };

    const registerSync = (
      channel: string,
      handler: (event: IpcMainEvent) => void,
    ) => {
      ipcMain.removeAllListeners(channel);
      ipcMain.on(channel, (event) => {
        try {
          this.assertSender(event);
          handler(event);
        } catch (err) {
          event.returnValue = {
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
      this.registeredSyncChannels.push(channel);
    };

    const registerOn = <TArgs extends unknown[]>(
      channel: string,
      handler: (event: IpcMainEvent, ...args: TArgs) => void,
    ) => {
      ipcMain.removeAllListeners(channel);
      ipcMain.on(channel, (event, ...args) => {
        try {
          this.assertSender(event);
          handler(event, ...(args as TArgs));
        } catch {
          // Reject untrusted one-way IPC silently
        }
      });
      this.registeredOnChannels.push(channel);
    };

    // --- RPC ---
    registerInvoke(MARE_IPC.rpcGetState, () => this.connectionState);

    registerInvoke(MARE_IPC.rpcReset, async () => {
      await this.resetRendererGeneration("ipc-reset", {
        resetBusy: false,
        reconnect: true,
        waitForOpen: true,
      });
    });

    // --- Host lifecycle & busy state ---
    registerInvoke(
      MARE_IPC.hostStatus,
      (): MareHostStatus => this.options.hostManager.getStatus(),
    );

    registerInvoke(MARE_IPC.hostRestart, async () => {
      await this.restartHostAndReconnect();
    });

    registerOn(MARE_IPC.appSetBusy, (_event, busy: unknown) => {
      this.rendererBusy = Boolean(busy);
    });

    // --- Session-level Keep Computer Awake (powerSaveBlocker) ---
    registerInvoke(
      MARE_IPC.powerSetKeepAwake,
      (_event, enabled: unknown): { active: boolean } => {
        const want = Boolean(enabled);
        if (want) {
          if (!this.isKeepAwakeActive()) {
            this.powerSaveBlockerId = powerSaveBlocker.start(
              "prevent-app-suspension",
            );
          }
        } else {
          this.releaseKeepAwake();
        }
        return { active: this.isKeepAwakeActive() };
      },
    );

    registerInvoke(
      MARE_IPC.powerGetKeepAwake,
      (): { active: boolean } => ({ active: this.isKeepAwakeActive() }),
    );

    registerInvoke(MARE_IPC.rpcSend, async (_event, rawMessage: unknown) => {
      if (!isJsonRpcObject(rawMessage)) {
        throw new Error("mare-gui desktop: invalid JSON-RPC 2.0 message");
      }

      // Generation check for reverse-request replies from renderer: drop stale replies cleanly.
      // Keep the entry in pendingReverseRequests until socket.send() actually succeeds so
      // send failures surface cleanly and remain retryable.
      let pendingReverseKey: string | null = null;
      let pendingReverseGen: number | null = null;
      if (isResponseMessage(rawMessage)) {
        const key = serializeRpcId(rawMessage.id);
        const expectedGen = this.pendingReverseRequests.get(key);
        if (expectedGen === undefined || expectedGen !== this.connectionGeneration) {
          this.log(
            "warn",
            `Dropping stale reverse-request reply for id=${String(rawMessage.id)}`,
          );
          return;
        }
        pendingReverseKey = key;
        pendingReverseGen = expectedGen;
      }

      const activeSocket = this.socket;
      if (!activeSocket || activeSocket.readyState !== WebSocketCtor.OPEN) {
        throw new Error(
          `mare RPC socket is not ready (state: ${this.connectionState})`,
        );
      }

      // Track outbound discovery/session request IDs BEFORE socket.send() so fast
      // loopback responses never beat registration (never authorizes outbound params directly).
      this.workspaceAuthorizer.trackOutboundRequest(rawMessage);
      this.socketUsedByRenderer = true;

      const payload = JSON.stringify(rawMessage);
      await new Promise<void>((resolve, reject) => {
        try {
          activeSocket.send(payload, (err?: Error) => {
            if (err) reject(err);
            else resolve();
          });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      if (
        pendingReverseKey !== null &&
        pendingReverseGen !== null &&
        this.connectionGeneration === pendingReverseGen &&
        this.pendingReverseRequests.get(pendingReverseKey) === pendingReverseGen
      ) {
        this.pendingReverseRequests.delete(pendingReverseKey);
      }
    });

    // --- Read-only Git Changes ---
    registerInvoke(
      MARE_IPC.changesList,
      async (_event, workspaceRoot: unknown): Promise<WorkspaceChangesSnapshot> => {
        if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
          throw new Error("mare-gui desktop: workspaceRoot must be a non-empty string");
        }
        const resolvedRoot = this.assertAuthorizedWorkspace(workspaceRoot);
        const source = createGitChangesSource({
          allowedRoots: this.getAuthorizedRoots(),
        });
        return source.listChanges(resolvedRoot);
      },
    );

    registerInvoke(
      MARE_IPC.changesPatch,
      async (
        _event,
        workspaceRoot: unknown,
        filePath: unknown,
        staged?: unknown,
      ): Promise<FilePatchResult> => {
        if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
          throw new Error("mare-gui desktop: workspaceRoot must be a non-empty string");
        }
        if (typeof filePath !== "string" || filePath.length === 0) {
          throw new Error("mare-gui desktop: filePath must be a non-empty string");
        }
        const resolvedRoot = this.assertAuthorizedWorkspace(workspaceRoot);
        const source = createGitChangesSource({
          allowedRoots: this.getAuthorizedRoots(),
        });
        return source.getFilePatch(resolvedRoot, filePath, Boolean(staged));
      },
    );

    registerInvoke(
      MARE_IPC.changesDiscardFile,
      async (
        _event,
        workspaceRoot: unknown,
        filePath: unknown,
        section?: unknown,
      ): Promise<void> => {
        if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
          throw new Error("mare-gui desktop: workspaceRoot must be a non-empty string");
        }
        if (typeof filePath !== "string" || filePath.length === 0) {
          throw new Error("mare-gui desktop: filePath must be a non-empty string");
        }
        let validSection: ChangeSection | undefined;
        if (section !== undefined) {
          if (
            section !== "staged" &&
            section !== "unstaged" &&
            section !== "untracked"
          ) {
            throw new Error("mare-gui desktop: invalid change section");
          }
          validSection = section;
        }
        const resolvedRoot = this.assertAuthorizedWorkspace(workspaceRoot);
        const source = createGitChangesSource({
          allowedRoots: this.getAuthorizedRoots(),
        });
        if (!source.discardFile) {
          throw new Error("mare-gui desktop: discardFile is not supported");
        }
        await source.discardFile(resolvedRoot, filePath, validSection);
      },
    );

    registerInvoke(
      MARE_IPC.changesDiscardHunk,
      async (
        _event,
        workspaceRoot: unknown,
        filePath: unknown,
        patch: unknown,
        staged?: unknown,
      ): Promise<void> => {
        if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
          throw new Error("mare-gui desktop: workspaceRoot must be a non-empty string");
        }
        if (typeof filePath !== "string" || filePath.length === 0) {
          throw new Error("mare-gui desktop: filePath must be a non-empty string");
        }
        if (typeof patch !== "string" || patch.length === 0) {
          throw new Error("mare-gui desktop: patch must be a non-empty string");
        }
        const resolvedRoot = this.assertAuthorizedWorkspace(workspaceRoot);
        const source = createGitChangesSource({
          allowedRoots: this.getAuthorizedRoots(),
        });
        if (!source.discardHunk) {
          throw new Error("mare-gui desktop: discardHunk is not supported");
        }
        await source.discardHunk(resolvedRoot, filePath, patch, Boolean(staged));
      },
    );

    // --- Workspace Filesystem (listDir with isSymlink, readFile, statFile, searchFiles) ---
    registerInvoke(
      MARE_IPC.fsListDir,
      async (_event, dirPath: unknown): Promise<WorkspaceFsEntry[]> => {
        if (typeof dirPath !== "string" || !dirPath.trim()) {
          throw new Error("mare-gui desktop: dirPath must be a non-empty string");
        }
        return listWorkspaceDir(dirPath, this.authorizedRoots);
      },
    );

    registerInvoke(
      MARE_IPC.fsReadFile,
      async (
        _event,
        filePath: unknown,
        opts?: { maxBytes?: unknown },
      ): Promise<WorkspaceFsReadResult> => {
        if (typeof filePath !== "string" || !filePath.trim()) {
          throw new Error("mare-gui desktop: filePath must be a non-empty string");
        }
        const maxBytes =
          typeof opts?.maxBytes === "number" ? opts.maxBytes : undefined;
        return readWorkspaceFile(filePath, this.authorizedRoots, { maxBytes });
      },
    );

    registerInvoke(
      MARE_IPC.fsStatFile,
      async (_event, filePath: unknown): Promise<WorkspaceFsStatResult> => {
        if (typeof filePath !== "string" || !filePath.trim()) {
          throw new Error("mare-gui desktop: filePath must be a non-empty string");
        }
        return statWorkspaceFile(filePath, this.authorizedRoots);
      },
    );

    registerInvoke(
      MARE_IPC.fsSearch,
      async (
        _event,
        dirPath: unknown,
        query: unknown,
        opts?: { limit?: unknown },
      ): Promise<WorkspaceFsSearchMatch[]> => {
        if (typeof dirPath !== "string" || !dirPath.trim()) {
          throw new Error("mare-gui desktop: dirPath must be a non-empty string");
        }
        if (typeof query !== "string") {
          throw new Error("mare-gui desktop: query must be a string");
        }
        const limit = typeof opts?.limit === "number" ? opts.limit : undefined;
        return searchWorkspaceFiles(dirPath, query, this.authorizedRoots, {
          limit,
        });
      },
    );

    // --- Native directory picker ---
    registerInvoke(MARE_IPC.pickDirectory, async (): Promise<string | null> => {
      const win = this.options.getMainWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        properties: ["openDirectory", "createDirectory"],
        title: "Choose Workspace Folder",
      };
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      const picked = path.resolve(result.filePaths[0]);
      this.authorizeWorkspaceRoot(picked);
      return picked;
    });

    // --- External links & editor ---
    registerInvoke(MARE_IPC.openExternal, async (_event, url: unknown) => {
      if (typeof url !== "string" || !isAllowedExternalUrl(url)) {
        throw new Error("mare-gui desktop: disallowed external URL");
      }
      await shell.openExternal(url);
    });

    registerInvoke(
      MARE_IPC.openInEditor,
      async (
        _event,
        filePath: unknown,
        opts?: { line?: number; column?: number; workspaceRoot?: string },
      ) => {
        if (typeof filePath !== "string" || filePath.length === 0) {
          throw new Error("mare-gui desktop: invalid file path");
        }
        await this.openFileInEditor(filePath, opts);
      },
    );

    registerInvoke(MARE_IPC.openMareConfig, async () => {
      await this.openMareConfigFile();
    });

    registerInvoke(
      MARE_IPC.userStylesStatus,
      async (): Promise<UserStyleStatus> => getUserStyleStatus(),
    );

    registerInvoke(
      MARE_IPC.userStylesOpenFolder,
      async (): Promise<UserStyleStatus> => {
        const status = await ensureUserGuiStyleDir();
        await shell.openPath(status.configDir);
        return getUserStyleStatus();
      },
    );

    // --- Workspace Terminal runner ---
    registerInvoke(
      MARE_IPC.terminalRun,
      async (
        event,
        cwd: unknown,
        command: unknown,
      ): Promise<{ runId: string }> => {
        if (typeof cwd !== "string" || !cwd.trim()) {
          throw new Error("mare-gui desktop: terminal cwd must be a non-empty string");
        }
        if (typeof command !== "string" || !command.trim()) {
          throw new Error("mare-gui desktop: terminal command must be a non-empty string");
        }
        const resolvedCwd = resolveAuthorizedFilePath(cwd, this.authorizedRoots);
        const sender = event.sender;
        const ownerGen = this.rendererGeneration;
        const result = await this.terminalRunner.runCommand(resolvedCwd, command, {
          onChunk: (ev) => {
            if (
              ownerGen === this.rendererGeneration &&
              this.canPushToWebContents(sender)
            ) {
              sender.send(MARE_IPC.terminalChunk, ev);
            }
          },
          onExit: (ev) => {
            this.runGenerations.delete(ev.runId);
            if (
              ownerGen === this.rendererGeneration &&
              this.canPushToWebContents(sender)
            ) {
              sender.send(MARE_IPC.terminalExit, ev);
            }
          },
        });
        if (this.disposed || ownerGen !== this.rendererGeneration) {
          void this.terminalRunner.killCommand(result.runId).catch(() => {});
          throw new Error("mare-gui desktop: renderer reloaded while starting terminal command");
        }
        this.runGenerations.set(result.runId, ownerGen);
        return result;
      },
    );

    registerInvoke(MARE_IPC.terminalKill, async (_event, runId: unknown) => {
      if (typeof runId !== "string" || !runId.trim()) {
        throw new Error("mare-gui desktop: terminal runId must be a non-empty string");
      }
      this.runGenerations.delete(runId);
      await this.terminalRunner.killCommand(runId);
    });

    // --- Interactive Workspace PTY ---
    registerInvoke(
      MARE_IPC.terminalPtyOpen,
      async (
        event,
        cwd: unknown,
        opts?: { cols?: unknown; rows?: unknown },
      ) => {
        if (typeof cwd !== "string" || !cwd.trim()) {
          throw new Error("mare-gui desktop: terminal PTY cwd must be a non-empty string");
        }
        const resolvedCwd = resolveAuthorizedFilePath(cwd, this.authorizedRoots);
        const cols = typeof opts?.cols === "number" ? opts.cols : undefined;
        const rows = typeof opts?.rows === "number" ? opts.rows : undefined;
        const sender = event.sender;
        const ownerGen = this.rendererGeneration;
        const info = await this.ptyManager.openPty(
          resolvedCwd,
          { cols, rows },
          {
            onData: (ev) => {
              if (
                ownerGen === this.rendererGeneration &&
                this.canPushToWebContents(sender)
              ) {
                sender.send(MARE_IPC.terminalPtyData, ev);
              }
            },
            onExit: (ev) => {
              this.ptyGenerations.delete(ev.sessionId);
              if (
                ownerGen === this.rendererGeneration &&
                this.canPushToWebContents(sender)
              ) {
                sender.send(MARE_IPC.terminalPtyExit, ev);
              }
            },
          },
        );
        if (this.disposed || ownerGen !== this.rendererGeneration) {
          void this.ptyManager.closePty(info.sessionId).catch(() => {});
          throw new Error("mare-gui desktop: renderer reloaded while opening PTY");
        }
        this.ptyGenerations.set(info.sessionId, ownerGen);
        return info;
      },
    );

    registerInvoke(
      MARE_IPC.terminalPtyWrite,
      (_event, sessionId: unknown, data: unknown) => {
        if (typeof sessionId !== "string" || !sessionId.trim()) {
          throw new Error("mare-gui desktop: terminal PTY sessionId must be a non-empty string");
        }
        if (typeof data !== "string") {
          throw new Error("mare-gui desktop: terminal PTY data must be a string");
        }
        this.ptyManager.writePty(sessionId, data);
      },
    );

    registerInvoke(
      MARE_IPC.terminalPtyResize,
      (_event, sessionId: unknown, cols: unknown, rows: unknown) => {
        if (typeof sessionId !== "string" || !sessionId.trim()) {
          throw new Error("mare-gui desktop: terminal PTY sessionId must be a non-empty string");
        }
        if (typeof cols !== "number" || typeof rows !== "number") {
          throw new Error("mare-gui desktop: terminal PTY cols/rows must be numbers");
        }
        this.ptyManager.resizePty(sessionId, cols, rows);
      },
    );

    registerInvoke(MARE_IPC.terminalPtyClose, async (_event, sessionId: unknown) => {
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        throw new Error("mare-gui desktop: terminal PTY sessionId must be a non-empty string");
      }
      this.ptyGenerations.delete(sessionId);
      await this.ptyManager.closePty(sessionId);
    });

    // --- Theme & initial desktop bootstrap metadata ---
    registerSync(MARE_IPC.themeGetInitial, (event) => {
      event.returnValue = {
        preference: this.themePreference,
        resolved: this.getResolvedTheme(),
        homeDir: os.homedir(),
      };
    });

    registerInvoke(MARE_IPC.themeSetPreference, (_event, pref: unknown) => {
      if (pref !== "system" && pref !== "light" && pref !== "dark") {
        throw new Error("mare-gui desktop: invalid theme preference");
      }
      this.themePreference = pref;
      nativeTheme.themeSource = pref;
      this.options.onThemePreferenceChanged?.(pref);
      this.broadcastTheme();
      return this.getResolvedTheme();
    });

    // --- Window controls ---
    registerInvoke(MARE_IPC.windowMinimize, () => {
      this.options.getMainWindow()?.minimize();
    });
    registerInvoke(MARE_IPC.windowToggleMaximize, () => {
      const win = this.options.getMainWindow();
      if (!win) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    });
    registerInvoke(MARE_IPC.windowClose, () => {
      this.options.getMainWindow()?.close();
    });
    registerInvoke(MARE_IPC.windowIsMaximized, () => {
      return this.options.getMainWindow()?.isMaximized() ?? false;
    });
    registerInvoke(MARE_IPC.windowIsFullScreen, () => {
      return this.options.getMainWindow()?.isFullScreen() ?? false;
    });
  }

  broadcastTheme(): void {
    this.sendToRenderer(MARE_IPC.themeResolvedChanged, this.getResolvedTheme());
  }

  async connect(opts?: { waitForOpen?: boolean }): Promise<void> {
    if (this.disposed) return;
    this.clearReconnectTimer();
    this.setConnectionState(
      this.reconnectAttempts > 0 ? "reconnecting" : "connecting",
    );

    let endpoint = this.options.hostManager.getEndpoint();
    if (!endpoint) {
      try {
        endpoint = await this.options.hostManager.start();
      } catch (err) {
        this.log(
          "error",
          `Unable to start mare host: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.setConnectionState("disconnected");
        this.scheduleReconnect();
        return;
      }
    }

    if (this.disposed) return;
    const openPromise = this.openSocket(endpoint.wsUrl, endpoint.token);
    if (opts?.waitForOpen) {
      await openPromise;
    }
  }

  async disconnect(): Promise<void> {
    this.clearReconnectTimer();
    this.connectionGeneration++;
    this.socketUsedByRenderer = false;
    this.pendingReverseRequests.clear();
    this.workspaceAuthorizer.clear();
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      safelyDisposeSocket(sock, "close", 1000, "client disconnect");
    }
    this.setConnectionState("disconnected");
  }

  async disposeTerminalRuns(): Promise<void> {
    this.runGenerations.clear();
    this.ptyGenerations.clear();
    await Promise.all([
      this.terminalRunner.disposeAll(),
      this.ptyManager.disposeAll(),
    ]);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.rendererBusy = false;
    this.releaseKeepAwake();
    this.runGenerations.clear();
    this.ptyGenerations.clear();
    await Promise.all([
      this.disconnect(),
      this.terminalRunner.disposeAll(),
      this.ptyManager.disposeAll(),
    ]);
    for (const channel of this.registeredInvokeChannels) {
      ipcMain.removeHandler(channel);
    }
    for (const channel of this.registeredSyncChannels) {
      ipcMain.removeAllListeners(channel);
    }
    for (const channel of this.registeredOnChannels) {
      ipcMain.removeAllListeners(channel);
    }
    this.registeredInvokeChannels.length = 0;
    this.registeredSyncChannels.length = 0;
    this.registeredOnChannels.length = 0;
  }

  private openSocket(wsUrl: string, token: string): Promise<void> {
    if (this.socket) {
      safelyDisposeSocket(this.socket, "terminate");
      this.socket = null;
    }

    const gen = ++this.connectionGeneration;
    this.socketUsedByRenderer = false;
    this.pendingReverseRequests.clear();
    this.workspaceAuthorizer.clear();

    const ws = new WebSocketCtor(wsUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      perMessageDeflate: false,
      handshakeTimeout: 10_000,
    });
    this.socket = ws;

    let handledUpgradeError = false;
    let resolveOpen!: () => void;
    let settledOpen = false;
    const settleOpen = () => {
      if (settledOpen) return;
      settledOpen = true;
      clearTimeout(openTimer);
      resolveOpen();
    };
    const openPromise = new Promise<void>((resolve) => {
      resolveOpen = resolve;
    });
    const openTimer = setTimeout(settleOpen, 10_000);
    openTimer.unref?.();

    ws.on("open", () => {
      if (this.disposed || gen !== this.connectionGeneration) {
        ws.close(1000);
        settleOpen();
        return;
      }
      this.reconnectAttempts = 0;
      this.authRefreshAttempts = 0;
      this.setConnectionState("ready");
      settleOpen();
    });

    ws.on("message", (data, isBinary) => {
      if (this.disposed || gen !== this.connectionGeneration || isBinary) {
        return;
      }
      const text =
        typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : Array.isArray(data)
              ? Buffer.concat(data).toString("utf8")
              : Buffer.from(data as ArrayBuffer).toString("utf8");

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.log("warn", "Ignoring malformed JSON frame from mare");
        return;
      }

      if (!isJsonRpcObject(parsed)) {
        return;
      }

      this.workspaceAuthorizer.consumeInboundResponse(parsed, (root) => {
        this.authorizeWorkspaceRoot(root);
      });

      // Track reverse requests and $/cancel_request by connection generation.
      if (isReverseRequestMessage(parsed)) {
        this.pendingReverseRequests.set(serializeRpcId(parsed.id), gen);
      } else if (
        "method" in parsed &&
        parsed.method === "$/cancel_request" &&
        parsed.params &&
        typeof parsed.params === "object" &&
        "id" in parsed.params
      ) {
        const cancelId = (parsed.params as { id?: unknown }).id;
        if (typeof cancelId === "string" || typeof cancelId === "number") {
          this.pendingReverseRequests.delete(serializeRpcId(cancelId));
        }
      }

      this.sendToRenderer(MARE_IPC.rpcMessage, parsed);
    });

    ws.on("unexpected-response", (_req, res) => {
      settleOpen();
      if (this.disposed || gen !== this.connectionGeneration) return;
      handledUpgradeError = true;
      const status = res.statusCode ?? 0;
      res.resume();

      if (status === 429) {
        // Respect mare's 30s lockout — do not hammer retries.
        this.log("error", "mare RPC rejected with HTTP 429 (rate limited)");
        this.setConnectionState("rate_limited");
        return;
      }

      if (status === 401 || status === 403) {
        if (this.authRefreshAttempts < MAX_AUTH_RETRIES) {
          this.authRefreshAttempts++;
          this.log(
            "warn",
            `mare RPC returned HTTP ${status}; refreshing host token file once`,
          );
          void this.refreshAndReconnect(gen);
          return;
        }
        this.log("error", `mare RPC authentication failed (HTTP ${status})`);
        this.setConnectionState("auth_error");
        return;
      }

      this.log("warn", `mare RPC unexpected HTTP ${status}; scheduling reconnect`);
      this.setConnectionState("reconnecting");
      this.scheduleReconnect();
    });

    ws.on("close", (code) => {
      settleOpen();
      if (this.disposed || gen !== this.connectionGeneration) return;
      this.socket = null;
      this.socketUsedByRenderer = false;
      this.pendingReverseRequests.clear();

      if (handledUpgradeError) {
        return;
      }

      if (code === WS_CLOSE_TOKEN_ROTATED) {
        this.log(
          "info",
          "mare rotated host token (WS 4001); re-reading token file and reconnecting",
        );
        this.setConnectionState("reconnecting");
        void this.refreshAndReconnect(gen);
        return;
      }

      this.setConnectionState("reconnecting");
      this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      settleOpen();
      if (this.disposed || gen !== this.connectionGeneration) return;
      if (!handledUpgradeError) {
        this.log("warn", `mare RPC socket error: ${err.message}`);
      }
    });

    return openPromise;
  }

  private async refreshAndReconnect(gen: number): Promise<void> {
    if (this.disposed || gen !== this.connectionGeneration) return;
    try {
      const freshToken = await this.options.hostManager.refreshToken();
      const endpoint = this.options.hostManager.getEndpoint();
      if (this.disposed || gen !== this.connectionGeneration || !endpoint) {
        return;
      }
      this.openSocket(endpoint.wsUrl, freshToken);
    } catch (err) {
      this.log(
        "error",
        `Failed to refresh mare host token: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.setConnectionState("auth_error");
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    this.clearReconnectTimer();
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    this.sendToRenderer(MARE_IPC.rpcState, next);
  }

  private canPushToWebContents(wc: WebContents): boolean {
    if (wc.isDestroyed()) return false;
    return isAllowedRendererOrigin(wc.getURL(), this.options.devOrigin);
  }

  private sendToRenderer(channel: string, payload: unknown): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (!this.canPushToWebContents(win.webContents)) return;
    win.webContents.send(channel, payload);
  }

  private assertSender(event: IpcSenderEventLike): void {
    const win = this.options.getMainWindow();
    if (!win || win.isDestroyed()) {
      throw new Error(
        "mare-gui desktop: rejected IPC while main window is unavailable",
      );
    }
    assertDesktopSender(event, {
      expectedSender: win.webContents,
      expectedMainFrame: win.webContents.mainFrame,
      devOrigin: this.options.devOrigin,
    });
  }

  private assertAuthorizedWorkspace(workspaceRoot: string): string {
    const resolved = path.resolve(workspaceRoot);
    let realTarget: string | null = null;
    try {
      realTarget = realpathSync(resolved);
    } catch {
      realTarget = null;
    }
    for (const allowed of this.authorizedRoots) {
      if (resolved === allowed) {
        return resolved;
      }
      if (realTarget !== null) {
        try {
          if (realpathSync(allowed) === realTarget) {
            return realTarget;
          }
        } catch {
          // ignore non-existent root
        }
      }
    }
    throw new Error(
      `mare-gui desktop: workspace path is not authorized for git inspection`,
    );
  }

  private async openMareConfigFile(): Promise<void> {
    const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
    const configRoot =
      xdgConfigHome && path.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : path.join(os.homedir(), ".config");
    const configDir = path.join(configRoot, "mare");
    const configPath = path.join(configDir, "init.lua");
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(
        configPath,
        "-- Mare user configuration (`$XDG_CONFIG_HOME/mare/init.lua` or `~/.config/mare/init.lua`)\n-- Docs: https://github.com/signalridge/mare\n\nmare.setup {\n}\n",
        { encoding: "utf8", flag: "wx", mode: 0o600 },
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
    }
    await this.launchEditorForResolvedPath(configPath);
  }

  private async openFileInEditor(
    filePath: string,
    opts?: { line?: number; column?: number; workspaceRoot?: string },
  ): Promise<void> {
    const resolved = resolveAuthorizedFilePath(
      filePath,
      this.authorizedRoots,
      opts?.workspaceRoot,
    );
    await stat(resolved);
    await this.launchEditorForResolvedPath(resolved, opts);
  }

  private async launchEditorForResolvedPath(
    resolved: string,
    opts?: { line?: number; column?: number },
  ): Promise<void> {

    const line =
      typeof opts?.line === "number" && Number.isInteger(opts.line) && opts.line > 0
        ? opts.line
        : undefined;
    const col =
      typeof opts?.column === "number" &&
      Number.isInteger(opts.column) &&
      opts.column > 0
        ? opts.column
        : undefined;

    const explicitMareEditor = (process.env.MARE_EDITOR || "").trim();
    const envEditor = (process.env.VISUAL || process.env.EDITOR || "").trim();
    const isTtyOnlyEditor = (cmd: string): boolean => {
      const base = path.basename(cmd.split(/\s+/)[0] ?? "").toLowerCase();
      return /^(vi|vim|nvim|nano|pico|ed|ex|less|more|emacsclient)$/.test(base);
    };
    // Honor explicit MARE_EDITOR, or VISUAL/EDITOR only when it is a GUI editor
    // (TTY-only editors like vim/nano silently exit with stdio: "ignore", so fall back to OS opener).
    const editorEnv =
      explicitMareEditor ||
      (envEditor && !isTtyOnlyEditor(envEditor) ? envEditor : "");

    if (editorEnv) {
      const parts = editorEnv.split(/\s+/).filter(Boolean);
      const editorBin = parts[0];
      const editorFlags = parts.slice(1);
      const target =
        line !== undefined
          ? `${resolved}:${line}${col !== undefined ? `:${col}` : ""}`
          : resolved;
      const isGotoEditor = /\b(code|code-insiders|cursor|zed|subl)\b/i.test(
        editorBin,
      );
      const args = isGotoEditor
        ? [...editorFlags, "-g", target]
        : [...editorFlags, resolved];
      const launched = await new Promise<boolean>((resolveLaunch) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolveLaunch(ok);
        };
        try {
          const child = spawn(editorBin, args, {
            detached: true,
            stdio: "ignore",
          });
          child.once("error", (err) => {
            this.log(
              "warn",
              `Failed to launch editor "${editorBin}" (${err.message}); falling back to OS opener`,
            );
            done(false);
          });
          child.once("spawn", () => {
            child.unref();
            done(true);
          });
        } catch {
          done(false);
        }
      });
      if (launched) {
        return;
      }
    }

    const errMsg = await shell.openPath(resolved);
    if (errMsg) {
      this.log(
        "warn",
        `shell.openPath failed (${errMsg}); revealing file in OS file manager`,
      );
      shell.showItemInFolder(resolved);
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    if (this.options.log) {
      this.options.log(level, message);
      return;
    }
    if (level === "error") console.error(`[main-rpc-bridge] ${message}`);
    else if (level === "warn") console.warn(`[main-rpc-bridge] ${message}`);
  }
}
