import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Tooltip } from "@base-ui/react/tooltip";
import { Check, Loader2 } from "lucide-react";
import type {
  CompactSessionResult,
  ComposerActions,
  ConversationView,
} from "@mare-gui/contracts";
import { cn, TOOLTIP_POPUP_CLASSES } from "../primitives/index.js";

export interface ContextUsagePopoverProps {
  conversation: ConversationView | null;
  actions: ComposerActions;
  onOpenChange?: (open: boolean) => void;
}

type ExtendedUsage = NonNullable<ConversationView["usage"]> & {
  costUsd?: number;
  reasoningTokens?: number;
};

const SEGMENT_COLORS = {
  input: "#2c84db",
  cache: "#2ea8a0",
  output: "#d97757",
  free: "#e5e5e3",
} as const;

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  }
  return String(tokens);
}

/**
 * Format cumulative Output token count with an optional `(X reasoning)` parenthetical
 * whenever `reasoningTokens` is explicitly provided (preserving `0` vs `undefined`).
 */
export function formatSessionOutputTokens(
  outputTokens: number,
  reasoningTokens?: number,
): string {
  const base = formatCompactTokens(outputTokens);
  if (reasoningTokens === undefined) return base;
  return `${base} (${formatCompactTokens(reasoningTokens)} reasoning)`;
}

export function formatSharePercent(tokens: number, denominator: number): string {
  if (denominator <= 0) return "—";
  if (tokens <= 0) return "0%";
  const pct = (tokens / denominator) * 100;
  if (pct >= 99.95) return "100%";
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

function formatPercentValue(pct: number, hasDenominator: boolean): string {
  if (!hasDenominator) return "—";
  if (pct <= 0) return "0%";
  if (pct >= 99.95) return "100%";
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

function formatCostUsd(cost: number): string {
  if (cost < 0.0001) return "<$0.0001";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export interface ContextUsageMetrics {
  /** True when active context window occupancy is known (fresh empty session or numeric `contextTokens`). */
  hasCurrentContext: boolean;
  /** Current context window occupancy (tokens in the active prompt window), or null when unavailable. */
  used: number | null;
  /** Remaining free tokens inside the current context window, or null when unavailable. */
  freeTokens: number | null;
  contextWindow: number;
  /** Rounded integer window occupancy percentage (0–100) for header & ring, or null when unavailable. */
  percent: number | null;
  /** Exact clamped window occupancy share (0–100), or null when unavailable. */
  windowUsedPct: number | null;
  /** Exact remaining free share (0–100) of the current context window, or null when unavailable. */
  windowFreePct: number | null;
  /** Minimum-visible arc percentage (0 or 4–100) for the 15×15 ring. */
  arcPercent: number;
  /** Minimum-visible horizontal bar fill (0 or 1.5–100) for the Context window bar. */
  barUsedPct: number;
  /** Cumulative session token counters (separate from current window occupancy). */
  inputTokens: number;
  outputTokens: number;
  /** Optional cumulative reasoning tokens subset of output (`undefined` when unreported; preserves explicit `0`). */
  reasoningTokens?: number;
  cacheReadTokens: number;
  sessionTotalTokens: number;
  /** Cumulative share breakdown out of `sessionTotalTokens` (sums to 100% when > 0). */
  sessionShares: {
    inputPct: number;
    cachePct: number;
    outputPct: number;
  };
  /** Cache hit ratio across cumulative prompt reads (`cacheRead / (input + cacheRead)`), or null. */
  cacheHitRatePct: number | null;
  requests: number;
  costUsd: number;
  headerSummary: string;
  tooltip: string;
}

export function resolveContextMetrics(
  conversation: ConversationView | null,
): ContextUsageMetrics {
  const usage = conversation?.usage as ExtendedUsage | undefined;
  const activeModel =
    conversation?.models.find((m) => m.ref === conversation.currentModelRef) ??
    conversation?.models[0];
  const contextWindow = Math.max(
    0,
    usage?.contextWindow ?? activeModel?.contextWindow ?? 0,
  );

  if (!usage) {
    const headerSummary =
      contextWindow > 0
        ? `0 / ${formatCompactTokens(contextWindow)} (0%)`
        : "0 tokens";
    return {
      hasCurrentContext: true,
      used: 0,
      freeTokens: contextWindow > 0 ? contextWindow : null,
      contextWindow,
      percent: contextWindow > 0 ? 0 : null,
      windowUsedPct: contextWindow > 0 ? 0 : null,
      windowFreePct: contextWindow > 0 ? 100 : null,
      arcPercent: 0,
      barUsedPct: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: undefined,
      cacheReadTokens: 0,
      sessionTotalTokens: 0,
      sessionShares: { inputPct: 0, cachePct: 0, outputPct: 0 },
      cacheHitRatePct: null,
      requests: 0,
      costUsd: 0,
      headerSummary,
      tooltip:
        contextWindow > 0
          ? `0% context used · 0 / ${formatCompactTokens(contextWindow)}`
          : "0% context used",
    };
  }

  const inputTokens = Math.max(0, usage.inputTokens ?? 0);
  const outputTokens = Math.max(0, usage.outputTokens ?? 0);
  const reasoningTokens =
    typeof usage.reasoningTokens === "number" &&
    Number.isFinite(usage.reasoningTokens)
      ? Math.max(0, usage.reasoningTokens)
      : undefined;
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);

  // Separate cumulative session totals (denominator = sessionTotalTokens, NOT contextWindow).
  const sessionTotalTokens = inputTokens + cacheReadTokens + outputTokens;
  const sessionShares =
    sessionTotalTokens > 0
      ? {
          inputPct: (inputTokens / sessionTotalTokens) * 100,
          cachePct: (cacheReadTokens / sessionTotalTokens) * 100,
          outputPct: (outputTokens / sessionTotalTokens) * 100,
        }
      : { inputPct: 0, cachePct: 0, outputPct: 0 };

  const totalReadTokens = inputTokens + cacheReadTokens;
  const cacheHitRatePct =
    cacheReadTokens > 0 && totalReadTokens > 0
      ? Math.round((cacheReadTokens / totalReadTokens) * 100)
      : null;

  // Current context window occupancy MUST come from `contextTokens` (never fall back to cumulative session spend).
  const hasCurrentContext =
    typeof usage.contextTokens === "number" &&
    Number.isFinite(usage.contextTokens);

  if (!hasCurrentContext) {
    const headerSummary =
      contextWindow > 0 ? `— / ${formatCompactTokens(contextWindow)}` : "—";
    const tooltip =
      contextWindow > 0
        ? `Current context usage unavailable · ${formatCompactTokens(contextWindow)} window`
        : "Current context usage unavailable";
    return {
      hasCurrentContext: false,
      used: null,
      freeTokens: null,
      contextWindow,
      percent: null,
      windowUsedPct: null,
      windowFreePct: null,
      arcPercent: 0,
      barUsedPct: 0,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      sessionTotalTokens,
      sessionShares,
      cacheHitRatePct,
      requests: usage.requests ?? 0,
      costUsd: usage.costUsd ?? 0,
      headerSummary,
      tooltip,
    };
  }

  const rawUsed = Math.max(0, usage.contextTokens as number);
  const clampedUsed =
    contextWindow > 0 ? Math.min(rawUsed, contextWindow) : rawUsed;
  const freeTokens =
    contextWindow > 0 ? Math.max(0, contextWindow - clampedUsed) : null;

  const windowUsedPct =
    contextWindow > 0
      ? Math.min(100, Math.max(0, (clampedUsed / contextWindow) * 100))
      : null;
  const windowFreePct =
    windowUsedPct !== null ? Math.max(0, 100 - windowUsedPct) : null;
  const percent = windowUsedPct !== null ? Math.round(windowUsedPct) : null;

  // Render a calm empty track circle at 0–1% (avoid a tiny spinner-like sliver);
  // once >= 2%, keep a clear visible arc/fill.
  const arcPercent =
    clampedUsed > 0 && percent !== null && percent >= 2
      ? Math.max(4, percent)
      : 0;
  const barUsedPct =
    clampedUsed > 0 && windowUsedPct !== null
      ? Math.max(1.5, windowUsedPct)
      : 0;

  const headerSummary =
    contextWindow > 0 && percent !== null
      ? `${formatCompactTokens(rawUsed)} / ${formatCompactTokens(contextWindow)} (${percent}%)`
      : `${formatCompactTokens(rawUsed)} tokens`;

  const tooltip =
    contextWindow > 0 && percent !== null
      ? `${percent}% context used · ${formatCompactTokens(rawUsed)} / ${formatCompactTokens(contextWindow)}`
      : `${formatCompactTokens(rawUsed)} tokens used`;

  return {
    hasCurrentContext: true,
    used: rawUsed,
    freeTokens,
    contextWindow,
    percent,
    windowUsedPct,
    windowFreePct,
    arcPercent,
    barUsedPct,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    sessionTotalTokens,
    sessionShares,
    cacheHitRatePct,
    requests: usage.requests ?? 0,
    costUsd: usage.costUsd ?? 0,
    headerSummary,
    tooltip,
  };
}

/**
 * Context Window trigger & popover (`w-[296px]`, `rounded-[10px]`, `sideOffset={6}`):
 * - Top section: **Context window** occupancy (`Used` + `Free space` summing cleanly to 100% of `contextWindow`).
 * - Bottom section: **Session total** cumulative usage (`Input`, `Cache read`, `Output` summing to 100% of cumulative total).
 */
export function ContextUsagePopover({
  conversation,
  actions,
  onOpenChange,
}: ContextUsagePopoverProps) {
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactFeedback, setCompactFeedback] = useState<string | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);

  const metrics = resolveContextMetrics(conversation);

  const size = 15;
  const strokeWidth = 1.75;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - metrics.arcPercent / 100);

  const toneColor =
    metrics.percent !== null && metrics.percent >= 95
      ? "var(--cds-text-danger, #d03b3b)"
      : metrics.percent !== null && metrics.percent >= 80
        ? "var(--cds-text-warning, #db9300)"
        : "var(--cds-check-blue, var(--cds-fill-accent, #2c84db))";

  const handleCompact = async () => {
    if (!actions.compactSession || compacting) return;
    setCompacting(true);
    setCompactError(null);
    setCompactFeedback(null);
    try {
      const res: CompactSessionResult = await actions.compactSession();
      if (res.tokensBefore > 0 || res.tokensAfter > 0) {
        setCompactFeedback(
          `Compacted ${formatCompactTokens(res.tokensBefore)} → ${formatCompactTokens(res.tokensAfter)}`,
        );
      } else {
        setCompactFeedback(res.status || "Context compacted");
      }
    } catch (err) {
      setCompactError(
        err instanceof Error ? err.message : "Failed to compact context",
      );
    } finally {
      setCompacting(false);
    }
  };

  const hasWindow = metrics.contextWindow > 0;
  const windowRows = metrics.hasCurrentContext
    ? [
        {
          label: "Used",
          color: toneColor,
          tokens: metrics.used ?? 0,
          pctText: formatPercentValue(
            metrics.windowUsedPct ?? 0,
            metrics.windowUsedPct !== null,
          ),
        },
        ...(hasWindow && metrics.freeTokens !== null
          ? [
              {
                label: "Free space",
                color: "var(--cds-alpha-2, #e5e5e3)",
                tokens: metrics.freeTokens,
                pctText: formatPercentValue(
                  metrics.windowFreePct ?? 0,
                  metrics.windowFreePct !== null,
                ),
              },
            ]
          : []),
      ]
    : [];

  const hasSessionUsage =
    metrics.sessionTotalTokens > 0 ||
    metrics.requests > 0 ||
    metrics.costUsd > 0;

  const sessionRows = [
    {
      label: "Input",
      color: SEGMENT_COLORS.input,
      valueText: formatCompactTokens(metrics.inputTokens),
      pctText: formatPercentValue(
        metrics.sessionShares.inputPct,
        metrics.sessionTotalTokens > 0,
      ),
    },
    ...(metrics.cacheReadTokens > 0
      ? [
          {
            label: "Cache read",
            color: SEGMENT_COLORS.cache,
            valueText: formatCompactTokens(metrics.cacheReadTokens),
            pctText: formatPercentValue(
              metrics.sessionShares.cachePct,
              metrics.sessionTotalTokens > 0,
            ),
          },
        ]
      : []),
    {
      label: "Output",
      color: SEGMENT_COLORS.output,
      valueText: formatSessionOutputTokens(
        metrics.outputTokens,
        metrics.reasoningTokens,
      ),
      pctText: formatPercentValue(
        metrics.sessionShares.outputPct,
        metrics.sessionTotalTokens > 0,
      ),
    },
  ];

  const headerSummary = metrics.headerSummary;

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.(next);
        if (!next) {
          setCompactError(null);
          setCompactFeedback(null);
        }
      }}
    >
      <Tooltip.Root disabled={open}>
        <Tooltip.Trigger
          render={(tooltipProps) => (
            <Popover.Trigger
              {...tooltipProps}
              type="button"
              aria-label={metrics.tooltip}
              className={`cds-chin-trigger inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[6px] px-0 outline-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] ${
                open
                  ? "bg-[var(--cds-alpha-2)]"
                  : "hover:bg-[var(--cds-alpha-1)]"
              }`}
            >
              <svg
                width={size}
                height={size}
                viewBox={`0 0 ${size} ${size}`}
                className="-rotate-90"
                aria-hidden="true"
              >
                <circle
                  cx={size / 2}
                  cy={size / 2}
                  r={radius}
                  fill="none"
                  stroke="var(--cds-border-strong)"
                  strokeWidth={strokeWidth}
                />
                {metrics.arcPercent > 0 && (
                  <circle
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    fill="none"
                    stroke={toneColor}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={dashOffset}
                  />
                )}
              </svg>
            </Popover.Trigger>
          )}
        />
        <Tooltip.Portal>
          <Tooltip.Positioner
            side="top"
            align="end"
            sideOffset={8}
            className="z-50"
          >
            <Tooltip.Popup
              className={cn(TOOLTIP_POPUP_CLASSES, "font-medium tabular-nums")}
            >
              {metrics.tooltip}
            </Tooltip.Popup>
          </Tooltip.Positioner>
        </Tooltip.Portal>
      </Tooltip.Root>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={6}
          className="z-50"
        >
          <Popover.Popup
            finalFocus={(closeType) => closeType === "keyboard"}
            className="cds-popover w-[296px] rounded-[10px] p-2.5 text-xs outline-none"
          >
            {/* Section 1: Current Context Window Occupancy */}
            <div className="flex items-center justify-between gap-2 text-[12px] leading-[16px]">
              <span className="font-normal text-[var(--cds-text-muted)]">
                Context window
              </span>
              <span className="tabular-nums text-[var(--cds-text-secondary)]">
                {headerSummary}
              </span>
            </div>

            {/* 3px context window occupancy bar */}
            <div className="mt-2 flex h-[3px] w-full overflow-hidden rounded-full bg-[var(--cds-alpha-1)]">
              {metrics.barUsedPct > 0 && (
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${metrics.barUsedPct}%`,
                    backgroundColor: toneColor,
                  }}
                />
              )}
            </div>

            <div className="mt-2 space-y-[2px] text-[12px]">
              {metrics.hasCurrentContext ? (
                windowRows.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-2 leading-[18px]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-[8px] w-[8px] shrink-0 rounded-[2px]"
                        style={{ backgroundColor: row.color }}
                      />
                      <span className="truncate text-[var(--cds-text-primary)]">
                        {row.label}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2 tabular-nums">
                      <span className="text-[var(--cds-text-muted)]">
                        {formatCompactTokens(row.tokens)}
                      </span>
                      <span className="w-[44px] text-right font-medium text-[var(--cds-text-primary)]">
                        {row.pctText}
                      </span>
                    </span>
                  </div>
                ))
              ) : (
                <div className="flex items-center justify-between gap-2 leading-[18px] text-[var(--cds-text-muted)]">
                  <span>Current usage unavailable</span>
                  {hasWindow && (
                    <span className="shrink-0 tabular-nums text-[var(--cds-text-secondary)]">
                      {formatCompactTokens(metrics.contextWindow)} max
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Section 2: Cumulative Session Totals (strictly separate denominator) */}
            {hasSessionUsage && (
              <div className="mt-2 border-t border-[var(--cds-border)] pt-2">
                <div className="flex items-center justify-between gap-2 text-[11.5px] leading-[16px]">
                  <span className="font-normal text-[var(--cds-text-muted)]">
                    Session total
                  </span>
                  <span className="tabular-nums text-[var(--cds-text-secondary)]">
                    {formatCompactTokens(metrics.sessionTotalTokens)}
                    {metrics.cacheHitRatePct !== null
                      ? ` · ${metrics.cacheHitRatePct}% cached`
                      : ""}
                  </span>
                </div>

                {metrics.sessionTotalTokens > 0 && (
                  <>
                    <div className="mt-1.5 flex h-[3px] w-full gap-[1.5px] overflow-hidden rounded-full bg-[var(--cds-alpha-1)]">
                      {metrics.sessionShares.inputPct > 0 && (
                        <div
                          className="h-full transition-all duration-300"
                          style={{
                            width: `${metrics.sessionShares.inputPct}%`,
                            backgroundColor: SEGMENT_COLORS.input,
                          }}
                        />
                      )}
                      {metrics.sessionShares.cachePct > 0 && (
                        <div
                          className="h-full transition-all duration-300"
                          style={{
                            width: `${metrics.sessionShares.cachePct}%`,
                            backgroundColor: SEGMENT_COLORS.cache,
                          }}
                        />
                      )}
                      {metrics.sessionShares.outputPct > 0 && (
                        <div
                          className="h-full transition-all duration-300"
                          style={{
                            width: `${metrics.sessionShares.outputPct}%`,
                            backgroundColor: SEGMENT_COLORS.output,
                          }}
                        />
                      )}
                    </div>

                    <div className="mt-1.5 space-y-[2px] text-[12px]">
                      {sessionRows.map((row) => (
                        <div
                          key={row.label}
                          className="flex items-center justify-between gap-2 leading-[18px]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className="h-[8px] w-[8px] shrink-0 rounded-[2px]"
                              style={{ backgroundColor: row.color }}
                            />
                            <span className="truncate text-[var(--cds-text-primary)]">
                              {row.label}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2 tabular-nums">
                            <span className="text-[var(--cds-text-muted)]">
                              {row.valueText}
                            </span>
                            <span className="w-[44px] text-right font-medium text-[var(--cds-text-primary)]">
                              {row.pctText}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {(metrics.requests > 0 || metrics.costUsd > 0) && (
                  <div className="mt-1.5 space-y-[2px] text-[11.5px] text-[var(--cds-text-muted)]">
                    {metrics.requests > 0 && (
                      <div className="flex items-center justify-between leading-[17px]">
                        <span>Requests</span>
                        <span className="tabular-nums text-[var(--cds-text-secondary)]">
                          {metrics.requests}
                        </span>
                      </div>
                    )}
                    {metrics.costUsd > 0 && (
                      <div className="flex items-center justify-between leading-[17px]">
                        <span>Session cost</span>
                        <span className="tabular-nums text-[var(--cds-text-secondary)]">
                          {formatCostUsd(metrics.costUsd)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {compactFeedback && (
              <div className="mt-2 flex items-center gap-1.5 rounded-[6px] bg-[var(--cds-alpha-1)] px-2 py-1 text-[11px] text-[var(--cds-text-secondary)]">
                <Check className="h-3 w-3 shrink-0 text-[var(--cds-check-blue,#2c84db)]" />
                <span className="truncate">{compactFeedback}</span>
              </div>
            )}

            {compactError && (
              <div className="mt-2 rounded-[6px] bg-[var(--cds-bg-danger)] px-2 py-1 text-[11px] text-[var(--cds-text-danger)]">
                {compactError}
              </div>
            )}

            {/* Left-aligned compact pill button */}
            {actions.compactSession && (
              <div className="mt-2 border-t border-[var(--cds-border)] pt-2">
                <button
                  type="button"
                  disabled={compacting}
                  onClick={() => void handleCompact()}
                  className="cds-btn-compact inline-flex h-[26px] items-center gap-1.5 rounded-[6px] border border-[var(--cds-border)] bg-[var(--cds-surface-3)] px-2.5 text-[12px] font-medium text-[var(--cds-text-primary)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] disabled:opacity-50"
                >
                  {compacting && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>
                    {compacting ? "Compacting…" : "Compact context"}
                  </span>
                </button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
