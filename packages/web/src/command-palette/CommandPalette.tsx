import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  DesktopPlatform,
  RightPanelView,
  SessionSearchHit,
  SessionSummary,
  SlashCommandInfo,
  WorkspaceRef,
} from "@mare-gui/contracts";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  Activity,
  Command,
  Eye,
  FileDiff,
  Folder,
  FolderPlus,
  Globe,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Terminal,
  X,
} from "lucide-react";
import {
  SET_TRANSCRIPT_VIEW_EVENT,
  type SetTranscriptViewEventDetail,
} from "../layout/transcriptShortcuts.js";
import {
  cn,
  Input,
  Kbd,
  StatusDot,
  Tabs,
  TabsIndicator,
  TabsList,
  TabsTab,
} from "../primitives/index.js";
import type { TranscriptViewMode } from "../settings/index.js";
import { getSessionDisplayTitle } from "../sidebar/sessionTitle.js";
import { buildHighlightedSnippet, type SnippetPart } from "./snippetUtils.js";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: SessionSummary[];
  workspaces: WorkspaceRef[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  slashCommands?: SlashCommandInfo[];
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (cwd: string) => void;
  onJumpToItem?: (itemId: string) => void;
  /** Atomic session + item jump callback (preferred over separate select + jump). */
  onJumpToSessionItem?: (target: { sessionId: string; itemId: string }) => void;
  onSearchSessions?: (
    query: string,
    opts?: { limit?: number },
  ) => Promise<SessionSearchHit[]>;
  onRunSlashCommand?: (line: string) => void;
  onSelectRightView?: (view: RightPanelView | null) => void;
  onChangeTranscriptView?: (mode: TranscriptViewMode) => void;
  onOpenSettings?: () => void;
  onAddWorkspace?: () => void;
  platform?: DesktopPlatform;
}

type PaletteTab = "all" | "sessions" | "workspaces" | "commands";

interface PaletteItem {
  id: string;
  group: "Search hits" | "Sessions" | "Workspaces" | "Commands";
  title: string;
  subtitle?: string;
  subtitleParts?: SnippetPart[];
  badge?: string;
  shortcut?: string;
  icon: ReactNode;
  onSelect: () => void;
}

function formatShortTime(tsMs?: number): string {
  if (!tsMs) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - tsMs) / 60_000));
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

export function CommandPalette({
  open,
  onOpenChange,
  sessions,
  workspaces,
  activeSessionId,
  activeWorkspaceId,
  slashCommands = [],
  onSelectSession,
  onCreateSession,
  onJumpToItem,
  onJumpToSessionItem,
  onSearchSessions,
  onRunSlashCommand,
  onSelectRightView,
  onChangeTranscriptView,
  onOpenSettings,
  onAddWorkspace,
  platform = "darwin",
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<PaletteTab>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchReqIdRef = useRef(0);

  const isMac = platform === "darwin";
  const mod = isMac ? "⌘" : "Ctrl+";
  const ctrlMod = isMac ? "⌃" : "Ctrl+";
  const shiftMod = `${mod}${isMac ? "⇧" : "Shift+"}`;

  // Reset state whenever palette opens
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveTab("all");
    setSelectedIndex(0);
    setSearchHits([]);
    setSearching(false);
    setSearchError(null);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  // Debounced (180ms) live full-text session search
  useEffect(() => {
    if (!open || !onSearchSessions) {
      setSearchHits([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const reqId = ++searchReqIdRef.current;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void onSearchSessions(trimmed, { limit: 12 })
        .then((hits) => {
          if (searchReqIdRef.current !== reqId) return;
          setSearchHits(Array.isArray(hits) ? hits : []);
          setSearchError(null);
        })
        .catch(() => {
          if (searchReqIdRef.current !== reqId) return;
          setSearchHits([]);
          setSearchError("Search failed — try again");
        })
        .finally(() => {
          if (searchReqIdRef.current === reqId) {
            setSearching(false);
          }
        });
    }, 180);

    return () => window.clearTimeout(timer);
  }, [open, query, onSearchSessions, searchRetryNonce]);

  const workspaceNameByRoot = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces) map.set(ws.rootPath, ws.name);
    return map;
  }, [workspaces]);

  const closeAnd = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    const includeSessions = activeTab === "all" || activeTab === "sessions";
    const includeWorkspaces = activeTab === "all" || activeTab === "workspaces";
    const includeCommands = activeTab === "all" || activeTab === "commands";

    // 1. Live full-text search hits (Markdown stripped + centered keyword highlight)
    if (includeSessions && q && searchHits.length > 0) {
      for (const hit of searchHits) {
        const snippet = buildHighlightedSnippet(hit.snippet, query, 120);
        out.push({
          id: `hit:${hit.sessionId}:${hit.itemId ?? hit.snippet.slice(0, 24)}`,
          group: "Search hits",
          title: getSessionDisplayTitle({
            sessionId: hit.sessionId,
            title: hit.title,
          }),
          subtitle: snippet.text,
          subtitleParts: snippet.parts,
          icon: <Search className="h-3.5 w-3.5 shrink-0 text-[var(--cds-check-blue)]" />,
          onSelect: () => {
            closeAnd(() => {
              if (hit.itemId && onJumpToSessionItem) {
                onJumpToSessionItem({
                  sessionId: hit.sessionId,
                  itemId: hit.itemId,
                });
                return;
              }
              onSelectSession(hit.sessionId);
              if (hit.itemId) {
                onJumpToItem?.(hit.itemId);
              }
            });
          },
        });
      }
    }

    // 2. Local sessions (instant filter, excluding ephemeral placeholders, including archived with badge)
    if (includeSessions) {
      const sorted = [...sessions]
        .filter((s) => !s.ephemeral)
        .sort((a, b) => {
        if (Boolean(a.archived) !== Boolean(b.archived)) {
          return a.archived ? 1 : -1;
        }
        return b.updatedAtMs - a.updatedAtMs;
      });
      for (const s of sorted) {
        const title = getSessionDisplayTitle(s);
        const wsName = workspaceNameByRoot.get(s.cwd) ?? s.cwd;
        const matches =
          !q ||
          title.toLowerCase().includes(q) ||
          wsName.toLowerCase().includes(q) ||
          (s.archived && "archived".includes(q)) ||
          (s.lastMessagePreview?.toLowerCase().includes(q) ?? false);
        if (!matches) continue;

        const hasAwaiting =
          s.status === "awaiting_approval" || (s.pendingApprovalCount ?? 0) > 0;
        const dotKind = hasAwaiting
          ? "awaiting_approval"
          : s.status === "running"
            ? "running"
            : s.hasUnreadCompletion
              ? "unread"
              : s.status === "error"
                ? "error"
                : null;

        out.push({
          id: `session:${s.sessionId}`,
          group: "Sessions",
          title,
          subtitle: `${wsName}${s.updatedAtMs ? ` · ${formatShortTime(s.updatedAtMs)}` : ""}${s.sessionId === activeSessionId ? " · Active" : ""}`,
          badge: s.archived ? "Archived" : undefined,
          icon: dotKind ? (
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
              <StatusDot
                status={dotKind as Parameters<typeof StatusDot>[0]["status"]}
              />
            </span>
          ) : (
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted" />
          ),
          onSelect: () => closeAnd(() => onSelectSession(s.sessionId)),
        });
      }
    }

    // 3. Workspaces
    if (includeWorkspaces) {
      for (const ws of workspaces) {
        const matches =
          !q ||
          ws.name.toLowerCase().includes(q) ||
          ws.rootPath.toLowerCase().includes(q) ||
          (ws.branch?.toLowerCase().includes(q) ?? false);
        if (!matches) continue;
        out.push({
          id: `ws:${ws.id}`,
          group: "Workspaces",
          title: `New session in ${ws.name}`,
          subtitle: ws.branch ? `${ws.rootPath} (${ws.branch})` : ws.rootPath,
          icon: <Folder className="h-3.5 w-3.5 shrink-0 text-muted" />,
          onSelect: () => closeAnd(() => onCreateSession(ws.rootPath)),
        });
      }
    }

    // 4. Commands (right-pane views, settings, add workspace, slash commands)
    if (includeCommands) {
      const targetCwd =
        workspaces.find(
          (w) => w.id === activeWorkspaceId || w.rootPath === activeWorkspaceId,
        )?.rootPath ?? workspaces[0]?.rootPath;

      const builtInCommands: PaletteItem[] = [
        ...(targetCwd
          ? [
              {
                id: "cmd:new-session",
                group: "Commands" as const,
                title: "New session",
                subtitle: "Start a fresh conversation in active workspace",
                shortcut: `${mod}N`,
                icon: <Plus className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onCreateSession(targetCwd)),
              },
            ]
          : []),
        ...(onSelectRightView
          ? [
              {
                id: "cmd:view-changes",
                group: "Commands" as const,
                title: "Open Changes view",
                subtitle: "Inspect staged and unstaged git diffs",
                shortcut: `${shiftMod}D`,
                icon: <FileDiff className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onSelectRightView("changes")),
              },
              {
                id: "cmd:view-files",
                group: "Commands" as const,
                title: "Open Files view",
                subtitle: "Browse workspace files and preview code",
                shortcut: `${shiftMod}E`,
                icon: <Folder className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onSelectRightView("files")),
              },
              {
                id: "cmd:view-preview",
                group: "Commands" as const,
                title: "Open Web Preview",
                subtitle: "Preview localhost dev servers side-by-side",
                shortcut: `${shiftMod}P`,
                icon: <Globe className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onSelectRightView("preview")),
              },
              {
                id: "cmd:view-terminal",
                group: "Commands" as const,
                title: "Open Terminal",
                subtitle: "Run commands inside the active workspace",
                shortcut: `${shiftMod}T`,
                icon: <Terminal className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onSelectRightView("terminal")),
              },
              {
                id: "cmd:view-overview",
                group: "Commands" as const,
                title: "Open Session Overview",
                subtitle: "Inspect context usage, stats, and touched files",
                icon: <Activity className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onSelectRightView("overview")),
              },
            ]
          : []),
        {
          id: "cmd:transcript-normal",
          group: "Commands" as const,
          title: "Transcript view: Normal",
          subtitle: "Hide reasoning blocks and compact tool outputs",
          icon: <Eye className="h-3.5 w-3.5 shrink-0 text-muted" />,
          onSelect: () =>
            closeAnd(() => {
              if (onChangeTranscriptView) {
                onChangeTranscriptView("normal");
              } else {
                window.dispatchEvent(
                  new CustomEvent<SetTranscriptViewEventDetail>(
                    SET_TRANSCRIPT_VIEW_EVENT,
                    { detail: { mode: "normal" } },
                  ),
                );
              }
            }),
        },
        {
          id: "cmd:transcript-thinking",
          group: "Commands" as const,
          title: "Transcript view: Thinking",
          subtitle: "Show model thinking alongside responses",
          shortcut: `${ctrlMod}T`,
          icon: <Eye className="h-3.5 w-3.5 shrink-0 text-muted" />,
          onSelect: () =>
            closeAnd(() => {
              if (onChangeTranscriptView) {
                onChangeTranscriptView("thinking");
              } else {
                window.dispatchEvent(
                  new CustomEvent<SetTranscriptViewEventDetail>(
                    SET_TRANSCRIPT_VIEW_EVENT,
                    { detail: { mode: "thinking" } },
                  ),
                );
              }
            }),
        },
        {
          id: "cmd:transcript-verbose",
          group: "Commands" as const,
          title: "Transcript view: Verbose",
          subtitle: "Expand thinking blocks and full tool outputs",
          shortcut: `${ctrlMod}O`,
          icon: <Eye className="h-3.5 w-3.5 shrink-0 text-muted" />,
          onSelect: () =>
            closeAnd(() => {
              if (onChangeTranscriptView) {
                onChangeTranscriptView("verbose");
              } else {
                window.dispatchEvent(
                  new CustomEvent<SetTranscriptViewEventDetail>(
                    SET_TRANSCRIPT_VIEW_EVENT,
                    { detail: { mode: "verbose" } },
                  ),
                );
              }
            }),
        },
        {
          id: "cmd:transcript-cycle",
          group: "Commands" as const,
          title: "Cycle transcript view",
          subtitle: "Cycle Normal → Thinking → Verbose",
          shortcut: `${shiftMod}O`,
          icon: <Eye className="h-3.5 w-3.5 shrink-0 text-muted" />,
          onSelect: () =>
            closeAnd(() => {
              window.dispatchEvent(
                new CustomEvent<SetTranscriptViewEventDetail>(
                  SET_TRANSCRIPT_VIEW_EVENT,
                  { detail: { cycle: true } },
                ),
              );
            }),
        },
        ...(onAddWorkspace
          ? [
              {
                id: "cmd:add-workspace",
                group: "Commands" as const,
                title: "Add workspace…",
                subtitle: "Attach a local project folder",
                icon: (
                  <FolderPlus className="h-3.5 w-3.5 shrink-0 text-muted" />
                ),
                onSelect: () => closeAnd(() => onAddWorkspace()),
              },
            ]
          : []),
        ...(onOpenSettings
          ? [
              {
                id: "cmd:settings",
                group: "Commands" as const,
                title: "Open Settings",
                subtitle: "Palettes, theme, density, notifications",
                shortcut: `${mod},`,
                icon: <Settings className="h-3.5 w-3.5 shrink-0 text-muted" />,
                onSelect: () => closeAnd(() => onOpenSettings()),
              },
            ]
          : []),
      ];

      for (const cmd of builtInCommands) {
        if (
          !q ||
          cmd.title.toLowerCase().includes(q) ||
          (cmd.subtitle?.toLowerCase().includes(q) ?? false)
        ) {
          out.push(cmd);
        }
      }

      // Slash commands
      if (onRunSlashCommand) {
        for (const sc of slashCommands) {
          const line = `/${sc.name}`;
          if (
            !q ||
            line.toLowerCase().includes(q) ||
            (sc.description?.toLowerCase().includes(q) ?? false)
          ) {
            out.push({
              id: `slash:${sc.name}`,
              group: "Commands",
              title: sc.args ? `${line} ${sc.args}` : line,
              subtitle: sc.description,
              icon: <Command className="h-3.5 w-3.5 shrink-0 text-muted" />,
              onSelect: () => closeAnd(() => onRunSlashCommand(line)),
            });
          }
        }
      }
    }

    return out;
  }, [
    query,
    activeTab,
    searchHits,
    sessions,
    workspaces,
    workspaceNameByRoot,
    activeSessionId,
    activeWorkspaceId,
    slashCommands,
    onSelectSession,
    onCreateSession,
    onJumpToItem,
    onJumpToSessionItem,
    onRunSlashCommand,
    onSelectRightView,
    onChangeTranscriptView,
    onOpenSettings,
    onAddWorkspace,
    mod,
    ctrlMod,
    shiftMod,
  ]);

  // Clamp selected index when item count changes
  useEffect(() => {
    setSelectedIndex((prev) =>
      items.length === 0 ? 0 : Math.min(prev, items.length - 1),
    );
  }, [items.length]);

  // Ensure active row stays scrolled into view
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-idx="${selectedIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % items.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      items[selectedIndex]?.onSelect();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onOpenChange(false);
    }
  };

  // Group items preserving order for section headers
  const groupedSections = useMemo(() => {
    const sections: Array<{
      group: PaletteItem["group"];
      entries: Array<{ item: PaletteItem; flatIndex: number }>;
    }> = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const last = sections[sections.length - 1];
      if (!last || last.group !== item.group) {
        sections.push({
          group: item.group,
          entries: [{ item, flatIndex: i }],
        });
      } else {
        last.entries.push({ item, flatIndex: i });
      }
    }
    return sections;
  }, [items]);

  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop
          className={cn(
            "fixed inset-0 z-50 bg-[var(--cds-backdrop)] backdrop-blur-[1px]",
            "transition-opacity duration-[160ms] ease-[var(--cds-ease-out)]",
            "data-[starting-style]:opacity-0 data-[ending-style]:opacity-0",
          )}
        />
        <BaseDialog.Popup
          data-cds="CommandPalette"
          aria-label="Command and search palette"
          className={cn(
            "fixed top-[14%] left-1/2 z-50 flex w-[min(92vw,560px)] -translate-x-1/2 flex-col overflow-hidden",
            "rounded-[12px] bg-surface-3 text-primary shadow-dialog-ring outline-none",
            "transition-[transform,opacity] duration-[150ms] ease-[var(--cds-ease-out)]",
            "data-[starting-style]:scale-97 data-[starting-style]:opacity-0 data-[ending-style]:scale-97 data-[ending-style]:opacity-0",
          )}
        >
          {/* Search Input Bar */}
          <div className="flex items-center gap-2 border-b-[0.5px] border-border px-3.5 py-2.5">
            {searching ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted" />
            ) : (
              <Search className="h-4 w-4 shrink-0 text-muted" />
            )}
            <Input
              ref={inputRef}
              type="text"
              variant="ghost"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelectedIndex(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder="Search sessions, workspaces, or run a command…"
              aria-label="Search sessions, workspaces, or commands"
              className="flex-1 text-[14px] leading-[20px]"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search query"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-fill-ghost-hover hover:text-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <Kbd>Esc</Kbd>
          </div>

          {/* Segmented Filter Tabs (primitives/Tabs with smooth TabsIndicator) */}
          <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border bg-surface-2/60 px-3 py-1.5">
            <Tabs
              value={activeTab}
              onValueChange={(next) => {
                if (typeof next === "string") {
                  setActiveTab(next as PaletteTab);
                  setSelectedIndex(0);
                  inputRef.current?.focus();
                }
              }}
            >
              <TabsList
                aria-label="Filter command palette results"
                className="rounded-[7px]"
              >
                {(
                  [
                    ["all", "All"],
                    ["sessions", "Sessions"],
                    ["workspaces", "Workspaces"],
                    ["commands", "Commands"],
                  ] as Array<[PaletteTab, string]>
                ).map(([tab, label]) => (
                  <TabsTab
                    key={tab}
                    value={tab}
                    className="h-[22px] rounded-[5px] px-2 text-[11.5px]"
                  >
                    {label}
                  </TabsTab>
                ))}
                <TabsIndicator className="rounded-[5px]" />
              </TabsList>
            </Tabs>
            <span className="text-[11px] text-muted tabular-nums">
              {items.length} {items.length === 1 ? "result" : "results"}
            </span>
          </div>

          {/* Results List */}
          <div
            ref={listRef}
            className="max-h-[min(52vh,380px)] overflow-y-auto p-1.5"
          >
            {searchError && (
              <div
                role="alert"
                data-cds="CommandPaletteSearchError"
                className="mb-1.5 flex items-center justify-between gap-2 rounded-[var(--cds-radius)] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-[12px] text-danger"
              >
                <span>{searchError}</span>
                <button
                  type="button"
                  onClick={() => setSearchRetryNonce((n) => n + 1)}
                  className="cds-focus-ring shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium underline hover:opacity-80"
                >
                  Retry
                </button>
              </div>
            )}
            {groupedSections.length === 0 ? (
              <div className="px-4 py-10 text-center text-[12.5px] text-muted">
                {searching
                  ? "Searching sessions…"
                  : searchError
                    ? searchError
                    : activeTab === "sessions"
                      ? "No matching sessions"
                      : `No matches for "${query.trim()}"`}
              </div>
            ) : (
              groupedSections.map((section) => (
                <div key={section.group} className="mb-1.5 last:mb-0">
                  <div className="px-2 py-1 text-[11px] font-medium text-muted select-none">
                    {section.group}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {section.entries.map(({ item, flatIndex }) => {
                      const active = flatIndex === selectedIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-palette-idx={flatIndex}
                          onMouseEnter={() => setSelectedIndex(flatIndex)}
                          onClick={item.onSelect}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--cds-radius)] px-2.5 py-1.5 text-left transition-colors outline-none",
                            active
                              ? "bg-fill-ghost-selected text-primary"
                              : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
                          )}
                        >
                          {item.icon}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] leading-[18px] font-normal text-primary">
                                {item.title}
                              </span>
                              {item.badge && (
                                <span className="shrink-0 rounded-full bg-alpha-1 px-1.5 py-[1px] text-[10px] leading-[13px] font-normal text-muted">
                                  {item.badge}
                                </span>
                              )}
                            </div>
                            {(item.subtitleParts || item.subtitle) && (
                              <div className="truncate text-[11.5px] leading-[15px] text-muted">
                                {item.subtitleParts
                                  ? item.subtitleParts.map((part, idx) =>
                                      part.match ? (
                                        <mark
                                          key={idx}
                                          className="rounded-[2px] bg-[color-mix(in_srgb,var(--cds-clay)_22%,transparent)] px-[1px] font-medium text-primary"
                                        >
                                          {part.text}
                                        </mark>
                                      ) : (
                                        <span key={idx}>{part.text}</span>
                                      ),
                                    )
                                  : item.subtitle}
                              </div>
                            )}
                          </div>
                          {item.shortcut && <Kbd>{item.shortcut}</Kbd>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Subtle Footer Hint */}
          <div className="flex items-center justify-between border-t border-border bg-surface-2/60 px-3 py-1.5 text-[11px] text-muted">
            <div className="flex items-center gap-2.5">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <span>navigate</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                <span>select</span>
              </span>
            </div>
            <span className="inline-flex items-center gap-1">
              <Kbd>{`${mod},`}</Kbd>
              <span>settings</span>
            </span>
          </div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
