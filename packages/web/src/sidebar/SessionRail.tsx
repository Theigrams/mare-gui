import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type UIEvent,
} from "react";
import type {
  ConnectionState,
  SessionSummary,
  ThemePreference,
  WorkspaceRef,
} from "@mare-gui/contracts";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Briefcase,
  Check,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  GitFork,
  Monitor,
  Moon,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCw,
  Search,
  Settings,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { FOCUS_SESSION_SEARCH_EVENT } from "../layout/AppShell.js";
import {
  getHostControls,
  restartMareHost,
  retryMareConnection,
  type MareHostStatus,
} from "../layout/hostActions.js";
import { dispatchMareToast } from "../layout/transcriptShortcuts.js";
import {
  shallowEqual,
  useOptionalMareApp,
  useOptionalMareSelector,
} from "../layout/useOptionalMare.js";
import { getSessionDisplayTitle } from "./sessionTitle.js";
import {
  Button,
  cn,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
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
  DropdownMenuTrigger,
  ShimmerText,
  StatusDot,
  Tooltip,
  type StatusDotKind,
} from "../primitives/index.js";
import { OPEN_SETTINGS_EVENT } from "../settings/index.js";

export interface SessionSidebarProps {
  workspaces: WorkspaceRef[];
  activeWorkspaceId: string | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (cwd: string) => void;
  onAddWorkspace: () => void;
  onOpenAddWorkspace?: () => void;
  onSetWorkspaceTrust?: (cwd: string, trusted: boolean) => void;
  onRenameSession?: (sessionId: string, name: string) => Promise<unknown> | void;
  onForkSession?: (sessionId: string) => Promise<unknown> | void;
  onArchiveSession?: (sessionId: string) => Promise<unknown> | void;
  onUnarchiveSession?: (sessionId: string) => Promise<unknown> | void;
  onDeleteSession?: (sessionId: string) => Promise<unknown> | void;
  onOpenSettings?: () => void;
  onOpenCommandPalette?: () => void;
  theme?: ThemePreference;
  themePreference?: ThemePreference;
  onThemeChange?: (pref: ThemePreference) => void;
  onChangeTheme?: (pref: ThemePreference) => void;
  connectionState?: ConnectionState;
}

export type SessionRailProps = SessionSidebarProps;

type GroupingMode = "workspace" | "date";
type DateBucketKey = "Today" | "Yesterday" | "This week" | "Earlier";

const GROUPING_STORAGE_KEY = "mare-gui.sidebar-grouping.v1";

function readGroupingStorage(): GroupingMode {
  try {
    const raw = window.localStorage.getItem(GROUPING_STORAGE_KEY);
    if (raw === "date" || raw === "workspace") return raw;
  } catch {
    // ignore storage errors
  }
  return "workspace";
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

/** Iconic terracotta 12-ray spark mark matching Claude 3P's bottom-left rail footer. */
function TerracottaSparkIcon({ className }: { className?: string }) {
  const rays = Array.from({ length: 12 }, (_, idx) => idx * 30);
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={cn("h-4 w-4 shrink-0 text-clay", className)}
    >
      {rays.map((deg) => (
        <line
          key={deg}
          x1="12"
          y1="12"
          x2="12"
          y2="3.2"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          transform={`rotate(${deg} 12 12)`}
        />
      ))}
    </svg>
  );
}

function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d`;
  const diffWk = Math.floor(diffDay / 7);
  if (diffWk < 5) return `${diffWk}w`;
  return new Date(timestampMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function basenameOf(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  const last = cleaned.split("/").pop();
  return last && last.length > 0 ? last : path;
}

function resolveSessionDotKind(session: SessionSummary): StatusDotKind | null {
  if (
    session.status === "awaiting_approval" ||
    (session.pendingApprovalCount ?? 0) > 0
  ) {
    return "awaiting_approval";
  }
  if (session.status === "running") return "running";
  if (session.hasUnreadCompletion) return "unread";
  if (session.status === "error") return "error";
  return null;
}

function resolveWorkspaceRollupDot(
  sessions: SessionSummary[],
): StatusDotKind | null {
  let hasRunning = false;
  let hasUnread = false;
  let hasError = false;
  for (const s of sessions) {
    const kind = resolveSessionDotKind(s);
    if (kind === "awaiting_approval") return "awaiting_approval";
    if (kind === "running") hasRunning = true;
    else if (kind === "unread") hasUnread = true;
    else if (kind === "error") hasError = true;
  }
  if (hasRunning) return "running";
  if (hasUnread) return "unread";
  if (hasError) return "error";
  return null;
}

function classifyDateBucket(timestampMs: number, nowMs: number): DateBucketKey {
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const yesterdayMs = todayMs - 86_400_000;
  const weekMs = todayMs - 6 * 86_400_000;
  if (timestampMs >= todayMs) return "Today";
  if (timestampMs >= yesterdayMs) return "Yesterday";
  if (timestampMs >= weekMs) return "This week";
  return "Earlier";
}

interface SessionRowProps {
  session: SessionSummary;
  active: boolean;
  archived: boolean;
  nowMs: number;
  showTimestamp?: boolean;
  workspaceBadge?: string;
  canRename: boolean;
  onSelect: () => void;
  onRename: (nextName: string) => void;
  onFork: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}

function SessionRow({
  session,
  active,
  archived,
  nowMs,
  showTimestamp = false,
  workspaceBadge,
  canRename,
  onSelect,
  onRename,
  onFork,
  onToggleArchive,
  onDelete,
}: SessionRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const title = getSessionDisplayTitle(session);
  const relTime = formatRelativeTime(session.updatedAtMs, nowMs);
  const dotKind = resolveSessionDotKind(session);

  const startRename = () => {
    setRenameDraft(title);
    setRenaming(true);
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  const commitRename = () => {
    setRenaming(false);
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== title) {
      onRename(trimmed);
    }
  };

  const renderMenuItems = (mode: "context" | "dropdown") => {
    const Item = mode === "context" ? ContextMenuItem : DropdownMenuItem;
    const Sep =
      mode === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
    return (
      <>
        {canRename && (
          <Item onClick={startRename}>
            <Pencil className="h-3.5 w-3.5 text-muted" />
            <span>Rename</span>
          </Item>
        )}
        <Item onClick={onFork}>
          <GitFork className="h-3.5 w-3.5 text-muted" />
          <span>Fork session</span>
        </Item>
        <Item onClick={onToggleArchive}>
          {archived ? (
            <>
              <ArchiveRestore className="h-3.5 w-3.5 text-muted" />
              <span>Unarchive</span>
            </>
          ) : (
            <>
              <Archive className="h-3.5 w-3.5 text-muted" />
              <span>Archive</span>
            </>
          )}
        </Item>
        <Sep />
        <Item tone="danger" onClick={onDelete}>
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete</span>
        </Item>
      </>
    );
  };

  if (renaming) {
    return (
      <div
        data-cds="SessionRow"
        data-row=""
        className="flex h-[var(--df-row-h)] w-full items-center px-1"
      >
        <input
          ref={renameInputRef}
          type="text"
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitRename();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setRenaming(false);
            }
          }}
          aria-label="Rename session"
          className="cds-focus-ring h-[24px] w-full rounded-[var(--df-radius-pill)] bg-fill-field px-2 text-[12.5px] text-primary [box-shadow:inset_0_0_0_1px_var(--cds-border-strong)]"
        />
      </div>
    );
  }

  const tooltipSummary = session.lastMessagePreview
    ? `${title} · ${relTime}\n${session.lastMessagePreview}`
    : `${title} · ${relTime}`;

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            data-cds="SessionRow"
            data-row=""
            data-active={active ? "true" : "false"}
            data-menu-open={menuOpen ? "true" : "false"}
            className={cn(
              "group/row relative flex h-[var(--df-row-h)] w-full items-center gap-1.5 rounded-[var(--df-radius-pill)] px-2 transition-colors duration-[100ms]",
              active
                ? "bg-[var(--df-selected)] text-primary"
                : "text-primary/90 hover:bg-[var(--df-hover)] hover:text-primary",
              menuOpen && !active && "bg-[var(--df-hover)] text-primary",
              archived && "opacity-75 hover:opacity-100",
            )}
          >
            <button
              type="button"
              onClick={onSelect}
              title={tooltipSummary}
              className="cds-focus-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--df-radius-pill)] py-0.5 text-left outline-none"
            >
              {/* Leading status indicator: uniform 6px hollow stroke when idle, 6px semantic dot when active */}
              <span className="flex w-3 shrink-0 items-center justify-center">
                {dotKind ? (
                  <StatusDot status={dotKind} showHalo={false} />
                ) : (
                  <span
                    aria-hidden="true"
                    className="h-[6px] w-[6px] rounded-full border border-[var(--cds-text-muted)]/65"
                  />
                )}
              </span>

              {dotKind === "running" && !active ? (
                <ShimmerText
                  active
                  className="df-title-fade min-w-0 flex-1 text-[length:var(--df-row-font)] leading-[18px] font-normal"
                >
                  {title}
                </ShimmerText>
              ) : (
                <span className="df-title-fade min-w-0 flex-1 text-[length:var(--df-row-font)] leading-[18px] font-normal">
                  {title}
                </span>
              )}
            </button>

            {/* Optional subtle workspace pill & timestamp in Date-grouped mode only */}
            {workspaceBadge && (
              <span
                className={cn(
                  "max-w-[64px] shrink-0 truncate rounded bg-alpha-1 px-1 py-[1px] text-[10px] leading-[13px] text-muted",
                  "group-hover/row:hidden group-focus-within/row:hidden",
                  menuOpen && "hidden",
                )}
              >
                {workspaceBadge}
              </span>
            )}

            {showTimestamp && (
              <span
                className={cn(
                  "shrink-0 text-[10.5px] leading-none text-muted tabular-nums select-none",
                  "group-hover/row:hidden group-focus-within/row:hidden",
                  menuOpen && "hidden",
                )}
              >
                {relTime}
              </span>
            )}

            {/* Hover / Focus Context Menu Trigger cleanly revealed inside the right-edge fade */}
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={`Session actions for ${title}`}
                    onClick={(e) => e.stopPropagation()}
                    className={cn(
                      "cds-focus-ring absolute top-1/2 right-1.5 hidden h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] bg-rail/85 text-muted backdrop-blur-[2px] transition-colors hover:bg-alpha-2 hover:text-primary",
                      "group-hover/row:inline-flex group-focus-within/row:inline-flex",
                      menuOpen && "!inline-flex bg-alpha-2 text-primary",
                    )}
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                }
              />
              <DropdownMenuContent align="end" side="bottom" sideOffset={4}>
                {renderMenuItems("dropdown")}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />
      <ContextMenuContent>{renderMenuItems("context")}</ContextMenuContent>
    </ContextMenu>
  );
}

export function SessionRail({
  workspaces,
  activeWorkspaceId,
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateSession,
  onAddWorkspace,
  onOpenAddWorkspace,
  onSetWorkspaceTrust,
  onRenameSession,
  onForkSession,
  onArchiveSession,
  onUnarchiveSession,
  onDeleteSession,
  onOpenSettings,
  onOpenCommandPalette,
  theme,
  themePreference: themePreferenceProp,
  onThemeChange,
  onChangeTheme,
  connectionState: connectionStateProp,
}: SessionRailProps) {
  const controller = useOptionalMareApp();
  const railMeta = useOptionalMareSelector(
    controller,
    (state) => ({
      themePreference: state.themePreference,
      connectionState: state.connectionState,
    }),
    {
      themePreference: "system" as ThemePreference,
      connectionState: "ready" as ConnectionState,
    },
    shallowEqual,
  );

  const isElectron = controller?.desktop.isElectron ?? false;
  const isMac = (controller?.desktop.platform ?? "darwin") === "darwin";
  const mod = isMac ? "⌘" : "Ctrl+";

  const activeThemePreference: ThemePreference =
    themePreferenceProp ?? theme ?? railMeta.themePreference;
  const connectionState: ConnectionState =
    connectionStateProp ?? railMeta.connectionState;

  const [groupingMode, setGroupingMode] =
    useState<GroupingMode>(readGroupingStorage);
  const [showArchivedInline, setShowArchivedInline] = useState(false);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [expandedWorkspaces, setExpandedWorkspaces] = useState<
    Record<string, boolean>
  >({});

  const [archivedOverrides, setArchivedOverrides] = useState<
    Record<string, boolean>
  >({});
  const [deletedIds, setDeletedIds] = useState<Record<string, boolean>>({});
  const [renamedOverrides, setRenamedOverrides] = useState<
    Record<string, string>
  >({});

  // Delete session confirmation modal + optimistic rollback state
  const [pendingDeleteSession, setPendingDeleteSession] =
    useState<SessionSummary | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);

  // Footer connection diagnostics (when disconnected / in error state)
  const [footerMenuOpen, setFooterMenuOpen] = useState(false);
  const [footerHostStatus, setFooterHostStatus] =
    useState<MareHostStatus | null>(null);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [restartingHost, setRestartingHost] = useState(false);

  // Web-mode Add Workspace path dialog
  const [addWsDialogOpen, setAddWsDialogOpen] = useState(false);
  const [workspacePathInput, setWorkspacePathInput] = useState("");
  const [addingWorkspace, setAddingWorkspace] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const cancelDeleteBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastAutoExpandedSessionRef = useRef<string | null>(null);

  // Safe default focus on Cancel button when Delete session dialog opens (U-4a)
  useEffect(() => {
    if (!pendingDeleteSession) return;
    const raf = window.requestAnimationFrame(() => {
      cancelDeleteBtnRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [pendingDeleteSession]);

  // Auto-expand the workspace group containing activeSessionId whenever activeSessionId changes
  useEffect(() => {
    if (!activeSessionId) return;
    const active = sessions.find((s) => s.sessionId === activeSessionId);
    if (!active) return;
    if (lastAutoExpandedSessionRef.current === activeSessionId) return;
    lastAutoExpandedSessionRef.current = activeSessionId;
    const targetWsId =
      workspaces.find((w) => w.rootPath === active.cwd)?.id ?? active.cwd;
    setExpandedWorkspaces((prev) =>
      prev[targetWsId] ? prev : { ...prev, [targetWsId]: true },
    );
  }, [activeSessionId, sessions, workspaces]);

  // Fetch host status when footer menu opens while disconnected/error
  useEffect(() => {
    if (!footerMenuOpen || connectionState === "ready") return;
    const hostControls = getHostControls(controller);
    if (!hostControls?.getHostStatus) return;
    let active = true;
    void hostControls
      .getHostStatus()
      .then((status) => {
        if (active) setFooterHostStatus(status);
      })
      .catch(() => {
        if (active) setFooterHostStatus(null);
      });
    return () => {
      active = false;
    };
  }, [footerMenuOpen, connectionState, controller]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GROUPING_STORAGE_KEY, groupingMode);
    } catch {
      // ignore
    }
  }, [groupingMode]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onFocusSearch = () => {
      setSearchOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    window.addEventListener(FOCUS_SESSION_SEARCH_EVENT, onFocusSearch);
    return () =>
      window.removeEventListener(FOCUS_SESSION_SEARCH_EVENT, onFocusSearch);
  }, []);

  const handleSelectTheme = useCallback(
    (pref: ThemePreference) => {
      if (onChangeTheme) {
        onChangeTheme(pref);
      } else if (onThemeChange) {
        onThemeChange(pref);
      } else if (controller) {
        controller.setThemePreference(pref);
      }
    },
    [onChangeTheme, onThemeChange, controller],
  );

  const handleOpenSettingsClick = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT));
    }
  }, [onOpenSettings]);

  const targetCreateCwd = useMemo(() => {
    if (activeWorkspaceId) {
      const hit = workspaces.find(
        (w) => w.id === activeWorkspaceId || w.rootPath === activeWorkspaceId,
      );
      if (hit) return hit.rootPath;
    }
    return workspaces[0]?.rootPath ?? sessions[0]?.cwd ?? null;
  }, [activeWorkspaceId, workspaces, sessions]);

  const normalizedQuery = query.trim().toLowerCase();

  const isActiveSessionEphemeral = useMemo(() => {
    if (!activeSessionId) return false;
    const active = sessions.find((s) => s.sessionId === activeSessionId);
    return Boolean(active?.ephemeral);
  }, [activeSessionId, sessions]);

  const effectiveSessions = useMemo(() => {
    return sessions
      .filter((s) => !s.ephemeral && !deletedIds[s.sessionId])
      .map((s) => {
        const archivedOverride = archivedOverrides[s.sessionId];
        const renamed = renamedOverrides[s.sessionId];
        return {
          ...s,
          ...(archivedOverride !== undefined
            ? { archived: archivedOverride }
            : {}),
          ...(renamed !== undefined ? { name: renamed } : {}),
        };
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }, [sessions, deletedIds, archivedOverrides, renamedOverrides]);

  const workspaceMap = useMemo(() => {
    const map = new Map<string, WorkspaceRef>();
    for (const ws of workspaces) {
      map.set(ws.rootPath, ws);
    }
    return map;
  }, [workspaces]);

  const matchesSearch = useCallback(
    (s: SessionSummary) => {
      if (!normalizedQuery) return true;
      const ws = workspaceMap.get(s.cwd);
      const displayTitle = getSessionDisplayTitle(s);
      return (
        displayTitle.toLowerCase().includes(normalizedQuery) ||
        (s.name?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (s.lastMessagePreview?.toLowerCase().includes(normalizedQuery) ??
          false) ||
        s.cwd.toLowerCase().includes(normalizedQuery) ||
        (ws?.name.toLowerCase().includes(normalizedQuery) ?? false) ||
        (ws?.branch?.toLowerCase().includes(normalizedQuery) ?? false)
      );
    },
    [normalizedQuery, workspaceMap],
  );

  const { workspaceGroups, dateGroups, archivedSessions } = useMemo(() => {
    const visibleList = showArchivedInline
      ? effectiveSessions
      : effectiveSessions.filter((s) => !s.archived);
    const archivedList = effectiveSessions.filter((s) => s.archived);

    const groups: Array<{
      workspace: WorkspaceRef;
      sessions: SessionSummary[];
    }> = [];
    const seenRoots = new Set<string>();

    for (const ws of workspaces) {
      seenRoots.add(ws.rootPath);
      const wsSessions = visibleList
        .filter((s) => s.cwd === ws.rootPath)
        .filter(matchesSearch);

      const wsNameMatches =
        !normalizedQuery ||
        ws.name.toLowerCase().includes(normalizedQuery) ||
        ws.rootPath.toLowerCase().includes(normalizedQuery);

      if (wsSessions.length > 0 || wsNameMatches) {
        groups.push({ workspace: ws, sessions: wsSessions });
      }
    }

    const orphanCwds = new Set<string>();
    for (const s of visibleList) {
      if (!seenRoots.has(s.cwd) && matchesSearch(s)) {
        orphanCwds.add(s.cwd);
      }
    }
    for (const cwd of orphanCwds) {
      groups.push({
        workspace: {
          id: cwd,
          rootPath: cwd,
          name: basenameOf(cwd),
          trusted: false,
        },
        sessions: visibleList.filter((s) => s.cwd === cwd && matchesSearch(s)),
      });
    }

    // Chronological date buckets
    const bucketOrder: DateBucketKey[] = [
      "Today",
      "Yesterday",
      "This week",
      "Earlier",
    ];
    const bucketMap = new Map<DateBucketKey, SessionSummary[]>();
    for (const key of bucketOrder) bucketMap.set(key, []);
    for (const s of visibleList) {
      if (!matchesSearch(s)) continue;
      const bucket = classifyDateBucket(s.updatedAtMs, nowMs);
      bucketMap.get(bucket)!.push(s);
    }
    const dated = bucketOrder
      .map((label) => ({ label, sessions: bucketMap.get(label)! }))
      .filter((g) => g.sessions.length > 0);

    return {
      workspaceGroups: groups,
      dateGroups: dated,
      archivedSessions: archivedList.filter(matchesSearch),
    };
  }, [
    effectiveSessions,
    workspaces,
    matchesSearch,
    normalizedQuery,
    showArchivedInline,
    nowMs,
  ]);

  const canRename = Boolean(onRenameSession || controller?.session.renameSession);

  const handleRename = useCallback(
    (session: SessionSummary, nextName: string) => {
      setRenamedOverrides((prev) => ({ ...prev, [session.sessionId]: nextName }));
      if (onRenameSession) {
        onRenameSession(session.sessionId, nextName);
      } else if (controller?.session.renameSession) {
        void controller.session.renameSession(session.sessionId, nextName);
      }
    },
    [onRenameSession, controller],
  );

  const handleFork = useCallback(
    (session: SessionSummary) => {
      if (onForkSession) {
        onForkSession(session.sessionId);
        return;
      }
      if (controller?.session.forkSession) {
        void controller.session.forkSession(session.sessionId);
        return;
      }
      onCreateSession(session.cwd);
    },
    [onForkSession, controller, onCreateSession],
  );

  const handleToggleArchive = useCallback(
    (session: SessionSummary) => {
      const nextArchived = !session.archived;
      setArchivedOverrides((prev) => ({
        ...prev,
        [session.sessionId]: nextArchived,
      }));
      if (nextArchived) {
        if (onArchiveSession) {
          onArchiveSession(session.sessionId);
        } else if (controller?.session.archiveSession) {
          void controller.session.archiveSession(session.sessionId);
        }
      } else {
        if (onUnarchiveSession) {
          onUnarchiveSession(session.sessionId);
        }
      }
    },
    [onArchiveSession, onUnarchiveSession, controller],
  );

  const handleDelete = useCallback((session: SessionSummary) => {
    setPendingDeleteSession(session);
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    const target = pendingDeleteSession;
    if (!target || deletingSession) return;
    const sessionId = target.sessionId;
    setDeletingSession(true);
    // Optimistically hide row, close dialog, and roll back + toast on failure
    setDeletedIds((prev) => ({ ...prev, [sessionId]: true }));
    setPendingDeleteSession(null);
    try {
      if (onDeleteSession) {
        await Promise.resolve(onDeleteSession(sessionId));
      } else if (controller?.session.deleteSession) {
        await controller.session.deleteSession(sessionId);
      }
    } catch (err) {
      setDeletedIds((prev) => {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      dispatchMareToast({
        tone: "error",
        message: "Failed to delete session",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeletingSession(false);
    }
  }, [pendingDeleteSession, deletingSession, onDeleteSession, controller]);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const isScrolled = event.currentTarget.scrollTop > 4;
    setScrolled((prev) => (prev === isScrolled ? prev : isScrolled));
  }, []);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      setQuery("");
      setSearchOpen(false);
      event.currentTarget.blur();
    }
  };

  const handleSearchButtonClick = () => {
    if (onOpenCommandPalette) {
      onOpenCommandPalette();
      return;
    }
    setSearchOpen((open) => {
      const next = !open;
      if (next) {
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      } else {
        setQuery("");
      }
      return next;
    });
  };

  const handleAddWorkspaceClick = useCallback(() => {
    if (onOpenAddWorkspace) {
      onOpenAddWorkspace();
      return;
    }
    if (isElectron || !controller) {
      onAddWorkspace();
      return;
    }
    setWorkspacePathInput("");
    setAddWsDialogOpen(true);
  }, [onOpenAddWorkspace, isElectron, controller, onAddWorkspace]);

  const handleSubmitWorkspacePath = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = workspacePathInput.trim();
    if (!trimmed) return;
    setAddingWorkspace(true);
    try {
      if (controller) {
        await controller.session.addWorkspace(trimmed);
      }
      setAddWsDialogOpen(false);
      setWorkspacePathInput("");
    } finally {
      setAddingWorkspace(false);
    }
  };

  const footerStatusLabel =
    connectionState === "ready"
      ? "Connected"
      : connectionState === "connecting"
        ? "Connecting"
        : connectionState === "reconnecting"
          ? "Reconnecting"
          : connectionState === "auth_error"
            ? "Auth error"
            : connectionState === "rate_limited"
              ? "Rate limited"
              : "Offline";

  const hostControls = getHostControls(controller);
  const isConnectionDegraded = connectionState !== "ready";
  const isConnectionDanger =
    connectionState === "auth_error" ||
    connectionState === "rate_limited" ||
    connectionState === "disconnected";

  const renderSettingsMenuItems = (includeConnectionActions = false) => (
    <>
      {includeConnectionActions && isConnectionDegraded && (
        <>
          <DropdownMenuGroup>
            <DropdownMenuGroupLabel>
              Host · {footerStatusLabel}
            </DropdownMenuGroupLabel>
            {footerHostStatus?.error && (
              <div className="mx-1.5 mb-1 rounded-[5px] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2 py-1 text-[11px] leading-[15px] text-danger">
                {footerHostStatus.error}
              </div>
            )}
            {footerHostStatus?.stderrTail && (
              <pre className="mx-1.5 mb-1 max-h-[84px] overflow-auto rounded-[5px] bg-surface-0 p-1.5 font-mono text-[10px] leading-[13px] text-secondary whitespace-pre-wrap break-words">
                {footerHostStatus.stderrTail}
              </pre>
            )}
            {controller && (
              <DropdownMenuItem
                disabled={retryingConnection}
                onClick={() => {
                  setRetryingConnection(true);
                  void retryMareConnection(controller).finally(() =>
                    setRetryingConnection(false),
                  );
                }}
              >
                <RotateCw
                  className={cn(
                    "h-3.5 w-3.5 text-muted",
                    retryingConnection && "animate-spin",
                  )}
                />
                <span>Retry connection</span>
              </DropdownMenuItem>
            )}
            {hostControls?.restartHost && (
              <DropdownMenuItem
                tone="danger"
                disabled={restartingHost}
                onClick={() => {
                  setRestartingHost(true);
                  void restartMareHost(controller).finally(() =>
                    setRestartingHost(false),
                  );
                }}
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>{restartingHost ? "Restarting…" : "Restart mare"}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuGroup>
        <DropdownMenuGroupLabel>Appearance</DropdownMenuGroupLabel>
        {THEME_OPTIONS.map(({ value, label, Icon }) => {
          const selected = activeThemePreference === value;
          return (
            <DropdownMenuItem
              key={value}
              onClick={() => handleSelectTheme(value)}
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
      <DropdownMenuItem onClick={handleAddWorkspaceClick}>
        <FolderPlus className="h-3.5 w-3.5 text-muted" />
        <span>Add workspace…</span>
      </DropdownMenuItem>
      <DropdownMenuItem onClick={handleOpenSettingsClick}>
        <Settings className="h-3.5 w-3.5 text-muted" />
        <span>Settings…</span>
      </DropdownMenuItem>
    </>
  );

  // Exact 2 quiet utility icons next to `+` on the first workspace row (Search + SlidersHorizontal)
  const renderUtilityIcons = () => (
    <>
      <Tooltip content="Search sessions" shortcut={`${mod}K`} side="top">
        <button
          type="button"
          aria-label="Search sessions"
          onClick={(e) => {
            e.stopPropagation();
            handleSearchButtonClick();
          }}
          className={cn(
            "cds-focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-alpha-2 hover:text-primary",
            searchOpen && "bg-alpha-2 text-primary",
          )}
        >
          <Search className="h-[13px] w-[13px]" strokeWidth={1.7} />
        </button>
      </Tooltip>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label="Sort and filter sessions"
              title="Display options"
              onClick={(e) => e.stopPropagation()}
              className={cn(
                "cds-focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-alpha-2 hover:text-primary",
                (groupingMode === "date" || showArchivedInline) &&
                  "bg-alpha-2 text-primary",
              )}
            >
              <SlidersHorizontal
                className="h-[12.5px] w-[12.5px]"
                strokeWidth={1.7}
              />
            </button>
          }
        />
        <DropdownMenuContent
          align="end"
          side="bottom"
          sideOffset={4}
          className="min-w-[172px]"
        >
          <DropdownMenuGroup>
            <DropdownMenuGroupLabel>Grouping</DropdownMenuGroupLabel>
            <DropdownMenuItem
              onClick={() => setGroupingMode("workspace")}
              className="justify-between"
            >
              <span>Group by workspace</span>
              {groupingMode === "workspace" && (
                <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
              )}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setGroupingMode("date")}
              className="justify-between"
            >
              <span>Group by date</span>
              {groupingMode === "date" && (
                <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
              )}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() => setShowArchivedInline((v) => !v)}
            className="justify-between"
          >
            <span>Show archived</span>
            {showArchivedInline && (
              <Check className="h-3.5 w-3.5 text-[var(--cds-check-blue)]" />
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );

  return (
    <div
      data-cds="SessionRail"
      className="flex h-full w-full flex-col overflow-hidden select-none"
    >
      {/* Top Nav Group: New, Customize, More */}
      <div className="flex shrink-0 flex-col gap-[2px] px-2 pt-1 pb-1">
        {/* New */}
        <Tooltip content="New session" shortcut={`${mod}N`} side="right">
          <button
            type="button"
            disabled={!targetCreateCwd}
            data-active={isActiveSessionEphemeral ? "true" : "false"}
            aria-current={isActiveSessionEphemeral ? "page" : undefined}
            onClick={() => {
              if (targetCreateCwd) {
                onCreateSession(targetCreateCwd);
                setExpandedWorkspaces((prev) => ({
                  ...prev,
                  [targetCreateCwd]: true,
                }));
              }
            }}
            className={cn(
              "cds-focus-ring flex h-[28px] w-full cursor-pointer items-center gap-2 rounded-[var(--df-radius-pill)] px-1.5 text-left text-[13px] leading-[20px] transition-colors",
              isActiveSessionEphemeral
                ? "bg-[var(--df-selected)] font-medium text-primary"
                : "font-normal text-primary hover:bg-[var(--df-hover)]",
              "disabled:pointer-events-none disabled:opacity-45",
            )}
          >
            <span
              className={cn(
                "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full",
                isActiveSessionEphemeral
                  ? "bg-alpha-3 text-primary"
                  : "bg-alpha-2 text-secondary",
              )}
            >
              <Plus className="h-2.5 w-2.5" strokeWidth={2.2} />
            </span>
            <span className="truncate">New</span>
          </button>
        </Tooltip>

        {/* Customize */}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="cds-focus-ring flex h-[28px] w-full cursor-pointer items-center gap-2 rounded-[var(--df-radius-pill)] px-1.5 text-left text-[13px] leading-[20px] font-normal text-primary transition-colors hover:bg-[var(--df-hover)]"
              >
                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-secondary">
                  <Briefcase className="h-[14px] w-[14px]" strokeWidth={1.6} />
                </span>
                <span className="truncate">Customize</span>
              </button>
            }
          />
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={6}
            className="min-w-[168px]"
          >
            {renderSettingsMenuItems()}
          </DropdownMenuContent>
        </DropdownMenu>

        {/* More (Collapsible: Archived sessions) */}
        <Collapsible open={moreOpen} onOpenChange={setMoreOpen}>
          <CollapsibleTrigger className="flex h-[28px] w-full items-center gap-2 rounded-[var(--df-radius-pill)] px-1.5 text-left text-[13px] leading-[20px] font-normal text-muted transition-colors hover:bg-[var(--df-hover)] hover:text-primary">
            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted">
              <ChevronRight
                className={cn(
                  "h-3 w-3 transition-transform duration-[150ms] ease-[var(--cds-ease-out)]",
                  moreOpen && "rotate-90",
                )}
                strokeWidth={1.75}
              />
            </span>
            <span className="truncate">More</span>
            {archivedSessions.length > 0 && (
              <span className="ml-auto font-mono text-[10.5px] text-muted tabular-nums">
                {archivedSessions.length}
              </span>
            )}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="mt-0.5 flex flex-col gap-0.5 pl-2">
              {archivedSessions.length > 0 ? (
                archivedSessions.map((session) => (
                  <SessionRow
                    key={session.sessionId}
                    session={session}
                    active={session.sessionId === activeSessionId}
                    archived={true}
                    nowMs={nowMs}
                    canRename={canRename}
                    onSelect={() => onSelectSession(session.sessionId)}
                    onRename={(name) => handleRename(session, name)}
                    onFork={() => handleFork(session)}
                    onToggleArchive={() => handleToggleArchive(session)}
                    onDelete={() => handleDelete(session)}
                  />
                ))
              ) : (
                <div className="px-4 py-1 text-[11.5px] text-muted">
                  No archived sessions
                </div>
              )}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </div>

      {/* Whisper-subtle divider below More */}
      <div
        aria-hidden="true"
        className="mx-3 my-1.5 shrink-0"
        style={{
          borderTop: "0.5px solid var(--cds-divider)",
        }}
      />

      {/* Optional Inline Search Input */}
      {(searchOpen || query.length > 0) && (
        <div className="shrink-0 px-2.5 pb-1.5">
          <div className="relative flex h-[28px] items-center rounded-[var(--df-radius-pill)] bg-alpha-1 px-2">
            <Search
              className="mr-1.5 h-[13px] w-[13px] shrink-0 text-muted"
              strokeWidth={1.6}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              onBlur={() => {
                if (!query.trim()) setSearchOpen(false);
              }}
              placeholder="Search sessions…"
              aria-label="Search sessions"
              className="min-w-0 flex-1 bg-transparent text-[12px] leading-[18px] text-primary placeholder:text-muted outline-none"
            />
            <button
              type="button"
              aria-label="Close search"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery("");
                setSearchOpen(false);
              }}
              className="ml-1 inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:text-primary"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Workspace or Date-Grouped Session List */}
      <div
        onScroll={handleScroll}
        data-scrolled={scrolled ? "true" : "false"}
        className="dframe-nav-scroll flex min-h-0 flex-1 flex-col gap-[2px] overflow-y-auto px-2 pb-2"
      >
        {groupingMode === "date" ? (
          <>
            <div className="flex h-[26px] items-center justify-between px-1.5 text-[11.5px] text-muted">
              <span>By date</span>
              <div className="flex items-center gap-0.5">
                {renderUtilityIcons()}
              </div>
            </div>
            {dateGroups.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px] text-muted">
                {normalizedQuery ? "No matching sessions" : "No sessions yet"}
              </div>
            ) : (
              dateGroups.map((group) => (
                <div key={group.label} className="mb-1.5 flex flex-col gap-0.5">
                  <div className="px-1.5 py-0.5 text-[11px] font-medium text-muted">
                    {group.label}
                  </div>
                  {group.sessions.map((session) => (
                    <SessionRow
                      key={session.sessionId}
                      session={session}
                      active={session.sessionId === activeSessionId}
                      archived={Boolean(session.archived)}
                      nowMs={nowMs}
                      showTimestamp
                      workspaceBadge={
                        workspaceMap.get(session.cwd)?.name ??
                        basenameOf(session.cwd)
                      }
                      canRename={canRename}
                      onSelect={() => onSelectSession(session.sessionId)}
                      onRename={(name) => handleRename(session, name)}
                      onFork={() => handleFork(session)}
                      onToggleArchive={() => handleToggleArchive(session)}
                      onDelete={() => handleDelete(session)}
                    />
                  ))}
                </div>
              ))
            )}
          </>
        ) : workspaceGroups.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1 px-4 py-8 text-center">
            <span className="text-[12px] text-secondary">
              {normalizedQuery ? "No matches" : "No workspaces"}
            </span>
            <button
              type="button"
              onClick={handleAddWorkspaceClick}
              className="mt-1 cursor-pointer text-[11.5px] text-accent hover:underline"
            >
              Add workspace
            </button>
          </div>
        ) : (
          workspaceGroups.map(({ workspace, sessions: wsSessions }, idx) => {
            const isOpen =
              normalizedQuery.length > 0 || !!expandedWorkspaces[workspace.id];
            const isFirst = idx === 0;
            const tooltipText = workspace.branch
              ? `${workspace.rootPath} (${workspace.branch})`
              : workspace.rootPath;
            const rollupDot = !isOpen
              ? resolveWorkspaceRollupDot(wsSessions)
              : null;

            return (
              <Collapsible
                key={workspace.id}
                open={isOpen}
                onOpenChange={(nextOpen) =>
                  setExpandedWorkspaces((prev) => ({
                    ...prev,
                    [workspace.id]: nextOpen,
                  }))
                }
                className="flex flex-col"
              >
                {/* Workspace Row wrapped in right-click ContextMenu (trust lives cleanly here, zero shield clutter!) */}
                <ContextMenu>
                  <ContextMenuTrigger
                    render={
                      <div
                        data-sidebar-group-label=""
                        className="group/ws flex h-[var(--df-row-h)] items-center justify-between gap-1 rounded-[var(--df-radius-pill)] px-1.5 text-muted transition-colors hover:text-secondary"
                      >
                        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-1 py-0.5 text-left">
                          <Tooltip
                            content={
                              <span className="font-mono text-[11px]">
                                {tooltipText}
                              </span>
                            }
                            side="right"
                            align="start"
                          >
                            <span className="min-w-0 truncate text-[length:var(--df-row-font)] leading-[18px] font-normal text-muted group-hover/ws:text-secondary">
                              {workspace.name}
                            </span>
                          </Tooltip>
                          {!isOpen && (
                            <ChevronRight
                              className="h-3 w-3 shrink-0 text-muted"
                              strokeWidth={1.7}
                            />
                          )}
                          {rollupDot && (
                            <span className="ml-0.5 flex shrink-0 items-center">
                              <StatusDot status={rollupDot} />
                            </span>
                          )}
                        </CollapsibleTrigger>

                        {/* Exact Claude 3P workspace actions: `+` (plus `Search` & `SlidersHorizontal` on first row only) */}
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Tooltip
                            content={`New session in ${workspace.name}`}
                            side="top"
                          >
                            <button
                              type="button"
                              aria-label={`New session in ${workspace.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onCreateSession(workspace.rootPath);
                                setExpandedWorkspaces((prev) => ({
                                  ...prev,
                                  [workspace.id]: true,
                                }));
                              }}
                              className="cds-focus-ring inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-alpha-2 hover:text-primary"
                            >
                              <Plus
                                className="h-[13.5px] w-[13.5px]"
                                strokeWidth={1.7}
                              />
                            </button>
                          </Tooltip>

                          {isFirst && renderUtilityIcons()}
                        </div>
                      </div>
                    }
                  />
                  <ContextMenuContent>
                    <ContextMenuItem
                      onClick={() => {
                        onCreateSession(workspace.rootPath);
                        setExpandedWorkspaces((prev) => ({
                          ...prev,
                          [workspace.id]: true,
                        }));
                      }}
                    >
                      <Plus className="h-3.5 w-3.5 text-muted" />
                      <span>New session</span>
                    </ContextMenuItem>
                    {onSetWorkspaceTrust && (
                      <ContextMenuItem
                        onClick={() =>
                          onSetWorkspaceTrust(
                            workspace.rootPath,
                            !workspace.trusted,
                          )
                        }
                      >
                        {workspace.trusted ? (
                          <>
                            <ShieldOff className="h-3.5 w-3.5 text-muted" />
                            <span>Revoke workspace trust</span>
                          </>
                        ) : (
                          <>
                            <ShieldCheck className="h-3.5 w-3.5 text-muted" />
                            <span>Trust workspace</span>
                          </>
                        )}
                      </ContextMenuItem>
                    )}
                  </ContextMenuContent>
                </ContextMenu>

                {/* Indented Session Rows underneath expanded Workspace */}
                <CollapsiblePanel>
                  <div className="df-session-list mt-0.5 mb-1 flex flex-col gap-[2px] pl-1">
                    {wsSessions.length === 0 ? (
                      <div className="px-4 py-1 text-[11.5px] text-muted">
                        No sessions yet
                      </div>
                    ) : (
                      wsSessions.map((session) => (
                        <SessionRow
                          key={session.sessionId}
                          session={session}
                          active={session.sessionId === activeSessionId}
                          archived={Boolean(session.archived)}
                          nowMs={nowMs}
                          canRename={canRename}
                          onSelect={() => onSelectSession(session.sessionId)}
                          onRename={(name) => handleRename(session, name)}
                          onFork={() => handleFork(session)}
                          onToggleArchive={() => handleToggleArchive(session)}
                          onDelete={() => handleDelete(session)}
                        />
                      ))
                    )}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            );
          })
        )}
      </div>

      {/* Bottom Footer (44px, 0.5px top hairline): Terracotta Spark + mare · Connected + ChevronDown menu */}
      <div
        className="flex h-[44px] shrink-0 items-center px-2"
        style={{
          borderTop:
            "max(var(--cds-panel-line, 0.5px), 0.5px) solid var(--cds-border)",
        }}
      >
        <DropdownMenu open={footerMenuOpen} onOpenChange={setFooterMenuOpen}>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                aria-label="mare workspace menu, appearance, and settings"
                className="cds-focus-ring flex h-[30px] w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--df-radius-pill)] px-1.5 text-left transition-colors hover:bg-[var(--df-hover)]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <TerracottaSparkIcon />
                  <span className="min-w-0 truncate text-[12.5px] leading-[18px]">
                    <span className="font-medium text-primary cds-weight-medium">
                      Mare
                    </span>
                    <span className="mx-1 text-muted">·</span>
                    <span
                      className={cn(
                        "font-normal",
                        isConnectionDanger
                          ? "text-danger"
                          : isConnectionDegraded
                            ? "text-warning"
                            : "text-muted",
                      )}
                    >
                      {footerStatusLabel}
                    </span>
                  </span>
                </span>
                <ChevronDown
                  className="h-3.5 w-3.5 shrink-0 text-muted"
                  strokeWidth={1.7}
                />
              </button>
            }
          />
          <DropdownMenuContent
            side="top"
            align="start"
            sideOffset={6}
            className="min-w-[216px]"
          >
            {renderSettingsMenuItems(true)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Web-mode Path Input Fallback Dialog */}
      <Dialog open={addWsDialogOpen} onOpenChange={setAddWsDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add workspace</DialogTitle>
            <DialogDescription>
              Enter the absolute path to a local project directory on the mare
              host.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleSubmitWorkspacePath(e)}>
            <input
              type="text"
              autoFocus
              value={workspacePathInput}
              onChange={(e) => setWorkspacePathInput(e.target.value)}
              placeholder="/Users/you/projects/my-repo"
              className="cds-focus-ring h-8 w-full rounded-[var(--cds-radius)] bg-fill-field px-2.5 font-mono text-[12px] text-primary placeholder:text-muted [box-shadow:inset_0_0_0_1px_var(--cds-border-strong)]"
            />
            <DialogFooter>
              <DialogClose
                render={
                  <Button variant="secondary" size="sm">
                    Cancel
                  </Button>
                }
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={addingWorkspace}
                disabled={!workspacePathInput.trim()}
              >
                Add workspace
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Session Confirmation Dialog */}
      <Dialog
        open={pendingDeleteSession !== null}
        onOpenChange={(open) => {
          if (!open && !deletingSession) {
            setPendingDeleteSession(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete session?</DialogTitle>
            <DialogDescription>
              Are you sure you want to permanently delete{" "}
              <span className="font-medium text-primary">
                “
                {pendingDeleteSession
                  ? getSessionDisplayTitle(pendingDeleteSession)
                  : ""}
                ”
              </span>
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
              onClick={() => void handleConfirmDelete()}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Alias preserving Stage 0 `App.tsx` import contract. */
export const SessionSidebar = SessionRail;
