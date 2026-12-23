import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { cn } from "./cn.js";

const DRAG_DEAD_ZONE_PX = 4;

export interface ResizeHandleProps {
  /** Which edge of the pane this handle sits on. */
  edge: "left" | "right";
  /** Called with signed horizontal pixel delta during drag or keyboard adjustment. */
  onDelta: (deltaX: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onReset?: () => void;
  ariaLabel: string;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
  className?: string;
}

export function ResizeHandle({
  edge,
  onDelta,
  onDragStart,
  onDragEnd,
  onReset,
  ariaLabel,
  valueNow,
  valueMin,
  valueMax,
  className,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const handleElRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const startXRef = useRef<number>(0);
  const lastXRef = useRef<number>(0);
  const totalDeltaRef = useRef<number>(0);
  const isDraggingRef = useRef<boolean>(false);

  const cancelDrag = useCallback(() => {
    const pointerId = activePointerIdRef.current;
    const el = handleElRef.current;
    if (pointerId !== null && el && el.hasPointerCapture(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
    const applied = totalDeltaRef.current;
    const wasDragging = isDraggingRef.current;

    activePointerIdRef.current = null;
    totalDeltaRef.current = 0;
    isDraggingRef.current = false;
    setDragging(false);

    if (wasDragging) {
      if (applied !== 0) {
        onDelta(-applied);
      }
      onDragEnd?.();
    }
  }, [onDelta, onDragEnd]);

  // Allow pressing Escape mid-drag to cancel and restore initial pane width
  useEffect(() => {
    if (!dragging) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancelDrag();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [dragging, cancelDrag]);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      activePointerIdRef.current = event.pointerId;
      startXRef.current = event.clientX;
      lastXRef.current = event.clientX;
      totalDeltaRef.current = 0;
      isDraggingRef.current = false;
    },
    [],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (activePointerIdRef.current !== event.pointerId) return;

      if (!isDraggingRef.current) {
        if (Math.abs(event.clientX - startXRef.current) < DRAG_DEAD_ZONE_PX) {
          return;
        }
        isDraggingRef.current = true;
        setDragging(true);
        onDragStart?.();
        const initialDelta = event.clientX - startXRef.current;
        lastXRef.current = event.clientX;
        totalDeltaRef.current = initialDelta;
        onDelta(initialDelta);
        return;
      }

      const dx = event.clientX - lastXRef.current;
      if (dx === 0) return;
      lastXRef.current = event.clientX;
      totalDeltaRef.current += dx;
      onDelta(dx);
    },
    [onDelta, onDragStart],
  );

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (activePointerIdRef.current !== event.pointerId) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const wasDragging = isDraggingRef.current;
      activePointerIdRef.current = null;
      totalDeltaRef.current = 0;
      isDraggingRef.current = false;
      setDragging(false);
      if (wasDragging) {
        onDragEnd?.();
      }
    },
    [onDragEnd],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 32 : 12;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onDelta(-step);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onDelta(step);
      } else if (event.key === "Enter" || event.key === "Home") {
        if (onReset) {
          event.preventDefault();
          onReset();
        }
      }
    },
    [onDelta, onReset],
  );

  return (
    <div
      ref={handleElRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={valueNow}
      aria-valuemin={valueMin}
      aria-valuemax={valueMax}
      tabIndex={0}
      data-cds="ResizeHandle"
      data-dragging={dragging ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      className={cn(
        "cds-no-drag group/resize absolute inset-y-0 z-30 w-3 cursor-col-resize select-none outline-none touch-none",
        edge === "right" ? "right-0 translate-x-1/2" : "left-0 -translate-x-1/2",
        className,
      )}
    >
      <span
        data-cds-part="resize-pill"
        className={cn(
          "pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 w-[2px] rounded-full opacity-0",
          "bg-[var(--cds-border-strong)] group-hover/resize:opacity-100",
          "group-focus-visible/resize:w-[3px] group-focus-visible/resize:bg-fill-accent group-focus-visible/resize:opacity-100",
          dragging && "!bg-fill-accent !opacity-100",
        )}
      />
    </div>
  );
}
