import type {
  AssistantTimelineItem,
  ConversationView,
  SystemTimelineItem,
  TimelineItem,
  UserTimelineItem,
} from "@mare-gui/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  RotateCw,
  Scissors,
  Search,
  Sparkles,
  Terminal,
  GitBranch,
  FileSearch,
  Wrench,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { AssistantMessage, ClaySparkMark } from "./AssistantMessage.js";
import {
  extractUserTurns,
  findRowIndexForItemId,
  type TurnNavEntry,
} from "./conversationUtils.js";
import { TurnNavigatorRail } from "./TurnNavigatorRail.js";
import { TurnStatus, type TurnStatusItem } from "./TurnStatus.js";
import { UserMessage, type RewindOptions } from "./UserMessage.js";
import type { TranscriptViewMode } from "../settings/index.js";

export interface RetryStatusLike {
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  reason?: string;
}

/**
 * Formats transient LLM retry status for display during an active running turn
 * (e.g. `"Retrying (2/5) in 3s…"`, `"Retrying (2/5)…"`, `"Retrying attempt 2 in 3s…"`).
 */
export function formatRetryStatus(
  retry: RetryStatusLike | null | undefined,
): string | null {
  if (
    !retry ||
    typeof retry.attempt !== "number" ||
    !Number.isFinite(retry.attempt) ||
    retry.attempt <= 0
  ) {
    return null;
  }
  const attempt = Math.floor(retry.attempt);
  const hasMax =
    typeof retry.maxAttempts === "number" &&
    Number.isFinite(retry.maxAttempts) &&
    retry.maxAttempts > 0;
  const prefix = hasMax
    ? `Retrying (${attempt}/${Math.floor(retry.maxAttempts!)})`
    : `Retrying attempt ${attempt}`;

  if (
    typeof retry.delayMs === "number" &&
    Number.isFinite(retry.delayMs) &&
    retry.delayMs > 0
  ) {
    const secs = Math.max(1, Math.round(retry.delayMs / 1000));
    return `${prefix} in ${secs}s…`;
  }
  return `${prefix}…`;
}

export interface ThreadFindMatch {
  rowIndex: number;
  rowKey: string;
  matchCount: number;
}

function getRowSearchableText(row: ThreadRow): string {
  switch (row.kind) {
    case "user":
    case "assistant":
      return row.item.text;
    case "system":
      return `${row.item.title ?? ""} ${row.item.text}`;
    case "turn_status":
      return row.items
        .map((it) => {
          if (it.kind === "reasoning") return it.text;
          return [
            it.tool.name,
            it.tool.details?.command ?? "",
            it.tool.details?.path ?? "",
            it.tool.argumentsText,
            it.tool.outputText,
          ].join(" ");
        })
        .join("\n");
  }
}

/**
 * Searches all virtualized rows in the active session for case-insensitive
 * occurrences of `query`, returning ordered row matches + occurrence counts (F-2).
 */
export function findMatchingThreadRows(
  rows: readonly ThreadRow[],
  query: string,
): ThreadFindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: ThreadFindMatch[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const haystack = getRowSearchableText(row).toLowerCase();
    if (!haystack) continue;
    let count = 0;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needle.length;
    }
    if (count > 0) {
      matches.push({ rowIndex: i, rowKey: row.key, matchCount: count });
    }
  }
  return matches;
}

function isMacOs(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(
    navigator.platform || navigator.userAgent || "",
  );
}

const FIND_BLOCKED_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[role="textbox"]',
  ".ProseMirror",
  ".tiptap",
  '[data-cds="RightPane"]',
  '[data-cds="WorkspaceRightPane"]',
  ".cds-floating-pane",
  ".xterm",
  ".xterm-helper-textarea",
  "[data-terminal-pane]",
  '[data-cds="TerminalView"]',
  '[role="dialog"]',
].join(", ");

/**
 * Guards `Cmd+F` / `Ctrl+F` interception in `ThreadView` so native find or
 * editor/pane shortcuts are never hijacked inside inputs, docked right pane,
 * xterm terminals, or modal dialogs. Pressing `Cmd+F` while already inside
 * `[data-cds="ThreadFindBar"]` stays handled (re-focusing/selecting the query).
 */
export function shouldInterceptThreadFind(
  target: EventTarget | null,
  activeElement?: Element | null,
): boolean {
  const checkNode = (el: unknown): boolean => {
    if (!el || typeof el !== "object") return true;
    const node = el as {
      closest?: (selector: string) => unknown;
      matches?: (selector: string) => boolean;
      isContentEditable?: boolean;
    };
    if (node.closest?.('[data-cds="ThreadFindBar"]')) return true;
    if (node.isContentEditable) return false;
    if (node.matches?.(FIND_BLOCKED_SELECTOR)) return false;
    if (node.closest?.(FIND_BLOCKED_SELECTOR)) return false;
    return true;
  };
  return checkNode(target) && checkNode(activeElement ?? null);
}

export interface ThreadViewProps {
  conversation: ConversationView | null;
  transcriptView?: TranscriptViewMode;
  isLoading?: boolean;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  jumpToItemId?: string | null;
  onJumpHandled?: () => void;
  onLoadMore?: () => void | Promise<void>;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
  onSendPrompt?: (prompt: string) => void | Promise<void>;
  onFork?: (item: AssistantTimelineItem) => void;
  onRewind?: (beforeItemId: string, opts: RewindOptions) => void | Promise<void>;
  onRetryTurn?: () => void;
  onPrefillComposer?: (text: string) => void;
}

export type ConversationPaneProps = ThreadViewProps;

export type ThreadRow =
  | { kind: "user"; key: string; item: UserTimelineItem; isTurnStart: boolean }
  | {
      kind: "assistant";
      key: string;
      item: AssistantTimelineItem;
      isTurnStart: boolean;
    }
  | {
      kind: "turn_status";
      key: string;
      items: TurnStatusItem[];
      isTurnStart: boolean;
    }
  | {
      kind: "system";
      key: string;
      item: SystemTimelineItem;
      isTurnStart: boolean;
    };

/**
 * Groups contiguous reasoning + tool call items within the same turn into a
 * single collapsible TurnStatus timeline block while preserving exact
 * chronological ordering across user/assistant/system boundaries.
 */
function buildThreadRows(items: TimelineItem[]): ThreadRow[] {
  const rows: ThreadRow[] = [];
  let pendingGroup: TurnStatusItem[] = [];
  let pendingTurnId: string | undefined;

  const flushGroup = () => {
    if (pendingGroup.length === 0) return;
    rows.push({
      kind: "turn_status",
      key: `turn-status:${pendingGroup[0].id}`,
      items: pendingGroup,
      isTurnStart: false,
    });
    pendingGroup = [];
    pendingTurnId = undefined;
  };

  for (const item of items) {
    if (item.kind === "reasoning" || item.kind === "tool") {
      if (
        pendingGroup.length > 0 &&
        item.turnId &&
        pendingTurnId &&
        item.turnId !== pendingTurnId
      ) {
        flushGroup();
      }
      if (pendingGroup.length === 0) {
        pendingTurnId = item.turnId;
      }
      pendingGroup.push(item);
      continue;
    }

    flushGroup();
    if (item.kind === "user") {
      rows.push({
        kind: "user",
        key: item.id,
        item,
        isTurnStart: rows.length > 0,
      });
    } else if (item.kind === "assistant") {
      rows.push({
        kind: "assistant",
        key: item.id,
        item,
        isTurnStart: false,
      });
    } else {
      rows.push({
        kind: "system",
        key: item.id,
        item,
        isTurnStart: false,
      });
    }
  }

  flushGroup();
  return rows;
}

/**
 * Structurally shares unchanged display rows (and grouped `turn_status.items`
 * arrays) against `prevRows` so completed messages and tool batches keep
 * referential identity and hit `React.memo` on every streaming text delta.
 */
export function buildThreadRowsWithStructuralSharing(
  items: TimelineItem[],
  prevRows: readonly ThreadRow[],
): ThreadRow[] {
  const nextRows = buildThreadRows(items);
  if (prevRows.length === 0) return nextRows;

  const prevByKey = new Map<string, ThreadRow>();
  for (const row of prevRows) {
    prevByKey.set(row.key, row);
  }

  let allIdentical = nextRows.length === prevRows.length;
  for (let i = 0; i < nextRows.length; i++) {
    const next = nextRows[i];
    const prev = prevByKey.get(next.key);
    if (prev && prev.kind === next.kind && prev.isTurnStart === next.isTurnStart) {
      if (next.kind === "turn_status" && prev.kind === "turn_status") {
        if (
          prev.items.length === next.items.length &&
          prev.items.every((it, idx) => it === next.items[idx])
        ) {
          nextRows[i] = prev;
        }
      } else if (
        next.kind !== "turn_status" &&
        prev.kind !== "turn_status" &&
        prev.item === next.item
      ) {
        nextRows[i] = prev;
      }
    }
    if (allIdentical && nextRows[i] !== prevRows[i]) {
      allIdentical = false;
    }
  }

  return allIdentical ? (prevRows as ThreadRow[]) : nextRows;
}

function estimateRowSize(row: ThreadRow): number {
  switch (row.kind) {
    case "user":
      return Math.min(240, 64 + Math.ceil(row.item.text.length / 55) * 20);
    case "assistant":
      return Math.min(520, 80 + Math.ceil(row.item.text.length / 65) * 22);
    case "turn_status": {
      let est = 16;
      for (const item of row.items) {
        if (item.kind === "reasoning") {
          est += 34;
        } else {
          est += 34;
          if (item.tool.details?.diff || item.tool.details?.diffs?.length) {
            est += 220;
          }
        }
      }
      return est;
    }
    case "system":
      return 48;
  }
}

/* --------------------------------------------------------------------------
 * System Timeline Banner / Compaction Divider
 * -------------------------------------------------------------------------- */

const SystemBanner = memo(function SystemBanner({
  item,
}: {
  item: SystemTimelineItem;
}) {
  if (item.level === "compaction") {
    return (
      <div className="my-2 flex items-center gap-3 text-xs text-[var(--cds-text-muted,var(--text-400,#898781))]">
        <div className="h-[0.5px] flex-1 bg-[var(--cds-border,var(--border-100,rgba(11,11,11,0.1)))]" />
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cds-border,var(--border-100,rgba(11,11,11,0.1)))] bg-[var(--cds-surface-2,var(--bg-000,#ffffff))] px-2.5 py-0.5 text-[11px]">
          <Scissors className="size-3" />
          <span>{item.title ?? "Context compacted"}</span>
        </span>
        <div className="h-[0.5px] flex-1 bg-[var(--cds-border,var(--border-100,rgba(11,11,11,0.1)))]" />
      </div>
    );
  }

  const toneClasses =
    item.level === "error"
      ? "border-[var(--cds-border-danger,rgba(208,59,59,0.3))] bg-[var(--cds-bg-danger,rgba(208,59,59,0.08))] text-[var(--cds-text-danger,var(--status-danger,#8e2626))]"
      : item.level === "warning"
        ? "border-[var(--cds-border-warning,rgba(237,161,0,0.35))] bg-[var(--cds-bg-warning,rgba(237,161,0,0.1))] text-[var(--cds-text-warning,var(--status-warning,#734500))]"
        : "border-[var(--cds-border,var(--border-100,rgba(11,11,11,0.1)))] bg-[var(--cds-alpha-1,rgba(11,11,11,0.04))] text-[var(--cds-text-secondary,var(--text-300,#52514e))]";

  const Icon =
    item.level === "error"
      ? AlertCircle
      : item.level === "warning"
        ? AlertTriangle
        : Info;

  return (
    <div
      data-cds="Banner"
      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5 ${toneClasses}`}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">
        {item.title && <strong className="mr-1.5 font-semibold">{item.title}</strong>}
        <span>{item.text}</span>
      </div>
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Thread Empty State
 * -------------------------------------------------------------------------- */

const STARTER_SUGGESTIONS = [
  {
    icon: FileSearch,
    title: "Explore this codebase",
    subtitle: "Map architecture, entry points, and key modules",
    prompt:
      "Give me a concise architectural overview of this workspace, its main entry points, and how packages fit together.",
  },
  {
    icon: GitBranch,
    title: "Review recent changes",
    subtitle: "Inspect git status and summarize current diffs",
    prompt:
      "Inspect the current git status and uncommitted changes, then highlight any bugs or edge cases.",
  },
  {
    icon: Terminal,
    title: "Run tests & diagnose",
    subtitle: "Execute the test suite and check build health",
    prompt:
      "Run the project's typecheck and test suite, and diagnose any failing tests or warnings.",
  },
  {
    icon: Wrench,
    title: "Plan a refactor",
    subtitle: "Identify tech debt and propose safe improvements",
    prompt:
      "Scan the codebase for duplicated logic or fragile abstractions and propose a small, high-impact cleanup.",
  },
] as const;

interface EmptyThreadStateProps {
  cwd?: string;
  title?: string;
  onSendPrompt?: (prompt: string) => void | Promise<void>;
}

const EmptyThreadState = memo(function EmptyThreadState({
  title,
  onSendPrompt,
}: EmptyThreadStateProps) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const handleSelectSuggestion = useCallback(
    async (prompt: string, idx: number) => {
      if (onSendPrompt) {
        await onSendPrompt(prompt);
        return;
      }
      try {
        await navigator.clipboard.writeText(prompt);
        setCopiedIdx(idx);
        window.setTimeout(() => setCopiedIdx(null), 1800);
      } catch {
        // Ignore clipboard errors
      }
    },
    [onSendPrompt],
  );

  return (
    <div className="mx-auto flex h-full w-full max-w-[42rem] flex-col items-center justify-center px-6 py-12">
      {/* Warm terracotta 12-ray spark emblem */}
      <div className="mb-4 flex size-10 items-center justify-center">
        <ClaySparkMark size={28} />
      </div>

      <h1 className="text-center font-serif text-[1.5rem] font-normal tracking-[-0.015em] text-[var(--cds-text-primary,var(--text-100,#0b0b0b))]">
        {title && title !== "New session" ? title : "What are we building?"}
      </h1>

      {/* Quick starter suggestion grid */}
      <div className="mt-8 grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
        {STARTER_SUGGESTIONS.map((item, idx) => {
          const Icon = item.icon;
          const isCopied = copiedIdx === idx;
          return (
            <button
              key={item.title}
              type="button"
              onClick={() => void handleSelectSuggestion(item.prompt, idx)}
              className="mare-starter-card group flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-2,#ffffff)] px-3.5 py-3 text-left hover:border-[var(--cds-border-strong,rgba(11,11,11,0.2))] hover:bg-[var(--cds-surface-3,#ffffff)] hover:shadow-[var(--cds-shadow-sm,0_1px_4px_rgba(11,11,11,0.06))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
            >
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-[var(--cds-alpha-1,rgba(11,11,11,0.05))] text-[var(--cds-text-secondary,var(--text-300,#52514e))] transition-colors group-hover:text-[var(--cds-clay,var(--accent-brand,#d97757))]">
                {isCopied ? (
                  <Check className="size-3.5 text-[var(--cds-text-success,var(--status-success,#006300))]" />
                ) : (
                  <Icon className="size-3.5" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-[var(--cds-text-primary,var(--text-100,#0b0b0b))]">
                  {isCopied ? "Copied prompt to clipboard" : item.title}
                </span>
                <span className="mt-0.5 block text-[12px] leading-4 text-[var(--cds-text-muted,var(--text-400,#898781))]">
                  {item.subtitle}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Virtualized ThreadView with Smart Auto-Follow & Scroll-Anchor Preservation
 * -------------------------------------------------------------------------- */

const BOTTOM_PIN_THRESHOLD_PX = 40;
const JUMP_BUTTON_THRESHOLD_PX = 120;
const USER_INPUT_COOLDOWN_MS = 150;

export function ThreadView({
  conversation,
  transcriptView = "normal",
  isLoading = false,
  hasMore = false,
  isLoadingMore = false,
  jumpToItemId = null,
  onJumpHandled,
  onLoadMore,
  onOpenFile,
  onOpenExternal,
  onSendPrompt,
  onFork,
  onRewind,
  onRetryTurn,
  onPrefillComposer,
}: ThreadViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isPinnedRef = useRef(true);
  const lastUserInputAtRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const cooldownTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const lastJumpHandledRef = useRef<string | null>(null);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [composerPopoverOpen, setComposerPopoverOpen] = useState(false);
  const [isScrolledFromTop, setIsScrolledFromTop] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => new Set());
  const [highlightedRowKey, setHighlightedRowKey] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIdx, setFindMatchIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusBeforeFindRef = useRef<HTMLElement | null>(null);

  // Per-session saved scroll positions (restored when switching back to a session)
  const scrollPositionsRef = useRef<
    Map<string, { scrollTop: number; isPinned: boolean }>
  >(new Map());

  // Per-session persistent expand/collapse state across virtualizer unmounts
  const expandedBySessionRef = useRef<Map<string, Map<string, boolean>>>(
    new Map(),
  );
  const sessionKey = conversation?.sessionId ?? "__none__";
  const [expandedMap, setExpandedMap] = useState<Map<string, boolean>>(
    () => new Map(),
  );

  // Sync active expandedMap when switching sessions
  useEffect(() => {
    const saved = expandedBySessionRef.current.get(sessionKey);
    setExpandedMap(saved ? new Map(saved) : new Map());
  }, [sessionKey]);

  // Clear current session's manual overrides when global transcriptView mode toggles
  const prevTranscriptViewRef = useRef(transcriptView);
  useEffect(() => {
    if (prevTranscriptViewRef.current !== transcriptView) {
      prevTranscriptViewRef.current = transcriptView;
      expandedBySessionRef.current.set(sessionKey, new Map());
      setExpandedMap(new Map());
    }
  }, [sessionKey, transcriptView]);

  const handleSetExpanded = useCallback(
    (key: string, expanded: boolean) => {
      setExpandedMap((prev) => {
        if (prev.get(key) === expanded) return prev;
        const next = new Map(prev);
        next.set(key, expanded);
        expandedBySessionRef.current.set(sessionKey, next);
        return next;
      });
    },
    [sessionKey],
  );

  // B-02: Hide floating scroll-to-bottom button whenever a composer popover is open
  useEffect(() => {
    if (typeof document === "undefined") return;
    const checkPopover = () => {
      setComposerPopoverOpen(
        Boolean(document.querySelector('[data-composer-popover-open="true"]')),
      );
    };
    checkPopover();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(checkPopover);
    observer.observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-composer-popover-open"],
      childList: true,
    });
    return () => observer.disconnect();
  }, []);

  const togglePin = useCallback((pinKey?: string) => {
    if (!pinKey) return;
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(pinKey)) {
        next.delete(pinKey);
      } else {
        next.add(pinKey);
      }
      return next;
    });
  }, []);

  // Track previous scroll metrics to preserve anchor when older items prepend
  const prependAnchorRef = useRef<{
    firstItemKey: string | null;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);

  const prevSessionIdRef = useRef<string | null>(null);
  const seenItemCountRef = useRef(0);
  const prevRowsRef = useRef<ThreadRow[]>([]);
  const prevUserTurnsRef = useRef<TurnNavEntry[]>([]);

  const items = conversation?.items ?? [];
  const rows = useMemo(() => {
    const shared = buildThreadRowsWithStructuralSharing(items, prevRowsRef.current);
    prevRowsRef.current = shared;
    return shared;
  }, [items]);

  const userTurns = useMemo(() => {
    const nextTurns = extractUserTurns(rows);
    const prevTurns = prevUserTurnsRef.current;
    if (
      nextTurns.length === prevTurns.length &&
      nextTurns.every(
        (t, idx) =>
          t.id === prevTurns[idx].id &&
          t.rowIndex === prevTurns[idx].rowIndex &&
          t.preview === prevTurns[idx].preview &&
          t.mareItemId === prevTurns[idx].mareItemId,
      )
    ) {
      return prevTurns;
    }
    prevUserTurnsRef.current = nextTurns;
    return nextTurns;
  }, [rows]);

  const lastAssistantKey = useMemo(() => {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].kind === "assistant") return rows[i].key;
    }
    return null;
  }, [rows]);

  // Identify final assistant message of each turn (no subsequent tool/assistant before next user)
  const turnFinalAssistantKeys = useMemo(() => {
    const finals = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].kind !== "assistant") continue;
      let hasLaterTurnStep = false;
      for (let j = i + 1; j < rows.length; j++) {
        const nextKind = rows[j].kind;
        if (nextKind === "user") break;
        if (nextKind === "assistant" || nextKind === "turn_status") {
          hasLaterTurnStep = true;
          break;
        }
      }
      if (!hasLaterTurnStep) {
        finals.add(rows[i].key);
      }
    }
    return finals;
  }, [rows]);

  const isStreamingActive = useMemo(() => {
    if (conversation?.status === "running") return true;
    return items.some(
      (it) =>
        (it.kind === "assistant" && it.streaming) ||
        (it.kind === "reasoning" && it.streaming) ||
        (it.kind === "tool" &&
          (it.tool.status === "running" || it.tool.status === "pending")),
    );
  }, [conversation?.status, items]);

  const retryStatus =
    (
      conversation as
        | (ConversationView & { retryStatus?: RetryStatusLike | null })
        | null
    )?.retryStatus ?? null;
  const retryLabel =
    conversation?.status === "running" ? formatRetryStatus(retryStatus) : null;

  // Lightweight signature that changes whenever tail content streams or rows change
  const tailSignature = useMemo(() => {
    const last = items[items.length - 1];
    const retrySuffix = retryLabel ? `:retry=${retryLabel}` : "";
    if (!last) return `empty${retrySuffix}`;
    if (last.kind === "assistant" || last.kind === "reasoning") {
      return `${rows.length}:${last.id}:${last.text.length}:${last.streaming ? 1 : 0}${retrySuffix}`;
    }
    if (last.kind === "tool") {
      return `${rows.length}:${last.id}:${last.tool.status}:${last.tool.outputText.length}${retrySuffix}`;
    }
    return `${rows.length}:${last.id}${retrySuffix}`;
  }, [items, retryLabel, rows.length]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimateRowSize(rows[index]),
    // B-03: Namespace virtualizer item keys by sessionId so heights never bleed across sessions
    getItemKey: (index) => `${sessionKey}:${rows[index].key}`,
    overscan: 6,
  });

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTo({
      top: el.scrollHeight,
      behavior,
    });
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, []);

  const markUserScrollIntent = useCallback(() => {
    lastUserInputAtRef.current = performance.now();
    if (cooldownTimerRef.current !== null) {
      window.clearTimeout(cooldownTimerRef.current);
    }
    // After the 150ms cooldown expires, re-check bottom proximity and re-pin if at bottom
    cooldownTimerRef.current = window.setTimeout(() => {
      cooldownTimerRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const distanceFromBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight;
      const withinPin = distanceFromBottom <= BOTTOM_PIN_THRESHOLD_PX;
      isPinnedRef.current = withinPin;
      setShowJumpButton(distanceFromBottom > JUMP_BUTTON_THRESHOLD_PX);
      if (withinPin && distanceFromBottom > 1) {
        scrollToBottom("auto");
      }
    }, USER_INPUT_COOLDOWN_MS + 10);
  }, [scrollToBottom]);

  useEffect(() => {
    return () => {
      if (cooldownTimerRef.current !== null) {
        window.clearTimeout(cooldownTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const flashRowHighlight = useCallback((rowKey: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedRowKey(null);
    requestAnimationFrame(() => {
      setHighlightedRowKey(rowKey);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedRowKey(null);
        highlightTimerRef.current = null;
      }, 1200);
    });
  }, []);

  const jumpToRowIndex = useCallback(
    (rowIndex: number, align: "start" | "center" = "start") => {
      const targetRow = rows[rowIndex];
      if (!targetRow) return;
      isPinnedRef.current = false;
      programmaticScrollRef.current = true;
      virtualizer.scrollToIndex(rowIndex, {
        align,
        behavior: "smooth",
      });
      flashRowHighlight(targetRow.key);
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
        const el = scrollRef.current;
        if (!el) return;
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        isPinnedRef.current = dist <= BOTTOM_PIN_THRESHOLD_PX;
        setShowJumpButton(dist > JUMP_BUTTON_THRESHOLD_PX);
      }, 320);
    },
    [flashRowHighlight, rows, virtualizer],
  );

  const handleSelectTurn = useCallback(
    (turn: TurnNavEntry) => {
      jumpToRowIndex(turn.rowIndex, "start");
    },
    [jumpToRowIndex],
  );

  // Jump to specific itemId / mareItemId from global Cmd+K full-text search.
  // Consume the jump target ONLY after scrollRef is mounted and scroll executes!
  useEffect(() => {
    if (!jumpToItemId) {
      lastJumpHandledRef.current = null;
      return;
    }
    if (rows.length === 0 || !scrollRef.current) {
      return;
    }
    const token = `${conversation?.sessionId ?? ""}:${jumpToItemId}`;
    if (lastJumpHandledRef.current === token) return;
    const rowIndex = findRowIndexForItemId(rows, jumpToItemId);
    if (rowIndex >= 0) {
      const raf = requestAnimationFrame(() => {
        if (!scrollRef.current) return;
        lastJumpHandledRef.current = token;
        jumpToRowIndex(rowIndex, "center");
        onJumpHandled?.();
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [conversation?.sessionId, jumpToItemId, jumpToRowIndex, onJumpHandled, rows]);

  const virtualItems = virtualizer.getVirtualItems();

  const activeTurnIndex = useMemo(() => {
    if (userTurns.length === 0) return 0;
    const firstVisibleRowIdx = virtualItems[0]?.index ?? 0;
    let active = 0;
    for (let i = 0; i < userTurns.length; i++) {
      if (userTurns[i].rowIndex <= firstVisibleRowIdx) {
        active = i;
      } else {
        break;
      }
    }
    return active;
  }, [userTurns, virtualItems]);

  // F-2: In-session Cmd+F (macOS) / Ctrl+F (non-macOS) find across virtualized rows
  const findMatches = useMemo(
    () => (findOpen && findQuery.trim() ? findMatchingThreadRows(rows, findQuery) : []),
    [findOpen, findQuery, rows],
  );
  const clampedFindIdx =
    findMatches.length > 0 ? findMatchIdx % findMatches.length : 0;
  const activeFindMatch = findMatches[clampedFindIdx] ?? null;
  const findMatchKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const m of findMatches) s.add(m.rowKey);
    return s;
  }, [findMatches]);

  // Reset match index when query or session changes
  useEffect(() => {
    setFindMatchIdx(0);
  }, [findQuery, sessionKey]);

  // Intercept Cmd+F / Ctrl+F when not inside editable controls, docked right pane, xterm, or modals
  useEffect(() => {
    const onGlobalFindKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const mac = isMacOs();
      const matchedShortcut = mac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!matchedShortcut) return;

      if (!shouldInterceptThreadFind(event.target, document.activeElement)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const currentActive = document.activeElement;
      if (
        currentActive instanceof HTMLElement &&
        !currentActive.closest('[data-cds="ThreadFindBar"]')
      ) {
        prevFocusBeforeFindRef.current = currentActive;
      }
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("keydown", onGlobalFindKeyDown);
    return () => window.removeEventListener("keydown", onGlobalFindKeyDown);
  }, []);

  // Scroll the active matching virtualized row into view whenever match changes
  useEffect(() => {
    if (!findOpen || !activeFindMatch || !scrollRef.current) return;
    isPinnedRef.current = false;
    programmaticScrollRef.current = true;
    virtualizer.scrollToIndex(activeFindMatch.rowIndex, {
      align: "center",
      behavior: "smooth",
    });
    const timer = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 260);
    return () => window.clearTimeout(timer);
  }, [activeFindMatch?.rowIndex, activeFindMatch?.rowKey, findOpen, virtualizer]);

  // Highlight matching text spans inside rendered visible rows via CSS Custom Highlight API
  useEffect(() => {
    if (typeof window === "undefined") return;
    const cssObj = (window as unknown as {
      CSS?: { highlights?: Map<string, unknown> };
      Highlight?: new (...ranges: Range[]) => unknown;
    }).CSS;
    const HighlightCtor = (window as unknown as {
      Highlight?: new (...ranges: Range[]) => unknown;
    }).Highlight;
    if (!cssObj?.highlights || typeof HighlightCtor !== "function") return;

    const clearHighlights = () => {
      cssObj.highlights?.delete("mare-thread-find");
      cssObj.highlights?.delete("mare-thread-find-active");
    };

    const needle = findOpen ? findQuery.trim().toLowerCase() : "";
    const container = scrollRef.current;
    if (!needle || !container) {
      clearHighlights();
      return;
    }

    const raf = requestAnimationFrame(() => {
      const allRanges: Range[] = [];
      const activeRanges: Range[] = [];
      const rowNodes = container.querySelectorAll<HTMLElement>("[data-row-key]");
      rowNodes.forEach((rowEl) => {
        const key = rowEl.dataset.rowKey;
        if (!key || !findMatchKeySet.has(key)) return;
        const isActiveRow = activeFindMatch?.rowKey === key;
        const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
        let node: Node | null = walker.nextNode();
        while (node) {
          const text = node.textContent ?? "";
          const lower = text.toLowerCase();
          let pos = 0;
          while (pos <= lower.length - needle.length) {
            const idx = lower.indexOf(needle, pos);
            if (idx === -1) break;
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + needle.length);
            if (isActiveRow) {
              activeRanges.push(range);
            } else {
              allRanges.push(range);
            }
            pos = idx + needle.length;
          }
          node = walker.nextNode();
        }
      });

      if (allRanges.length > 0) {
        cssObj.highlights?.set("mare-thread-find", new HighlightCtor(...allRanges));
      } else {
        cssObj.highlights?.delete("mare-thread-find");
      }
      if (activeRanges.length > 0) {
        cssObj.highlights?.set(
          "mare-thread-find-active",
          new HighlightCtor(...activeRanges),
        );
      } else {
        cssObj.highlights?.delete("mare-thread-find-active");
      }
    });

    return () => {
      cancelAnimationFrame(raf);
      clearHighlights();
    };
  }, [activeFindMatch?.rowKey, findMatchKeySet, findOpen, findQuery, virtualItems]);

  const stepFindMatch = useCallback(
    (delta: number) => {
      if (findMatches.length === 0) return;
      setFindMatchIdx(
        (prev) => (prev + delta + findMatches.length) % findMatches.length,
      );
    },
    [findMatches.length],
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindMatchIdx(0);
    const prev = prevFocusBeforeFindRef.current;
    prevFocusBeforeFindRef.current = null;
    if (prev && prev.isConnected) {
      requestAnimationFrame(() => {
        prev.focus({ preventScroll: true });
      });
    }
  }, []);

  // Global Alt+ArrowUp / Alt+ArrowDown keyboard navigation between user turns
  // (safely ignored inside inputs, textareas, contenteditable/TipTap, or open dialogs)
  useEffect(() => {
    if (userTurns.length < 2) return;
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
        return;
      }
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          Boolean(
            target.closest(
              '[contenteditable="true"], .ProseMirror, .tiptap, [role="dialog"]',
            ),
          ))
      ) {
        return;
      }
      event.preventDefault();
      const delta = event.key === "ArrowUp" ? -1 : 1;
      const nextIdx = Math.max(
        0,
        Math.min(userTurns.length - 1, activeTurnIndex + delta),
      );
      const nextTurn = userTurns[nextIdx];
      if (nextTurn) {
        jumpToRowIndex(nextTurn.rowIndex, "start");
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [activeTurnIndex, jumpToRowIndex, userTurns]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (
        event.key === "PageUp" ||
        event.key === "ArrowUp" ||
        event.key === "Home"
      ) {
        markUserScrollIntent();
      }
    },
    [markUserScrollIntent],
  );

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsScrolledFromTop(el.scrollTop > 8);
    if (programmaticScrollRef.current) return;

    const withinPin = distanceFromBottom <= BOTTOM_PIN_THRESHOLD_PX;
    isPinnedRef.current = withinPin;
    setShowJumpButton(distanceFromBottom > JUMP_BUTTON_THRESHOLD_PX);
    if (conversation?.sessionId) {
      scrollPositionsRef.current.set(conversation.sessionId, {
        scrollTop: el.scrollTop,
        isPinned: withinPin,
      });
    }
  }, [conversation?.sessionId]);

  // Save prior session scroll position and restore saved position (or pin to bottom) on session change
  const lastUserItemIdRef = useRef<{ sessionId: string | null; id: string | null }>({
    sessionId: null,
    id: null,
  });

  useEffect(() => {
    const nextSessionId = conversation?.sessionId ?? null;
    const prevSessionId = prevSessionIdRef.current;
    if (prevSessionId !== nextSessionId) {
      if (prevSessionId && scrollRef.current) {
        scrollPositionsRef.current.set(prevSessionId, {
          scrollTop: scrollRef.current.scrollTop,
          isPinned: isPinnedRef.current,
        });
      }
      prevSessionIdRef.current = nextSessionId;
      seenItemCountRef.current = items.length;
      prependAnchorRef.current = null;
      lastUserInputAtRef.current = 0;

      // Record initial latest user item so switching sessions doesn't trigger send auto-scroll
      let latestUserId: string | null = null;
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "user") {
          latestUserId = items[i].id;
          break;
        }
      }
      lastUserItemIdRef.current = { sessionId: nextSessionId, id: latestUserId };

      const saved = nextSessionId
        ? scrollPositionsRef.current.get(nextSessionId)
        : undefined;
      if (saved && !saved.isPinned) {
        isPinnedRef.current = false;
        const raf = requestAnimationFrame(() => {
          const el = scrollRef.current;
          if (!el) return;
          programmaticScrollRef.current = true;
          el.scrollTop = saved.scrollTop;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          setShowJumpButton(dist > JUMP_BUTTON_THRESHOLD_PX);
          setIsScrolledFromTop(el.scrollTop > 8);
          requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
          });
        });
        return () => cancelAnimationFrame(raf);
      }

      isPinnedRef.current = true;
      setShowJumpButton(false);
      setIsScrolledFromTop(false);
      const raf = requestAnimationFrame(() => scrollToBottom("auto"));
      return () => cancelAnimationFrame(raf);
    }
  }, [conversation?.sessionId, items, scrollToBottom]);

  // Force scroll back to bottom whenever the user sends a new message in the current session
  const latestUserItemId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === "user") return items[i].id;
    }
    return null;
  }, [items]);

  useEffect(() => {
    const sid = conversation?.sessionId ?? null;
    if (
      sid &&
      lastUserItemIdRef.current.sessionId === sid &&
      latestUserItemId &&
      latestUserItemId !== lastUserItemIdRef.current.id
    ) {
      lastUserItemIdRef.current = { sessionId: sid, id: latestUserItemId };
      isPinnedRef.current = true;
      lastUserInputAtRef.current = 0;
      setShowJumpButton(false);
      const raf = requestAnimationFrame(() => scrollToBottom("auto"));
      return () => cancelAnimationFrame(raf);
    }
    lastUserItemIdRef.current = { sessionId: sid, id: latestUserItemId };
  }, [conversation?.sessionId, latestUserItemId, scrollToBottom]);

  // Preserve scroll anchor when earlier history is prepended
  const firstRowKey = rows[0]?.key ?? null;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = prependAnchorRef.current;
    if (el && anchor && firstRowKey && firstRowKey !== anchor.firstItemKey) {
      const delta = el.scrollHeight - anchor.prevScrollHeight;
      if (delta > 0) {
        programmaticScrollRef.current = true;
        el.scrollTop = anchor.prevScrollTop + delta;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      }
      prependAnchorRef.current = null;
    }
  }, [firstRowKey, rows.length]);

  // Auto-follow bottom only when pinned and outside the 150ms user-input cooldown
  const totalVirtualSize = virtualizer.getTotalSize();
  useEffect(() => {
    if (!isPinnedRef.current || rows.length === 0) return;
    if (performance.now() - lastUserInputAtRef.current <= USER_INPUT_COOLDOWN_MS) {
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (
        isPinnedRef.current &&
        performance.now() - lastUserInputAtRef.current > USER_INPUT_COOLDOWN_MS
      ) {
        scrollToBottom("auto");
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [tailSignature, totalVirtualSize, rows.length, scrollToBottom]);

  const handleLoadMore = useCallback(() => {
    const el = scrollRef.current;
    if (el && firstRowKey) {
      prependAnchorRef.current = {
        firstItemKey: firstRowKey,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
    }
    void onLoadMore?.();
  }, [firstRowKey, onLoadMore]);

  const handleJumpToBottom = useCallback(() => {
    isPinnedRef.current = true;
    lastUserInputAtRef.current = 0;
    setShowJumpButton(false);
    scrollToBottom("smooth");
  }, [scrollToBottom]);

  // Track newly appended user bubbles for entrance animation
  const previousCount = seenItemCountRef.current;
  useEffect(() => {
    seenItemCountRef.current = items.length;
  }, [items.length]);

  if (isLoading && items.length === 0) {
    return (
      <div
        data-cds="ThreadLoadingSkeleton"
        aria-busy="true"
        aria-label="Loading conversation"
        className="flex h-full w-full flex-col overflow-hidden bg-[var(--cds-surface-1,var(--bg-100,#fcfcfb))]"
      >
        <div className="mx-auto flex w-full max-w-[var(--cds-transcript-max-width,780px)] flex-1 flex-col gap-5 px-6 pt-8 pb-6">
          {/* Simulated right-aligned user bubble skeleton */}
          <div className="ms-auto flex w-[min(65%,20rem)] flex-col items-end gap-2">
            <div className="cds-skeleton h-9 w-full rounded-[12px]" data-motion="wave" />
          </div>
          {/* Simulated assistant prose lines skeleton */}
          <div className="flex w-full max-w-[38rem] flex-col gap-2.5">
            <div className="cds-skeleton h-3.5 w-[42%] rounded" data-motion="wave" />
            <div className="cds-skeleton h-3.5 w-[92%] rounded" data-motion="wave" />
            <div className="cds-skeleton h-3.5 w-[84%] rounded" data-motion="wave" />
            <div className="cds-skeleton h-3.5 w-[64%] rounded" data-motion="wave" />
          </div>
        </div>
      </div>
    );
  }

  if (!conversation) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[var(--cds-surface-1,var(--bg-100,#fcfcfb))] px-6 text-center">
        <div className="flex size-10 items-center justify-center rounded-2xl bg-[var(--cds-alpha-1,rgba(11,11,11,0.05))] text-[var(--cds-text-muted,var(--text-400,#898781))]">
          <Sparkles className="size-4" />
        </div>
        <p className="text-sm font-medium text-[var(--cds-text-secondary,var(--text-300,#52514e))]">
          Select or create a session to begin
        </p>
        <p className="text-xs text-[var(--cds-text-muted,var(--text-400,#898781))]">
          Choose a workspace in the sidebar or start a new conversation.
        </p>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="relative flex h-full min-h-0 w-full flex-col overflow-y-auto bg-[var(--cds-surface-1,var(--bg-100,#fcfcfb))]">
        <EmptyThreadState
          cwd={conversation.cwd}
          title={conversation.title}
          onSendPrompt={onSendPrompt}
        />
      </div>
    );
  }

  const convExtra = conversation as ConversationView & {
    interruptedByUser?: boolean;
    failedTurn?: boolean;
  };
  const lastItem = items[items.length - 1];
  const isInterruptedByUser =
    !isStreamingActive &&
    (Boolean(convExtra.interruptedByUser) ||
      (lastItem?.kind === "assistant" &&
        (lastItem.stopReason === "cancelled" ||
          lastItem.stopReason === "aborted" ||
          lastItem.stopReason === "interrupted")));
  const isFailedTurn =
    !isStreamingActive &&
    (Boolean(convExtra.failedTurn) ||
      conversation.status === "error" ||
      (lastItem?.kind === "system" && lastItem.level === "error"));

  return (
    <div className="mare-thread-container relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-[var(--cds-surface-1,var(--bg-100,#fcfcfb))]">
      {/* C-5: Soft 20px top vertical scroll-fade overlay so scrolling text glides cleanly under TitleBar */}
      <div
        data-cds="ThreadTopFade"
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[20px]"
        style={{
          background:
            "linear-gradient(to bottom, var(--cds-bg-canvas, var(--cds-surface-1, #fcfcfb)) 0%, transparent 100%)",
        }}
      />

      {/* F-2: Floating In-Session Cmd+F Find Bar */}
      {findOpen && (
        <div
          data-cds="ThreadFindBar"
          role="search"
          aria-label="Find in session"
          className="absolute top-2.5 right-4 z-20 flex items-center gap-1 rounded-[10px] border border-[var(--cds-border-strong,rgba(11,11,11,0.14))] bg-[var(--cds-surface-popover,#ffffff)] px-2.5 py-1.5 shadow-[var(--cds-shadow-popover,0_8px_24px_rgba(0,0,0,0.12))]"
        >
          <Search className="size-3.5 shrink-0 text-[var(--cds-text-muted,#898781)]" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeFindBar();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder="Find in session…"
            aria-label="Find in session"
            className="w-44 bg-transparent text-[12.5px] text-[var(--cds-text-primary,#0b0b0b)] placeholder:text-[var(--cds-text-muted,#898781)] outline-none sm:w-52"
          />
          {findQuery.trim().length > 0 && (
            <span
              data-testid="thread-find-counter"
              className="shrink-0 px-1 font-mono text-[11px] tabular-nums text-[var(--cds-text-muted,#898781)]"
            >
              {findMatches.length > 0
                ? `${clampedFindIdx + 1} / ${findMatches.length}`
                : "0 / 0"}
            </span>
          )}
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(-1)}
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary,#0b0b0b)] disabled:cursor-default disabled:opacity-35"
          >
            <ChevronUp className="size-3.5" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(1)}
            title="Next match (Enter)"
            aria-label="Next match"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary,#0b0b0b)] disabled:cursor-default disabled:opacity-35"
          >
            <ChevronDown className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={closeFindBar}
            title="Close find bar (Esc)"
            aria-label="Close find bar"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary,#0b0b0b)]"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={markUserScrollIntent}
        onTouchStart={markUserScrollIntent}
        onKeyDown={handleKeyDown}
        data-scrolled={isScrolledFromTop ? "true" : undefined}
        className="mare-thread-scroll min-h-0 flex-1"
      >
        <div className="mx-auto w-full max-w-[var(--cds-transcript-max-width,780px)] px-6 pt-3 pb-12">
          {/* Load older history button */}
          {hasMore && onLoadMore && (
            <div className="mb-4 flex justify-center">
              <button
                type="button"
                disabled={isLoadingMore}
                onClick={handleLoadMore}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--cds-border,var(--border-200,rgba(11,11,11,0.12)))] bg-[var(--cds-surface-2,var(--bg-000,#ffffff))] px-3.5 py-1 text-xs font-medium text-[var(--cds-text-secondary,var(--text-300,#52514e))] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,var(--text-100,#0b0b0b))] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoadingMore && <Loader2 className="size-3 animate-spin" />}
                <span>
                  {isLoadingMore ? "Loading earlier messages…" : "Load earlier messages"}
                </span>
              </button>
            </div>
          )}

          {/* Virtualized timeline */}
          <div
            style={{
              height: `${totalVirtualSize}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {virtualItems.map((virtualRow) => {
              const row = rows[virtualRow.index];
              if (!row) return null;
              const isNewlyAppendedUser =
                row.kind === "user" &&
                virtualRow.index === rows.length - 1 &&
                items.length > previousCount;
              const userExpandKey =
                row.kind === "user" ? `user:${row.item.id}` : "";

              const isActiveFindRow =
                findOpen && activeFindMatch?.rowKey === row.key;
              const isFindMatchRow =
                findOpen && !isActiveFindRow && findMatchKeySet.has(row.key);

              return (
                <div
                  key={`${sessionKey}:${row.key}`}
                  data-index={virtualRow.index}
                  data-row-key={row.key}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  className={`${
                    row.isTurnStart
                      ? "pt-5 pb-1.5"
                      : row.kind === "turn_status"
                        ? "py-[5px]"
                        : "py-1.5"
                  }${highlightedRowKey === row.key ? " mare-turn-landing-highlight" : ""}${
                    isActiveFindRow
                      ? " mare-find-match-active"
                      : isFindMatchRow
                        ? " mare-find-match"
                        : ""
                  }`}
                >
                  {row.kind === "user" && (
                    <UserMessage
                      item={row.item}
                      slashCommands={conversation.slashCommands}
                      workspaceRoot={conversation.cwd}
                      expanded={expandedMap.get(userExpandKey) ?? false}
                      expandKey={userExpandKey}
                      onSetExpanded={handleSetExpanded}
                      onOpenFile={onOpenFile}
                      onRewind={onRewind}
                      onPrefillComposer={onPrefillComposer}
                      animateEnter={isNewlyAppendedUser}
                    />
                  )}
                  {row.kind === "turn_status" && (
                    <TurnStatus
                      items={row.items}
                      transcriptView={transcriptView}
                      workspaceRoot={conversation.cwd}
                      expandedMap={expandedMap}
                      onSetExpanded={handleSetExpanded}
                      onOpenFile={onOpenFile}
                      onOpenExternal={onOpenExternal}
                    />
                  )}
                  {row.kind === "assistant" && (
                    <AssistantMessage
                      item={row.item}
                      workspaceRoot={conversation.cwd}
                      isLastAssistant={row.key === lastAssistantKey}
                      showActionsInFlow={turnFinalAssistantKeys.has(row.key)}
                      pinned={pinnedIds.has(
                        `${conversation.sessionId}:${row.item.id}`,
                      )}
                      pinKey={`${conversation.sessionId}:${row.item.id}`}
                      onTogglePin={togglePin}
                      onFork={onFork}
                      onOpenFile={onOpenFile}
                      onOpenExternal={onOpenExternal}
                    />
                  )}
                  {row.kind === "system" && <SystemBanner item={row.item} />}
                </div>
              );
            })}
          </div>

          {retryLabel && (
            <div
              data-cds="RetryStatus"
              role="status"
              aria-live="polite"
              title={retryStatus?.reason || retryLabel}
              className="mt-1 flex items-center gap-2 py-1 pl-[var(--cds-assistant-message-text-inset,0px)] text-[12.5px] font-normal text-[var(--cds-text-muted,var(--text-400,#898781))]"
            >
              <ClaySparkMark size={14} breathing />
              <span className="cds-shimmer-text cds-shimmer-text-active tabular-nums">
                {retryLabel}
              </span>
            </div>
          )}

          {isInterruptedByUser && (
            <div
              data-cds="InterruptedDivider"
              role="separator"
              aria-label="Interrupted by user"
              className="my-2.5 flex items-center gap-3 text-[11.5px] font-normal text-[var(--cds-text-muted,var(--text-400,#898781))]"
            >
              <span className="h-[0.5px] flex-1 bg-[var(--cds-border,rgba(11,11,11,0.1))]" />
              <span>Interrupted by user</span>
              <span className="h-[0.5px] flex-1 bg-[var(--cds-border,rgba(11,11,11,0.1))]" />
            </div>
          )}

          {isFailedTurn && onRetryTurn && (
            <div className="mt-1.5 flex items-center pl-[var(--cds-assistant-message-text-inset,0px)]">
              <button
                type="button"
                data-cds="RetryTurnButton"
                onClick={onRetryTurn}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--cds-radius,6px)] border border-[var(--cds-border,rgba(11,11,11,0.12))] bg-[var(--cds-surface-2,#ffffff)] px-2.5 py-1 text-[12px] font-normal text-[var(--cds-text-secondary,#52514e)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
              >
                <RotateCw className="size-3" strokeWidth={1.75} />
                <span>Retry</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Soft bottom vertical scroll-fade overlay for clean clearance above composer */}
      <div
        data-cds="ThreadBottomFade"
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-[36px]"
        style={{
          background:
            "linear-gradient(to top, var(--cds-bg-canvas, var(--cds-surface-1, #fcfcfb)) 0%, color-mix(in srgb, var(--cds-bg-canvas, var(--cds-surface-1, #fcfcfb)) 82%, transparent) 42%, transparent 100%)",
        }}
      />

      {/* Turn Navigator Minimap Rail (>= 2 user turns) */}
      <TurnNavigatorRail
        turns={userTurns}
        activeTurnIndex={activeTurnIndex}
        onSelectTurn={handleSelectTurn}
      />

      {/* Discreet compact chevron scroll-to-bottom button (z-10 below composer popovers; hidden when popover open) */}
      {showJumpButton && !composerPopoverOpen && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 z-10 flex justify-center px-6">
          <div className="flex w-full max-w-[var(--cds-transcript-max-width,780px)] justify-center">
            <button
              type="button"
              data-cds="JumpToBottomButton"
              onClick={handleJumpToBottom}
              aria-label={isStreamingActive ? "Jump to latest" : "Jump to bottom"}
              title={isStreamingActive ? "Jump to latest" : "Jump to bottom"}
              className="pointer-events-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-[var(--cds-border,rgba(11,11,11,0.12))] bg-[var(--cds-surface-3,#ffffff)] text-[var(--cds-text-secondary,#52514e)] shadow-[0_2px_8px_rgba(0,0,0,0.08)] outline-none transition-all duration-150 hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary,#0b0b0b)] active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
            >
              <ChevronDown className="size-3.5" strokeWidth={1.8} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Primary slot component mounted by `App.tsx`.
 */
export function ConversationPane(props: ConversationPaneProps) {
  return <ThreadView {...props} />;
}
