import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertCircle,
  ChevronRight,
  CornerDownLeft,
  Loader2,
  Maximize2,
  Minimize2,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type {
  SideConversationState,
  SideConversationTurn,
} from "@mare-gui/contracts";
import { ClaySparkMark } from "../conversation/AssistantMessage.js";
import { MarkdownView } from "../conversation/MarkdownView.js";
import { Tooltip, TooltipProvider } from "../primitives/index.js";

export interface SideConversationCardProps {
  sideConversation: SideConversationState;
  workspaceRoot?: string | null;
  onSendFollowUp?: (
    text: string,
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  onCancelTurn?: () => Promise<void> | void;
  onClear?: () => Promise<void> | void;
  onClose: () => void;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

interface SideWindowRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

type ResizeEdge = "w" | "e" | "s" | "sw" | "se";

const MIN_WIDTH = 320;
const MIN_HEIGHT = 280;
const DEFAULT_WIDTH = 400;
const DEFAULT_HEIGHT = 520;
const DEFAULT_TOP = 56;
const MARGIN_X = 12;
const MARGIN_RIGHT = 16;

function getViewportSize(): { vw: number; vh: number } {
  if (typeof window === "undefined") {
    return { vw: 1280, vh: 800 };
  }
  return { vw: window.innerWidth, vh: window.innerHeight };
}

function clampRect(rect: SideWindowRect, vw: number, vh: number): SideWindowRect {
  const maxWidth = Math.max(MIN_WIDTH, vw - 24);
  const maxHeight = Math.max(MIN_HEIGHT, vh - 64);
  const width = Math.min(Math.max(rect.width, MIN_WIDTH), maxWidth);
  const height = Math.min(Math.max(rect.height, MIN_HEIGHT), maxHeight);
  const maxLeft = Math.max(MARGIN_X, vw - width - MARGIN_X);
  const maxTop = Math.max(MARGIN_X, vh - height - MARGIN_X);
  const left = Math.min(Math.max(rect.left, MARGIN_X), maxLeft);
  const top = Math.min(Math.max(rect.top, MARGIN_X), maxTop);
  return { left, top, width, height };
}

function computeDefaultRect(vw: number, vh: number): SideWindowRect {
  const width = Math.min(DEFAULT_WIDTH, Math.max(MIN_WIDTH, vw - 24));
  const height = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, vh - 64));
  return clampRect(
    {
      left: vw - width - MARGIN_RIGHT,
      top: DEFAULT_TOP,
      width,
      height,
    },
    vw,
    vh,
  );
}

function computeExpandedRect(vw: number, vh: number): SideWindowRect {
  const width = Math.min(580, Math.max(MIN_WIDTH, vw - 48));
  const height = Math.min(Math.max(600, vh - 76), Math.max(MIN_HEIGHT, vh - 64));
  return clampRect(
    {
      left: vw - width - MARGIN_RIGHT,
      top: DEFAULT_TOP,
      width,
      height,
    },
    vw,
    vh,
  );
}

function SideReasoningBlock({
  reasoning,
  isThinking,
}: {
  reasoning: string;
  isThinking: boolean;
}) {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const isOpen = userToggled !== null ? userToggled : isThinking;

  return (
    <details
      open={isOpen}
      onToggle={(event) => {
        const nextOpen = (event.currentTarget as HTMLDetailsElement).open;
        setUserToggled(nextOpen);
      }}
      className="group/side-thought mb-2 rounded-[8px] bg-[var(--cds-alpha-1)]/60 px-2.5 py-1.5 text-[12px]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1 text-[11.5px] font-medium text-[var(--cds-text-muted)] select-none hover:text-[var(--cds-text-secondary)]">
        <ChevronRight className="h-3 w-3 shrink-0 transition-transform duration-150 group-open/side-thought:rotate-90" />
        <span>{isThinking ? "Thinking…" : "Thought"}</span>
      </summary>
      <div className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-[1.5] text-[var(--cds-text-muted)]">
        {reasoning}
      </div>
    </details>
  );
}

function SideTurnBlock({
  turn,
  workspaceRoot,
  onOpenFile,
  onOpenExternal,
}: {
  turn: SideConversationTurn;
  workspaceRoot?: string | null;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}) {
  const isStreaming = turn.status === "streaming";
  const isThinking = isStreaming && !turn.answer;

  return (
    <div data-side-turn-status={turn.status} className="flex flex-col gap-2.5">
      {turn.prompt && (
        <div
          className="ml-auto max-w-[88%] rounded-[14px] bg-[var(--cds-bg-user-message)] px-3 py-1.5 text-[13.5px] leading-[1.45] whitespace-pre-wrap break-words text-[var(--cds-text-primary)]"
          style={{ border: "0.5px solid var(--cds-user-message-border)" }}
        >
          {turn.prompt}
        </div>
      )}

      <div className="min-w-0 text-[13.5px] leading-[1.55] text-[var(--cds-text-primary)]">
        {turn.reasoning && (
          <SideReasoningBlock
            reasoning={turn.reasoning}
            isThinking={isThinking}
          />
        )}

        {turn.activeToolName && (
          <div className="mb-2 inline-flex items-center gap-1.5 rounded-[6px] bg-[var(--cds-alpha-1)] px-2 py-0.5 font-mono text-[11px] text-[var(--cds-text-secondary)]">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--cds-text-muted)]" />
            <span>Running {turn.activeToolName}…</span>
          </div>
        )}

        {turn.answer && (
          <MarkdownView
            content={turn.answer}
            streaming={isStreaming}
            workspaceRoot={workspaceRoot ?? null}
            onOpenFile={onOpenFile}
            onOpenExternal={onOpenExternal}
          />
        )}

        {isStreaming && (
          <div className={turn.answer ? "mt-1.5" : "py-0.5"}>
            <ClaySparkMark size={15} breathing />
          </div>
        )}

        {(turn.status === "error" || turn.error) && (
          <div className="mt-1.5 flex items-start gap-2 rounded-[8px] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2.5 py-2 text-[12px] text-[var(--cds-text-danger)]">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              {turn.error || "Side conversation failed."}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Draggable & resizable floating multi-turn `Side chat` window (`/btw` & `/side`),
 * floating cleanly above the workspace without interrupting the main conversation.
 */
export function SideConversationCard({
  sideConversation,
  workspaceRoot,
  onSendFollowUp,
  onCancelTurn,
  onClear,
  onClose,
  onOpenFile,
  onOpenExternal,
}: SideConversationCardProps) {
  const [rect, setRect] = useState<SideWindowRect>(() => {
    const { vw, vh } = getViewportSize();
    return computeDefaultRect(vw, vh);
  });
  const [isExpanded, setIsExpanded] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);

  const preExpandRectRef = useRef<SideWindowRect | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origin: SideWindowRect;
  } | null>(null);
  const resizeStateRef = useRef<{
    pointerId: number;
    edge: ResizeEdge;
    startX: number;
    startY: number;
    origin: SideWindowRect;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const shouldAutoScrollRef = useRef(true);

  const turns = sideConversation.turns ?? [];
  const hasStreamingTurn =
    sideConversation.status === "streaming" ||
    turns.some((t) => t.status === "streaming");
  const lastTurn = turns[turns.length - 1];

  // Keep window clamped inside viewport on browser/Electron window resize
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onWindowResize = () => {
      const { vw, vh } = getViewportSize();
      setRect((prev) => clampRect(prev, vw, vh));
    };
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  // Auto-scroll transcript to bottom during streaming unless user scrolled up
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !shouldAutoScrollRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [
    turns.length,
    lastTurn?.answer,
    lastTurn?.reasoning,
    lastTurn?.activeToolName,
    lastTurn?.status,
  ]);

  // Auto-resize follow-up textarea cleanly up to 120px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [followUpText]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    shouldAutoScrollRef.current = distanceFromBottom < 40;
  }, []);

  // Header drag handlers
  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea")) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origin: rect,
      };
    },
    [rect],
  );

  const handleHeaderPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      const { vw, vh } = getViewportSize();
      setRect(
        clampRect(
          {
            ...drag.origin,
            left: drag.origin.left + dx,
            top: drag.origin.top + dy,
          },
          vw,
          vh,
        ),
      );
      if (isExpanded && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        setIsExpanded(false);
      }
    },
    [isExpanded],
  );

  const handleHeaderPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      dragStateRef.current = null;
    },
    [],
  );

  // Edge / corner resize handlers
  const handleResizePointerDown = useCallback(
    (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      resizeStateRef.current = {
        pointerId: event.pointerId,
        edge,
        startX: event.clientX,
        startY: event.clientY,
        origin: rect,
      };
    },
    [rect],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = resizeStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      const dx = event.clientX - state.startX;
      const dy = event.clientY - state.startY;
      const { vw, vh } = getViewportSize();
      const maxWidth = Math.max(MIN_WIDTH, vw - 24);
      const maxHeight = Math.max(MIN_HEIGHT, vh - 64);

      let { left, top, width, height } = state.origin;

      if (state.edge === "e" || state.edge === "se") {
        const rightLimit = vw - MARGIN_X;
        width = Math.min(
          Math.max(state.origin.width + dx, MIN_WIDTH),
          Math.min(maxWidth, rightLimit - left),
        );
      }

      if (state.edge === "w" || state.edge === "sw") {
        const rightEdge = state.origin.left + state.origin.width;
        const nextLeft = Math.max(
          MARGIN_X,
          Math.min(state.origin.left + dx, rightEdge - MIN_WIDTH),
        );
        width = Math.min(rightEdge - nextLeft, maxWidth);
        left = rightEdge - width;
      }

      if (
        state.edge === "s" ||
        state.edge === "se" ||
        state.edge === "sw"
      ) {
        const bottomLimit = vh - MARGIN_X;
        height = Math.min(
          Math.max(state.origin.height + dy, MIN_HEIGHT),
          Math.min(maxHeight, bottomLimit - top),
        );
      }

      setRect(clampRect({ left, top, width, height }, vw, vh));
      if (isExpanded) setIsExpanded(false);
    },
    [isExpanded],
  );

  const handleResizePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = resizeStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      resizeStateRef.current = null;
    },
    [],
  );

  const handleToggleExpand = useCallback(() => {
    const { vw, vh } = getViewportSize();
    if (!isExpanded) {
      preExpandRectRef.current = rect;
      setRect(computeExpandedRect(vw, vh));
      setIsExpanded(true);
    } else {
      const restored = preExpandRectRef.current ?? computeDefaultRect(vw, vh);
      setRect(clampRect(restored, vw, vh));
      setIsExpanded(false);
    }
  }, [isExpanded, rect]);

  const handleClear = useCallback(async () => {
    if (!onClear || clearing) return;
    setClearing(true);
    setFollowUpError(null);
    try {
      await onClear();
      textareaRef.current?.focus();
    } finally {
      setClearing(false);
    }
  }, [onClear, clearing]);

  const handleSubmitFollowUp = useCallback(async () => {
    const trimmed = followUpText.trim();
    if (!trimmed || sendingFollowUp || !onSendFollowUp) return;
    setSendingFollowUp(true);
    setFollowUpError(null);
    shouldAutoScrollRef.current = true;
    try {
      const res = await onSendFollowUp(trimmed);
      if (res && typeof res === "object" && res.ok === false) {
        if (res.error) setFollowUpError(res.error);
        return;
      }
      setFollowUpText("");
      textareaRef.current?.focus();
    } catch (err) {
      setFollowUpError(
        err instanceof Error ? err.message : "Failed to send follow-up",
      );
    } finally {
      setSendingFollowUp(false);
    }
  }, [followUpText, sendingFollowUp, onSendFollowUp]);

  const handleContainerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    },
    [onClose],
  );

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!hasStreamingTurn) {
          void handleSubmitFollowUp();
        }
      }
    },
    [hasStreamingTurn, handleSubmitFollowUp],
  );

  return (
    <TooltipProvider delay={260}>
      <aside
        data-cds="SideConversationCard"
        data-side-status={sideConversation.status}
        aria-label="Side chat"
        onKeyDown={handleContainerKeyDown}
        style={{
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
          boxShadow:
            "0 12px 36px var(--cds-shadow-color), 0 2px 8px rgba(0, 0, 0, 0.06)",
        }}
        className="fixed z-30 flex flex-col overflow-hidden rounded-[14px] border border-[var(--cds-border-strong)] bg-[var(--cds-surface-2)]"
      >
        {/* Minimal draggable header bar */}
        <div
          data-testid="side-chat-header"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          className="flex h-[38px] shrink-0 cursor-grab items-center justify-between gap-2 px-3.5 select-none active:cursor-grabbing"
          style={{ borderBottom: "0.5px solid var(--cds-divider)" }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium text-[var(--cds-text-secondary)] cds-weight-medium">
              Side chat
            </span>
            {sideConversation.model && (
              <span
                title={sideConversation.model}
                className="max-w-[140px] truncate rounded-[5px] bg-[var(--cds-alpha-1)] px-1.5 py-px font-mono text-[10.5px] text-[var(--cds-text-muted)]"
              >
                {sideConversation.model}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {onClear && (
              <Tooltip content="Clear side chat" side="bottom">
                <button
                  type="button"
                  aria-label="Clear side chat"
                  disabled={clearing}
                  onClick={() => void handleClear()}
                  className="cds-focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] text-[var(--cds-text-muted)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-45"
                >
                  {clearing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                  )}
                </button>
              </Tooltip>
            )}

            <Tooltip
              content={isExpanded ? "Restore size" : "Expand size"}
              side="bottom"
            >
              <button
                type="button"
                aria-label={isExpanded ? "Restore size" : "Expand size"}
                onClick={handleToggleExpand}
                className="cds-focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] text-[var(--cds-text-muted)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
              >
                {isExpanded ? (
                  <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                )}
              </button>
            </Tooltip>

            <Tooltip content="Close side chat" shortcut="Esc" side="bottom">
              <button
                type="button"
                aria-label="Close side chat"
                onClick={onClose}
                className="cds-focus-ring inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[6px] text-[var(--cds-text-muted)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </Tooltip>
          </div>
        </div>

        {/* Scrollable multi-turn transcript body */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3"
        >
          {turns.length === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-[12.5px] leading-[1.55] text-[var(--cds-text-muted)]">
              Ask a quick side question without interrupting the main chat.
              Read-only access to the current project.
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {turns.map((turn, idx) => (
                <SideTurnBlock
                  key={turn.turnId || `turn-${idx}`}
                  turn={turn}
                  workspaceRoot={workspaceRoot}
                  onOpenFile={onOpenFile}
                  onOpenExternal={onOpenExternal}
                />
              ))}
            </div>
          )}
        </div>

        {/* Bottom "Follow up..." mini composer */}
        <div className="shrink-0 px-3 pt-1.5 pb-3">
          {followUpError && (
            <div className="mb-1.5 flex items-center justify-between gap-2 rounded-[6px] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2.5 py-1 text-[11.5px] text-[var(--cds-text-danger)]">
              <span className="truncate">{followUpError}</span>
              <button
                type="button"
                aria-label="Dismiss follow-up error"
                onClick={() => setFollowUpError(null)}
                className="shrink-0 opacity-75 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          <div className="flex items-end gap-2 rounded-[12px] border border-[var(--cds-border-strong)] bg-[var(--cds-surface-1)] px-3 py-2 transition-colors focus-within:border-[var(--cds-border-stronger)]">
            <textarea
              ref={textareaRef}
              rows={1}
              value={followUpText}
              onChange={(e) => setFollowUpText(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
              placeholder="Follow up..."
              aria-label="Follow up..."
              className="max-h-[120px] min-h-[20px] min-w-0 flex-1 resize-none bg-transparent text-[13px] leading-[20px] text-[var(--cds-text-primary)] placeholder:text-[var(--cds-text-muted)] outline-none"
            />

            {hasStreamingTurn && onCancelTurn ? (
              <Tooltip content="Stop side response" side="top">
                <button
                  type="button"
                  aria-label="Stop side response"
                  onClick={() => void onCancelTurn()}
                  className="cds-focus-ring inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-[var(--cds-fill-primary)] text-[var(--cds-on-primary)] transition-opacity hover:opacity-90"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip content="Send follow-up" shortcut="↵" side="top">
                <button
                  type="button"
                  aria-label="Send follow-up"
                  disabled={
                    !followUpText.trim() || sendingFollowUp || !onSendFollowUp
                  }
                  onClick={() => void handleSubmitFollowUp()}
                  className="cds-focus-ring inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  {sendingFollowUp ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CornerDownLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        {/* Invisible edge & corner resize handles + subtle bottom-right grip cue */}
        <div
          aria-hidden="true"
          onPointerDown={handleResizePointerDown("w")}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          className="absolute top-2.5 bottom-2.5 left-0 w-[5px] cursor-ew-resize"
        />
        <div
          aria-hidden="true"
          onPointerDown={handleResizePointerDown("e")}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          className="absolute top-2.5 right-0 bottom-2.5 w-[5px] cursor-ew-resize"
        />
        <div
          aria-hidden="true"
          onPointerDown={handleResizePointerDown("s")}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          className="absolute right-2.5 bottom-0 left-2.5 h-[5px] cursor-ns-resize"
        />
        <div
          aria-hidden="true"
          onPointerDown={handleResizePointerDown("sw")}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          className="absolute bottom-0 left-0 h-3 w-3 cursor-nesw-resize"
        />
        <div
          aria-hidden="true"
          onPointerDown={handleResizePointerDown("se")}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          className="absolute right-0 bottom-0 flex h-3.5 w-3.5 cursor-nwse-resize items-end justify-end pr-1 pb-1 text-[var(--cds-text-muted)]/45 hover:text-[var(--cds-text-muted)]"
        >
          <svg width="7" height="7" viewBox="0 0 7 7" fill="none">
            <path
              d="M6.5 1.5L1.5 6.5M6.5 4.2L4.2 6.5"
              stroke="currentColor"
              strokeWidth="1"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </aside>
    </TooltipProvider>
  );
}
