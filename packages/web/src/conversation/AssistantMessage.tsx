import type { AssistantTimelineItem } from "@mare-gui/contracts";
import { AlertTriangle, Check, Copy } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MarkdownView } from "./MarkdownView.js";
import { MessageActions } from "./MessageActions.js";

/**
 * Iconic terracotta 12-ray spark mark rendered below the final settled
 * assistant message (matching Claude 3P Code View).
 */
export const ClaySparkMark = memo(function ClaySparkMark({
  size = 18,
  breathing = false,
  className,
}: {
  size?: number;
  breathing?: boolean;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`${breathing ? "mare-dot-clay" : ""} ${className ?? ""}`}
    >
      {Array.from({ length: 12 }, (_, idx) => {
        const angle = idx * 30;
        const inner = idx % 2 === 0 ? 3.2 : 3.8;
        const outer = idx % 2 === 0 ? 10.6 : 9.4;
        return (
          <line
            key={angle}
            x1="12"
            y1={12 - inner}
            x2="12"
            y2={12 - outer}
            stroke="var(--cds-clay, #d97757)"
            strokeWidth={idx % 2 === 0 ? 1.85 : 1.55}
            strokeLinecap="round"
            transform={`rotate(${angle} 12 12)`}
          />
        );
      })}
    </svg>
  );
});

/**
 * Resolves the confirmed persisted Mare `before_item_id` for `session.fork`.
 * Strictly requires `item.mareItemId` (set only for confirmed persisted session
 * entries) and never falls back to synthetic or ephemeral UI row IDs.
 */
export function resolveForkBeforeItemId(item: {
  id: string;
  mareItemId?: string;
}): string | undefined {
  const explicit = item.mareItemId?.trim();
  return explicit && explicit.length > 0 ? explicit : undefined;
}

export interface AssistantMessageProps {
  item: AssistantTimelineItem;
  /** Active workspace directory passed to code blocks for Run in Terminal. */
  workspaceRoot?: string | null;
  /** True when this is the final assistant message of the entire thread. */
  isLastAssistant?: boolean;
  /**
   * Whether to render `<MessageActions>` in normal layout flow below this
   * message. False for intermediate assistant text blocks followed by tool
   * calls so prose->tool vertical spacing stays crisp (~17-20px).
   */
  showActionsInFlow?: boolean;
  pinned?: boolean;
  /** Stable pin identifier forwarded to `onTogglePin` to avoid per-row inline closures. */
  pinKey?: string;
  onTogglePin?: (pinKey?: string) => void;
  onFork?: (item: AssistantTimelineItem) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

export const AssistantMessage = memo(function AssistantMessage({
  item,
  workspaceRoot,
  isLastAssistant = false,
  showActionsInFlow = true,
  pinned,
  pinKey,
  onTogglePin,
  onFork,
  onOpenFile,
  onOpenExternal,
}: AssistantMessageProps) {
  const hasContent = item.text.trim().length > 0;
  const [copiedInline, setCopiedInline] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const handleTogglePin = useMemo(
    () => (onTogglePin ? () => onTogglePin(pinKey) : undefined),
    [onTogglePin, pinKey],
  );

  const canFork = Boolean(onFork && resolveForkBeforeItemId(item));
  const handleFork = useMemo(
    () => (canFork && onFork ? () => onFork(item) : undefined),
    [canFork, item, onFork],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleQuickCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(item.text);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      setCopiedInline(true);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedInline(false);
        copyTimerRef.current = null;
      }, 2500);
    } catch {
      // Ignore clipboard failures
    }
  }, [item.text]);

  return (
    <div
      data-cds="AssistantMessage"
      className="group/message-row relative flex w-full min-w-0 flex-col gap-1.5"
    >
      {hasContent ? (
        <div className="min-w-0">
          <MarkdownView
            content={item.text}
            streaming={item.streaming}
            workspaceRoot={workspaceRoot}
            onOpenFile={onOpenFile}
            onOpenExternal={onOpenExternal}
          />
        </div>
      ) : item.streaming ? (
        <div
          className="flex items-center gap-2 py-1 pl-[var(--cds-assistant-message-text-inset,0px)]"
          aria-live="polite"
        >
          <ClaySparkMark size={16} breathing />
        </div>
      ) : null}

      {/* Zero-layout-height hover Copy overlay for intermediate prose blocks */}
      {!showActionsInFlow && !item.streaming && hasContent && (
        <button
          type="button"
          onClick={() => void handleQuickCopy()}
          title={copiedInline ? "Copied" : "Copy markdown"}
          aria-label={copiedInline ? "Copied" : "Copy markdown"}
          className="absolute top-0 right-0 inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] bg-[color-mix(in_srgb,var(--cds-surface-1,#fcfcfb)_88%,transparent)] text-[var(--cds-text-muted,#898781)] opacity-0 backdrop-blur-xs transition-opacity duration-150 hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/message-row:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
        >
          {copiedInline ? (
            <Check
              className="mare-saved-check size-3.5 text-[var(--cds-text-success,#006300)]"
              strokeWidth={1.75}
            />
          ) : (
            <Copy className="size-3.5" strokeWidth={1.5} />
          )}
        </button>
      )}

      {/* Output truncation indicator when model hit max output tokens */}
      {!item.streaming &&
        (item.outputTruncated || item.stopReason === "length") && (
          <div
            data-testid="assistant-truncated-notice"
            className="flex items-center gap-1.5 pl-[var(--cds-assistant-message-text-inset,0px)] text-[11.5px] text-[var(--cds-text-warning,#9a5b13)]"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <span>Response truncated at output token limit.</span>
          </div>
        )}

      {/* Full MessageActions row only on the final settled assistant message of a turn */}
      {showActionsInFlow && !item.streaming && hasContent && (
        <MessageActions
          copyText={item.text}
          copyLabel="Copy markdown"
          align="start"
          alwaysVisible={isLastAssistant || Boolean(pinned)}
          showAssistantMeta
          pinned={pinned}
          onTogglePin={handleTogglePin}
          className="mare-assistant-actions mt-0.5"
          onFork={handleFork}
          usage={item.usage}
          modelRef={item.modelRef}
          timestampMs={item.createdAtMs}
        />
      )}

      {isLastAssistant && !item.streaming && hasContent && (
        <div className="mt-2 pl-[var(--cds-assistant-message-text-inset,0px)]">
          <ClaySparkMark size={18} />
        </div>
      )}
    </div>
  );
});
