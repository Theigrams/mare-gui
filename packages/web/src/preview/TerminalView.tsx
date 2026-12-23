import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  DesktopTerminalBridge,
  TerminalPtyCallbacks,
} from "@mare-gui/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Plus,
  RotateCcw,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import {
  subscribeTerminalRunCommands,
  type TerminalRunCommandPayload,
} from "../app/desktopBridge.js";
import { cn, IconButton, Tooltip } from "../primitives/index.js";

function normalizeCwdForCompare(cwd: string): string {
  const trimmed = cwd.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * Sanitizes a command snippet before inserting into an interactive PTY so it
 * NEVER auto-executes (`\r`/`\n`) inside an unknown foreground process.
 */
export function sanitizeTerminalInsertCommand(rawCommand: string): string {
  const withoutTrailing = rawCommand.replace(/[\r\n]+$/, "");
  if (!withoutTrailing.trim()) return "";
  return withoutTrailing
    .replace(/\\\r?\n/g, " ")
    .replace(/[\r\n]+/g, "; ");
}

export interface TerminalViewProps {
  workspaceRoot: string | null;
  terminal?: DesktopTerminalBridge;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
  active?: boolean;
}

interface TerminalTabState {
  id: number;
  label: string;
  shell: string;
  cwd: string;
  restartNonce: number;
  status: "connecting" | "running" | "exited" | "error";
  hasOutput?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  errorMessage?: string | null;
  noticeMessage?: string | null;
}

const MAX_TERMINAL_TABS = 6;

const XTERM_LIGHT_THEME: ITheme = {
  background: "#f9f9f7",
  foreground: "#1c1c1b",
  cursor: "#c6613f",
  cursorAccent: "#f9f9f7",
  selectionBackground: "rgba(42, 120, 214, 0.22)",
  selectionInactiveBackground: "rgba(11, 11, 11, 0.10)",
  black: "#1c1c1b",
  red: "#b82e2e",
  green: "#007300",
  yellow: "#8c5a00",
  blue: "#184f95",
  magenta: "#5e43a8",
  cyan: "#0e7490",
  white: "#6d6b67",
  brightBlack: "#898781",
  brightRed: "#d03b3b",
  brightGreen: "#0ca30c",
  brightYellow: "#b87a00",
  brightBlue: "#2a78d6",
  brightMagenta: "#7161e0",
  brightCyan: "#0891b2",
  brightWhite: "#0b0b0b",
};

const XTERM_DARK_THEME: ITheme = {
  background: "#0b0b0b",
  foreground: "#f0efec",
  cursor: "#d97757",
  cursorAccent: "#0b0b0b",
  selectionBackground: "rgba(109, 167, 236, 0.28)",
  selectionInactiveBackground: "rgba(255, 255, 255, 0.14)",
  black: "#2c2c2a",
  red: "#ec7e7e",
  green: "#73cb6d",
  yellow: "#fab219",
  blue: "#6da7ec",
  magenta: "#b0a7f2",
  cyan: "#62c5b8",
  white: "#c3c2b7",
  brightBlack: "#7b7974",
  brightRed: "#f09595",
  brightGreen: "#8ee089",
  brightYellow: "#fcd06b",
  brightBlue: "#86b6ef",
  brightMagenta: "#c4bdf7",
  brightCyan: "#86dbd0",
  brightWhite: "#fcfcfb",
};

function readIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.dataset.theme === "dark" ||
    document.documentElement.dataset.mode === "dark"
  );
}

function getXtermTheme(isDark: boolean): ITheme {
  return isDark ? XTERM_DARK_THEME : XTERM_LIGHT_THEME;
}

function abbreviatePath(targetPath: string): string {
  const parts = targetPath.split("/").filter(Boolean);
  if (parts.length <= 2) return targetPath;
  return `…/${parts.slice(-2).join("/")}`;
}

interface XtermSessionPaneProps {
  tab: TerminalTabState;
  visible: boolean;
  isDark: boolean;
  terminal: DesktopTerminalBridge;
  onOpenExternal?: (url: string) => void;
  onStatusChange: (
    tabId: number,
    patch: Partial<
      Pick<
        TerminalTabState,
        | "shell"
        | "status"
        | "hasOutput"
        | "exitCode"
        | "signal"
        | "errorMessage"
        | "noticeMessage"
      >
    >,
  ) => void;
  onRequestRestart: (tabId: number) => void;
  registerClearHandler: (tabId: number, fn: (() => void) | null) => void;
  registerCommandHandler: (
    tabId: number,
    fn: ((command: string) => boolean) | null,
  ) => void;
}

function XtermSessionPane({
  tab,
  visible,
  isDark,
  terminal,
  onOpenExternal,
  onStatusChange,
  onRequestRestart,
  registerClearHandler,
  registerCommandHandler,
}: XtermSessionPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const exitedRef = useRef<boolean>(false);
  const hasOutputRef = useRef<boolean>(false);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({
    cols: 80,
    rows: 24,
  });

  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const onRequestRestartRef = useRef(onRequestRestart);
  onRequestRestartRef.current = onRequestRestart;
  const onOpenExternalRef = useRef(onOpenExternal);
  onOpenExternalRef.current = onOpenExternal;

  const fitAndNotifyResize = useCallback(() => {
    const container = containerRef.current;
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!container || !term || !fitAddon) return;
    if (container.clientWidth === 0 || container.clientHeight === 0) return;

    try {
      fitAddon.fit();
    } catch {
      return;
    }

    const { cols, rows } = term;
    if (
      cols > 1 &&
      rows > 0 &&
      (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)
    ) {
      lastSizeRef.current = { cols, rows };
      const sid = sessionIdRef.current;
      if (sid && terminal.resizePty) {
        void terminal.resizePty(sid, cols, rows);
      }
    }
  }, [terminal]);

  // Mount xterm.js instance and open real POSIX PTY session
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !terminal.openPty) return;

    let disposed = false;
    exitedRef.current = false;
    hasOutputRef.current = false;
    sessionIdRef.current = null;
    const pendingInput: string[] = [];

    const term = new Terminal({
      theme: getXtermTheme(readIsDarkTheme()),
      fontFamily:
        "'SF Mono', Menlo, Monaco, 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
      fontSize: 12,
      lineHeight: 1.38,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      scrollback: 5000,
      macOptionIsMeta: true,
      convertEol: false,
      allowTransparency: false,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (onOpenExternalRef.current) {
        onOpenExternalRef.current(uri);
      } else {
        window.open(uri, "_blank", "noopener,noreferrer");
      }
    });

    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    registerClearHandler(tab.id, () => {
      term.clear();
      term.focus();
    });

    // macOS ergonomic keyboard shortcuts (Cmd+K clear, Cmd+C copy selection, Cmd+A select all)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const key = ev.key.toLowerCase();

      if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (key === "k") {
          ev.preventDefault();
          term.clear();
          return false;
        }
        if (key === "c" && term.hasSelection()) {
          ev.preventDefault();
          const selected = term.getSelection();
          if (selected) {
            void navigator.clipboard?.writeText(selected).catch(() => {});
          }
          term.clearSelection();
          return false;
        }
        if (key === "a") {
          ev.preventDefault();
          term.selectAll();
          return false;
        }
      }

      if (ev.ctrlKey && ev.shiftKey && key === "l") {
        ev.preventDefault();
        term.clear();
        return false;
      }

      return true;
    });

    // Measure initial dimensions if container is visible
    let initialCols = 80;
    let initialRows = 24;
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      try {
        fitAddon.fit();
        if (term.cols > 1 && term.rows > 0) {
          initialCols = term.cols;
          initialRows = term.rows;
        }
      } catch {
        // Use defaults until visible
      }
    }
    lastSizeRef.current = { cols: initialCols, rows: initialRows };

    let noticeTimer: number | null = null;
    const reportRuntimeError = (rawMessage: string) => {
      if (disposed) return;
      const msg = rawMessage.trim() || "Terminal input rejected";
      if (noticeTimer !== null) {
        window.clearTimeout(noticeTimer);
      }
      onStatusChangeRef.current(tab.id, { noticeMessage: msg });
      term.write(`\r\n\x1b[31m[Terminal error: ${msg}]\x1b[0m\r\n`);
      noticeTimer = window.setTimeout(() => {
        noticeTimer = null;
        if (!disposed) {
          onStatusChangeRef.current(tab.id, { noticeMessage: null });
        }
      }, 6_000);
    };

    const writeToPty = (sid: string, payload: string) => {
      if (!terminal.writePty) return;
      void terminal.writePty(sid, payload).catch((err: unknown) => {
        if (disposed) return;
        const msg =
          err instanceof Error ? err.message : "Failed to write terminal input";
        reportRuntimeError(msg);
      });
    };

    registerCommandHandler(tab.id, (rawCommand: string) => {
      if (disposed || exitedRef.current) return false;
      const sanitized = sanitizeTerminalInsertCommand(rawCommand);
      if (!sanitized) return true;
      // Insert command text WITHOUT '\r' so it never auto-executes inside an
      // arbitrary foreground process (vim, REPL, partial prompt); focus xterm
      // and notify the user to press Enter to confirm.
      const sid = sessionIdRef.current;
      if (sid && terminal.writePty) {
        writeToPty(sid, sanitized);
      } else {
        pendingInput.push(sanitized);
      }
      term.focus();
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("mare:toast", {
            detail: {
              id: "terminal-run",
              tone: "info",
              message: "Inserted command into Terminal — press Enter to run",
              durationMs: 2200,
            },
          }),
        );
      }
      return true;
    });

    const inputDisposable = term.onData((data) => {
      if (disposed) return;
      if (exitedRef.current) {
        if (data === "\r" || data === "\n") {
          onRequestRestartRef.current(tab.id);
        }
        return;
      }
      const sid = sessionIdRef.current;
      if (sid && terminal.writePty) {
        writeToPty(sid, data);
      } else {
        pendingInput.push(data);
      }
    });

    // Live Light / Dark theme synchronization
    const themeObserver = new MutationObserver(() => {
      if (disposed) return;
      term.options.theme = getXtermTheme(readIsDarkTheme());
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-mode"],
    });

    // Live viewport resize -> FitAddon + PTY TIOCSWINSZ
    let rafId: number | null = null;
    const scheduleFit = () => {
      if (disposed || rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (!disposed) {
          fitAndNotifyResize();
        }
      });
    };
    const resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(container);

    onStatusChangeRef.current(tab.id, {
      status: "connecting",
      hasOutput: false,
      exitCode: null,
      signal: null,
      errorMessage: null,
      noticeMessage: null,
    });

    const ptyCallbacks: TerminalPtyCallbacks & {
      onError?: (ev: { sessionId: string; error: string }) => void;
    } = {
      onData: (ev) => {
        if (disposed) return;
        if (!hasOutputRef.current) {
          hasOutputRef.current = true;
          onStatusChangeRef.current(tab.id, { hasOutput: true });
        }
        term.write(ev.data);
      },
      onExit: (ev) => {
        if (disposed) return;
        exitedRef.current = true;
        hasOutputRef.current = true;
        sessionIdRef.current = null;
        onStatusChangeRef.current(tab.id, {
          status: "exited",
          hasOutput: true,
          exitCode: ev.exitCode,
          signal: ev.signal,
        });
        const detail = ev.signal
          ? `signal ${ev.signal}`
          : `code ${ev.exitCode ?? 0}`;
        term.write(
          `\r\n\x1b[2m[Process exited (${detail}) — press Enter or click Restart]\x1b[0m\r\n`,
        );
      },
      onError: (ev) => {
        reportRuntimeError(ev.error);
      },
    };

    void terminal
      .openPty(tab.cwd, { cols: initialCols, rows: initialRows }, ptyCallbacks)
      .then((info) => {
        if (disposed) {
          if (terminal.closePty) {
            void terminal.closePty(info.sessionId);
          }
          return;
        }
        sessionIdRef.current = info.sessionId;
        onStatusChangeRef.current(tab.id, {
          shell: info.shell || "shell",
          status: exitedRef.current ? "exited" : "running",
        });

        // Flush any keystrokes typed before PTY ready
        if (pendingInput.length > 0 && terminal.writePty) {
          const buffered = pendingInput.join("");
          pendingInput.length = 0;
          writeToPty(info.sessionId, buffered);
        }

        // Sync final measured size in case container resized during handshake
        scheduleFit();
        if (visible) {
          window.requestAnimationFrame(() => {
            if (!disposed) term.focus();
          });
        }
      })
      .catch((err) => {
        if (disposed) return;
        exitedRef.current = true;
        hasOutputRef.current = true;
        const msg =
          err instanceof Error ? err.message : "Failed to start PTY session";
        onStatusChangeRef.current(tab.id, {
          status: "error",
          hasOutput: true,
          errorMessage: msg,
        });
        term.write(
          `\r\n\x1b[31m[Terminal error: ${msg}]\x1b[0m\r\n\x1b[2mPress Enter or click Restart to retry.\x1b[0m\r\n`,
        );
      });

    return () => {
      disposed = true;
      if (noticeTimer !== null) {
        window.clearTimeout(noticeTimer);
      }
      registerClearHandler(tab.id, null);
      registerCommandHandler(tab.id, null);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver.disconnect();
      themeObserver.disconnect();
      inputDisposable.dispose();
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid && terminal.closePty) {
        void terminal.closePty(sid);
      }
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
    // Intentionally keyed on tab.id, tab.cwd, tab.restartNonce, and terminal bridge
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.cwd, tab.restartNonce, terminal, registerClearHandler, registerCommandHandler]);

  // Refit & focus whenever this tab becomes visible
  useEffect(() => {
    if (!visible) return;
    fitAndNotifyResize();
    const raf = window.requestAnimationFrame(() => {
      fitAndNotifyResize();
      termRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [visible, fitAndNotifyResize]);

  const paneBg = getXtermTheme(isDark).background;
  const showStartingOverlay =
    !tab.hasOutput && (tab.status === "connecting" || tab.status === "running");

  return (
    <div
      data-testid={`xterm-pane-${tab.id}`}
      className={cn(
        "mare-xterm-host relative h-full w-full overflow-hidden px-2.5 py-2",
        !visible && "hidden",
      )}
      style={{ backgroundColor: paneBg }}
      onMouseDown={() => {
        termRef.current?.focus();
      }}
    >
      <div ref={containerRef} className="h-full w-full" />
      {showStartingOverlay && (
        <div
          data-testid="terminal-starting-overlay"
          className="pointer-events-none absolute top-2.5 left-3 flex items-center gap-2 font-mono text-[11.5px] text-muted select-none"
        >
          <span
            className="inline-block h-[13px] w-[2px] animate-pulse rounded-[1px]"
            style={{ backgroundColor: "var(--cds-clay, #c6613f)" }}
          />
          <span>Starting shell…</span>
        </div>
      )}
    </div>
  );
}

export function TerminalView({
  workspaceRoot,
  terminal,
  onOpenExternal,
  active = true,
}: TerminalViewProps) {
  const nextTabIdRef = useRef(1);
  const clearHandlersRef = useRef(new Map<number, () => void>());
  const commandHandlersRef = useRef(
    new Map<number, (command: string) => boolean>(),
  );
  const queuedRunCommandsRef = useRef<TerminalRunCommandPayload[]>([]);
  const workspaceRootRef = useRef<string | null>(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;
  const [isDark, setIsDark] = useState<boolean>(() => readIsDarkTheme());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setIsDark(readIsDarkTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-mode"],
    });
    return () => observer.disconnect();
  }, []);

  const [tabs, setTabs] = useState<TerminalTabState[]>(() => {
    if (!workspaceRoot || !terminal?.openPty) return [];
    const id = nextTabIdRef.current++;
    return [
      {
        id,
        label: "zsh",
        shell: "zsh",
        cwd: workspaceRoot,
        restartNonce: 0,
        status: "connecting",
        hasOutput: false,
      },
    ];
  });
  const [activeTabId, setActiveTabId] = useState<number | null>(
    () => tabs[0]?.id ?? null,
  );
  const activeTabIdRef = useRef<number | null>(activeTabId);
  activeTabIdRef.current = activeTabId;

  const ptySupported = Boolean(terminal?.openPty);

  // Reset to a fresh terminal tab when switching to a different workspaceRoot
  useEffect(() => {
    if (!workspaceRoot || !ptySupported) {
      setTabs([]);
      setActiveTabId(null);
      return;
    }
    setTabs((prev) => {
      if (prev.length > 0 && prev[0]?.cwd === workspaceRoot) {
        return prev;
      }
      const id = nextTabIdRef.current++;
      setActiveTabId(id);
      return [
        {
          id,
          label: "zsh",
          shell: "zsh",
          cwd: workspaceRoot,
          restartNonce: 0,
          status: "connecting",
        },
      ];
    });
  }, [workspaceRoot, ptySupported]);

  // Keep activeTabId valid when tabs are removed
  useEffect(() => {
    if (tabs.length === 0) {
      if (activeTabId !== null) setActiveTabId(null);
      return;
    }
    if (!tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[tabs.length - 1]!.id);
    }
  }, [tabs, activeTabId]);

  const registerClearHandler = useCallback(
    (tabId: number, fn: (() => void) | null) => {
      if (fn) {
        clearHandlersRef.current.set(tabId, fn);
      } else {
        clearHandlersRef.current.delete(tabId);
      }
    },
    [],
  );

  const flushQueuedCommands = useCallback((preferredTabId?: number | null) => {
    if (queuedRunCommandsRef.current.length === 0) return;
    const targetId = preferredTabId ?? activeTabIdRef.current;
    const runner =
      (targetId !== null ? commandHandlersRef.current.get(targetId) : undefined) ??
      commandHandlersRef.current.values().next().value;
    if (!runner) return;

    const currentCwd = workspaceRootRef.current
      ? normalizeCwdForCompare(workspaceRootRef.current)
      : null;

    while (queuedRunCommandsRef.current.length > 0) {
      const next = queuedRunCommandsRef.current[0]!;
      if (
        next.cwd &&
        currentCwd &&
        normalizeCwdForCompare(next.cwd) !== currentCwd
      ) {
        queuedRunCommandsRef.current.shift();
        continue;
      }
      const accepted = runner(next.command);
      if (!accepted) break;
      queuedRunCommandsRef.current.shift();
    }
  }, []);

  const registerCommandHandler = useCallback(
    (tabId: number, fn: ((command: string) => boolean) | null) => {
      if (fn) {
        commandHandlersRef.current.set(tabId, fn);
        flushQueuedCommands(tabId);
      } else {
        commandHandlersRef.current.delete(tabId);
      }
    },
    [flushQueuedCommands],
  );

  const handleStatusChange = useCallback(
    (
      tabId: number,
      patch: Partial<
        Pick<
          TerminalTabState,
          | "shell"
          | "status"
          | "hasOutput"
          | "exitCode"
          | "signal"
          | "errorMessage"
          | "noticeMessage"
        >
      >,
    ) => {
      setTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
      );
    },
    [],
  );

  const handleAddTab = useCallback(() => {
    if (!workspaceRoot || !ptySupported) return;
    setTabs((prev) => {
      if (prev.length >= MAX_TERMINAL_TABS) return prev;
      const id = nextTabIdRef.current++;
      const nextTab: TerminalTabState = {
        id,
        label: "zsh",
        shell: "zsh",
        cwd: workspaceRoot,
        restartNonce: 0,
        status: "connecting",
      };
      setActiveTabId(id);
      return [...prev, nextTab];
    });
  }, [workspaceRoot, ptySupported]);

  const handleCloseTab = useCallback((tabId: number) => {
    setTabs((prev) => {
      if (prev.length <= 1) {
        // Closing the last tab restarts a clean shell in-place
        const only = prev[0];
        if (!only) return prev;
        return [
          {
            ...only,
            restartNonce: only.restartNonce + 1,
            status: "connecting",
            exitCode: null,
            signal: null,
            errorMessage: null,
          },
        ];
      }
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      setActiveTabId((curr) => {
        if (curr !== tabId) return curr;
        const fallback = next[Math.max(0, idx - 1)] ?? next[0];
        return fallback ? fallback.id : null;
      });
      return next;
    });
  }, []);

  const handleRestartTab = useCallback((tabId: number) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId
          ? {
              ...t,
              restartNonce: t.restartNonce + 1,
              status: "connecting",
              hasOutput: false,
              exitCode: null,
              signal: null,
              errorMessage: null,
            }
          : t,
      ),
    );
  }, []);

  // Listen for `mare:run-in-terminal` events (and drain any queued before lazy mount)
  useEffect(() => {
    return subscribeTerminalRunCommands((payload) => {
      const currentCwd = workspaceRootRef.current
        ? normalizeCwdForCompare(workspaceRootRef.current)
        : null;
      if (
        payload.cwd &&
        currentCwd &&
        normalizeCwdForCompare(payload.cwd) !== currentCwd
      ) {
        return;
      }
      const targetId = activeTabIdRef.current;
      const runner =
        (targetId !== null ? commandHandlersRef.current.get(targetId) : undefined) ??
        commandHandlersRef.current.values().next().value;
      if (runner && runner(payload.command)) {
        return;
      }
      queuedRunCommandsRef.current.push(payload);
      if (targetId !== null) {
        handleRestartTab(targetId);
      }
    });
  }, [handleRestartTab]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const handleClearActive = useCallback(() => {
    if (!activeTab) return;
    clearHandlersRef.current.get(activeTab.id)?.();
  }, [activeTab]);

  const shortWorkspace = useMemo(
    () => (workspaceRoot ? abbreviatePath(workspaceRoot) : null),
    [workspaceRoot],
  );

  const unavailable = !workspaceRoot || !terminal || !ptySupported;
  const viewportBg = getXtermTheme(isDark).background;

  return (
    <div
      data-cds="TerminalView"
      data-cwd={workspaceRoot ?? ""}
      className="flex h-full flex-col overflow-hidden"
      style={{ backgroundColor: viewportBg }}
    >
      {/* Ultra-compact single-strip terminal toolbar (avoids double header inside floating pane) */}
      <div
        className="flex h-[28px] shrink-0 items-center justify-between gap-1.5 bg-surface-1/75 px-2 select-none"
        style={{ borderBottom: "0.5px solid var(--cds-border)" }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.length > 0 ? (
            <>
              {tabs.map((tab, index) => {
                const isSelected = activeTab?.id === tab.id;
                const title =
                  tabs.length > 1
                    ? `${tab.shell || tab.label} ${index + 1}`
                    : tab.shell || tab.label;
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    aria-selected={isSelected}
                    tabIndex={0}
                    onClick={() => setActiveTabId(tab.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setActiveTabId(tab.id);
                      }
                    }}
                    className={cn(
                      "group inline-flex h-[20px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[5px] px-1.5 text-[11px] leading-none transition-colors",
                      isSelected
                        ? "bg-alpha-2 font-medium text-primary"
                        : "text-muted hover:bg-alpha-1 hover:text-secondary",
                    )}
                  >
                    <span
                      className={cn(
                        "h-[5px] w-[5px] shrink-0 rounded-full",
                        tab.status === "running"
                          ? "bg-[var(--cds-fill-success)]"
                          : tab.status === "error"
                            ? "bg-[var(--cds-fill-danger)]"
                            : tab.status === "connecting"
                              ? "bg-[var(--cds-clay)]"
                              : "bg-[var(--cds-text-muted)] opacity-50",
                      )}
                    />
                    <span className="font-mono text-[10.5px]">{title}</span>
                    {tabs.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Close ${title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCloseTab(tab.id);
                        }}
                        className="ml-0.5 inline-flex h-[13px] w-[13px] items-center justify-center rounded-[3px] text-muted opacity-70 hover:bg-alpha-2 hover:text-primary hover:opacity-100"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}

              {tabs.length < MAX_TERMINAL_TABS && (
                <IconButton
                  icon={<Plus className="h-3 w-3" />}
                  label="New terminal tab"
                  tooltip="New terminal tab"
                  size="xs"
                  onClick={handleAddTab}
                />
              )}
            </>
          ) : (
            <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted">
              <TerminalIcon className="h-3 w-3 shrink-0" />
              <span>Shell</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {shortWorkspace && workspaceRoot && (
            <Tooltip content={workspaceRoot} side="bottom" align="end">
              <span
                data-testid="terminal-cwd"
                className="hidden max-w-[140px] truncate rounded-[4px] bg-alpha-1 px-1.5 py-[1px] font-mono text-[10px] text-secondary sm:inline-block"
              >
                {shortWorkspace}
              </span>
            </Tooltip>
          )}
          {activeTab && (
            <IconButton
              icon={<RotateCcw className="h-3 w-3" />}
              label="Restart shell"
              tooltip="Restart shell"
              size="xs"
              onClick={() => handleRestartTab(activeTab.id)}
            />
          )}
          <IconButton
            icon={<Trash2 className="h-3 w-3" />}
            label="Clear terminal"
            tooltip="Clear terminal (⌘K)"
            size="xs"
            disabled={!activeTab}
            onClick={handleClearActive}
          />
        </div>
      </div>

      {/* Optional transient error banner (e.g., over-budget paste rejection) */}
      {activeTab?.noticeMessage && (
        <div
          role="alert"
          data-testid="terminal-error-notice"
          className="flex shrink-0 items-center justify-between gap-2 bg-[color-mix(in_srgb,var(--cds-fill-danger)_12%,var(--cds-surface-1))] px-2.5 py-1 text-[11.5px] text-[var(--cds-text-danger)]"
          style={{ borderBottom: "0.5px solid var(--cds-border)" }}
        >
          <span className="min-w-0 truncate">{activeTab.noticeMessage}</span>
          <button
            type="button"
            aria-label="Dismiss terminal error"
            onClick={() =>
              handleStatusChange(activeTab.id, { noticeMessage: null })
            }
            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] hover:bg-alpha-2"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Live @xterm/xterm Interactive PTY Viewport (instant theme background paint — zero white flash) */}
      <div
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ backgroundColor: viewportBg }}
      >
        {unavailable ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center font-sans">
            <TerminalIcon className="h-6 w-6 text-muted opacity-60" />
            <p className="m-0 text-[12.5px] font-medium text-secondary">
              {!workspaceRoot
                ? "Select a workspace to open a terminal"
                : "Interactive PTY unavailable"}
            </p>
            <p className="m-0 max-w-[260px] text-[11.5px] text-muted">
              {!workspaceRoot
                ? "Add or select a workspace folder to launch an interactive shell."
                : "Run mare-gui in live Web or Desktop mode to launch an interactive terminal."}
            </p>
          </div>
        ) : (
          tabs.map((tab) => (
            <XtermSessionPane
              key={`${tab.id}-${tab.restartNonce}`}
              tab={tab}
              visible={active && activeTab?.id === tab.id}
              isDark={isDark}
              terminal={terminal}
              onOpenExternal={onOpenExternal}
              onStatusChange={handleStatusChange}
              onRequestRestart={handleRestartTab}
              registerClearHandler={registerClearHandler}
              registerCommandHandler={registerCommandHandler}
            />
          ))
        )}
      </div>
    </div>
  );
}
