import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type {
  ContentPart,
  SlashCommandInfo,
  UserTimelineItem,
} from "@mare-gui/contracts";
import {
  FileAudio,
  FileText,
  FileVideo,
  Image as ImageIcon,
  RotateCcw,
} from "lucide-react";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/index.js";
import {
  parseLeadingSlashCommand,
  type ParsedLeadingSlashCommand,
} from "./conversationUtils.js";
import { MessageActions } from "./MessageActions.js";

const COLLAPSE_THRESHOLD_PX = 300;

export interface RewindOptions {
  restoreFiles: boolean;
}

export interface UserMessageProps {
  item: UserTimelineItem;
  slashCommands?: readonly SlashCommandInfo[];
  workspaceRoot?: string | null;
  expanded?: boolean;
  expandKey?: string;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onExpandedChange?: (expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onRewind?: (beforeItemId: string, opts: RewindOptions) => void | Promise<void>;
  onPrefillComposer?: (text: string) => void;
  animateEnter?: boolean;
}

function getFileLabel(part: ContentPart): string {
  if (part.name) return part.name;
  if (part.path) {
    const normalized = part.path.replace(/\\/g, "/");
    return normalized.split("/").filter(Boolean).pop() ?? part.path;
  }
  return part.type === "image"
    ? "Image"
    : part.type === "audio"
      ? "Audio"
      : part.type === "video"
        ? "Video"
        : "Attachment";
}

function resolveImageSrc(part: ContentPart): string | null {
  if (!part.data) return null;
  if (part.data.startsWith("data:") || part.data.startsWith("blob:")) {
    return part.data;
  }
  const mime = part.mime || "image/png";
  return `data:${mime};base64,${part.data}`;
}

/**
 * Renders plain user text preserving exact whitespace while styling
 * inline `backtick` spans with the shared `.mare-inline-code` rule.
 */
function renderUserText(text: string): ReactNode {
  if (!text.includes("`")) return text;
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((segment, idx) => {
    if (segment.length >= 3 && segment.startsWith("`") && segment.endsWith("`")) {
      return (
        <code key={idx} className="mare-inline-code">
          {segment.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{segment}</span>;
  });
}

function SlashCommandPill({
  parsed,
}: {
  parsed: ParsedLeadingSlashCommand;
}) {
  const pillLabel = `/${parsed.displayName}`;
  const descriptionText = parsed.description?.trim() || "Slash command";
  const sourceSuffix = parsed.sourceLabel ? ` (${parsed.sourceLabel})` : "";

  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger
        render={
          <span
            tabIndex={0}
            data-cds="SlashCommandPill"
            data-command={parsed.rawName}
            className="mare-slash-pill"
          >
            {pillLabel}
          </span>
        }
      />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-50"
        >
          <BaseTooltip.Popup
            data-cds="SlashCommandPopover"
            className="cds-popover mare-slash-popover w-max max-w-[340px] rounded-[10px] px-3.5 py-2.5 text-left font-sans outline-none"
          >
            <div className="font-mono text-[12px] leading-[16px] text-[var(--cds-text-muted,#898781)]">
              {pillLabel}
            </div>
            <div className="mt-1 whitespace-normal break-words text-[13px] leading-[18.5px] font-normal text-[var(--cds-text-primary,#0b0b0b)]">
              {descriptionText}
              {sourceSuffix && (
                <span className="text-[var(--cds-text-muted,#898781)]">
                  {sourceSuffix}
                </span>
              )}
            </div>
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

export const UserMessage = memo(function UserMessage({
  item,
  slashCommands,
  workspaceRoot,
  expanded: controlledExpanded,
  expandKey,
  onSetExpanded,
  onExpandedChange,
  onOpenFile,
  onRewind,
  onPrefillComposer,
  animateEnter = false,
}: UserMessageProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const [rewindDialogOpen, setRewindDialogOpen] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [isRewinding, setIsRewinding] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);

  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const toggleExpanded = useCallback(() => {
    const next = !expanded;
    if (onSetExpanded && expandKey) {
      onSetExpanded(expandKey, next);
    } else if (onExpandedChange) {
      onExpandedChange(next);
    } else {
      setUncontrolledExpanded(next);
    }
  }, [expandKey, expanded, onExpandedChange, onSetExpanded]);

  const rewindItemId =
    typeof item.mareItemId === "string" && item.mareItemId.trim().length > 0
      ? item.mareItemId.trim()
      : undefined;

  const canRewind = Boolean(onRewind && rewindItemId);

  const handleOpenRewind = useCallback(() => {
    setRestoreFiles(false);
    setRewindError(null);
    setRewindDialogOpen(true);
  }, []);

  const parsedSlash = useMemo(
    () => parseLeadingSlashCommand(item.text, slashCommands, workspaceRoot),
    [item.text, slashCommands, workspaceRoot],
  );

  const displayPlainText = useMemo(() => {
    if (parsedSlash?.isExpandedSkill) {
      return `/${parsedSlash.displayName}${parsedSlash.rest ? ` ${parsedSlash.rest}` : ""}`;
    }
    return item.text;
  }, [item.text, parsedSlash]);

  const handleConfirmRewind = useCallback(async () => {
    if (!onRewind || !rewindItemId || isRewinding) return;
    setIsRewinding(true);
    setRewindError(null);
    try {
      await onRewind(rewindItemId, { restoreFiles });
      setRewindDialogOpen(false);
      if (displayPlainText.trim().length > 0) {
        onPrefillComposer?.(displayPlainText);
      }
    } catch (err) {
      // B-06: keep confirmation modal open with clear error feedback when rewind fails
      setRewindError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : "Failed to rewind conversation.",
      );
    } finally {
      setIsRewinding(false);
    }
  }, [displayPlainText, isRewinding, onPrefillComposer, onRewind, restoreFiles, rewindItemId]);

  const attachments = useMemo(
    () => (item.parts ?? []).filter((part) => part.type !== "text"),
    [item.parts],
  );

  const renderedText = useMemo(() => {
    if (!parsedSlash) return renderUserText(item.text);
    return (
      <>
        <SlashCommandPill parsed={parsedSlash} />
        {parsedSlash.rest.length > 0 && (
          <>
            {" "}
            {renderUserText(parsedSlash.rest)}
          </>
        )}
      </>
    );
  }, [item.text, parsedSlash]);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      setIsOverflowing(el.scrollHeight > COLLAPSE_THRESHOLD_PX);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [item.text]);

  const isClamped = isOverflowing && !expanded;

  return (
    <div
      data-cds="UserMessage"
      className="group/message-row ms-auto flex w-full min-w-0 flex-col items-end gap-1 font-sans"
    >
      {/* Attachment chips */}
      {attachments.length > 0 && (
        <div className="flex max-w-[min(85%,29.5rem)] flex-wrap justify-end gap-1.5">
          {attachments.map((part, idx) => {
            const label = getFileLabel(part);
            const imgSrc = part.type === "image" ? resolveImageSrc(part) : null;

            if (part.type === "image" && imgSrc) {
              return (
                <div
                  key={`${label}-${idx}`}
                  className="group/thumb flex items-center gap-2 overflow-hidden rounded-xl border border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-2,#ffffff)] p-1 pr-2.5 shadow-xs"
                >
                  <img
                    src={imgSrc}
                    alt={label}
                    className="size-9 rounded-lg object-cover"
                  />
                  <span className="max-w-[160px] truncate text-xs font-medium text-[var(--cds-text-secondary,#52514e)]">
                    {label}
                  </span>
                </div>
              );
            }

            const Icon =
              part.type === "image"
                ? ImageIcon
                : part.type === "audio"
                  ? FileAudio
                  : part.type === "video"
                    ? FileVideo
                    : FileText;

            const isClickable = Boolean(part.path && onOpenFile);

            return (
              <button
                key={`${label}-${idx}`}
                type="button"
                disabled={!isClickable}
                onClick={() => {
                  if (part.path && onOpenFile) onOpenFile(part.path);
                }}
                title={part.path ?? label}
                className={`inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-2,#ffffff)] px-2.5 py-1 text-xs text-[var(--cds-text-secondary,#52514e)] ${
                  isClickable
                    ? "cursor-pointer transition-colors hover:border-[var(--cds-border-strong,rgba(11,11,11,0.2))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
                    : "cursor-default"
                }`}
              >
                <Icon className="size-3.5 shrink-0 text-[var(--cds-text-muted,#898781)]" />
                <span className="truncate font-mono text-[11px]">{label}</span>
                {typeof part.duration_secs === "number" && (
                  <span className="shrink-0 tabular-nums text-[10px] text-[var(--cds-text-muted,#898781)]">
                    {Math.round(part.duration_secs)}s
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* User message bubble — 512px max width, neutral fill, zero border, >300px collapse */}
      {item.text.length > 0 && (
        <div
          className={`mare-user-bubble flex max-w-[min(85%,32rem)] flex-col rounded-[var(--cds-message-bubble-radius,12px)] bg-[var(--cds-bg-user-message,var(--cds-alpha-1,rgba(11,11,11,0.05)))] px-3.5 py-2 text-[14px] leading-[1.45] font-normal text-[var(--cds-text-primary,#0b0b0b)] select-text transition-colors duration-150 ${
            animateEnter ? "mare-user-bubble-enter" : ""
          }`}
        >
          <div
            ref={contentRef}
            className={`whitespace-pre-wrap break-words ${
              isClamped
                ? "max-h-[300px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-3rem),transparent)] [-webkit-mask-image:linear-gradient(to_bottom,black_calc(100%-3rem),transparent)]"
                : ""
            }`}
          >
            {renderedText}
          </div>

          {isOverflowing && (
            <button
              type="button"
              onClick={toggleExpanded}
              className="mt-1.5 inline-flex w-fit cursor-pointer items-center self-start rounded-[var(--cds-radius,6px)] py-0.5 text-[12px] font-normal text-[var(--cds-text-secondary,#52514e)] transition-colors hover:text-[var(--cds-text-primary,#0b0b0b)]"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      )}

      {/* Hover-reveal actions: Copy + Rewind (only when onRewind & item.mareItemId exist) */}
      <MessageActions
        copyText={displayPlainText}
        copyLabel="Copy message"
        align="end"
        onRewind={canRewind ? handleOpenRewind : undefined}
      />

      {/* Confirmation Dialog for Rewind (shared primitives/Dialog + danger semantics) */}
      {canRewind && (
        <Dialog
          open={rewindDialogOpen}
          onOpenChange={(open) => {
            if (!isRewinding) setRewindDialogOpen(open);
          }}
        >
          <DialogContent
            className="w-[min(92vw,420px)]"
            showCloseButton={!isRewinding}
          >
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <RotateCcw className="size-4 text-[var(--cds-text-danger,#8e2626)]" />
                <span>Rewind to before this turn?</span>
              </DialogTitle>
              <DialogDescription>
                This removes this message and all subsequent responses from the
                session timeline.
              </DialogDescription>
            </DialogHeader>

            {displayPlainText.trim().length > 0 && (
              <div className="mb-3.5 max-h-24 overflow-hidden rounded-[8px] border border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-0,#f9f9f7)] px-3 py-2 text-[12.5px] leading-[18px] text-[var(--cds-text-secondary,#52514e)]">
                <div className="line-clamp-3 whitespace-pre-wrap break-words">
                  {displayPlainText}
                </div>
              </div>
            )}

            <label className="flex cursor-pointer items-start gap-2.5 rounded-[8px] px-1 py-1 text-[13px] select-none hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.04))]">
              <input
                type="checkbox"
                checked={restoreFiles}
                disabled={isRewinding}
                onChange={(e) => setRestoreFiles(e.target.checked)}
                className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-[var(--cds-fill-accent,#2a78d6)]"
              />
              <span className="flex flex-col">
                <span className="font-medium text-[var(--cds-text-primary,#0b0b0b)]">
                  Also restore workspace files
                </span>
                <span className="text-[11.5px] leading-4 text-[var(--cds-text-muted,#898781)]">
                  Revert file changes made after this turn if supported by the
                  session checkpoint.
                </span>
              </span>
            </label>

            {rewindError && (
              <div
                role="alert"
                className="mt-2.5 rounded-[8px] border border-[var(--cds-border-danger,rgba(205,32,84,0.28))] bg-[var(--cds-bg-danger,rgba(205,32,84,0.08))] px-3 py-2 text-[12px] leading-[17px] text-[var(--cds-text-danger,#8e2626)]"
              >
                {rewindError}
              </div>
            )}

            <DialogFooter>
              <Button
                variant="ghost"
                size="sm"
                disabled={isRewinding}
                onClick={() => setRewindDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                loading={isRewinding}
                onClick={() => void handleConfirmRewind()}
              >
                {!isRewinding && <RotateCcw className="size-3.5" />}
                <span>{isRewinding ? "Rewinding…" : "Rewind"}</span>
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
});
