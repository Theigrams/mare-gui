import type {
  ChangeSection,
  ConnectionState,
  DesktopBridge,
  DesktopPlatform,
  FilePatchResult,
  JsonRpcMessage,
  ResolvedTheme,
  TerminalChunkEvent,
  TerminalExitEvent,
  TerminalPtyCallbacks,
  TerminalPtyDataEvent,
  TerminalPtyExitEvent,
  TerminalPtyOpenOptions,
  TerminalPtySessionInfo,
  ThemePreference,
  Unsubscribe,
  UserStyleStatus,
  WorkspaceChangesSnapshot,
  WorkspaceFsEntry,
  WorkspaceFsReadResult,
  WorkspaceFsSearchMatch,
  WorkspaceFsStatResult,
} from "@mare-gui/contracts";
import {
  contextBridge,
  ipcRenderer,
  webUtils,
  type IpcRendererEvent,
} from "electron";
import { MARE_IPC } from "./ipc.js";

export const PRELOAD_GLOBAL_KEY = "mareDesktop" as const;
export type PreloadBridgeContract = DesktopBridge;

interface InitialThemePayload {
  preference?: ThemePreference;
  resolved?: ResolvedTheme;
  homeDir?: string;
}

function resolvePlatform(): DesktopPlatform {
  if (
    process.platform === "darwin" ||
    process.platform === "win32" ||
    process.platform === "linux"
  ) {
    return process.platform;
  }
  return "linux";
}

function readInitialBootstrap(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  homeDir?: string;
} {
  try {
    const raw = ipcRenderer.sendSync(
      MARE_IPC.themeGetInitial,
    ) as InitialThemePayload | undefined;
    const preference: ThemePreference =
      raw?.preference === "light" ||
      raw?.preference === "dark" ||
      raw?.preference === "system"
        ? raw.preference
        : "system";
    const resolved: ResolvedTheme =
      raw?.resolved === "dark" || raw?.resolved === "light"
        ? raw.resolved
        : "light";
    const homeDir =
      typeof raw?.homeDir === "string" && raw.homeDir.trim().length > 0
        ? raw.homeDir.trim()
        : undefined;
    return { preference, resolved, homeDir };
  } catch {
    return { preference: "system", resolved: "light" };
  }
}

const initialBootstrap = readInitialBootstrap();
let currentThemePreference: ThemePreference = initialBootstrap.preference;
let currentResolvedTheme: ResolvedTheme = initialBootstrap.resolved;

const themeListeners = new Set<(resolved: ResolvedTheme) => void>();
ipcRenderer.on(
  MARE_IPC.themeResolvedChanged,
  (_event: IpcRendererEvent, resolved: ResolvedTheme) => {
    if (resolved !== "light" && resolved !== "dark") return;
    currentResolvedTheme = resolved;
    for (const listener of themeListeners) {
      listener(resolved);
    }
  },
);

const MAX_EARLY_BUFFER_EVENTS = 512;
const MAX_EARLY_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB
const EARLY_BUFFER_TTL_MS = 10_000;
const utf8Encoder = new TextEncoder();

interface BoundedEarlyQueue<T> {
  items: T[];
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

function measureUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

type TerminalCallbacks = {
  onChunk: (ev: TerminalChunkEvent) => void;
  onExit: (ev: TerminalExitEvent) => void;
};

type BufferedTerminalEvent =
  | { kind: "chunk"; ev: TerminalChunkEvent; bytes: number }
  | { kind: "exit"; ev: TerminalExitEvent; bytes: number };

const terminalCallbacks = new Map<string, TerminalCallbacks>();
const earlyTerminalEvents = new Map<
  string,
  BoundedEarlyQueue<BufferedTerminalEvent>
>();

function clearEarlyTerminalQueue(runId: string): BufferedTerminalEvent[] | undefined {
  const entry = earlyTerminalEvents.get(runId);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  earlyTerminalEvents.delete(runId);
  return entry.items;
}

function bufferEarlyTerminalEvent(
  runId: string,
  item: BufferedTerminalEvent,
): void {
  let entry = earlyTerminalEvents.get(runId);
  if (!entry) {
    const timer = setTimeout(() => {
      earlyTerminalEvents.delete(runId);
    }, EARLY_BUFFER_TTL_MS);
    entry = { items: [], bytes: 0, timer };
    earlyTerminalEvents.set(runId, entry);
  }
  while (
    entry.items.length > 0 &&
    (entry.items.length >= MAX_EARLY_BUFFER_EVENTS ||
      entry.bytes + item.bytes > MAX_EARLY_BUFFER_BYTES)
  ) {
    const evicted = entry.items.shift();
    if (evicted) {
      entry.bytes = Math.max(0, entry.bytes - evicted.bytes);
    }
  }
  if (item.kind === "chunk" && item.bytes > MAX_EARLY_BUFFER_BYTES) {
    return;
  }
  entry.items.push(item);
  entry.bytes += item.bytes;
}

ipcRenderer.on(
  MARE_IPC.terminalChunk,
  (_event: IpcRendererEvent, ev: TerminalChunkEvent) => {
    if (!ev || typeof ev.runId !== "string") return;
    const cb = terminalCallbacks.get(ev.runId);
    if (cb) {
      cb.onChunk(ev);
    } else {
      bufferEarlyTerminalEvent(ev.runId, {
        kind: "chunk",
        ev,
        bytes: typeof ev.data === "string" ? measureUtf8Bytes(ev.data) : 0,
      });
    }
  },
);

ipcRenderer.on(
  MARE_IPC.terminalExit,
  (_event: IpcRendererEvent, ev: TerminalExitEvent) => {
    if (!ev || typeof ev.runId !== "string") return;
    const cb = terminalCallbacks.get(ev.runId);
    if (cb) {
      terminalCallbacks.delete(ev.runId);
      cb.onExit(ev);
    } else {
      bufferEarlyTerminalEvent(ev.runId, { kind: "exit", ev, bytes: 0 });
    }
  },
);

type BufferedPtyEvent =
  | { kind: "data"; ev: TerminalPtyDataEvent; bytes: number }
  | { kind: "exit"; ev: TerminalPtyExitEvent; bytes: number };

const ptyCallbacks = new Map<string, TerminalPtyCallbacks>();
const earlyPtyEvents = new Map<string, BoundedEarlyQueue<BufferedPtyEvent>>();

function clearEarlyPtyQueue(sessionId: string): BufferedPtyEvent[] | undefined {
  const entry = earlyPtyEvents.get(sessionId);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  earlyPtyEvents.delete(sessionId);
  return entry.items;
}

function bufferEarlyPtyEvent(sessionId: string, item: BufferedPtyEvent): void {
  let entry = earlyPtyEvents.get(sessionId);
  if (!entry) {
    const timer = setTimeout(() => {
      earlyPtyEvents.delete(sessionId);
    }, EARLY_BUFFER_TTL_MS);
    entry = { items: [], bytes: 0, timer };
    earlyPtyEvents.set(sessionId, entry);
  }
  while (
    entry.items.length > 0 &&
    (entry.items.length >= MAX_EARLY_BUFFER_EVENTS ||
      entry.bytes + item.bytes > MAX_EARLY_BUFFER_BYTES)
  ) {
    const evicted = entry.items.shift();
    if (evicted) {
      entry.bytes = Math.max(0, entry.bytes - evicted.bytes);
    }
  }
  if (item.kind === "data" && item.bytes > MAX_EARLY_BUFFER_BYTES) {
    return;
  }
  entry.items.push(item);
  entry.bytes += item.bytes;
}

ipcRenderer.on(
  MARE_IPC.terminalPtyData,
  (_event: IpcRendererEvent, ev: TerminalPtyDataEvent) => {
    if (!ev || typeof ev.sessionId !== "string") return;
    const cb = ptyCallbacks.get(ev.sessionId);
    if (cb) {
      cb.onData(ev);
    } else {
      bufferEarlyPtyEvent(ev.sessionId, {
        kind: "data",
        ev,
        bytes: typeof ev.data === "string" ? measureUtf8Bytes(ev.data) : 0,
      });
    }
  },
);

ipcRenderer.on(
  MARE_IPC.terminalPtyExit,
  (_event: IpcRendererEvent, ev: TerminalPtyExitEvent) => {
    if (!ev || typeof ev.sessionId !== "string") return;
    const cb = ptyCallbacks.get(ev.sessionId);
    if (cb) {
      ptyCallbacks.delete(ev.sessionId);
      cb.onExit(ev);
    } else {
      bufferEarlyPtyEvent(ev.sessionId, { kind: "exit", ev, bytes: 0 });
    }
  },
);

interface HostStatusInfo {
  state: string;
  error?: string | null;
  stderrTail?: string | null;
  mareBin?: string;
}

type ElectronDesktopBridge = DesktopBridge & {
  getPathForFile(file: File): string | null;
  resetRpcConnection(): Promise<void>;
  getHostStatus(): Promise<HostStatusInfo>;
  restartHost(): Promise<void>;
  setBusyState(busy: boolean): void;
  setKeepAwake(enabled: boolean): Promise<{ active: boolean }>;
  getKeepAwake(): Promise<{ active: boolean }>;
};

const bridge: ElectronDesktopBridge = {
  platform: resolvePlatform(),
  isElectron: true,
  homeDir: initialBootstrap.homeDir,

  pickDirectory(): Promise<string | null> {
    return ipcRenderer.invoke(MARE_IPC.pickDirectory) as Promise<string | null>;
  },

  getPathForFile(file: File): string | null {
    try {
      const resolved = webUtils.getPathForFile(file);
      return typeof resolved === "string" && resolved.length > 0
        ? resolved
        : null;
    } catch {
      return null;
    }
  },

  openExternal(url: string): Promise<void> {
    return ipcRenderer.invoke(MARE_IPC.openExternal, url) as Promise<void>;
  },

  openInEditor(
    filePath: string,
    opts?: { line?: number; column?: number },
  ): Promise<void> {
    return ipcRenderer.invoke(
      MARE_IPC.openInEditor,
      filePath,
      opts,
    ) as Promise<void>;
  },

  openMareConfig(): Promise<void> {
    return ipcRenderer.invoke(MARE_IPC.openMareConfig) as Promise<void>;
  },

  getUserStyleStatus(): Promise<UserStyleStatus> {
    return ipcRenderer.invoke(
      MARE_IPC.userStylesStatus,
    ) as Promise<UserStyleStatus>;
  },

  openUserStyleFolder(): Promise<UserStyleStatus> {
    return ipcRenderer.invoke(
      MARE_IPC.userStylesOpenFolder,
    ) as Promise<UserStyleStatus>;
  },

  rpcInvoke(message: JsonRpcMessage): Promise<void> {
    return ipcRenderer.invoke(MARE_IPC.rpcSend, message) as Promise<void>;
  },

  onRpcMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    const wrapped = (_event: IpcRendererEvent, message: JsonRpcMessage) => {
      handler(message);
    };
    ipcRenderer.on(MARE_IPC.rpcMessage, wrapped);
    return () => {
      ipcRenderer.removeListener(MARE_IPC.rpcMessage, wrapped);
    };
  },

  onRpcStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    const wrapped = (_event: IpcRendererEvent, state: ConnectionState) => {
      handler(state);
    };
    ipcRenderer.on(MARE_IPC.rpcState, wrapped);
    return () => {
      ipcRenderer.removeListener(MARE_IPC.rpcState, wrapped);
    };
  },

  getRpcState(): Promise<ConnectionState> {
    return ipcRenderer.invoke(MARE_IPC.rpcGetState) as Promise<ConnectionState>;
  },

  resetRpcConnection(): Promise<void> {
    return ipcRenderer.invoke(MARE_IPC.rpcReset) as Promise<void>;
  },

  getHostStatus(): Promise<HostStatusInfo> {
    return ipcRenderer.invoke(MARE_IPC.hostStatus) as Promise<HostStatusInfo>;
  },

  restartHost(): Promise<void> {
    return ipcRenderer.invoke(MARE_IPC.hostRestart) as Promise<void>;
  },

  setBusyState(busy: boolean): void {
    ipcRenderer.send(MARE_IPC.appSetBusy, Boolean(busy));
  },

  setKeepAwake(enabled: boolean): Promise<{ active: boolean }> {
    return ipcRenderer.invoke(
      MARE_IPC.powerSetKeepAwake,
      Boolean(enabled),
    ) as Promise<{ active: boolean }>;
  },

  getKeepAwake(): Promise<{ active: boolean }> {
    return ipcRenderer.invoke(MARE_IPC.powerGetKeepAwake) as Promise<{
      active: boolean;
    }>;
  },

  changes: {
    listChanges(workspaceRoot: string): Promise<WorkspaceChangesSnapshot> {
      return ipcRenderer.invoke(
        MARE_IPC.changesList,
        workspaceRoot,
      ) as Promise<WorkspaceChangesSnapshot>;
    },

    getFilePatch(
      workspaceRoot: string,
      filePath: string,
      staged = false,
    ): Promise<FilePatchResult> {
      return ipcRenderer.invoke(
        MARE_IPC.changesPatch,
        workspaceRoot,
        filePath,
        staged,
      ) as Promise<FilePatchResult>;
    },

    discardFile(
      workspaceRoot: string,
      filePath: string,
      section?: ChangeSection,
    ): Promise<void> {
      return ipcRenderer.invoke(
        MARE_IPC.changesDiscardFile,
        workspaceRoot,
        filePath,
        section,
      ) as Promise<void>;
    },

    discardHunk(
      workspaceRoot: string,
      filePath: string,
      patch: string,
      staged = false,
    ): Promise<void> {
      return ipcRenderer.invoke(
        MARE_IPC.changesDiscardHunk,
        workspaceRoot,
        filePath,
        patch,
        staged,
      ) as Promise<void>;
    },
  },

  fs: {
    listDir(dirPath: string): Promise<WorkspaceFsEntry[]> {
      return ipcRenderer.invoke(MARE_IPC.fsListDir, dirPath) as Promise<
        WorkspaceFsEntry[]
      >;
    },

    readFile(
      filePath: string,
      opts?: { maxBytes?: number },
    ): Promise<WorkspaceFsReadResult> {
      return ipcRenderer.invoke(
        MARE_IPC.fsReadFile,
        filePath,
        opts,
      ) as Promise<WorkspaceFsReadResult>;
    },

    statFile(filePath: string): Promise<WorkspaceFsStatResult> {
      return ipcRenderer.invoke(
        MARE_IPC.fsStatFile,
        filePath,
      ) as Promise<WorkspaceFsStatResult>;
    },

    searchFiles(
      dirPath: string,
      query: string,
      opts?: { limit?: number },
    ): Promise<WorkspaceFsSearchMatch[]> {
      return ipcRenderer.invoke(
        MARE_IPC.fsSearch,
        dirPath,
        query,
        opts,
      ) as Promise<WorkspaceFsSearchMatch[]>;
    },
  },

  terminal: {
    async runCommand(
      cwd: string,
      command: string,
      callbacks: TerminalCallbacks,
    ): Promise<{ runId: string }> {
      const result = (await ipcRenderer.invoke(
        MARE_IPC.terminalRun,
        cwd,
        command,
      )) as { runId: string };
      const { runId } = result;
      terminalCallbacks.set(runId, callbacks);

      const early = clearEarlyTerminalQueue(runId);
      if (early) {
        for (const item of early) {
          if (item.kind === "chunk") {
            callbacks.onChunk(item.ev);
          } else {
            terminalCallbacks.delete(runId);
            callbacks.onExit(item.ev);
          }
        }
      }
      return { runId };
    },

    killCommand(runId: string): Promise<void> {
      return ipcRenderer.invoke(MARE_IPC.terminalKill, runId) as Promise<void>;
    },

    async openPty(
      cwd: string,
      opts: TerminalPtyOpenOptions,
      callbacks: TerminalPtyCallbacks,
    ): Promise<TerminalPtySessionInfo> {
      const info = (await ipcRenderer.invoke(
        MARE_IPC.terminalPtyOpen,
        cwd,
        opts,
      )) as TerminalPtySessionInfo;
      const { sessionId } = info;
      ptyCallbacks.set(sessionId, callbacks);

      const early = clearEarlyPtyQueue(sessionId);
      if (early) {
        for (const item of early) {
          if (item.kind === "data") {
            callbacks.onData(item.ev);
          } else {
            ptyCallbacks.delete(sessionId);
            callbacks.onExit(item.ev);
          }
        }
      }
      return info;
    },

    writePty(sessionId: string, data: string): Promise<void> {
      return ipcRenderer.invoke(
        MARE_IPC.terminalPtyWrite,
        sessionId,
        data,
      ) as Promise<void>;
    },

    resizePty(sessionId: string, cols: number, rows: number): Promise<void> {
      return ipcRenderer.invoke(
        MARE_IPC.terminalPtyResize,
        sessionId,
        cols,
        rows,
      ) as Promise<void>;
    },

    closePty(sessionId: string): Promise<void> {
      ptyCallbacks.delete(sessionId);
      clearEarlyPtyQueue(sessionId);
      return ipcRenderer.invoke(
        MARE_IPC.terminalPtyClose,
        sessionId,
      ) as Promise<void>;
    },
  },

  theme: {
    getPreference(): ThemePreference {
      return currentThemePreference;
    },

    getResolved(): ResolvedTheme {
      return currentResolvedTheme;
    },

    setPreference(preference: ThemePreference): void {
      currentThemePreference = preference;
      if (preference === "light" || preference === "dark") {
        currentResolvedTheme = preference;
      }
      void (
        ipcRenderer.invoke(
          MARE_IPC.themeSetPreference,
          preference,
        ) as Promise<ResolvedTheme>
      )
        .then((resolved) => {
          if (resolved === "light" || resolved === "dark") {
            currentResolvedTheme = resolved;
          }
        })
        .catch(() => {
          // ignore if window is closing
        });
    },

    onResolvedChange(handler: (resolved: ResolvedTheme) => void): Unsubscribe {
      themeListeners.add(handler);
      return () => {
        themeListeners.delete(handler);
      };
    },
  },

  windowControls: {
    minimize(): Promise<void> {
      return ipcRenderer.invoke(MARE_IPC.windowMinimize) as Promise<void>;
    },
    toggleMaximize(): Promise<void> {
      return ipcRenderer.invoke(MARE_IPC.windowToggleMaximize) as Promise<void>;
    },
    close(): Promise<void> {
      return ipcRenderer.invoke(MARE_IPC.windowClose) as Promise<void>;
    },
    isMaximized(): Promise<boolean> {
      return ipcRenderer.invoke(MARE_IPC.windowIsMaximized) as Promise<boolean>;
    },
    isFullScreen(): Promise<boolean> {
      return ipcRenderer.invoke(
        MARE_IPC.windowIsFullScreen,
      ) as Promise<boolean>;
    },
    onFullScreenChange(handler: (isFullScreen: boolean) => void): Unsubscribe {
      const wrapped = (_event: IpcRendererEvent, isFullScreen: boolean) => {
        handler(Boolean(isFullScreen));
      };
      ipcRenderer.on(MARE_IPC.windowFullScreenChanged, wrapped);
      return () => {
        ipcRenderer.removeListener(MARE_IPC.windowFullScreenChanged, wrapped);
      };
    },
  },
};

contextBridge.exposeInMainWorld(PRELOAD_GLOBAL_KEY, bridge);
