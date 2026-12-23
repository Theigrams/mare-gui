import type { ReactElement, ReactNode } from "react";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { cn } from "./cn.js";
import { Kbd } from "./Kbd.js";

export interface TooltipProviderProps {
  children: ReactNode;
  delay?: number;
  closeDelay?: number;
}

export function TooltipProvider({
  children,
  delay = 400,
  closeDelay = 0,
}: TooltipProviderProps) {
  return (
    <BaseTooltip.Provider delay={delay} closeDelay={closeDelay}>
      {children}
    </BaseTooltip.Provider>
  );
}

/**
 * Shared Claude 3P inverted tooltip popup styling (`--cds-tooltip-bg` / `--cds-tooltip-fg`,
 * `120ms ease-snap`, `scale-[0.98]`). Exported so composite triggers (e.g. Popover + Tooltip)
 * share the exact same appearance with zero drift.
 */
export const TOOLTIP_POPUP_CLASSES = cn(
  "flex max-w-[260px] items-center gap-1.5 rounded-[6px] bg-[var(--cds-tooltip-bg,#0b0b0b)] px-2 py-1 text-[12px] leading-[17px] font-normal text-[var(--cds-tooltip-fg,#ffffff)] shadow-sm dark:shadow-[inset_0_0_0_1px_var(--cds-border-strong),var(--cds-shadow-sm)] print:hidden",
  "origin-[var(--transform-origin)] transition-[transform,opacity] duration-[var(--cds-dur-snap,120ms)] ease-[var(--cds-ease-snap)] motion-reduce:transition-none",
  "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0",
);

export interface TooltipProps {
  content: ReactNode;
  shortcut?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  disabled?: boolean;
  className?: string;
  children: ReactElement;
}

export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  align = "center",
  sideOffset = 6,
  disabled = false,
  className,
  children,
}: TooltipProps) {
  if (disabled || content === null || content === undefined || content === "") {
    return children;
  }

  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          className="z-50"
        >
          <BaseTooltip.Popup
            data-cds="Tooltip"
            className={cn(TOOLTIP_POPUP_CLASSES, className)}
          >
            <span className="truncate">{content}</span>
            {shortcut && (
              <Kbd className="border-white/20 bg-white/15 text-current">
                {shortcut}
              </Kbd>
            )}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
