import type { TokenUsageSummary } from "@mare-gui/contracts";
import { Check, Copy, GitBranch, Info, Pin, RotateCcw } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

export type MessageUsageSummary = TokenUsageSummary & {
  reasoningTokens?: number;
  durationMs?: number;
  outputTokensPerSecond?: number;
};

export interface MessageActionsProps {
  copyText: string;
  copyLabel?: string;
  align?: "start" | "end";
  alwaysVisible?: boolean;
  showAssistantMeta?: boolean;
  pinned?: boolean;
  onTogglePin?: () => void;
  className?: string;
  onRewind?: () => void;
  onFork?: () => void;
  usage?: MessageUsageSummary;
  modelRef?: string;
  timestampMs?: number;
}

/**
 * Computes prompt cache hit percentage (`0..100`) as
 * `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`.
 * Returns `null` when `cacheReadTokens` is absent/zero or denominator is zero.
 */
export function computeCacheHitRate(
  usage: Pick<
    TokenUsageSummary,
    "inputTokens" | "cacheReadTokens" | "cacheWriteTokens"
  >,
): number | null {
  const cacheRead =
    typeof usage.cacheReadTokens === "number" &&
    Number.isFinite(usage.cacheReadTokens)
      ? usage.cacheReadTokens
      : 0;
  if (cacheRead <= 0) return null;

  const input = Number.isFinite(usage.inputTokens)
    ? Math.max(0, usage.inputTokens)
    : 0;
  const cacheWrite =
    typeof usage.cacheWriteTokens === "number" &&
    Number.isFinite(usage.cacheWriteTokens)
      ? Math.max(0, usage.cacheWriteTokens)
      : 0;

  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return null;
  return (cacheRead / denom) * 100;
}

/**
 * Formats a cache hit percentage cleanly: exact integers drop `.0` (`100%`),
 * otherwise 1 decimal place (`84.9%`).
 */
export function formatCacheHitRate(percent: number): string {
  if (!Number.isFinite(percent)) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

/**
 * Resolves live streaming output throughput (tokens/sec) from
 * `usage.outputTokensPerSecond`, falling back to
 * `usage.outputTokens / (usage.durationMs / 1000)` when `durationMs >= 50` and
 * `outputTokens > 0`. Returns `null` when timing/TPS is unavailable.
 */
export function resolveOutputTps(usage: MessageUsageSummary): number | null {
  if (
    typeof usage.outputTokensPerSecond === "number" &&
    Number.isFinite(usage.outputTokensPerSecond) &&
    usage.outputTokensPerSecond > 0
  ) {
    return usage.outputTokensPerSecond;
  }
  if (
    typeof usage.durationMs === "number" &&
    Number.isFinite(usage.durationMs) &&
    usage.durationMs >= 50 &&
    typeof usage.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens) &&
    usage.outputTokens > 0
  ) {
    return usage.outputTokens / (usage.durationMs / 1000);
  }
  return null;
}

/**
 * Formats output throughput as `118 tok/s` (>= 100) or `42.5 tok/s` (< 100).
 */
export function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return "";
  if (tps >= 100) {
    return `${Math.round(tps)} tok/s`;
  }
  return `${tps.toFixed(1)} tok/s`;
}

function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return diffMin === 1 ? "1 minute ago" : `${diffMin} minutes ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return diffHr === 1 ? "1 hour ago" : `${diffHr} hours ago`;
  }
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) {
    return diffDay === 1 ? "1 day ago" : `${diffDay} days ago`;
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date(tsMs));
  } catch {
    return "";
  }
}

function formatModelShortName(modelRef: string): string {
  const idx = modelRef.indexOf("/");
  return idx >= 0 ? modelRef.slice(idx + 1) : modelRef;
}

export const MessageActions = memo(function MessageActions({
  copyText,
  copyLabel = "Copy",
  align = "start",
  alwaysVisible = false,
  showAssistantMeta = false,
  pinned: controlledPinned,
  onTogglePin,
  className,
  onRewind,
  onFork,
  usage,
  modelRef,
  timestampMs,
}: MessageActionsProps) {
  const [copied, setCopied] = useState(false);
  const [uncontrolledPinned, setUncontrolledPinned] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const pinned = controlledPinned ?? uncontrolledPinned;
  const handleTogglePin = useCallback(() => {
    if (onTogglePin) {
      onTogglePin();
    } else {
      setUncontrolledPinned((p) => !p);
    }
  }, [onTogglePin]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2500);
    } catch {
      // Ignore clipboard failures
    }
  }, [copyText]);

  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : null;
  const cacheHitRate = usage ? computeCacheHitRate(usage) : null;
  const outputTps = usage ? resolveOutputTps(usage) : null;
  const hasReasoningTokens =
    typeof usage?.reasoningTokens === "number" &&
    Number.isFinite(usage.reasoningTokens);

  const usageTooltipLines: string[] = [];
  if (modelRef) usageTooltipLines.push(`Model: ${modelRef}`);
  if (usage) {
    usageTooltipLines.push(`Input: ${usage.inputTokens.toLocaleString()} tokens`);
    usageTooltipLines.push(
      hasReasoningTokens
        ? `Output: ${usage.outputTokens.toLocaleString()} tokens (${usage.reasoningTokens!.toLocaleString()} reasoning)`
        : `Output: ${usage.outputTokens.toLocaleString()} tokens`,
    );
    if (typeof usage.cacheReadTokens === "number" && usage.cacheReadTokens > 0) {
      usageTooltipLines.push(
        `Cache read: ${usage.cacheReadTokens.toLocaleString()} tokens`,
      );
    }
    if (typeof usage.cacheWriteTokens === "number" && usage.cacheWriteTokens > 0) {
      usageTooltipLines.push(
        `Cache write: ${usage.cacheWriteTokens.toLocaleString()} tokens`,
      );
    }
    if (cacheHitRate !== null) {
      usageTooltipLines.push(`Cache hit: ${formatCacheHitRate(cacheHitRate)}`);
    }
    if (outputTps !== null) {
      usageTooltipLines.push(`Speed: ${formatTps(outputTps)}`);
    }
  }

  // C-5: Keep lightweight timestamp & token badge calmly visible when `alwaysVisible`
  // is set on the settled last turn, while Copy / Fork / Pin icon buttons hover-reveal
  // cleanly (staying visible while hovered, focused, pinned, copied, or inspecting usage).
  const rowVisibilityClass = alwaysVisible
    ? "opacity-100"
    : "opacity-0 transition-opacity duration-150 group-hover/message-row:opacity-100 focus-within:opacity-100";

  const iconButtonsVisibilityClass =
    pinned || copied
      ? "opacity-100"
      : "opacity-0 transition-opacity duration-150 group-hover/message-row:opacity-100 group-focus-within/message-row:opacity-100 focus-within:opacity-100";

  const metaVisibilityClass = alwaysVisible
    ? "opacity-100"
    : "opacity-0 transition-opacity duration-150 group-hover/message-row:opacity-100 focus-visible:opacity-100";

  const actionButtonsEl = (
    <div
      data-cds="MessageActionButtons"
      className={`flex items-center gap-1 ${iconButtonsVisibilityClass}`}
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        title={copied ? "Copied" : copyLabel}
        aria-label={copied ? "Copied" : copyLabel}
        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
      >
        {copied ? (
          <Check
            className="mare-saved-check size-3.5 text-[var(--cds-text-success,#006300)]"
            strokeWidth={1.75}
          />
        ) : (
          <Copy className="size-3.5" strokeWidth={1.5} />
        )}
      </button>

      {onRewind && (
        <button
          type="button"
          onClick={onRewind}
          title="Rewind to before this turn"
          aria-label="Rewind to before this turn"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} />
        </button>
      )}

      {onFork && (
        <button
          type="button"
          onClick={onFork}
          title="Fork conversation from here"
          aria-label="Fork conversation from here"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
        >
          <GitBranch className="size-3.5" strokeWidth={1.5} />
        </button>
      )}

      {showAssistantMeta && (
        <button
          type="button"
          onClick={handleTogglePin}
          title={pinned ? "Unpin message" : "Pin message"}
          aria-label={pinned ? "Unpin message" : "Pin message"}
          aria-pressed={pinned}
          className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)] ${
            pinned
              ? "text-[var(--cds-clay,#d97757)]"
              : "text-[var(--cds-text-muted,#898781)] hover:text-[var(--cds-text-primary,#0b0b0b)]"
          }`}
        >
          <Pin className="size-3.5" strokeWidth={1.5} />
        </button>
      )}
    </div>
  );

  const metadataEl = (
    <>
      {timestampMs && (
        <span
          className={`${
            align === "start" ? "" : "pl-1"
          } text-[12px] font-normal text-[var(--cds-text-muted,#898781)]`}
        >
          {formatRelativeTime(timestampMs)}
        </span>
      )}

      {usage && totalTokens !== null && (
        <div className="group/usage relative inline-flex items-center">
          <button
            type="button"
            aria-label="Response usage details"
            title={usageTooltipLines.join("\n")}
            className={`inline-flex h-6 cursor-default items-center gap-1 rounded-[var(--cds-radius,6px)] px-1.5 font-mono text-[11px] tabular-nums text-[var(--cds-text-muted,#898781)] hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-secondary,#52514e)] ${metaVisibilityClass}`}
          >
            <Info className="size-3 opacity-75" />
            <span>{formatCompactTokens(totalTokens)} tok</span>
          </button>

          {usageTooltipLines.length > 0 && (
            <div
              role="tooltip"
              className="pointer-events-none absolute bottom-full left-0 z-30 mb-1.5 hidden w-max max-w-xs rounded-lg border border-[var(--cds-border,rgba(11,11,11,0.12))] bg-[var(--cds-surface-popover,#ffffff)] px-2.5 py-2 font-sans text-[11px] leading-4 text-[var(--cds-text-secondary,#52514e)] shadow-[var(--cds-shadow-popover,0_8px_24px_rgba(0,0,0,0.12))] group-hover/usage:block group-focus-within/usage:block"
            >
              {modelRef && (
                <div className="mb-1 font-medium text-[var(--cds-text-primary,#0b0b0b)]">
                  {formatModelShortName(modelRef)}
                </div>
              )}
              <div className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
                <span className="text-[var(--cds-text-muted,#898781)]">Input</span>
                <span className="text-right font-mono">
                  {usage.inputTokens.toLocaleString()}
                </span>
                <span className="text-[var(--cds-text-muted,#898781)]">Output</span>
                <span className="text-right font-mono">
                  {usage.outputTokens.toLocaleString()}
                  {hasReasoningTokens && (
                    <span className="ml-1 text-[var(--cds-text-muted,#898781)]">
                      ({usage.reasoningTokens!.toLocaleString()} reasoning)
                    </span>
                  )}
                </span>
                {typeof usage.cacheReadTokens === "number" &&
                  usage.cacheReadTokens > 0 && (
                    <>
                      <span className="text-[var(--cds-text-muted,#898781)]">
                        Cache read
                      </span>
                      <span className="text-right font-mono">
                        {usage.cacheReadTokens.toLocaleString()}
                      </span>
                    </>
                  )}
                {typeof usage.cacheWriteTokens === "number" &&
                  usage.cacheWriteTokens > 0 && (
                    <>
                      <span className="text-[var(--cds-text-muted,#898781)]">
                        Cache write
                      </span>
                      <span className="text-right font-mono">
                        {usage.cacheWriteTokens.toLocaleString()}
                      </span>
                    </>
                  )}
                {cacheHitRate !== null && (
                  <>
                    <span className="text-[var(--cds-text-muted,#898781)]">
                      Cache hit
                    </span>
                    <span className="text-right font-mono">
                      {formatCacheHitRate(cacheHitRate)}
                    </span>
                  </>
                )}
                {outputTps !== null && (
                  <>
                    <span className="text-[var(--cds-text-muted,#898781)]">
                      Speed
                    </span>
                    <span className="text-right font-mono">
                      {formatTps(outputTps)}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );

  // For assistant turns (`align === "start"`), render flush-left metadata FIRST so there is
  // ZERO blank left gap at rest, and fade hover-reveal action icons in cleanly to the right.
  return (
    <div
      data-cds="MessageActions"
      role="toolbar"
      aria-label="Message actions"
      className={`flex items-center gap-1.5 ${rowVisibilityClass} ${
        align === "end" ? "justify-end" : "justify-start"
      } ${className ?? ""}`}
    >
      {align === "start" ? (
        <>
          {metadataEl}
          {actionButtonsEl}
        </>
      ) : (
        <>
          {actionButtonsEl}
          {metadataEl}
        </>
      )}
    </div>
  );
});
