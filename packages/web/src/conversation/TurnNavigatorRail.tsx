import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { TurnNavEntry } from "./conversationUtils.js";

export interface TurnNavigatorRailProps {
  turns: TurnNavEntry[];
  activeTurnIndex: number;
  onSelectTurn: (turn: TurnNavEntry) => void;
}

/**
 * Slim vertical turn minimap rail floating on the right edge of `ThreadView`
 * when a conversation has >= 2 user turns. Hovering expands a crisp popover
 * card listing each turn's 1-line truncated prompt aligned with its tick.
 */
export const TurnNavigatorRail = memo(function TurnNavigatorRail({
  turns,
  activeTurnIndex,
  onSelectTurn,
}: TurnNavigatorRailProps) {
  const [expanded, setExpanded] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const openPanel = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setExpanded(true);
  }, []);

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      setExpanded(false);
      closeTimerRef.current = null;
    }, 120);
  }, []);

  if (turns.length < 3) return null;

  return (
    <nav
      aria-label="Turn navigator"
      data-cds="TurnNavigatorRail"
      onMouseEnter={openPanel}
      onMouseLeave={scheduleClose}
      onFocus={openPanel}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          scheduleClose();
        }
      }}
      className="group/rail pointer-events-auto absolute top-1/2 right-2 z-20 flex -translate-y-1/2 items-center"
    >
      {/* Expanded floating prompt card (aligned at 24px row pitch with ticks) */}
      {expanded && (
        <div
          role="list"
          className="mare-turn-nav-card mr-1.5 max-h-[min(64vh,420px)] w-[240px] overflow-y-auto rounded-[12px] bg-[var(--cds-surface-popover,var(--cds-surface-3,#ffffff))] p-1.5 shadow-popover-ring"
        >
          {turns.map((turn) => {
            const isActive = turn.turnIndex === activeTurnIndex;
            return (
              <button
                key={turn.id}
                type="button"
                role="listitem"
                onClick={() => {
                  onSelectTurn(turn);
                  setExpanded(false);
                }}
                title={turn.preview}
                className={`group/navrow flex h-6 w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 text-left text-[12px] leading-4 transition-colors duration-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)] ${
                  isActive
                    ? "bg-[var(--cds-fill-ghost-selected,rgba(11,11,11,0.08))] font-medium text-[var(--cds-text-primary,#0b0b0b)]"
                    : "font-normal text-[var(--cds-text-secondary,#52514e)] hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
                }`}
              >
                <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--cds-text-muted,#898781)]">
                  {turn.turnIndex + 1}
                </span>
                <span className="min-w-0 flex-1 truncate">{turn.preview}</span>
                <span
                  aria-hidden="true"
                  className={`h-[2px] shrink-0 rounded-full transition-all duration-150 ${
                    isActive
                      ? "w-2.5 bg-[var(--cds-clay,#d97757)]"
                      : "w-1.5 bg-[var(--cds-alpha-3,rgba(11,11,11,0.2))] opacity-60 group-hover/navrow:opacity-100"
                  }`}
                />
              </button>
            );
          })}
        </div>
      )}

      {/* Slim vertical tick rail (24px pitch per turn, ultra-delicate resting opacity) */}
      <div className="flex max-h-[min(64vh,420px)] flex-col items-end overflow-y-auto px-1 py-1.5 opacity-30 transition-opacity duration-150 group-hover/rail:opacity-100 group-focus-within/rail:opacity-100">
        {turns.map((turn) => {
          const isActive = turn.turnIndex === activeTurnIndex;
          return (
            <button
              key={turn.id}
              type="button"
              onClick={() => onSelectTurn(turn)}
              aria-label={`Jump to turn ${turn.turnIndex + 1}: ${turn.preview}`}
              aria-current={isActive ? "location" : undefined}
              className="group/tick flex h-6 w-5 shrink-0 cursor-pointer items-center justify-end rounded outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
            >
              <span
                className={`block h-[1.5px] rounded-full transition-all duration-150 ${
                  isActive
                    ? "w-3.5 bg-[var(--cds-text-secondary,#52514e)]"
                    : "w-2 bg-[var(--cds-alpha-3,rgba(11,11,11,0.22))] group-hover/tick:w-3 group-hover/tick:bg-[var(--cds-text-secondary,#52514e)]"
                }`}
              />
            </button>
          );
        })}
      </div>
    </nav>
  );
});
