/**
 * Narrow IPC channel registry, sender origin validation, symlink-safe file containment,
 * safe WebSocket teardown, and correlated RPC workspace authorization for the Electron shell.
 * Security invariant: Bearer tokens NEVER cross IPC into the renderer.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
export {
  CorrelatedWorkspaceAuthorizer,
  safelyDisposeSocket,
  type DisposableSocketLike,
} from "@mare-gui/host";

export const ELECTRON_PROTOCOL_SCHEME = "mare-gui";
export const ELECTRON_APP_HOST = "app";
export const ELECTRON_APP_ORIGIN = `${ELECTRON_PROTOCOL_SCHEME}://${ELECTRON_APP_HOST}`;

export const MARE_IPC = {
  // RPC transport relay (Main holds WS + Bearer token)
  rpcSend: "mare:rpc:send",
  rpcMessage: "mare:rpc:message",
  rpcState: "mare:rpc:state",
  rpcGetState: "mare:rpc:get-state",
  rpcReset: "mare:rpc:reset",

  // Managed mare host lifecycle & diagnostics
  hostStatus: "mare:host:status",
  hostRestart: "mare:host:restart",

  // App lifecycle signals & power save blocker
  appSetBusy: "mare:app:set-busy",
  powerSetKeepAwake: "mare:power:setKeepAwake",
  powerGetKeepAwake: "mare:power:getKeepAwake",

  // Workspace Changes (Git via @mare-gui/changes)
  changesList: "mare:changes:list",
  changesPatch: "mare:changes:patch",
  changesDiscardFile: "mare:changes:discard-file",
  changesDiscardHunk: "mare:changes:discard-hunk",

  // Workspace Filesystem (listDir with isSymlink, readFile, statFile, searchFiles)
  fsListDir: "mare:fs:list-dir",
  fsReadFile: "mare:fs:read-file",
  fsStatFile: "mare:fs:stat-file",
  fsSearch: "mare:fs:search",

  // Native OS integration
  pickDirectory: "mare:dialog:pick-directory",
  openExternal: "mare:shell:open-external",
  openInEditor: "mare:shell:open-in-editor",
  openMareConfig: "mare:shell:open-mare-config",
  userStylesStatus: "mare:user-styles:status",
  userStylesOpenFolder: "mare:user-styles:open-folder",

  // Workspace Terminal runner & interactive PTY
  terminalRun: "mare:terminal:run",
  terminalKill: "mare:terminal:kill",
  terminalChunk: "mare:terminal:chunk",
  terminalExit: "mare:terminal:exit",
  terminalPtyOpen: "mare:terminal:pty-open",
  terminalPtyWrite: "mare:terminal:pty-write",
  terminalPtyResize: "mare:terminal:pty-resize",
  terminalPtyClose: "mare:terminal:pty-close",
  terminalPtyData: "mare:terminal:pty-data",
  terminalPtyExit: "mare:terminal:pty-exit",

  // Theme sync
  themeGetInitial: "mare:theme:get-initial",
  themeSetPreference: "mare:theme:set-preference",
  themeResolvedChanged: "mare:theme:resolved-changed",

  // Window controls
  windowMinimize: "mare:window:minimize",
  windowToggleMaximize: "mare:window:toggle-maximize",
  windowClose: "mare:window:close",
  windowIsMaximized: "mare:window:is-maximized",
  windowIsFullScreen: "mare:window:is-full-screen",
  windowFullScreenChanged: "mare:window:fullscreen-changed",

  // Menu commands pushed from native menu to renderer
  menuAction: "mare:menu:action",
} as const;

export type MenuActionName =
  | "new-session"
  | "open-settings"
  | "toggle-sidebar"
  | "toggle-changes";

export interface SenderFrameLike {
  readonly url: string;
}

export interface IpcSenderEventLike {
  readonly sender?: unknown;
  readonly senderFrame: SenderFrameLike | null;
}

export interface AssertDesktopSenderOptions {
  /** Expected WebContents instance (when checking main-window ownership). Pass `null` to fail closed. */
  expectedSender?: unknown;
  /** Expected mainFrame instance (ensures subframes cannot invoke desktop IPC). Pass `null` to fail closed. */
  expectedMainFrame?: unknown;
  /** Allowed dev loopback origin (e.g. `http://127.0.0.1:5173`), only enabled in dev mode. */
  devOrigin?: string | null;
}

const LOOPBACK_DEV_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Checks whether a URL belongs to the trusted desktop renderer origin
 * (`mare-gui://app` in production, or an explicit loopback `devOrigin` in dev mode).
 */
export function isAllowedRendererOrigin(
  rawUrl: string,
  devOrigin?: string | null,
): boolean {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  // Production custom protocol: mare-gui://app/...
  if (
    parsed.protocol === `${ELECTRON_PROTOCOL_SCHEME}:` &&
    parsed.hostname === ELECTRON_APP_HOST
  ) {
    return true;
  }

  // Explicit loopback dev origin (only when configured by main in dev mode)
  if (devOrigin) {
    let devUrl: URL;
    try {
      devUrl = new URL(devOrigin);
    } catch {
      return false;
    }
    if (
      (devUrl.protocol === "http:" || devUrl.protocol === "https:") &&
      LOOPBACK_DEV_HOSTS.has(devUrl.hostname.toLowerCase()) &&
      parsed.origin === devUrl.origin
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Strictly validates that an IPC invocation comes from the owned main renderer frame
 * (`mare-gui://app` in production, or an explicit loopback dev server origin in dev mode).
 */
export function assertDesktopSender(
  event: IpcSenderEventLike,
  options: AssertDesktopSenderOptions = {},
): void {
  const { senderFrame } = event;
  if (!senderFrame || typeof senderFrame.url !== "string" || !senderFrame.url) {
    throw new Error("mare-gui desktop: rejected IPC without a sender frame");
  }

  if (
    options.expectedSender !== undefined &&
    (options.expectedSender === null || event.sender !== options.expectedSender)
  ) {
    throw new Error("mare-gui desktop: rejected IPC from an unowned webContents");
  }

  if (
    options.expectedMainFrame !== undefined &&
    (options.expectedMainFrame === null || senderFrame !== options.expectedMainFrame)
  ) {
    throw new Error("mare-gui desktop: rejected IPC from a non-main frame");
  }

  let parsed: URL;
  try {
    parsed = new URL(senderFrame.url);
  } catch {
    throw new Error("mare-gui desktop: rejected IPC with malformed sender URL");
  }

  // Validate configured devOrigin explicitly so misconfiguration throws clearly.
  if (options.devOrigin) {
    try {
      new URL(options.devOrigin);
    } catch {
      throw new Error("mare-gui desktop: invalid configured devOrigin");
    }
  }

  if (isAllowedRendererOrigin(senderFrame.url, options.devOrigin)) {
    return;
  }

  throw new Error(
    `mare-gui desktop: rejected IPC from untrusted origin "${parsed.origin}"`,
  );
}

/**
 * Validates whether a URL is safe to open externally via `shell.openExternal`.
 */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

function isRealPathInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolves a file path for `openInEditor` with `fs.realpathSync` symlink containment.
 * Relative paths are resolved against an explicitly provided authorized `workspaceRoot`
 * (or the list of authorized roots), NEVER against `process.cwd()`.
 */
export function resolveAuthorizedFilePath(
  filePath: string,
  authorizedRoots: Iterable<string>,
  explicitWorkspaceRoot?: string,
): string {
  if (!filePath || filePath.includes("\0")) {
    throw new Error("mare-gui desktop: invalid file path");
  }

  const realRoots: string[] = [];
  const rootMap = new Map<string, string>();
  for (const root of authorizedRoots) {
    const resolvedRoot = path.resolve(root);
    try {
      const realRoot = realpathSync(resolvedRoot);
      realRoots.push(realRoot);
      rootMap.set(resolvedRoot, realRoot);
    } catch {
      // Ignore non-existent roots
    }
  }

  if (realRoots.length === 0) {
    throw new Error("mare-gui desktop: no authorized workspace roots available");
  }

  const candidates: string[] = [];
  if (path.isAbsolute(filePath)) {
    candidates.push(filePath);
  } else if (explicitWorkspaceRoot) {
    const resolvedExplicit = path.resolve(explicitWorkspaceRoot);
    const matchedReal = rootMap.get(resolvedExplicit);
    if (!matchedReal) {
      throw new Error("mare-gui desktop: workspaceRoot is not authorized");
    }
    candidates.push(path.resolve(matchedReal, filePath));
  } else {
    for (const realRoot of realRoots) {
      candidates.push(path.resolve(realRoot, filePath));
    }
  }

  for (const candidate of candidates) {
    let realTarget: string;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      continue;
    }
    for (const realRoot of realRoots) {
      if (isRealPathInside(realRoot, realTarget)) {
        return realTarget;
      }
    }
  }

  throw new Error(
    "mare-gui desktop: refused to open file outside authorized workspaces",
  );
}
