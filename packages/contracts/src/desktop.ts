/**
 * Narrow Electron preload / browser fallback bridge contract.
 * Security invariant: Bearer tokens NEVER cross this bridge into the renderer.
 */

import type { ChangesSource } from "./changes.js";
import type { ConnectionState, JsonRpcMessage, Unsubscribe } from "./rpc.js";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type DesktopPlatform = "darwin" | "win32" | "linux" | "web";
export type RightPanelView =
  | "changes"
  | "files"
  | "preview"
  | "terminal"
  | "overview";
export type ColorPalettePreset =
  | "claude"
  | "parchment"
  | "forest"
  | "dusk"
  | "rose";

export interface AttentionNotificationEvent {
  id: number;
  kind: "approval" | "completed";
  sessionId: string;
  title: string;
  body: string;
  timestampMs: number;
}

export interface WorkspaceFsEntry {
  name: string;
  path: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink?: boolean;
}

export interface WorkspaceFsSearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface WorkspaceFsReadResult {
  content: string;
  base64: string;
  isBinary: boolean;
  size: number;
}

export interface WorkspaceFsStatResult {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
  modifiedAtMs: number;
}

export interface WorkspaceFsSource {
  listDir(dirPath: string): Promise<WorkspaceFsEntry[]>;
  readFile(
    filePath: string,
    opts?: { maxBytes?: number },
  ): Promise<WorkspaceFsReadResult>;
  statFile?(filePath: string): Promise<WorkspaceFsStatResult>;
  searchFiles?(
    dirPath: string,
    query: string,
    opts?: { limit?: number },
  ): Promise<WorkspaceFsSearchMatch[]>;
}

export interface TerminalChunkEvent {
  runId: string;
  stream: "stdout" | "stderr" | "system";
  data: string;
}

export interface TerminalExitEvent {
  runId: string;
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalPtyOpenOptions {
  cols?: number;
  rows?: number;
}

export interface TerminalPtySessionInfo {
  sessionId: string;
  shell: string;
  cwd: string;
}

export interface TerminalPtyDataEvent {
  sessionId: string;
  data: string;
}

export interface TerminalPtyExitEvent {
  sessionId: string;
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalPtyCallbacks {
  onData: (ev: TerminalPtyDataEvent) => void;
  onExit: (ev: TerminalPtyExitEvent) => void;
}

export interface DesktopTerminalBridge {
  runCommand(
    cwd: string,
    command: string,
    callbacks: {
      onChunk: (ev: TerminalChunkEvent) => void;
      onExit: (ev: TerminalExitEvent) => void;
    },
  ): Promise<{ runId: string }>;
  killCommand(runId: string): Promise<void>;
  openPty?(
    cwd: string,
    opts: TerminalPtyOpenOptions,
    callbacks: TerminalPtyCallbacks,
  ): Promise<TerminalPtySessionInfo>;
  writePty?(sessionId: string, data: string): Promise<void>;
  resizePty?(sessionId: string, cols: number, rows: number): Promise<void>;
  closePty?(sessionId: string): Promise<void>;
}

export interface DesktopThemeBridge {
  getPreference(): ThemePreference;
  getResolved(): ResolvedTheme;
  setPreference(preference: ThemePreference): void;
  onResolvedChange(handler: (resolved: ResolvedTheme) => void): Unsubscribe;
}

export interface DesktopWindowControls {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullScreen(): Promise<boolean>;
  onFullScreenChange?(handler: (isFullScreen: boolean) => void): Unsubscribe;
}

export interface DesktopHostStatus {
  state: string;
  error?: string | null;
  stderrTail?: string | null;
  mareBin?: string;
}

export interface UserStyleStatus {
  configDir: string;
  customCssPath: string;
  fontsDir: string;
  hasCustomCss: boolean;
  fontFiles: string[];
}

export interface DesktopBridge {
  platform: DesktopPlatform;
  isElectron: boolean;
  /** Optional OS home directory path (used to expand `~/` file links). */
  homeDir?: string;
  pickDirectory(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  openInEditor(
    filePath: string,
    opts?: { line?: number; column?: number },
  ): Promise<void>;
  /** Opens Mare's user configuration file (`~/.config/mare/init.lua`) in the host editor/OS opener. */
  openMareConfig?(): Promise<void>;
  /** Queries the runtime user custom CSS and local fonts directory status. */
  getUserStyleStatus?(): Promise<UserStyleStatus>;
  /** Ensures the runtime user styles folder and starter template exist, reveals the folder in the OS file manager, and returns updated status. */
  openUserStyleFolder?(): Promise<UserStyleStatus>;
  /**
   * Resolves a local filesystem path for a user-selected/dropped `File` via
   * Electron's `webUtils.getPathForFile(file)`. Returns `null` in Web mode.
   */
  getPathForFile?(file: File): string | null;
  rpcInvoke(message: JsonRpcMessage): Promise<void>;
  onRpcMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe;
  onRpcStateChange?(handler: (state: ConnectionState) => void): Unsubscribe;
  getRpcState?(): Promise<ConnectionState>;
  /** Forces the desktop main process to recycle the upstream Mare RPC connection. */
  resetRpcConnection?(): Promise<void>;
  /** Queries the current Mare host process status (state, stderr tail, binary path). */
  getHostStatus?(): Promise<DesktopHostStatus>;
  /** Restarts the local Mare host process and reconnects the RPC bridge. */
  restartHost?(): Promise<void>;
  /** Reports whether any session is currently running/awaiting so Cmd+Q can confirm before quitting. */
  setBusyState?(busy: boolean): void;
  /** Enables or disables system sleep prevention for the current desktop session. */
  setKeepAwake?(enabled: boolean): Promise<{ active: boolean }>;
  /** Returns whether system sleep prevention is currently active. */
  getKeepAwake?(): Promise<{ active: boolean }>;
  changes: ChangesSource;
  fs?: WorkspaceFsSource;
  terminal?: DesktopTerminalBridge;
  theme: DesktopThemeBridge;
  windowControls: DesktopWindowControls;
}

declare global {
  interface Window {
    mareDesktop?: DesktopBridge;
  }
}
