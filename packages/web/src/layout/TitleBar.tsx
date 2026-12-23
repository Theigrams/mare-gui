import { useEffect, useRef, useState, type KeyboardEvent } from "react";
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
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Coffee,
  FileDiff,
  Folder,
  FolderOpen,
  Globe,
  Laptop,
  Loader2,
  Minus,
  Monitor,
  Moon,
  MoreVertical,
  PanelLeft,
  RefreshCw,
  RotateCw,
  Settings,
  Square,
  Sun,
  Terminal,
  WifiOff,
  X,
} from "lucide-react";
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  IconButton,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusDot,
  Tooltip,
} from "../primitives/index.js";
import {
  OPEN_SETTINGS_EVENT,
  type TranscriptViewMode,
} from "../settings/index.js";
import {
  getHostControls,
  restartMareHost,
  retryMareConnection,
  type MareHostStatus,
} from "./hostActions.js";
import { dispatchMareToast } from "./transcriptShortcuts.js";
import {
  shallowEqual,
  useOptionalMareApp,
  useOptionalMareSelector,
} from "./useOptionalMare.js";
import { getTitleBarDisplayTitle } from "../sidebar/sessionTitle.js";

export interface TitleBarProps {
  title?: string;
  activeSessionId?: string | null;
  activeWorkspace?: WorkspaceRef | null;
  connectionState: ConnectionState;
  connectionError?: string | null;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** Controlled active right-pane view (`null` when closed). */
  activeRightView?: RightPanelView | null;
  /** Called to switch or close (`null`) the right-pane view. */
  onSelectRightView?: (view: RightPanelView | null) => void;
  /** Backward-compatible boolean open flag used if `activeRightView` is omitted. */
  isRightPanelOpen?: boolean;
  /** Backward-compatible toggle callback used if `onSelectRightView` is omitted. */
  onToggleRightPanel?: () => void;
  onRenameSession?: (sessionId: string, name: string) => void;
  onOpenSettings?: () => void;
  resolvedTheme: ResolvedTheme;
  themePreference: ThemePreference;
  onChangeTheme: (pref: ThemePreference) => void;
  transcriptView?: TranscriptViewMode;
  onChangeTranscriptView?: (mode: TranscriptViewMode) => void;
  onMakeTranscriptViewDefault?: (mode: TranscriptViewMode) => void;
  platform: DesktopPlatform;
  isElectron: boolean;
  isFullScreen?: boolean;
  windowControls: DesktopWindowControls;
  changesCount?: number;
}

function ConnectionPill({
  state,
  error,
}: {
  state: ConnectionState;
  error?: string | null;
}) {
  const controller = useOptionalMareApp();
  const [open, setOpen] = useState(false);
  const [hostStatus, setHostStatus] = useState<MareHostStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const hostControls = getHostControls(controller);

  useEffect(() => {
    if (!open || !hostControls?.getHostStatus) return;
    let active = true;
    setLoadingStatus(true);
    void hostControls
      .getHostStatus()
      .then((res) => {
        if (active) setHostStatus(res);
      })
      .catch(() => {
        if (active) setHostStatus(null);
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, [open, hostControls]);

  if (state === "ready") return null;

  const isDanger =
    state === "auth_error" ||
    state === "rate_limited" ||
    state === "disconnected";

  const label =
    state === "connecting"
      ? "Connecting…"
      : state === "reconnecting"
        ? "Reconnecting…"
        : state === "auth_error"
          ? "Auth error"
          : state === "rate_limited"
            ? "Rate limited"
            : "Disconnected";

  const canInteract = Boolean(controller);

  const pillClassName = cn(
    "cds-no-drag cds-focus-ring inline-flex h-[22px] items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium cds-weight-medium select-none transition-opacity",
    canInteract && "cursor-pointer hover:opacity-90",
    isDanger
      ? "border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] text-danger"
      : "border-[var(--cds-border-warning)] bg-[var(--cds-bg-warning)] text-warning",
  );

  const pillIcon =
    state === "auth_error" || state === "rate_limited" ? (
      <AlertTriangle className="h-3 w-3 shrink-0" />
    ) : state === "disconnected" ? (
      <WifiOff className="h-3 w-3 shrink-0" />
    ) : (
      <StatusDot status="running" animation="blink" label={label} />
    );

  if (!canInteract) {
    const spanPill = (
      <span data-cds="ConnectionPill" data-state={state} className={pillClassName}>
        {pillIcon}
        <span>{label}</span>
      </span>
    );
    if (!error) return spanPill;
    return (
      <Tooltip content={error} side="bottom">
        {spanPill}
      </Tooltip>
    );
  }

  const effectiveError = hostStatus?.error ?? error;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-cds="ConnectionPill"
            data-state={state}
            aria-label={`Connection status: ${label}. Click for diagnostics and recovery`}
            className={pillClassName}
          >
            {pillIcon}
            <span>{label}</span>
          </button>
        }
      />
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-[312px] p-3 text-[12px]"
      >
        <div className="flex items-center justify-between gap-2 pb-1.5">
          <span className="font-medium text-primary">
            Connection: {label}
          </span>
          {loadingStatus && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted" />
          )}
        </div>

        {effectiveError && (
          <div className="mb-2 rounded-[6px] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2 py-1.5 text-[11.5px] leading-[16px] text-danger">
            {effectiveError}
          </div>
        )}

        {hostStatus?.mareBin && (
          <div className="mb-1.5 truncate font-mono text-[10.5px] text-muted">
            Host: {hostStatus.mareBin} ({hostStatus.state})
          </div>
        )}

        {hostStatus?.stderrTail && (
          <pre className="mb-2.5 max-h-[120px] overflow-auto rounded-[6px] bg-surface-0 p-2 font-mono text-[10.5px] leading-[14px] text-secondary whitespace-pre-wrap break-words">
            {hostStatus.stderrTail}
          </pre>
        )}

        <div className="flex items-center justify-end gap-1.5 pt-1">
          <Button
            variant="secondary"
            size="xs"
            loading={retrying}
            onClick={() => {
              setRetrying(true);
              void retryMareConnection(controller).finally(() => {
                setRetrying(false);
                setOpen(false);
              });
            }}
          >
            <RotateCw className="h-3 w-3" />
            <span>Retry</span>
          </Button>
          {hostControls?.restartHost && (
            <Button
              variant="danger"
              size="xs"
              loading={restarting}
              onClick={() => {
                setRestarting(true);
                void restartMareHost(controller).finally(() => {
                  setRestarting(false);
                  setOpen(false);
                });
              }}
            >
              <span>Restart mare</span>
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

const THEME_OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  Icon: typeof Monitor;
}> = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
];

const TRANSCRIPT_VIEW_OPTIONS: Array<{
  value: TranscriptViewMode;
  label: string;
}> = [
  { value: "normal", label: "Normal" },
  { value: "thinking", label: "Thinking" },
  { value: "verbose", label: "Verbose" },
];

const TRANSCRIPT_VIEW_LABELS: Record<TranscriptViewMode, string> = {
  normal: "Normal",
  thinking: "Thinking",
  verbose: "Verbose",
};

/**
 * Borderless 44px Claude 3P Code View `epitaxy-titlebar` atop the center canvas:
 * Left: Laptop icon + active session title (with inline rename) + ChevronDown + muted workspace pill
 * Right: Active 15px icon-only view toggles (Terminal, Changes, Preview, Files) + More menu
 */
export function TitleBar({
  title,
  activeSessionId: activeSessionIdProp,
  activeWorkspace,
  connectionState,
  connectionError,
  isSidebarOpen,
  onToggleSidebar,
  activeRightView,
  onSelectRightView,
  isRightPanelOpen = false,
  onToggleRightPanel,
  onRenameSession,
  onOpenSettings,
  themePreference,
  onChangeTheme,
  transcriptView = "normal",
  onChangeTranscriptView,
  onMakeTranscriptViewDefault,
  platform,
  isElectron,
  isFullScreen = false,
  windowControls,
  changesCount = 0,
}: TitleBarProps) {
  const controller = useOptionalMareApp();
  // Subscribe only to session ID, archive flag, and workspace cwd fallback —
  // avoids re-rendering TitleBar on streaming conversation text deltas.
  const titleBarSlice = useOptionalMareSelector(
    controller,
    (state) => {
      const sessionId = activeSessionIdProp ?? state.activeSessionId ?? null;
      const archived = sessionId
        ? Boolean(
            state.sessions.find((s) => s.sessionId === sessionId)?.archived,
          )
        : false;
      const hasWorkspaceCwd = Boolean(state.conversation?.cwd);
      return { sessionId, archived, hasWorkspaceCwd };
    },
    {
      sessionId: activeSessionIdProp ?? null,
      archived: false,
      hasWorkspaceCwd: false,
    },
    shallowEqual,
  );

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingSession, setDeletingSession] = useState(false);
  const [isCompactHeader, setIsCompactHeader] = useState(false);
  const [keepAwake, setKeepAwake] = useState(false);
  const [togglingKeepAwake, setTogglingKeepAwake] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelDeleteBtnRef = useRef<HTMLButtonElement | null>(null);

  const hostControls = getHostControls(controller);
  const canKeepAwake = Boolean(hostControls?.setKeepAwake);

  // Observe center TitleBar width to collapse workspace pill & right-pane icons below 560px
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const updateWidth = (width: number) => {
      if (width <= 0) return;
      const compact = width < 560;
      setIsCompactHeader((prev) => (prev === compact ? prev : compact));
    };
    updateWidth(Math.round(el.getBoundingClientRect().width));
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        const w = entry
          ? Math.round(entry.contentRect.width)
          : Math.round(el.getBoundingClientRect().width);
        updateWidth(w);
      });
      ro.observe(el);
      return () => ro.disconnect();
    }
    const onResize = () =>
      updateWidth(Math.round(el.getBoundingClientRect().width));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Sync Keep-Awake state from Electron desktop bridge on mount and when View Options opens
  useEffect(() => {
    if (!hostControls?.getKeepAwake) return;
    let active = true;
    void hostControls
      .getKeepAwake()
      .then((res) => {
        if (active && typeof res?.active === "boolean") {
          setKeepAwake(res.active);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [hostControls, moreMenuOpen]);

  // Safe default focus on Cancel button when Delete session dialog opens (U-4a)
  useEffect(() => {
    if (!deleteDialogOpen) return;
    const raf = window.requestAnimationFrame(() => {
      cancelDeleteBtnRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [deleteDialogOpen]);

  const handleToggleKeepAwake = async () => {
    if (!hostControls?.setKeepAwake || togglingKeepAwake) return;
    const next = !keepAwake;
    setTogglingKeepAwake(true);
    try {
      const res = await hostControls.setKeepAwake(next);
      const active = typeof res?.active === "boolean" ? res.active : next;
      setKeepAwake(active);
      dispatchMareToast({
        id: "keep-awake",
        tone: "info",
        message: active
          ? "Keep computer awake: On (this session)"
          : "Keep computer awake: Off",
        durationMs: 1800,
      });
    } catch (err) {
      dispatchMareToast({
        tone: "error",
        message: "Failed to toggle Keep computer awake",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTogglingKeepAwake(false);
    }
  };

  const isMac = platform === "darwin";
  const isMacElectron = isElectron && isMac;
  const showDesktopWindowControls = isElectron && !isMac;
  const mod = isMac ? "⌘" : "Ctrl+";
  const shiftMod = `${mod}${isMac ? "⇧" : "Shift+"}`;

  const resolvedSessionId = titleBarSlice.sessionId;
  const displayTitle = getTitleBarDisplayTitle(title, resolvedSessionId);
  const canRename = Boolean(
    resolvedSessionId &&
      (onRenameSession || controller?.session.renameSession),
  );

  // Cancel rename if active session changes
  useEffect(() => {
    setEditingTitle(false);
  }, [resolvedSessionId]);

  const startRename = () => {
    if (!canRename) return;
    setTitleDraft(displayTitle);
    setEditingTitle(true);
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  const commitRename = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!resolvedSessionId || !trimmed || trimmed === displayTitle) {
      return;
    }
    if (onRenameSession) {
      onRenameSession(resolvedSessionId, trimmed);
    } else if (controller?.session.renameSession) {
      void controller.session.renameSession(resolvedSessionId, trimmed);
    }
  };

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setEditingTitle(false);
    }
  };

  const effectiveRightView: RightPanelView | null =
    activeRightView !== undefined
      ? activeRightView
      : isRightPanelOpen
        ? "changes"
        : null;

  const handleToggleView = (view: RightPanelView) => {
    if (onSelectRightView) {
      onSelectRightView(effectiveRightView === view ? null : view);
    } else {
      onToggleRightPanel?.();
    }
  };

  const handleOpenSettingsClick = () => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT));
    }
  };

  const isSessionArchived = titleBarSlice.archived;
  const canFork = Boolean(resolvedSessionId && controller?.session.forkSession);
  const canArchive = Boolean(
    resolvedSessionId && controller?.session.archiveSession,
  );
  const canDelete = Boolean(
    resolvedSessionId && controller?.session.deleteSession,
  );

  const handleCopyWorkspacePath = () => {
    const p =
      activeWorkspace?.rootPath ?? controller?.getState().conversation?.cwd;
    if (!p) return;
    void navigator.clipboard?.writeText(p).catch(() => {});
  };

  const viewButtonClass = (view: RightPanelView) =>
    cn(
      "cds-focus-ring relative inline-flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-[var(--cds-radius)] transition-colors select-none",
      effectiveRightView === view
        ? "bg-fill-ghost-selected text-primary"
        : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
    );

  return (
    <header
      ref={headerRef}
      data-cds="TitleBar"
      data-compact-header={isCompactHeader ? "true" : "false"}
      className={cn(
        "epitaxy-titlebar cds-drag-region relative z-20 flex h-[var(--df-titlebar-h)] shrink-0 items-center justify-between gap-2 bg-surface-1 ps-3.5 pe-3 select-none",
        !isSidebarOpen &&
          isMacElectron &&
          !isFullScreen &&
          "pl-[var(--df-traffic-light-spacer)]",
      )}
    >
      {/* Left: Draggable flex-1 bar; ONLY actual interactive controls opt out via `cds-no-drag` */}
      <div className="cds-drag-region group/title flex h-full min-w-0 flex-1 items-center gap-1.5">
        {!isSidebarOpen && (
          <IconButton
            icon={
              <PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.6} />
            }
            label="Show sidebar"
            shortcut={`${mod}B`}
            size="sm"
            className="cds-no-drag"
            onClick={onToggleSidebar}
          />
        )}

        {editingTitle ? (
          <div className="cds-no-drag flex min-w-0 max-w-[320px] flex-1 items-center gap-1.5">
            <Laptop
              className="h-[15px] w-[15px] shrink-0 text-secondary"
              strokeWidth={1.6}
            />
            <input
              ref={renameInputRef}
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={handleRenameKeyDown}
              onBlur={commitRename}
              aria-label="Rename session"
              className="cds-focus-ring h-[24px] min-w-0 flex-1 rounded-[var(--cds-radius)] bg-fill-field px-2 text-[13px] font-normal text-primary [box-shadow:inset_0_0_0_1px_var(--cds-border-strong)]"
            />
          </div>
        ) : (
          <div className="cds-no-drag flex min-w-0 max-w-[min(100%,340px)] items-center gap-0.5">
            <button
              type="button"
              onClick={() => setTitleMenuOpen((o) => !o)}
              onDoubleClick={(e) => {
                if (!canRename) return;
                e.preventDefault();
                e.stopPropagation();
                setTitleMenuOpen(false);
                startRename();
              }}
              className="cds-focus-ring flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[var(--cds-radius)] px-1 py-0.5 text-left transition-colors hover:bg-fill-ghost-hover"
            >
              <Laptop
                className="h-[15px] w-[15px] shrink-0 text-secondary"
                strokeWidth={1.6}
              />
              <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-primary">
                {displayTitle}
              </span>
            </button>

            <DropdownMenu open={titleMenuOpen} onOpenChange={setTitleMenuOpen}>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label="Session menu"
                    className="cds-focus-ring inline-flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-muted transition-colors hover:bg-fill-ghost-hover hover:text-primary data-[popup-open]:bg-fill-ghost-selected data-[popup-open]:text-primary"
                  >
                    <ChevronDown
                      className="h-[13px] w-[13px] shrink-0"
                      strokeWidth={1.75}
                    />
                  </button>
                }
              />
              <DropdownMenuContent
                align="start"
                sideOffset={6}
                className="w-[156px] min-w-[156px] rounded-[10px]"
              >
              {/* Open in > */}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span>Open in</span>
                  <ChevronRight className="h-3.5 w-3.5 text-muted" strokeWidth={1.7} />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuItem
                    disabled={!activeWorkspace || !controller}
                    onClick={() => {
                      if (activeWorkspace && controller) {
                        void controller.desktop.openInEditor(
                          activeWorkspace.rootPath,
                        );
                      }
                    }}
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-muted" />
                    <span>Editor</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      if (onSelectRightView) {
                        onSelectRightView("terminal");
                      } else {
                        handleToggleView("terminal");
                      }
                    }}
                  >
                    <Terminal className="h-3.5 w-3.5 text-muted" />
                    <span>Terminal</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!activeWorkspace && !titleBarSlice.hasWorkspaceCwd}
                    onClick={handleCopyWorkspacePath}
                  >
                    <span>Copy workspace path</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              {/* Rename R */}
              <DropdownMenuItem
                disabled={!canRename}
                onClick={startRename}
                className="justify-between"
              >
                <span>Rename</span>
                <span className="text-[11px] text-muted">R</span>
              </DropdownMenuItem>

              {/* Fork F */}
              <DropdownMenuItem
                disabled={!canFork}
                onClick={() => {
                  if (resolvedSessionId && controller?.session.forkSession) {
                    void controller.session.forkSession(resolvedSessionId);
                  }
                }}
                className="justify-between"
              >
                <span>Fork</span>
                <span className="text-[11px] text-muted">F</span>
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              {/* Transcript view > */}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span>Transcript view</span>
                  <ChevronRight className="h-3.5 w-3.5 text-muted" strokeWidth={1.7} />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[184px]">
                  {TRANSCRIPT_VIEW_OPTIONS.map(({ value, label }) => {
                    const selected = transcriptView === value;
                    const shortcutHint =
                      value === "thinking"
                        ? isMac
                          ? "⌃T"
                          : "Ctrl+T"
                        : value === "verbose"
                          ? isMac
                            ? "⌃O"
                            : "Ctrl+O"
                          : null;
                    return (
                      <DropdownMenuItem
                        key={value}
                        onClick={() => onChangeTranscriptView?.(value)}
                        className="justify-between gap-3"
                      >
                        <span>{label}</span>
                        <span className="flex items-center gap-1.5">
                          {shortcutHint && (
                            <span className="font-mono text-[11px] text-muted">
                              {shortcutHint}
                            </span>
                          )}
                          {selected && (
                            <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                          )}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                  {onMakeTranscriptViewDefault && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={() =>
                          onMakeTranscriptViewDefault(transcriptView)
                        }
                      >
                        <span>{`Make ${TRANSCRIPT_VIEW_LABELS[transcriptView]} the default`}</span>
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              {/* Output style > */}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span>Output style</span>
                  <ChevronRight className="h-3.5 w-3.5 text-muted" strokeWidth={1.7} />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {THEME_OPTIONS.map(({ value, label, Icon }) => {
                    const selected = themePreference === value;
                    return (
                      <DropdownMenuItem
                        key={value}
                        onClick={() => onChangeTheme(value)}
                        className="justify-between"
                      >
                        <span className="flex items-center gap-2">
                          <Icon className="h-3.5 w-3.5 text-muted" />
                          <span>{label}</span>
                        </span>
                        {selected && (
                          <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                        )}
                      </DropdownMenuItem>
                    );
                  })}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleOpenSettingsClick}>
                    <Settings className="h-3.5 w-3.5 text-muted" />
                    <span>All styles & settings…</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              <DropdownMenuSeparator />

              {/* Archive A */}
              <DropdownMenuItem
                disabled={!canArchive || isSessionArchived}
                onClick={() => {
                  if (resolvedSessionId && controller?.session.archiveSession) {
                    void controller.session.archiveSession(resolvedSessionId);
                  }
                }}
                className="justify-between"
              >
                <span>Archive</span>
                <span className="text-[11px] text-muted">A</span>
              </DropdownMenuItem>

              {/* Delete D */}
              <DropdownMenuItem
                tone="danger"
                disabled={!canDelete}
                onClick={() => {
                  if (resolvedSessionId && controller?.session.deleteSession) {
                    setDeleteDialogOpen(true);
                  }
                }}
                className="justify-between"
              >
                <span>Delete</span>
                <span className="text-[11px] opacity-70">D</span>
              </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        {activeWorkspace && (
          <Tooltip
            content={
              <span className="flex flex-col gap-0.5">
                {isCompactHeader && (
                  <span className="font-medium">{activeWorkspace.name}</span>
                )}
                <span className="font-mono text-[11px] opacity-85">
                  {activeWorkspace.branch
                    ? `${activeWorkspace.rootPath} (${activeWorkspace.branch})`
                    : activeWorkspace.rootPath}
                </span>
              </span>
            }
            side="bottom"
            align="start"
          >
            {isCompactHeader ? (
              <button
                type="button"
                data-testid="compact-workspace-indicator"
                aria-label={`Workspace: ${activeWorkspace.name}`}
                onClick={handleCopyWorkspacePath}
                className="cds-no-drag cds-focus-ring inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-alpha-2 text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary"
              >
                <Folder className="h-[13px] w-[13px]" strokeWidth={1.7} />
              </button>
            ) : (
              <span className="cds-no-drag inline-flex max-w-[140px] shrink-0 items-center rounded-[6px] bg-alpha-2 px-2 py-[2.5px] text-[11.5px] leading-[14px] font-normal text-secondary">
                <span className="truncate">{activeWorkspace.name}</span>
              </span>
            )}
          </Tooltip>
        )}
      </div>

      {/* Right: Connection Pill (non-ready only) + Responsive Multi-View Toggles + More Menu */}
      <div className="cds-no-drag flex shrink-0 items-center gap-0.5">
        <ConnectionPill state={connectionState} error={connectionError} />

        {!isCompactHeader && (
          <>
            {/* Terminal (⌘J / ⌘⇧T) */}
            <Tooltip
              content={
                effectiveRightView === "terminal"
                  ? "Hide terminal"
                  : "Show terminal"
              }
              shortcut={`${mod}J`}
              side="bottom"
            >
              <button
                type="button"
                aria-label={
                  effectiveRightView === "terminal"
                    ? "Hide terminal"
                    : "Show terminal"
                }
                aria-pressed={effectiveRightView === "terminal"}
                onClick={() => handleToggleView("terminal")}
                className={viewButtonClass("terminal")}
              >
                <Terminal className="h-[15px] w-[15px]" strokeWidth={1.6} />
              </button>
            </Tooltip>

            {/* Workspace Changes / Diff Toggle (⌘⇧D) */}
            <Tooltip
              content={
                changesCount > 0
                  ? `${effectiveRightView === "changes" ? "Hide" : "Show"} workspace changes (${changesCount})`
                  : effectiveRightView === "changes"
                    ? "Hide workspace changes"
                    : "Show workspace changes"
              }
              shortcut={`${shiftMod}D`}
              side="bottom"
            >
              <button
                type="button"
                aria-label={
                  effectiveRightView === "changes"
                    ? "Hide workspace changes"
                    : "Show workspace changes"
                }
                aria-pressed={effectiveRightView === "changes"}
                onClick={() => handleToggleView("changes")}
                className={viewButtonClass("changes")}
              >
                <FileDiff className="h-[15px] w-[15px]" strokeWidth={1.6} />
                {changesCount > 0 && effectiveRightView !== "changes" && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-clay"
                  />
                )}
              </button>
            </Tooltip>

            {/* Web Preview Toggle (⌘⇧B / ⌘⇧P) */}
            <Tooltip
              content={
                effectiveRightView === "preview"
                  ? "Hide web preview"
                  : "Show web preview"
              }
              shortcut={`${shiftMod}B`}
              side="bottom"
            >
              <button
                type="button"
                aria-label={
                  effectiveRightView === "preview"
                    ? "Hide web preview"
                    : "Show web preview"
                }
                aria-pressed={effectiveRightView === "preview"}
                onClick={() => handleToggleView("preview")}
                className={viewButtonClass("preview")}
              >
                <Globe className="h-[15px] w-[15px]" strokeWidth={1.6} />
              </button>
            </Tooltip>

            {/* Workspace Files Toggle (⌘⇧F / ⌘⇧E) */}
            <Tooltip
              content={
                effectiveRightView === "files"
                  ? "Hide workspace files"
                  : "Show workspace files"
              }
              shortcut={`${shiftMod}F`}
              side="bottom"
            >
              <button
                type="button"
                aria-label={
                  effectiveRightView === "files"
                    ? "Hide workspace files"
                    : "Show workspace files"
                }
                aria-pressed={effectiveRightView === "files"}
                onClick={() => handleToggleView("files")}
                className={viewButtonClass("files")}
              >
                <Folder className="h-[15px] w-[15px]" strokeWidth={1.6} />
              </button>
            </Tooltip>

            {/* Subtle vertical divider separating panel toggles from More menu */}
            <span
              aria-hidden="true"
              className="mx-1 h-[14px] w-px shrink-0 bg-[var(--cds-divider)]"
            />
          </>
        )}

        {/* More / View Options Menu (⋮) */}
        <DropdownMenu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label="More session options"
                title="View options"
                className="cds-focus-ring relative inline-flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-[var(--cds-radius)] text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary"
              >
                <MoreVertical className="h-[15px] w-[15px]" strokeWidth={1.6} />
                {isCompactHeader &&
                  changesCount > 0 &&
                  effectiveRightView !== "changes" && (
                    <span
                      aria-hidden="true"
                      className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-clay"
                    />
                  )}
              </button>
            }
          />
          <DropdownMenuContent
            align="end"
            sideOffset={6}
            className="min-w-[228px]"
          >
            <DropdownMenuGroup>
              <DropdownMenuGroupLabel>View</DropdownMenuGroupLabel>
              <DropdownMenuItem
                onClick={() => handleToggleView("terminal")}
                className="justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 text-muted" />
                  <span>Terminal</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] text-muted">{`${mod}J`}</span>
                  {effectiveRightView === "terminal" && (
                    <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                  )}
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleToggleView("changes")}
                className="justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <FileDiff className="h-3.5 w-3.5 text-muted" />
                  <span>Changes</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] text-muted">{`${shiftMod}D`}</span>
                  {effectiveRightView === "changes" && (
                    <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                  )}
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleToggleView("files")}
                className="justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <Folder className="h-3.5 w-3.5 text-muted" />
                  <span>Files</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] text-muted">{`${shiftMod}F`}</span>
                  {effectiveRightView === "files" && (
                    <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                  )}
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleToggleView("preview")}
                className="justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <Globe className="h-3.5 w-3.5 text-muted" />
                  <span>Preview</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="font-mono text-[11px] text-muted">{`${shiftMod}B`}</span>
                  {effectiveRightView === "preview" && (
                    <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                  )}
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleToggleView("overview")}
                className="justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <Activity className="h-3.5 w-3.5 text-muted" />
                  <span>Session Overview</span>
                </span>
                {effectiveRightView === "overview" && (
                  <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                )}
              </DropdownMenuItem>
              {controller && (
                <DropdownMenuItem
                  onClick={() => void controller.refreshChanges()}
                >
                  <RefreshCw className="h-3.5 w-3.5 text-muted" />
                  <span>Refresh changes</span>
                </DropdownMenuItem>
              )}
              {activeWorkspace && controller && (
                <DropdownMenuItem
                  onClick={() =>
                    void controller.desktop.openInEditor(
                      activeWorkspace.rootPath,
                    )
                  }
                >
                  <FolderOpen className="h-3.5 w-3.5 text-muted" />
                  <span>Open folder in editor</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuGroupLabel>Appearance</DropdownMenuGroupLabel>
              {THEME_OPTIONS.map(({ value, label, Icon }) => {
                const selected = themePreference === value;
                return (
                  <DropdownMenuItem
                    key={value}
                    onClick={() => onChangeTheme(value)}
                    className="justify-between"
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="h-3.5 w-3.5 text-muted" />
                      <span>{label}</span>
                    </span>
                    {selected && (
                      <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
                    )}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={handleOpenSettingsClick}
              className="justify-between"
            >
              <span className="flex items-center gap-2">
                <Settings className="h-3.5 w-3.5 text-muted" />
                <span>Settings…</span>
              </span>
              <Kbd>{`${mod},`}</Kbd>
            </DropdownMenuItem>
            {canKeepAwake && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={togglingKeepAwake}
                  onClick={() => void handleToggleKeepAwake()}
                  className="items-center justify-between gap-3"
                >
                  <span className="flex items-center gap-2">
                    <Coffee className="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span className="flex flex-col">
                      <span className="leading-[16px]">
                        Keep computer awake
                      </span>
                      <span className="text-[10.5px] leading-[14px] text-muted">
                        Only for this session
                      </span>
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    data-state={keepAwake ? "checked" : "unchecked"}
                    className={cn(
                      "inline-flex h-[16px] w-[28px] shrink-0 items-center rounded-full p-[2px] transition-colors",
                      keepAwake
                        ? "bg-[var(--cds-check-blue)]"
                        : "bg-alpha-3",
                    )}
                  >
                    <span
                      className={cn(
                        "h-[12px] w-[12px] rounded-full bg-white shadow-xs transition-transform",
                        keepAwake && "translate-x-[12px]",
                      )}
                    />
                  </span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Windows / Linux Electron Window Controls */}
        {showDesktopWindowControls && (
          <div className="ml-1 flex items-center gap-0.5 border-l border-border pl-1.5">
            <IconButton
              icon={<Minus className="h-3.5 w-3.5" />}
              label="Minimize window"
              tooltip={null}
              size="xs"
              onClick={() => void windowControls.minimize()}
            />
            <IconButton
              icon={<Square className="h-3 w-3" />}
              label="Toggle maximize window"
              tooltip={null}
              size="xs"
              onClick={() => void windowControls.toggleMaximize()}
            />
            <IconButton
              icon={<X className="h-3.5 w-3.5" />}
              label="Close window"
              tooltip={null}
              size="xs"
              className="hover:!bg-fill-danger hover:!text-on-danger"
              onClick={() => void windowControls.close()}
            />
          </div>
        )}
      </div>

      <span className="sr-only">
        <Kbd>{`${mod}B`}</Kbd>
      </span>

      {/* Delete Session Confirmation Dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete session?</DialogTitle>
            <DialogDescription>
              Are you sure you want to permanently delete{" "}
              <span className="font-medium text-primary">“{displayTitle}”</span>
              ? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose
              render={
                <Button
                  ref={cancelDeleteBtnRef}
                  autoFocus
                  variant="secondary"
                  size="sm"
                  disabled={deletingSession}
                >
                  Cancel
                </Button>
              }
            />
            <Button
              variant="danger"
              size="sm"
              loading={deletingSession}
              onClick={() => {
                if (!resolvedSessionId || !controller?.session.deleteSession) {
                  setDeleteDialogOpen(false);
                  return;
                }
                setDeletingSession(true);
                void Promise.resolve(
                  controller.session.deleteSession(resolvedSessionId),
                )
                  .then(() => {
                    setDeleteDialogOpen(false);
                  })
                  .catch((err) => {
                    dispatchMareToast({
                      tone: "error",
                      message: "Failed to delete session",
                      detail:
                        err instanceof Error ? err.message : String(err),
                    });
                  })
                  .finally(() => {
                    setDeletingSession(false);
                  });
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </header>
  );
}
