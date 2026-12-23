import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Popover } from "@base-ui/react/popover";
import { AlertTriangle } from "lucide-react";
import type { EffortLevel } from "@mare-gui/contracts";

export interface ModelSelectorEffortProps {
  supportedEfforts: EffortLevel[];
  currentEffort?: EffortLevel;
  defaultEffort?: EffortLevel;
  disabled?: boolean;
  onSelect: (effort: EffortLevel) => void | Promise<void>;
  onOpenChange?: (open: boolean) => void;
}

const EFFORT_ORDER: EffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

const FALLBACK_EFFORTS: EffortLevel[] = ["low", "medium", "high"];

const KNOB_WIDTH = 14;
const DRAG_THRESHOLD_PX = 3;
const DETENT_STRENGTH = 0.7;

const EFFORT_META: Record<
  EffortLevel,
  { short: string; label: string; desc: string; recommended?: boolean }
> = {
  off: { short: "Off", label: "Off", desc: "Fastest direct responses" },
  minimal: { short: "Min", label: "Minimal", desc: "Lightest reasoning pass" },
  low: { short: "Low", label: "Low", desc: "Quick reasoning for simple tasks" },
  medium: {
    short: "Medium",
    label: "Medium",
    desc: "Balanced depth and speed",
  },
  high: {
    short: "High",
    label: "High",
    desc: "Deep analysis for multi-step edits",
    recommended: true,
  },
  xhigh: {
    short: "XHigh",
    label: "Extra high",
    desc: "Extended reasoning budget",
  },
  max: {
    short: "Max",
    label: "Max",
    desc: "Maximum reasoning depth",
  },
  ultra: {
    short: "Ultra",
    label: "Ultra",
    desc: "Ultra-deep reasoning budget",
  },
  persistent: {
    short: "Persist",
    label: "Persistent",
    desc: "Sustained long-horizon reasoning",
  },
};

/**
 * Semantic tint progression across effort levels:
 * - off / minimal / low: muted secondary
 * - medium: crisp primary
 * - high: subtle warm clay accent
 * - xhigh / max / ultra / persistent: stronger warm clay accent
 */
function getEffortLabelColor(level: EffortLevel): string {
  switch (level) {
    case "off":
    case "minimal":
    case "low":
      return "var(--cds-text-secondary)";
    case "medium":
      return "var(--cds-text-primary)";
    case "high":
      return "color-mix(in srgb, var(--cds-clay, #d97757) 78%, var(--cds-text-primary))";
    case "xhigh":
    case "max":
    case "ultra":
    case "persistent":
      return "var(--cds-clay, #d97757)";
  }
}

function getEffortFillColor(level: EffortLevel): string {
  switch (level) {
    case "off":
    case "minimal":
    case "low":
      return "color-mix(in srgb, var(--cds-text-secondary) 20%, transparent)";
    case "medium":
      return "color-mix(in srgb, var(--cds-text-primary) 22%, transparent)";
    case "high":
      return "color-mix(in srgb, var(--cds-clay, #d97757) 34%, transparent)";
    case "xhigh":
    case "max":
    case "ultra":
    case "persistent":
      return "color-mix(in srgb, var(--cds-clay, #d97757) 48%, transparent)";
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Monotone sinusoidal detent transfer curve: resists pulling off each stop and
 * accelerates smoothly through the middle of each interval.
 */
function applyDetentCurve(rawRatio: number, stopCount: number): number {
  if (stopCount <= 1) return 0.5;
  const segments = stopCount - 1;
  const scaled = clamp(rawRatio, 0, 1) * segments;
  if (scaled >= segments) return 1;
  const segIndex = Math.floor(scaled);
  const t = scaled - segIndex;
  const warped = t - (DETENT_STRENGTH * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
  return (segIndex + warped) / segments;
}

/**
 * Plain `font-normal` text effort trigger in ChatComposerChin (NO gauge icon, NO chevron).
 * Opens a chunky tactile detent slider popover anchored cleanly above the composer (`sideOffset={52}`).
 */
export function ModelSelectorEffort({
  supportedEfforts,
  currentEffort,
  defaultEffort,
  disabled = false,
  onSelect,
  onOpenChange,
}: ModelSelectorEffortProps) {
  const [open, setOpen] = useState(false);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [trackNode, setTrackNode] = useState<HTMLDivElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(232);

  const [isDragging, setIsDragging] = useState(false);
  const [dragVisualX, setDragVisualX] = useState<number | null>(null);
  const [dragPreviewIndex, setDragPreviewIndex] = useState<number | null>(null);
  const [optimisticEffort, setOptimisticEffort] = useState<EffortLevel | null>(
    null,
  );

  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    exceededThreshold: boolean;
    lastNearestIndex: number;
  } | null>(null);

  const effectiveEfforts = useMemo<EffortLevel[]>(() => {
    if (supportedEfforts.length > 0) {
      if (currentEffort && !supportedEfforts.includes(currentEffort)) {
        return EFFORT_ORDER.filter(
          (lvl) => supportedEfforts.includes(lvl) || lvl === currentEffort,
        );
      }
      return supportedEfforts;
    }
    if (currentEffort) {
      return EFFORT_ORDER.filter(
        (lvl) => FALLBACK_EFFORTS.includes(lvl) || lvl === currentEffort,
      );
    }
    return [];
  }, [supportedEfforts, currentEffort]);

  // Clear optimistic override once authoritative prop updates
  useEffect(() => {
    setOptimisticEffort(null);
  }, [currentEffort, supportedEfforts]);

  const active: EffortLevel =
    optimisticEffort && effectiveEfforts.includes(optimisticEffort)
      ? optimisticEffort
      : currentEffort && effectiveEfforts.includes(currentEffort)
        ? currentEffort
        : defaultEffort && effectiveEfforts.includes(defaultEffort)
          ? defaultEffort
          : (effectiveEfforts[0] ?? "medium");

  // Track changes so label swap animation runs only on actual user/session switches
  const prevActiveRef = useRef<EffortLevel>(active);
  const [swapTick, setSwapTick] = useState(0);
  useEffect(() => {
    if (prevActiveRef.current !== active) {
      prevActiveRef.current = active;
      setSwapTick((tick) => tick + 1);
    }
  }, [active]);

  // Keep track width synchronized with rendered popover width
  useEffect(() => {
    if (!trackNode) return;
    const measure = () => {
      const next = trackNode.getBoundingClientRect().width;
      if (next > 0) setTrackWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(trackNode);
    return () => observer.disconnect();
  }, [trackNode]);

  // Reset transient drag state if popover closes
  useEffect(() => {
    if (!open) {
      dragSessionRef.current = null;
      setIsDragging(false);
      setDragVisualX(null);
      setDragPreviewIndex(null);
    }
  }, [open]);

  const commitEffort = useCallback(
    (level: EffortLevel) => {
      if (disabled || level === active) return;
      setOptimisticEffort(level);
      void Promise.resolve(onSelect(level)).catch(() => {
        setOptimisticEffort(null);
      });
    },
    [disabled, active, onSelect],
  );

  if (effectiveEfforts.length === 0) return null;

  const stopCount = effectiveEfforts.length;
  const activeIndex = Math.max(0, effectiveEfforts.indexOf(active));
  const displayIndex = dragPreviewIndex ?? activeIndex;
  const displayEffort = effectiveEfforts[displayIndex] ?? active;

  const activeMeta = EFFORT_META[active];
  const displayMeta = EFFORT_META[displayEffort];

  const recommendedEffort: EffortLevel | null =
    defaultEffort && effectiveEfforts.includes(defaultEffort)
      ? defaultEffort
      : effectiveEfforts.includes("high")
        ? "high"
        : null;

  const isRecommended = displayEffort === recommendedEffort;
  const isApex = stopCount > 1 && displayIndex === stopCount - 1;

  const span = Math.max(0, trackWidth - KNOB_WIDTH);
  const stopX = (idx: number): number =>
    stopCount <= 1 ? span / 2 : (idx / (stopCount - 1)) * span;

  const knobX = dragVisualX ?? stopX(activeIndex);
  const fillWidth = Math.max(0, Math.min(trackWidth, knobX + KNOB_WIDTH / 2));

  const ratioFromClientX = (clientX: number, rect: DOMRect): number => {
    const localSpan = Math.max(1, rect.width - KNOB_WIDTH);
    return clamp((clientX - rect.left - KNOB_WIDTH / 2) / localSpan, 0, 1);
  };

  const indexFromRatio = (ratio: number): number => {
    if (stopCount <= 1) return 0;
    return clamp(Math.round(ratio * (stopCount - 1)), 0, stopCount - 1);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    const target = event.currentTarget;
    if (event.pointerType !== "mouse") {
      target.focus({ preventScroll: true });
    }
    target.setPointerCapture(event.pointerId);

    const rect = target.getBoundingClientRect();
    const rawRatio = ratioFromClientX(event.clientX, rect);
    const nearestIdx = indexFromRatio(rawRatio);

    dragSessionRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      exceededThreshold: false,
      lastNearestIndex: nearestIdx,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (
      !session.exceededThreshold &&
      Math.abs(event.clientX - session.startClientX) >= DRAG_THRESHOLD_PX
    ) {
      session.exceededThreshold = true;
      setIsDragging(true);
    }

    if (!session.exceededThreshold) return;

    const rect = event.currentTarget.getBoundingClientRect();
    const localSpan = Math.max(0, rect.width - KNOB_WIDTH);
    const rawRatio = ratioFromClientX(event.clientX, rect);
    const nearestIdx = indexFromRatio(rawRatio);
    const visualRatio = applyDetentCurve(rawRatio, stopCount);

    session.lastNearestIndex = nearestIdx;
    setDragPreviewIndex(nearestIdx);
    setDragVisualX(visualRatio * localSpan);
  };

  const finishPointer = (
    event: PointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const rawRatio = ratioFromClientX(event.clientX, rect);
    const targetIdx = session.exceededThreshold
      ? session.lastNearestIndex
      : indexFromRatio(rawRatio);

    dragSessionRef.current = null;
    setIsDragging(false);
    setDragVisualX(null);
    setDragPreviewIndex(null);

    if (commit) {
      const nextEffort = effectiveEfforts[targetIdx];
      if (nextEffort) commitEffort(nextEffort);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || stopCount <= 1) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIdx = Math.min(stopCount - 1, activeIndex + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIdx = Math.max(0, activeIndex - 1);
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = stopCount - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextEffort = effectiveEfforts[nextIdx];
    if (nextEffort) commitEffort(nextEffort);
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        type="button"
        disabled={disabled}
        aria-label={`Reasoning effort: ${activeMeta.label}`}
        title={`Reasoning effort: ${activeMeta.label}`}
        style={{ color: getEffortLabelColor(active) }}
        className="cds-chin-trigger inline-flex shrink-0 items-center whitespace-nowrap rounded-[6px] bg-transparent px-1.5 py-0.5 text-[12.5px] leading-[18px] font-normal outline-none transition-colors duration-200 hover:bg-[var(--cds-alpha-1)] data-[popup-open]:bg-[var(--cds-alpha-1)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] disabled:pointer-events-none disabled:opacity-45"
      >
        <span
          key={swapTick > 0 ? `${active}-${swapTick}` : "initial"}
          className={swapTick > 0 ? "mare-label-swap" : undefined}
        >
          {activeMeta.short}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={6}
          className="z-50"
        >
          <Popover.Popup
            finalFocus={(closeType) => closeType === "keyboard"}
            className="cds-popover w-[252px] rounded-[12px] p-2.5 text-xs outline-none"
          >
            {/* Header row */}
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[12px] font-normal text-[var(--cds-text-primary)]">
                Reasoning effort
              </span>
              <span
                key={displayEffort}
                style={{ color: getEffortLabelColor(displayEffort) }}
                className="mare-label-swap text-[12px] font-normal transition-colors duration-150"
              >
                {displayMeta.label}
              </span>
            </div>

            {/* Axis caption row */}
            <div className="mb-1 flex items-center justify-between text-[10.5px] text-[var(--cds-text-muted)]">
              <span>Faster</span>
              <span>Smarter</span>
            </div>

            {/* Tactile detent slider */}
            <div
              ref={setTrackNode}
              role="slider"
              tabIndex={disabled ? -1 : 0}
              aria-label="Reasoning effort"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, stopCount - 1)}
              aria-valuenow={displayIndex}
              aria-valuetext={displayMeta.label}
              aria-disabled={disabled || undefined}
              data-dragging={isDragging ? "true" : undefined}
              data-apex={isApex ? "true" : undefined}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={(e) => finishPointer(e, true)}
              onPointerCancel={(e) => finishPointer(e, false)}
              onKeyDown={handleKeyDown}
              className="mare-effort-track"
            >
              {/* Subtle warm shimmer overlay on highest rung */}
              <div className="mare-effort-apex-glow" aria-hidden="true" />

              {/* Progress fill bar from left edge to knob center */}
              <div
                aria-hidden="true"
                className="mare-effort-fill"
                style={{
                  width: `${fillWidth}px`,
                  backgroundColor: getEffortFillColor(displayEffort),
                }}
              />

              {/* Stop ticks */}
              {effectiveEfforts.map((level, idx) => {
                const tickCenter = stopX(idx) + KNOB_WIDTH / 2;
                const passed = tickCenter <= fillWidth + 3;
                return (
                  <span
                    key={level}
                    aria-hidden="true"
                    data-passed={passed ? "true" : undefined}
                    className="mare-effort-tick"
                    style={{ left: `${tickCenter}px` }}
                  />
                );
              })}

              {/* Elevated tactile pebble knob */}
              <div
                aria-hidden="true"
                className="mare-effort-knob"
                style={{ translate: `${knobX}px 0px` }}
              />
            </div>

            {/* Active effort description + Recommended pill */}
            <div className="mt-2 flex items-center justify-between gap-2">
              <p className="truncate text-[11.5px] leading-snug text-[var(--cds-text-muted)]">
                {displayMeta.desc}
              </p>
              {isRecommended && (
                <span className="shrink-0 rounded-[5px] bg-[var(--cds-alpha-1)] px-1.5 py-0.5 text-[11px] leading-[14px] font-normal text-[var(--cds-text-muted)]">
                  Recommended
                </span>
              )}
            </div>

            {/* Quiet amber token-cost warning banner when on max */}
            {displayEffort === "max" && (
              <div className="mt-2 flex items-start gap-1.5 rounded-[6px] border border-[var(--cds-border-warning)] bg-[var(--cds-bg-warning)] px-2 py-1 text-[10.5px] leading-snug text-[var(--cds-text-warning)]">
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                <span>
                  Uses more tokens and takes longer. Best for the hardest tasks.
                </span>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
