import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ThemePreference } from "@mare-gui/contracts";
import {
  BrowserWindow,
  app,
  dialog,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  screen,
  shell,
  type NativeImage,
} from "electron";
import {
  ELECTRON_APP_HOST,
  ELECTRON_APP_ORIGIN,
  ELECTRON_PROTOCOL_SCHEME,
  MARE_IPC,
  isAllowedExternalUrl,
  isAllowedRendererOrigin,
} from "./ipc.js";
import { MainRpcBridge } from "./main-rpc-bridge.js";
import {
  EMPTY_CUSTOM_CSS_FALLBACK,
  MareHostManager,
  resolveLaunchCwd,
  resolveSafeUserAssetPath,
  resolveUserGuiConfigDir,
} from "@mare-gui/host";
import { installAppMenu } from "./menu.js";

export { ELECTRON_PROTOCOL_SCHEME };

const LIGHT_BG = "#fcfcfb";
const DARK_BG = "#151515";
const DEFAULT_WIDTH = 1320;
const DEFAULT_HEIGHT = 860;
const MIN_WIDTH = 500;
const MIN_HEIGHT = 480;
const DEFAULT_DEV_URL = "http://127.0.0.1:5173";

interface PersistedDesktopState {
  bounds?: {
    x?: number;
    y?: number;
    width: number;
    height: number;
    isMaximized?: boolean;
  };
  themePreference?: ThemePreference;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));

function resolveWebDistDir(): string {
  // Packaged or built workspace layout: apps/desktop/dist/main.mjs -> packages/web/dist
  const candidates = [
    process.env.MARE_WEB_DIST_DIR,
    path.resolve(currentDir, "../../../packages/web/dist"),
    path.resolve(currentDir, "../../packages/web/dist"),
    path.resolve(app.getAppPath(), "../../packages/web/dist"),
    path.resolve(app.getAppPath(), "web-dist"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[0] ?? path.resolve(currentDir, "../../../packages/web/dist");
}

function resolvePreloadPath(): string {
  const candidates = [
    path.join(currentDir, "preload.cjs"),
    path.resolve(app.getAppPath(), "dist/preload.cjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function resolveAppIconPath(): string | null {
  const candidates = [
    path.resolve(currentDir, "../assets/icon.png"),
    path.resolve(app.getAppPath(), "assets/icon.png"),
    path.resolve(app.getAppPath(), "../assets/icon.png"),
    ...(typeof process.resourcesPath === "string" && process.resourcesPath
      ? [
          path.resolve(process.resourcesPath, "assets/icon.png"),
          path.resolve(process.resourcesPath, "icon.png"),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveDesktopBundledPluginsDir(): string | undefined {
  const candidates = [
    path.resolve(app.getAppPath(), "plugins"),
    path.resolve(currentDir, "../plugins"),
    path.resolve(currentDir, "../../../packages/host/plugins"),
    ...(typeof process.resourcesPath === "string" && process.resourcesPath
      ? [path.resolve(process.resourcesPath, "app/plugins")]
      : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "mare-gui-auto-title.lua"))) {
      return candidate;
    }
  }
  return undefined;
}

function loadAppIcon(iconPath: string | null = resolveAppIconPath()): NativeImage | undefined {
  if (!iconPath) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? undefined : img;
}

function resolveDevUrl(webDistDir: string): string | null {
  const explicit = process.env.MARE_DEV_URL?.trim();
  if (explicit) {
    return new URL(explicit).origin;
  }
  if (process.env.MARE_DEV_MODE === "1" || process.env.NODE_ENV === "development") {
    return DEFAULT_DEV_URL;
  }
  if (!app.isPackaged && !existsSync(path.join(webDistDir, "index.html"))) {
    return DEFAULT_DEV_URL;
  }
  return null;
}

function currentBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? DARK_BG : LIGHT_BG;
}

function stateFilePath(): string {
  return path.join(app.getPath("userData"), "desktop-state.json");
}

async function readDesktopState(): Promise<PersistedDesktopState> {
  try {
    const raw = await readFile(stateFilePath(), "utf8");
    const parsed = JSON.parse(raw) as PersistedDesktopState;
    if (parsed && typeof parsed === "object") {
      return parsed;
    }
  } catch {
    // first launch or unreadable state file
  }
  return {};
}

async function writeDesktopState(state: PersistedDesktopState): Promise<void> {
  try {
    const file = stateFilePath();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // best-effort persistence
  }
}

function sanitizeWindowBounds(
  saved: PersistedDesktopState["bounds"],
): { x?: number; y?: number; width: number; height: number } {
  const width = Math.max(
    MIN_WIDTH,
    typeof saved?.width === "number" && Number.isFinite(saved.width)
      ? Math.round(saved.width)
      : DEFAULT_WIDTH,
  );
  const height = Math.max(
    MIN_HEIGHT,
    typeof saved?.height === "number" && Number.isFinite(saved.height)
      ? Math.round(saved.height)
      : DEFAULT_HEIGHT,
  );

  if (
    typeof saved?.x === "number" &&
    typeof saved?.y === "number" &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y)
  ) {
    const rect = {
      x: Math.round(saved.x),
      y: Math.round(saved.y),
      width,
      height,
    };
    const display = screen.getDisplayMatching(rect);
    const workArea = display.workArea;
    const intersects =
      rect.x < workArea.x + workArea.width - 60 &&
      rect.x + rect.width > workArea.x + 60 &&
      rect.y < workArea.y + workArea.height - 60 &&
      rect.y + rect.height > workArea.y + 40;
    if (intersects) {
      return rect;
    }
  }

  return { width, height };
}

/**
 * Registers the privileged `mare-gui://` scheme prior to `app.whenReady()`.
 */
function registerCustomScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ELECTRON_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);
}

async function installStaticProtocolHandler(webDistDir: string): Promise<void> {
  const rootDir = path.resolve(webDistDir);
  const indexFile = path.join(rootDir, "index.html");

  protocol.handle(ELECTRON_PROTOCOL_SCHEME, async (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (
      parsed.protocol !== `${ELECTRON_PROTOCOL_SCHEME}:` ||
      parsed.hostname !== ELECTRON_APP_HOST
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Intercept runtime user custom CSS & font assets before webDistDir lookup.
    if (
      decodedPath === "/user-assets" ||
      decodedPath.startsWith("/user-assets/")
    ) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const subPath = decodedPath.startsWith("/user-assets/")
        ? decodedPath.slice("/user-assets/".length)
        : "";
      const resolved = resolveSafeUserAssetPath(
        resolveUserGuiConfigDir(),
        subPath,
      );
      if (!resolved.ok) {
        if (resolved.status === 404 && subPath === "custom.css") {
          return new Response(
            request.method === "HEAD" ? null : EMPTY_CUSTOM_CSS_FALLBACK,
            {
              status: 200,
              headers: {
                "Content-Type": "text/css; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            },
          );
        }
        return new Response(
          resolved.status === 403 ? "Forbidden" : "Not Found",
          { status: resolved.status },
        );
      }

      try {
        const body =
          request.method === "HEAD" ? null : await readFile(resolved.filePath);
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": resolved.contentType,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }

    const relative = decodedPath.replace(/^\/+/, "");
    const candidate = path.resolve(rootDir, relative || "index.html");
    const relFromRoot = path.relative(rootDir, candidate);
    if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      return new Response("Forbidden", { status: 403 });
    }

    let targetFile = candidate;
    try {
      const st = await stat(targetFile);
      if (st.isDirectory()) {
        targetFile = path.join(targetFile, "index.html");
      }
    } catch {
      // SPA fallback for client-side routes without file extension
      if (!path.extname(relative)) {
        targetFile = indexFile;
      } else {
        return new Response("Not Found", { status: 404 });
      }
    }

    // Verify realpath containment so symlinks inside dist cannot escape webDistDir.
    try {
      const realRoot = realpathSync(rootDir);
      const realTarget = realpathSync(targetFile);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        return new Response("Forbidden", { status: 403 });
      }
      return net.fetch(pathToFileURL(realTarget).href);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  });
}

let bootstrapStarted = false;

export async function bootstrapDesktopApp(): Promise<void> {
  if (bootstrapStarted) return;
  bootstrapStarted = true;

  if (typeof process.versions.electron !== "string") {
    return;
  }

  registerCustomScheme();
  if (app.getName() !== "Mare") {
    app.setName("Mare");
  }

  const hasSingleLock = app.requestSingleInstanceLock();
  if (!hasSingleLock) {
    app.quit();
    return;
  }

  const webDistDir = resolveWebDistDir();
  const devOrigin = resolveDevUrl(webDistDir);
  const preloadPath = resolvePreloadPath();

  let mainWindow: BrowserWindow | null = null;
  let desktopState: PersistedDesktopState = {};
  let appIcon: NativeImage | undefined;
  let shuttingDown = false;
  let hostStopPromise: Promise<void> | null = null;

  const launchCwd = resolveLaunchCwd();

  const bundledPluginsDir = resolveDesktopBundledPluginsDir();

  const hostManager = new MareHostManager({
    cwd: launchCwd,
    ...(bundledPluginsDir ? { bundledPluginsDir } : {}),
    onUnexpectedExit: (err) => {
      console.error(`[mare-desktop] ${err.message}`);
    },
  });

  // Start `mare --web-listen 127.0.0.1:0` eagerly alongside Electron startup
  // (single-flight: rpcBridge.connect() joins this startup attempt seamlessly).
  void hostManager.start().catch(() => {});

  const rpcBridge = new MainRpcBridge({
    hostManager,
    getMainWindow: () => mainWindow,
    devOrigin,
    initialWorkspaces: [launchCwd],
    onThemePreferenceChanged: (pref) => {
      desktopState = { ...desktopState, themePreference: pref };
      void writeDesktopState(desktopState);
    },
  });

  const cleanShutdown = (): Promise<void> => {
    if (hostStopPromise) return hostStopPromise;
    shuttingDown = true;
    hostStopPromise = (async () => {
      await rpcBridge.dispose();
      await hostManager.dispose();
    })();
    return hostStopPromise;
  };

  const requestQuit = (): void => {
    app.quit();
  };

  const persistCurrentBounds = (win: BrowserWindow): void => {
    if (win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    desktopState = {
      ...desktopState,
      bounds: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized,
      },
    };
    void writeDesktopState(desktopState);
  };

  const createMainWindow = (): BrowserWindow => {
    const bounds = sanitizeWindowBounds(desktopState.bounds);
    const isMac = process.platform === "darwin";

    const win = new BrowserWindow({
      ...bounds,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      show: false,
      backgroundColor: currentBackgroundColor(),
      ...(appIcon ? { icon: appIcon } : {}),
      ...(isMac
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 16, y: 15 },
          }
        : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: true,
      },
    });

    if (desktopState.bounds?.isMaximized) {
      win.maximize();
    }

    // Attach per-WebContents generation & reload/reopen/crash cleanup before loadURL.
    rpcBridge.attachWebContents(win.webContents);

    // Block popups; open safe external https/http/mailto URLs in OS browser.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    const guardNavigationTarget = (
      event: { preventDefault: () => void },
      targetUrl: string,
    ): void => {
      if (!isAllowedRendererOrigin(targetUrl, devOrigin)) {
        event.preventDefault();
        if (isAllowedExternalUrl(targetUrl)) {
          void shell.openExternal(targetUrl);
        }
      }
    };

    // Block untrusted navigations and HTTP/meta redirects away from our app origin.
    win.webContents.on("will-navigate", (event, targetUrl) => {
      guardNavigationTarget(event, targetUrl);
    });

    win.webContents.on("will-redirect", (details) => {
      guardNavigationTarget(details, details.url);
    });

    // Recover gracefully if the renderer process crashes or is killed.
    const entryUrl = devOrigin ? `${devOrigin}/` : `${ELECTRON_APP_ORIGIN}/`;
    let recentCrashCount = 0;
    let lastCrashAtMs = 0;

    win.webContents.on("render-process-gone", (_event, details) => {
      console.error(
        `[mare-desktop] Renderer process gone (reason=${details.reason}, exitCode=${details.exitCode})`,
      );
      if (shuttingDown || details.reason === "clean-exit") {
        return;
      }
      void rpcBridge.handleRendererGone(win.webContents);

      const now = Date.now();
      if (now - lastCrashAtMs > 15_000) {
        recentCrashCount = 0;
      }
      lastCrashAtMs = now;
      recentCrashCount++;

      if (recentCrashCount <= 1) {
        if (!win.isDestroyed()) {
          void win.loadURL(entryUrl);
        }
        return;
      }

      if (win.isDestroyed()) return;
      void dialog
        .showMessageBox(win, {
          type: "error",
          title: "Mare Window Stopped",
          message: "The Mare window stopped unexpectedly.",
          detail: `Reason: ${details.reason} (exit code ${details.exitCode}). Would you like to reload the window?`,
          buttons: ["Reload Window", "Quit Mare"],
          defaultId: 0,
          cancelId: 1,
        })
        .then(({ response }) => {
          if (response === 0) {
            recentCrashCount = 0;
            if (!win.isDestroyed()) {
              void win.loadURL(entryUrl);
            }
          } else {
            app.quit();
          }
        });
    });

    // Sync fullscreen state to renderer for macOS traffic-light clearance.
    const emitFullScreen = () => {
      if (!win.isDestroyed()) {
        win.webContents.send(
          MARE_IPC.windowFullScreenChanged,
          win.isFullScreen(),
        );
      }
    };
    win.on("enter-full-screen", emitFullScreen);
    win.on("leave-full-screen", emitFullScreen);
    win.webContents.on("did-finish-load", emitFullScreen);

    // Debounced window bounds persistence.
    let boundsTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSaveBounds = () => {
      if (boundsTimer) clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => {
        boundsTimer = null;
        persistCurrentBounds(win);
      }, 250);
    };
    win.on("resize", scheduleSaveBounds);
    win.on("move", scheduleSaveBounds);
    win.on("close", () => {
      if (boundsTimer) {
        clearTimeout(boundsTimer);
        boundsTimer = null;
      }
      persistCurrentBounds(win);
    });

    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) {
        win.show();
      }
    });

    win.on("closed", () => {
      void rpcBridge.disposeTerminalRuns();
      if (mainWindow === win) {
        mainWindow = null;
      }
    });

    void win.loadURL(entryUrl);
    return win;
  };

  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (app.isReady()) {
      mainWindow = createMainWindow();
    }
  });

  app.on("before-quit", (event) => {
    if (shuttingDown && hostStopPromise) {
      return;
    }
    if (rpcBridge.isRendererBusy()) {
      const dialogOpts: Electron.MessageBoxSyncOptions = {
        type: "question",
        buttons: ["Cancel", "Quit Mare"],
        defaultId: 0,
        cancelId: 0,
        title: "Quit Mare?",
        message: "Mare is still running a task.",
        detail:
          "Quitting now will interrupt active agent work and close running terminals.",
      };
      const choice =
        mainWindow && !mainWindow.isDestroyed()
          ? dialog.showMessageBoxSync(mainWindow, dialogOpts)
          : dialog.showMessageBoxSync(dialogOpts);
      if (choice === 0) {
        event.preventDefault();
        shuttingDown = false;
        return;
      }
    }
    event.preventDefault();
    void cleanShutdown().finally(() => {
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    rpcBridge.releaseKeepAwake();
    if (process.platform !== "darwin") {
      requestQuit();
    }
  });

  app.on("activate", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow();
    } else {
      mainWindow.show();
    }
  });

  const handleProcessSignal = (signal: NodeJS.Signals) => {
    console.info(`[mare-desktop] Received ${signal}, shutting down mare host...`);
    void cleanShutdown().finally(() => {
      app.exit(0);
    });
  };
  process.on("SIGINT", () => handleProcessSignal("SIGINT"));
  process.on("SIGTERM", () => handleProcessSignal("SIGTERM"));
  process.on("SIGHUP", () => handleProcessSignal("SIGHUP"));

  await app.whenReady();

  const appIconPath = resolveAppIconPath();
  appIcon = loadAppIcon(appIconPath);
  if (appIcon && process.platform === "darwin") {
    app.dock?.setIcon(appIcon);
  }
  app.setAboutPanelOptions({
    applicationName: "Mare",
    applicationVersion: app.getVersion(),
    ...(appIconPath ? { iconPath: appIconPath } : {}),
  });

  desktopState = await readDesktopState();
  if (
    desktopState.themePreference === "light" ||
    desktopState.themePreference === "dark" ||
    desktopState.themePreference === "system"
  ) {
    nativeTheme.themeSource = desktopState.themePreference;
    rpcBridge.setInitialThemePreference(desktopState.themePreference);
  }

  if (!devOrigin) {
    await installStaticProtocolHandler(webDistDir);
  }

  rpcBridge.installIpcHandlers();
  installAppMenu({
    getMainWindow: () => mainWindow,
    onQuitRequested: requestQuit,
  });

  nativeTheme.on("updated", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(currentBackgroundColor());
    }
    rpcBridge.broadcastTheme();
  });

  mainWindow = createMainWindow();

  // Start local `mare --web-listen 127.0.0.1:0` and connect Electron Main WebSocket.
  void rpcBridge.connect();
}

if (typeof process.versions.electron === "string") {
  void bootstrapDesktopApp();
}
