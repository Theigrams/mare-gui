import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ConnectionState,
  DesktopPlatform,
  DesktopWindowControls,
  ResolvedTheme,
  RightPanelView,
  ThemePreference,
  WorkspaceRef,
} from "@mare-gui/contracts";
import {
  AlertCircle,
  CheckCircle2,
  Info,
  PanelLeft,
  RotateCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { MotionConfig } from "motion/react";
import {
  cn,
  IconButton,
  ResizeHandle,
  TooltipProvider,
} from "../primitives/index.js";
import {
  OPEN_COMMAND_PALETTE_EVENT,
  OPEN_SETTINGS_EVENT,
  useUserPreferences,
  type TranscriptViewMode,
} from "../settings/index.js";
import { TitleBar } from "./TitleBar.js";
import {
  getHostControls,
  restartMareHost,
  retryMareConnection,
} from "./hostActions.js";
import {
  clamp,
  computeShellLayout,
  MAIN_MIN,
  RIGHT_DEFAULT,
  RIGHT_MAX,
  RIGHT_NARROW_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./shellLayout.js";
import {
  isPrimaryModActive,
  MARE_TOAST_EVENT,
  nextCycledTranscriptMode,
  resolveTranscriptShortcut,
  RIGHT_PANE_EXPAND_STATE_EVENT,
  SET_TRANSCRIPT_VIEW_EVENT,
  TOGGLE_RIGHT_PANE_EXPAND_EVENT,
  TRANSCRIPT_VIEW_LABELS,
  upsertToastEntry,
  type MareToastDetail,
  type MareToastTone,
  type SetTranscriptViewEventDetail,
  type ToastEntry,
} from "./transcriptShortcuts.js";
import {
  useOptionalMareApp,
  useOptionalMareSelector,
} from "./useOptionalMare.js";

export const FOCUS_SESSION_SEARCH_EVENT = "mare:focus-session-search";

const SIDEBAR_STORAGE_KEY = "mare-gui.sidebar-width.v5";
const RIGHT_PANEL_STORAGE_KEY = "mare-gui.right-panel-width.v3";

const HOVER_PEEK_ENTER_MS = 120;
const HOVER_PEEK_LEAVE_MS = 280;

function readNumberStorage(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clamp(parsed, min, max);
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function syncThemeColorMeta(resolvedTheme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const color = resolvedTheme === "dark" ? "#151515" : "#fcfcfb";
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = color;
}

export interface AppShellProps {
  sidebar: ReactNode;
  conversation: ReactNode;
  composer: ReactNode;
  diffPanel: ReactNode;
  title?: string;
  activeSessionId?: string | null;
  activeWorkspace?: WorkspaceRef | null;
  connectionState: ConnectionState;
  connectionError?: string | null;
  /** Controlled active right-pane view (`null` when closed). */
  activeRightView?: RightPanelView | null;
  /** Called to switch or close (`null`) the right-pane view. */
  onSelectRightView?: (view: RightPanelView | null) => void;
  /** Backward-compatible open flag when `activeRightView` is omitted. */
  isRightPanelOpen?: boolean;
  defaultRightOpen?: boolean;
  /** Backward-compatible toggle handler when `onSelectRightView` is omitted. */
  onToggleRightPanel?: () => void;
  /** Optional controlled expanded/maximized state for the right workspace pane. */
  isRightExpanded?: boolean;
  /** Optional toggle callback for right-pane maximize/restore. */
  onToggleRightExpand?: () => void;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  onRenameSession?: (sessionId: string, name: string) => void;
  onOpenSettings?: () => void;
  onOpenCommandPalette?: () => void;
  sidebarHoverPeek?: boolean;
  resolvedTheme: ResolvedTheme;
  themePreference: ThemePreference;
  onChangeTheme: (pref: ThemePreference) => void;
  transcriptView?: TranscriptViewMode;
  onChangeTranscriptView?: (mode: TranscriptViewMode) => void;
  onMakeTranscriptViewDefault?: (mode: TranscriptViewMode) => void;
  platform: DesktopPlatform;
  isElectron: boolean;
  windowControls: DesktopWindowControls;
  changesCount?: number;
  onNewSession?: () => void;
}

export function AppShell({
  sidebar,
  conversation,
  composer,
  diffPanel,
  title,
  activeSessionId,
  activeWorkspace: activeWorkspaceProp,
  connectionState,
  connectionError,
  activeRightView: activeRightViewProp,
  onSelectRightView: onSelectRightViewProp,
  isRightPanelOpen: isRightPanelOpenProp,
  defaultRightOpen = false,
  onToggleRightPanel: onToggleRightPanelProp,
  isRightExpanded: isRightExpandedProp,
  onToggleRightExpand: onToggleRightExpandProp,
  isSidebarOpen,
  onToggleSidebar,
  onRenameSession,
  onOpenSettings,
  onOpenCommandPalette,
  sidebarHoverPeek: sidebarHoverPeekProp,
  resolvedTheme,
  themePreference,
  onChangeTheme,
  transcriptView: transcriptViewProp,
  onChangeTranscriptView,
  onMakeTranscriptViewDefault,
  platform,
  isElectron,
  windowControls,
  changesCount = 0,
  onNewSession,
}: AppShellProps) {
  const controller = useOptionalMareApp();
  const { preferences, updatePreferences } = useUserPreferences();

  // Only subscribe to fallback workspace metadata when `activeWorkspace` prop is omitted.
  // Never subscribes to streaming conversation items/text deltas.
  const fallbackActiveWorkspace = useOptionalMareSelector<WorkspaceRef | null>(
    activeWorkspaceProp === undefined ? controller : null,
    (state) => {
      const targetCwd = state.conversation?.cwd ?? state.activeWorkspaceId;
      if (targetCwd) {
        const hit = state.workspaces.find(
          (w) => w.id === targetCwd || w.rootPath === targetCwd,
        );
        if (hit) return hit;
      }
      return state.workspaces[0] ?? null;
    },
    null,
  );

  const transcriptView =
    transcriptViewProp ?? preferences.defaultTranscriptView;
  const effectiveHoverPeek = sidebarHoverPeekProp ?? preferences.sidebarHoverPeek;

  // Unified top-center toast stack (`mare:toast` + transcript view + mode switches)
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextToastIdRef = useRef(1);
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  // Right-pane maximize/restore width state (controlled or uncontrolled)
  const [uncontrolledRightExpanded, setUncontrolledRightExpanded] =
    useState(false);
  const effectiveRightExpanded =
    isRightExpandedProp !== undefined
      ? isRightExpandedProp
      : uncontrolledRightExpanded;

  const toggleRightExpand = useCallback(() => {
    if (onToggleRightExpandProp) {
      onToggleRightExpandProp();
    } else {
      setUncontrolledRightExpanded((prev) => !prev);
    }
  }, [onToggleRightExpandProp]);

  useEffect(() => {
    const onToggleExpandEvent = () => toggleRightExpand();
    window.addEventListener(
      TOGGLE_RIGHT_PANE_EXPAND_EVENT,
      onToggleExpandEvent,
    );
    return () =>
      window.removeEventListener(
        TOGGLE_RIGHT_PANE_EXPAND_EVENT,
        onToggleExpandEvent,
      );
  }, [toggleRightExpand]);

  // Broadcast authoritative right-pane expand state so WorkspaceRightPane stays in sync across remounts
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.rightPaneExpanded = String(
        effectiveRightExpanded,
      );
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent<{ expanded: boolean }>(RIGHT_PANE_EXPAND_STATE_EVENT, {
          detail: { expanded: effectiveRightExpanded },
        }),
      );
    }
  }, [effectiveRightExpanded]);

  // Dismissible connection error banner + recovery actions
  const [dismissedBannerError, setDismissedBannerError] = useState<
    string | null
  >(null);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [restartingHost, setRestartingHost] = useState(false);

  useEffect(() => {
    if (!connectionError) {
      setDismissedBannerError(null);
    } else if (dismissedBannerError && dismissedBannerError !== connectionError) {
      setDismissedBannerError(null);
    }
  }, [connectionError, dismissedBannerError]);

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const enqueueToast = useCallback((detail: MareToastDetail) => {
    if (!detail?.message) return;
    const id = nextToastIdRef.current++;
    const tone: MareToastTone = detail.tone ?? "info";
    const durationMs = detail.durationMs ?? (detail.id ? 1800 : 3500);
    const nextEntry: ToastEntry = {
      id,
      keyId: detail.id,
      tone,
      message: detail.message,
      detail: detail.detail,
    };

    setToasts((prev) => {
      const { list, replacedId } = upsertToastEntry(prev, nextEntry, 3);
      if (replacedId !== null) {
        const oldTimer = toastTimersRef.current.get(replacedId);
        if (oldTimer !== undefined) {
          window.clearTimeout(oldTimer);
          toastTimersRef.current.delete(replacedId);
        }
      }
      return list;
    });

    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, durationMs);
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const onMareToast = (ev: Event) => {
      const detail = (ev as CustomEvent<MareToastDetail>).detail;
      if (detail) enqueueToast(detail);
    };
    window.addEventListener(MARE_TOAST_EVENT, onMareToast);
    return () => {
      window.removeEventListener(MARE_TOAST_EVENT, onMareToast);
      for (const timer of toastTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      toastTimersRef.current.clear();
    };
  }, [enqueueToast]);

  const applyTranscriptView = useCallback(
    (nextMode: TranscriptViewMode, toastText?: string) => {
      if (onChangeTranscriptView) {
        onChangeTranscriptView(nextMode);
      } else {
        updatePreferences({ defaultTranscriptView: nextMode });
      }
      if (toastText) {
        enqueueToast({
          id: "transcript-view",
          tone: "info",
          message: toastText,
          durationMs: 1800,
        });
      }
    },
    [onChangeTranscriptView, updatePreferences, enqueueToast],
  );

  // Allow CommandPalette or other views to set/cycle Transcript view cleanly
  useEffect(() => {
    const onSetTranscriptView = (ev: Event) => {
      const detail = (ev as CustomEvent<SetTranscriptViewEventDetail>).detail;
      if (!detail) return;
      const nextMode = detail.cycle
        ? nextCycledTranscriptMode(transcriptView)
        : detail.mode;
      if (!nextMode) return;
      const toastText =
        detail.showToast !== false
          ? `Transcript view: ${TRANSCRIPT_VIEW_LABELS[nextMode]}`
          : undefined;
      applyTranscriptView(nextMode, toastText);
    };
    window.addEventListener(SET_TRANSCRIPT_VIEW_EVENT, onSetTranscriptView);
    return () =>
      window.removeEventListener(
        SET_TRANSCRIPT_VIEW_EVENT,
        onSetTranscriptView,
      );
  }, [transcriptView, applyTranscriptView]);

  const handleMakeTranscriptViewDefault = useCallback(
    (mode: TranscriptViewMode) => {
      if (onMakeTranscriptViewDefault) {
        onMakeTranscriptViewDefault(mode);
      } else {
        updatePreferences({ defaultTranscriptView: mode });
      }
    },
    [onMakeTranscriptViewDefault, updatePreferences],
  );

  const [uncontrolledRightView, setUncontrolledRightView] =
    useState<RightPanelView | null>(defaultRightOpen ? "changes" : null);

  const effectiveRightView: RightPanelView | null =
    activeRightViewProp !== undefined
      ? activeRightViewProp
      : isRightPanelOpenProp !== undefined
        ? isRightPanelOpenProp
          ? (uncontrolledRightView ?? "changes")
          : null
        : uncontrolledRightView;

  const isRightPanelOpen = effectiveRightView !== null;

  const selectRightView = useCallback(
    (next: RightPanelView | null) => {
      if (onSelectRightViewProp) {
        onSelectRightViewProp(next);
        return;
      }
      const wasOpen = effectiveRightView !== null;
      const willBeOpen = next !== null;
      setUncontrolledRightView(next);
      if (onToggleRightPanelProp && wasOpen !== willBeOpen) {
        onToggleRightPanelProp();
      }
    },
    [onSelectRightViewProp, onToggleRightPanelProp, effectiveRightView],
  );

  const toggleRightView = useCallback(
    (view: RightPanelView) => {
      selectRightView(effectiveRightView === view ? null : view);
    },
    [effectiveRightView, selectRightView],
  );

  const onToggleRightPanel = useCallback(() => {
    toggleRightView("changes");
  }, [toggleRightView]);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );

  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;

    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) {
        setContainerWidth((prev) => (prev === w ? prev : w));
      }
    };

    measure();

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        const w = entry
          ? Math.round(entry.contentRect.width)
          : Math.round(el.getBoundingClientRect().width);
        if (w > 0) {
          setContainerWidth((prev) => (prev === w ? prev : w));
        }
      });
      ro.observe(el);
      return () => ro.disconnect();
    }

    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    readNumberStorage(
      SIDEBAR_STORAGE_KEY,
      SIDEBAR_DEFAULT,
      SIDEBAR_MIN,
      SIDEBAR_MAX,
    ),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readNumberStorage(
      RIGHT_PANEL_STORAGE_KEY,
      RIGHT_DEFAULT,
      RIGHT_NARROW_MIN,
      RIGHT_MAX,
    ),
  );
  const [draggingPane, setDraggingPane] = useState<"left" | "right" | null>(
    null,
  );
  const [isFullScreen, setIsFullScreen] = useState(false);

  const layout = useMemo(
    () =>
      computeShellLayout({
        containerWidth,
        isSidebarOpen,
        isRightPanelOpen,
        isRightExpanded: effectiveRightExpanded,
        preferredSidebarWidth: sidebarWidth,
        preferredRightWidth: rightWidth,
      }),
    [
      containerWidth,
      isSidebarOpen,
      isRightPanelOpen,
      effectiveRightExpanded,
      sidebarWidth,
      rightWidth,
    ],
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const draggingPaneRef = useRef<"left" | "right" | null>(null);
  const sidebarDragOriginRef = useRef<number>(sidebarWidth);
  const sidebarDragSavedPrefRef = useRef<number>(sidebarWidth);
  const sidebarDragAccumRef = useRef<number>(0);
  const rightDragOriginRef = useRef<number>(rightWidth);
  const rightDragSavedPrefRef = useRef<number>(rightWidth);
  const rightDragAccumRef = useRef<number>(0);

  // Collapsed Sidebar Hover-Peek state
  const [hoverPeekOpen, setHoverPeekOpen] = useState(false);
  const hoverEnterTimerRef = useRef<number | null>(null);
  const hoverLeaveTimerRef = useRef<number | null>(null);

  const clearHoverTimers = useCallback(() => {
    if (hoverEnterTimerRef.current !== null) {
      window.clearTimeout(hoverEnterTimerRef.current);
      hoverEnterTimerRef.current = null;
    }
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  // Dismiss hover-peek if sidebar is visibly open (docked or overlay) or feature disabled
  useEffect(() => {
    if (layout.sidebarDocked || layout.sidebarOverlay || !effectiveHoverPeek) {
      clearHoverTimers();
      setHoverPeekOpen(false);
    }
  }, [
    layout.sidebarDocked,
    layout.sidebarOverlay,
    effectiveHoverPeek,
    clearHoverTimers,
  ]);

  // Dismiss hover-peek or narrow-viewport overlays on Escape (capture phase +
  // stopPropagation so Escape never leaks through to deny an open ApprovalCard).
  useEffect(() => {
    if (!hoverPeekOpen && !layout.rightOverlay && !layout.sidebarOverlay) {
      return;
    }
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (hoverPeekOpen) {
        ev.preventDefault();
        ev.stopPropagation();
        clearHoverTimers();
        setHoverPeekOpen(false);
      } else if (layout.rightOverlay) {
        ev.preventDefault();
        ev.stopPropagation();
        selectRightView(null);
      } else if (layout.sidebarOverlay) {
        ev.preventDefault();
        ev.stopPropagation();
        onToggleSidebar();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [
    hoverPeekOpen,
    layout.rightOverlay,
    layout.sidebarOverlay,
    clearHoverTimers,
    selectRightView,
    onToggleSidebar,
  ]);

  const handleSidebarToggle = useCallback(() => {
    const currentLayout = layoutRef.current;
    // If sidebar was auto-collapsed for the right pane on a narrow window,
    // close the right pane so the sidebar immediately docks back into view.
    if (isSidebarOpen && currentLayout.sidebarAutoCollapsed) {
      selectRightView(null);
      return;
    }
    // If opening the sidebar on a narrow window where both cannot coexist,
    // close the right pane so the sidebar is actually visible.
    if (
      !isSidebarOpen &&
      isRightPanelOpen &&
      containerWidth > 0 &&
      containerWidth < sidebarWidth + RIGHT_NARROW_MIN + MAIN_MIN
    ) {
      selectRightView(null);
    }
    onToggleSidebar();
  }, [
    isSidebarOpen,
    isRightPanelOpen,
    containerWidth,
    sidebarWidth,
    selectRightView,
    onToggleSidebar,
  ]);

  const scheduleHoverPeekOpen = () => {
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    if (hoverPeekOpen) return;
    if (hoverEnterTimerRef.current !== null) return;
    hoverEnterTimerRef.current = window.setTimeout(() => {
      hoverEnterTimerRef.current = null;
      setHoverPeekOpen(true);
    }, HOVER_PEEK_ENTER_MS);
  };

  const cancelHoverPeekEnter = () => {
    if (hoverEnterTimerRef.current !== null) {
      window.clearTimeout(hoverEnterTimerRef.current);
      hoverEnterTimerRef.current = null;
    }
  };

  const scheduleHoverPeekClose = () => {
    cancelHoverPeekEnter();
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current);
    }
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      hoverLeaveTimerRef.current = null;
      setHoverPeekOpen(false);
    }, HOVER_PEEK_LEAVE_MS);
  };

  const isMac = platform === "darwin";
  const isMacElectron = isElectron && isMac;
  const mod = isMac ? "⌘" : "Ctrl+";

  useEffect(() => {
    if (!isMacElectron) return;
    let mounted = true;
    void windowControls
      .isFullScreen()
      .then((fs) => {
        if (mounted) setIsFullScreen(fs);
      })
      .catch(() => {});
    const unsub = windowControls.onFullScreenChange?.((fs) => {
      setIsFullScreen(fs);
    });
    return () => {
      mounted = false;
      unsub?.();
    };
  }, [isMacElectron, windowControls]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.mode = resolvedTheme;
    syncThemeColorMeta(resolvedTheme);
  }, [resolvedTheme]);

  // Pause infinite CSS loop animations when the tab is hidden or window loses focus
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const setAsleep = (asleep: boolean) => {
      document.documentElement.dataset.asleep = asleep ? "true" : "false";
    };
    setAsleep(document.hidden);
    const onVisibilityChange = () => setAsleep(document.hidden);
    const onBlur = () => setAsleep(true);
    const onFocus = () => setAsleep(document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      setAsleep(false);
    };
  }, []);

  // Persist widths cleanly when dragging completes
  useEffect(() => {
    if (draggingPane === "left") return;
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarWidth));
    } catch {
      // ignore
    }
  }, [sidebarWidth, draggingPane]);

  useEffect(() => {
    if (draggingPane === "right") return;
    try {
      window.localStorage.setItem(RIGHT_PANEL_STORAGE_KEY, String(rightWidth));
    } catch {
      // ignore
    }
  }, [rightWidth, draggingPane]);

  const activeWorkspace =
    activeWorkspaceProp !== undefined
      ? activeWorkspaceProp
      : fallbackActiveWorkspace;

  const handleNewSession = useCallback(() => {
    if (onNewSession) {
      onNewSession();
      return;
    }
    if (!controller) return;
    const cwd =
      activeWorkspace?.rootPath ??
      controller.getState().workspaces[0]?.rootPath;
    if (cwd) {
      void controller.session.createSession(cwd);
    }
  }, [onNewSession, controller, activeWorkspace]);

  // Global Code View keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // TUI-compatible Transcript view shortcuts (Ctrl+T, Ctrl+O, Cmd/Ctrl+Shift+O).
      // Yields Ctrl+T / Ctrl+O to embedded xterm terminals when terminal has focus.
      const transcriptHit = resolveTranscriptShortcut(
        event,
        transcriptView,
        isMac,
      );
      if (transcriptHit) {
        event.preventDefault();
        applyTranscriptView(transcriptHit.nextMode, transcriptHit.toastText);
        return;
      }

      // Platform-specific primary modifier: Cmd-only on macOS (so Ctrl+B/N/K
      // work natively in text inputs), Ctrl-only on Windows/Linux/Web.
      if (!isPrimaryModActive(event, isMac)) return;

      const key = event.key.toLowerCase();

      // Cmd/Ctrl+,: Open Settings
      if (key === "," && !event.shiftKey) {
        event.preventDefault();
        if (onOpenSettings) {
          onOpenSettings();
        } else {
          window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT));
        }
        return;
      }

      // Cmd/Ctrl+B: Toggle left sidebar
      if (key === "b" && !event.shiftKey) {
        event.preventDefault();
        handleSidebarToggle();
        return;
      }

      // Cmd/Ctrl+Shift+D: Toggle right Changes view
      if (key === "d" && event.shiftKey) {
        event.preventDefault();
        toggleRightView("changes");
        return;
      }

      // Cmd/Ctrl+Shift+E or Cmd/Ctrl+Shift+F: Toggle right Files view
      if ((key === "e" || key === "f") && event.shiftKey) {
        event.preventDefault();
        toggleRightView("files");
        return;
      }

      // Cmd/Ctrl+Shift+P or Cmd/Ctrl+Shift+B: Toggle right Preview view
      if ((key === "p" || key === "b") && event.shiftKey) {
        event.preventDefault();
        toggleRightView("preview");
        return;
      }

      // Cmd/Ctrl+J or Cmd/Ctrl+Shift+T: Toggle right Terminal view
      if ((key === "j" && !event.shiftKey) || (key === "t" && event.shiftKey)) {
        event.preventDefault();
        toggleRightView("terminal");
        return;
      }

      // Cmd/Ctrl+N: Create new session
      if (key === "n" && !event.shiftKey) {
        event.preventDefault();
        handleNewSession();
        return;
      }

      // Cmd/Ctrl+K: Open global Command & Search Palette (or fallback to sidebar search)
      if (key === "k" && !event.shiftKey) {
        event.preventDefault();
        if (onOpenCommandPalette) {
          onOpenCommandPalette();
          return;
        }
        const paletteEvent = new CustomEvent(OPEN_COMMAND_PALETTE_EVENT, {
          cancelable: true,
        });
        window.dispatchEvent(paletteEvent);
        if (!paletteEvent.defaultPrevented) {
          if (!layoutRef.current.sidebarDocked) {
            handleSidebarToggle();
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent(FOCUS_SESSION_SEARCH_EVENT));
            }, 40);
          } else {
            window.dispatchEvent(new CustomEvent(FOCUS_SESSION_SEARCH_EVENT));
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isMac,
    transcriptView,
    applyTranscriptView,
    handleSidebarToggle,
    toggleRightView,
    handleNewSession,
    onOpenSettings,
    onOpenCommandPalette,
  ]);

  const handleSidebarDragStart = useCallback(() => {
    draggingPaneRef.current = "left";
    sidebarDragOriginRef.current = layoutRef.current.effectiveSidebarWidth;
    sidebarDragSavedPrefRef.current = sidebarWidth;
    sidebarDragAccumRef.current = 0;
    setDraggingPane("left");
  }, [sidebarWidth]);

  const handleSidebarDragEnd = useCallback(() => {
    draggingPaneRef.current = null;
    setDraggingPane(null);
  }, []);

  const handleSidebarDelta = useCallback((dx: number) => {
    const { sidebarDragMax, effectiveSidebarWidth } = layoutRef.current;
    if (draggingPaneRef.current === "left") {
      sidebarDragAccumRef.current += dx;
      if (sidebarDragAccumRef.current === 0) {
        setSidebarWidth(sidebarDragSavedPrefRef.current);
        return;
      }
      setSidebarWidth(
        clamp(
          sidebarDragOriginRef.current + sidebarDragAccumRef.current,
          SIDEBAR_MIN,
          sidebarDragMax,
        ),
      );
      return;
    }
    setSidebarWidth(
      clamp(effectiveSidebarWidth + dx, SIDEBAR_MIN, sidebarDragMax),
    );
  }, []);

  const handleRightDragStart = useCallback(() => {
    draggingPaneRef.current = "right";
    rightDragOriginRef.current = layoutRef.current.effectiveRightWidth;
    rightDragSavedPrefRef.current = rightWidth;
    rightDragAccumRef.current = 0;
    setDraggingPane("right");
  }, [rightWidth]);

  const handleRightDragEnd = useCallback(() => {
    draggingPaneRef.current = null;
    setDraggingPane(null);
  }, []);

  const handleRightDelta = useCallback((dx: number) => {
    const { rightDragMin, rightDragMax, effectiveRightWidth } =
      layoutRef.current;
    if (draggingPaneRef.current === "right") {
      rightDragAccumRef.current += dx;
      if (rightDragAccumRef.current === 0) {
        setRightWidth(rightDragSavedPrefRef.current);
        return;
      }
      setRightWidth(
        clamp(
          rightDragOriginRef.current - rightDragAccumRef.current,
          rightDragMin,
          rightDragMax,
        ),
      );
      return;
    }
    setRightWidth(
      clamp(effectiveRightWidth - dx, rightDragMin, rightDragMax),
    );
  }, []);

  const renderSidebarChromeHeader = (mode: "pinned" | "peek") => (
    <div
      className={cn(
        "cds-drag-region flex h-[var(--df-titlebar-h)] shrink-0 items-center pr-2.5 select-none",
        isMacElectron && !isFullScreen
          ? "pl-[var(--df-traffic-light-spacer)]"
          : "pl-3",
      )}
    >
      <div className="cds-no-drag flex items-center">
        <IconButton
          icon={<PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.6} />}
          label={mode === "peek" ? "Pin sidebar open" : "Hide sidebar"}
          shortcut={`${mod}B`}
          size="sm"
          onClick={() => {
            if (mode === "peek") {
              clearHoverTimers();
              setHoverPeekOpen(false);
            }
            handleSidebarToggle();
          }}
        />
      </div>
    </div>
  );

  const hostControls = getHostControls(controller);
  const canRestartHost = Boolean(hostControls?.restartHost);

  const handleRetryConnection = useCallback(async () => {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      await retryMareConnection(controller);
    } finally {
      setRetryingConnection(false);
    }
  }, [controller, retryingConnection]);

  const handleRestartHost = useCallback(async () => {
    if (restartingHost) return;
    setRestartingHost(true);
    try {
      await restartMareHost(controller);
    } finally {
      setRestartingHost(false);
    }
  }, [controller, restartingHost]);

  return (
    <MotionConfig
      reducedMotion={preferences.reducedMotion ? "always" : "user"}
    >
      <TooltipProvider>
        <div
          ref={shellRef}
          data-cds="AppShell"
          data-layout-mode={layout.mode}
          data-unobstructed-main-width={layout.unobstructedMainWidth}
          data-reduced-motion={preferences.reducedMotion ? "true" : "false"}
          data-dragging={draggingPane ? "true" : "false"}
          data-sidebar-docked={layout.sidebarDocked ? "true" : "false"}
          data-right-overlay={layout.rightOverlay ? "true" : "false"}
          className={cn(
            "dframe-root relative flex h-screen w-screen overflow-hidden bg-[var(--cds-page-bg)] text-primary",
            draggingPane && "cursor-col-resize select-none",
          )}
        >
        {/* Collapsed Sidebar Hover-Peek Edge Trigger Strip (16px) */}
        {!layout.sidebarDocked &&
          !layout.sidebarOverlay &&
          effectiveHoverPeek &&
          !hoverPeekOpen && (
            <div
              aria-hidden="true"
              data-cds="SidebarHoverPeekStrip"
              onMouseEnter={scheduleHoverPeekOpen}
              onMouseLeave={cancelHoverPeekEnter}
              className="fixed inset-y-0 left-0 z-30 w-4"
            />
          )}

        {/* Collapsed Sidebar Hover-Peek Floating Overlay */}
        {!layout.sidebarDocked &&
          !layout.sidebarOverlay &&
          effectiveHoverPeek &&
          hoverPeekOpen && (
            <aside
              aria-label="Sessions and workspaces (peek)"
              data-cds="SidebarHoverPeekOverlay"
              onMouseEnter={scheduleHoverPeekOpen}
              onMouseLeave={scheduleHoverPeekClose}
              onClick={(event) => {
                const target = event.target as HTMLElement | null;
                if (target?.closest('[data-cds="SessionRow"] button')) {
                  clearHoverTimers();
                  setHoverPeekOpen(false);
                }
              }}
              className="dframe-sidebar fixed inset-y-0 left-0 z-40 flex h-full flex-col bg-rail shadow-dialog-ring transition-transform duration-150 ease-[var(--cds-ease-out)]"
              style={{
                width: `${sidebarWidth}px`,
                borderRight:
                  "max(var(--cds-panel-line, 0.5px), 0.5px) solid var(--cds-border)",
              }}
            >
              {renderSidebarChromeHeader("peek")}
              <div className="min-h-0 flex-1 overflow-hidden">{sidebar}</div>
            </aside>
          )}

        {/* Ultra-narrow Sidebar Overlay Backdrop */}
        {layout.sidebarOverlay && isSidebarOpen && (
          <div
            aria-hidden="true"
            data-cds="SidebarOverlayBackdrop"
            onClick={onToggleSidebar}
            className="absolute inset-0 z-30 bg-black/20 dark:bg-black/40"
          />
        )}

        {/* Full-Height Left Rail — docked or modal overlay on ultra-narrow viewports */}
        <aside
          aria-label="Sessions and workspaces"
          role={layout.sidebarOverlay ? "dialog" : undefined}
          aria-modal={layout.sidebarOverlay ? true : undefined}
          aria-hidden={!layout.sidebarDocked && !layout.sidebarOverlay}
          className={cn(
            "dframe-sidebar flex h-full shrink-0 flex-col bg-rail",
            layout.sidebarOverlay
              ? "absolute inset-y-0 left-0 z-40 shadow-dialog-ring"
              : "relative",
            draggingPane !== "left" &&
              "transition-[width,opacity] duration-[200ms] ease-[var(--cds-ease-snap)]",
            !layout.sidebarDocked &&
              !layout.sidebarOverlay &&
              "pointer-events-none overflow-hidden opacity-0",
          )}
          style={{
            width:
              layout.sidebarDocked || layout.sidebarOverlay
                ? `${layout.effectiveSidebarWidth}px`
                : "0px",
            borderRight:
              layout.sidebarDocked || layout.sidebarOverlay
                ? "max(var(--cds-panel-line, 0.5px), 0.5px) solid var(--cds-border)"
                : "none",
          }}
        >
          {(layout.sidebarDocked || layout.sidebarOverlay) && (
            <>
              {renderSidebarChromeHeader("pinned")}

              <div className="min-h-0 flex-1 overflow-hidden">{sidebar}</div>

              {layout.sidebarDocked && (
                <ResizeHandle
                  edge="right"
                  ariaLabel="Resize sessions sidebar"
                  valueNow={layout.effectiveSidebarWidth}
                  valueMin={SIDEBAR_MIN}
                  valueMax={layout.sidebarDragMax}
                  onDelta={handleSidebarDelta}
                  onDragStart={handleSidebarDragStart}
                  onDragEnd={handleSidebarDragEnd}
                  onReset={() => setSidebarWidth(SIDEBAR_DEFAULT)}
                />
              )}
            </>
          )}
        </aside>

        {/* Center Main Conversation Surface (with borderless 44px epitaxy-titlebar) */}
        <main
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-surface-1"
          style={{ minWidth: containerWidth >= MAIN_MIN ? `${MAIN_MIN}px` : 0 }}
        >
          <TitleBar
            title={title}
            activeSessionId={activeSessionId}
            activeWorkspace={activeWorkspace}
            connectionState={connectionState}
            connectionError={connectionError}
            isSidebarOpen={layout.sidebarDocked}
            onToggleSidebar={handleSidebarToggle}
            activeRightView={effectiveRightView}
            onSelectRightView={selectRightView}
            isRightPanelOpen={isRightPanelOpen}
            onToggleRightPanel={onToggleRightPanel}
            onRenameSession={onRenameSession}
            onOpenSettings={onOpenSettings}
            resolvedTheme={resolvedTheme}
            themePreference={themePreference}
            onChangeTheme={onChangeTheme}
            transcriptView={transcriptView}
            onChangeTranscriptView={
              onChangeTranscriptView ??
              ((mode) => updatePreferences({ defaultTranscriptView: mode }))
            }
            onMakeTranscriptViewDefault={handleMakeTranscriptViewDefault}
            platform={platform}
            isElectron={isElectron}
            isFullScreen={isFullScreen}
            windowControls={windowControls}
            changesCount={changesCount}
          />

          {connectionError && dismissedBannerError !== connectionError && (
            <div
              role="alert"
              data-cds="ConnectionErrorBanner"
              className="flex shrink-0 items-center gap-2 border-b border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-3.5 py-1.5 text-[12px] text-danger"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span
                title={connectionError}
                className="min-w-0 flex-1 truncate"
              >
                {connectionError}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {controller && (
                  <button
                    type="button"
                    disabled={retryingConnection}
                    onClick={() => void handleRetryConnection()}
                    className="cds-focus-ring inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[5px] border border-[var(--cds-border-danger)] bg-surface-1/80 px-2 text-[11px] font-medium text-danger transition-colors hover:bg-surface-1 disabled:opacity-50"
                  >
                    <RotateCw
                      className={cn(
                        "h-3 w-3",
                        retryingConnection && "animate-spin",
                      )}
                    />
                    <span>Retry</span>
                  </button>
                )}
                {canRestartHost && (
                  <button
                    type="button"
                    disabled={restartingHost}
                    onClick={() => void handleRestartHost()}
                    className="cds-focus-ring inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[5px] border border-[var(--cds-border-danger)] bg-surface-1/80 px-2 text-[11px] font-medium text-danger transition-colors hover:bg-surface-1 disabled:opacity-50"
                  >
                    <span>
                      {restartingHost ? "Restarting…" : "Restart mare"}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Dismiss connection error"
                  onClick={() => setDismissedBannerError(connectionError)}
                  className="cds-focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-danger/80 transition-colors hover:bg-alpha-2 hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Single Unified Top-Center Toast Container (`12px` below 44px TitleBar) */}
          {toasts.length > 0 && (
            <div
              data-cds="ToastHost"
              className="pointer-events-none absolute top-[56px] left-1/2 z-40 flex w-max max-w-[min(92%,380px)] -translate-x-1/2 flex-col items-center gap-1.5"
            >
              {toasts.map((toast) => {
                const isError = toast.tone === "error";
                const isWarning = toast.tone === "warning";
                const isSuccess = toast.tone === "success";
                const isQuickPill = !toast.detail && !isError && !isWarning;
                return (
                  <div
                    key={toast.id}
                    role={isError ? "alert" : "status"}
                    aria-live={isError ? "assertive" : "polite"}
                    data-cds="ToastItem"
                    data-toast-id={toast.keyId ?? ""}
                    data-tone={toast.tone}
                    className={cn(
                      "pointer-events-auto flex items-start gap-2 text-[12px] leading-[17px] select-none transition-all duration-150",
                      isQuickPill
                        ? "items-center rounded-full bg-[var(--cds-tooltip-bg)] px-3 py-1 font-medium text-[var(--cds-tooltip-fg)] shadow-popover-ring"
                        : "rounded-[10px] bg-surface-popover px-3 py-2 text-primary shadow-popover-ring",
                      isError &&
                        "[box-shadow:inset_0_0_0_1px_var(--cds-border-danger),var(--cds-shadow-popover)]",
                      isWarning &&
                        "[box-shadow:inset_0_0_0_1px_var(--cds-border-warning),var(--cds-shadow-popover)]",
                    )}
                  >
                    {!isQuickPill &&
                      (isError ? (
                        <AlertCircle className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-danger" />
                      ) : isWarning ? (
                        <TriangleAlert className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-warning" />
                      ) : isSuccess ? (
                        <CheckCircle2 className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-success" />
                      ) : (
                        <Info className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-accent" />
                      ))}
                    <div className="min-w-0 flex-1">
                      <div
                        className={cn(
                          isQuickPill
                            ? "font-medium"
                            : "font-medium text-primary",
                        )}
                      >
                        {toast.message}
                      </div>
                      {toast.detail && (
                        <div className="mt-0.5 break-words text-[11.5px] text-muted">
                          {toast.detail}
                        </div>
                      )}
                    </div>
                    {!isQuickPill && (
                      <button
                        type="button"
                        aria-label="Dismiss notification"
                        onClick={() => dismissToast(toast.id)}
                        className="cds-focus-ring inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-alpha-2 hover:text-primary"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="relative min-h-0 flex-1 overflow-hidden">
            {conversation}
          </div>

          <div className="shrink-0 bg-surface-1">{composer}</div>
        </main>

        {/* Ultra-narrow Right Pane Overlay Backdrop */}
        {layout.rightOverlay && isRightPanelOpen && (
          <div
            aria-hidden="true"
            data-cds="RightPaneOverlayBackdrop"
            onClick={() => selectRightView(null)}
            className="absolute inset-0 z-30 bg-black/20 dark:bg-black/40"
          />
        )}

        {/* Claude 3P-Style Floating Rounded Right Workspace Pane */}
        <aside
          aria-label="Workspace tools"
          data-expanded={effectiveRightExpanded ? "true" : "false"}
          role={layout.rightOverlay && isRightPanelOpen ? "dialog" : undefined}
          aria-modal={layout.rightOverlay && isRightPanelOpen ? true : undefined}
          aria-hidden={!isRightPanelOpen}
          className={cn(
            "shrink-0",
            layout.rightOverlay
              ? "absolute top-[6px] right-[8px] bottom-[8px] z-40"
              : "relative h-full bg-[var(--cds-page-bg)]",
            !layout.rightOverlay &&
              isRightPanelOpen &&
              "pt-[6px] pr-[8px] pb-[8px] pl-0",
            draggingPane !== "right" &&
              "transition-[width,opacity] duration-[200ms] ease-[var(--cds-ease-snap)]",
            !isRightPanelOpen &&
              "pointer-events-none overflow-hidden opacity-0",
          )}
          style={{
            width: isRightPanelOpen ? `${layout.effectiveRightWidth}px` : "0px",
          }}
        >
          {isRightPanelOpen && (
            <>
              {!layout.rightOverlay && (
                <ResizeHandle
                  edge="left"
                  ariaLabel="Resize workspace tools panel"
                  valueNow={layout.effectiveRightWidth}
                  valueMin={layout.rightDragMin}
                  valueMax={layout.rightDragMax}
                  onDelta={handleRightDelta}
                  onDragStart={handleRightDragStart}
                  onDragEnd={handleRightDragEnd}
                  onReset={() => {
                    setUncontrolledRightExpanded(false);
                    setRightWidth(RIGHT_DEFAULT);
                  }}
                />
              )}
              {draggingPane !== null && (
                <div
                  aria-hidden="true"
                  data-cds="PaneDragShield"
                  className="absolute inset-0 z-40 cursor-col-resize"
                />
              )}
              <div
                className={cn(
                  "cds-floating-pane h-full w-full overflow-hidden",
                  layout.rightOverlay && "shadow-dialog-ring",
                  draggingPane !== null && "pointer-events-none",
                )}
              >
                {diffPanel}
              </div>
            </>
          )}
        </aside>
      </div>
      </TooltipProvider>
    </MotionConfig>
  );
}
