import { useEffect } from "react";
import { AlertCircle, Loader2, MessageSquareDashed, Wrench, X } from "lucide-react";
import type { SideConversationState } from "@mare-gui/contracts";
import { MarkdownView } from "../conversation/MarkdownView.js";

export interface SideConversationCardProps {
  sideConversation: SideConversationState;
  workspaceRoot?: string | null;
  onClose: () => void;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

function isEditableFocused(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  if (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable
  ) {
    return true;
  }
  return Boolean(
    el.closest(
      'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], .xterm',
    ),
  );
}

/**
 * Ephemeral `/btw` & `/side` Q&A card docked directly above the composer so
 * side answers stay visible without polluting the main conversation transcript.
 */
export function SideConversationCard({
  sideConversation,
  workspaceRoot,
  onClose,
  onOpenFile,
  onOpenExternal,
}: SideConversationCardProps) {
  const isStreaming =
    sideConversation.status === "open" ||
    sideConversation.status === "streaming";
  const answerBody =
    sideConversation.streamingText || sideConversation.answerText || "";

  // Allow dismissing the side card with Escape when no popover/dialog/editor holds focus.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (document.documentElement.dataset.composerPopoverOpen === "true") {
        return;
      }
      if (isEditableFocused()) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      data-cds="SideConversationCard"
      data-side-status={sideConversation.status}
      className="mx-auto w-full max-w-[var(--cds-transcript-max-width,var(--mare-composer-max-w,780px))] px-6 pt-1 pb-1.5"
    >
      <div className="overflow-hidden rounded-[var(--cds-radius-card,10px)] bg-[var(--cds-surface-2)] shadow-card-ring">
        {/* Compact warm header */}
        <div
          className="flex h-[32px] items-center justify-between gap-2 px-3 select-none"
          style={{ borderBottom: "0.5px solid var(--cds-divider)" }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <MessageSquareDashed
              className="h-3.5 w-3.5 shrink-0 text-[var(--cds-clay)]"
              strokeWidth={1.75}
            />
            <span className="truncate text-[12px] font-medium text-[var(--cds-text-primary)] cds-weight-medium">
              Side question
            </span>
            <span className="shrink-0 font-mono text-[11px] text-[var(--cds-text-muted)]">
              /btw
            </span>
            {sideConversation.model && (
              <span className="hidden shrink-0 truncate rounded-[4px] bg-[var(--cds-alpha-1)] px-1.5 py-px font-mono text-[10.5px] text-[var(--cds-text-secondary)] sm:inline">
                {sideConversation.model}
              </span>
            )}
            {sideConversation.activeToolName && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[var(--cds-alpha-1)] px-1.5 py-px font-mono text-[10.5px] text-[var(--cds-text-secondary)]">
                <Wrench className="h-2.5 w-2.5 text-[var(--cds-text-muted)]" />
                <span>{sideConversation.activeToolName}</span>
              </span>
            )}
            {isStreaming && (
              <Loader2
                aria-label="Streaming side answer"
                className="h-3 w-3 shrink-0 animate-spin text-[var(--cds-text-muted)]"
              />
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close side question"
            title="Close side question (Esc)"
            className="cds-focus-ring inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[var(--cds-text-muted)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
          >
            <span>Close</span>
            <span className="font-mono text-[10px] opacity-75">Esc</span>
            <X className="h-3 w-3" />
          </button>
        </div>

        {/* Prompt + streaming/settled Markdown answer body */}
        <div className="max-h-[42vh] overflow-y-auto px-3.5 py-2.5 text-[13px] leading-[1.5]">
          {sideConversation.prompt && (
            <div
              className="mb-2 pb-2 text-[12px] text-[var(--cds-text-secondary)]"
              style={{ borderBottom: "0.5px solid var(--cds-divider)" }}
            >
              {sideConversation.prompt}
            </div>
          )}

          {sideConversation.status === "error" || sideConversation.error ? (
            <div className="flex items-start gap-2 rounded-[6px] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2.5 py-2 text-[12px] text-[var(--cds-text-danger)]">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {sideConversation.error || "Side conversation failed."}
              </span>
            </div>
          ) : answerBody ? (
            <MarkdownView
              content={answerBody}
              streaming={isStreaming}
              workspaceRoot={workspaceRoot ?? null}
              onOpenFile={onOpenFile}
              onOpenExternal={onOpenExternal}
            />
          ) : (
            <div className="flex items-center gap-2 py-1 text-[12px] text-[var(--cds-text-muted)]">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Thinking…</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
