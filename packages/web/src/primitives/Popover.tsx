import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { cn, mergeBaseClassName } from "./cn.js";

export const Popover = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;
export const PopoverClose = BasePopover.Close;

export interface PopoverContentProps {
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  className?: string;
}

export function PopoverContent({
  children,
  side = "bottom",
  align = "end",
  sideOffset = 6,
  className,
}: PopoverContentProps) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        className="z-50"
      >
        <BasePopover.Popup
          data-cds="Popover"
          className={cn(
            "cds-popover min-w-[180px] rounded-[10px] bg-surface-popover p-1 text-primary shadow-popover-ring outline-none",
            "origin-[var(--transform-origin)] transition-[transform,opacity] duration-[var(--cds-dur-snap,120ms)] ease-[var(--cds-ease-snap)] motion-reduce:transition-none",
            "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0",
            className,
          )}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}

export function PopoverTitle({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BasePopover.Title>) {
  return (
    <BasePopover.Title
      className={mergeBaseClassName(
        "px-2 py-1 text-[12px] font-semibold text-primary cds-weight-semibold",
        className,
      )}
      {...rest}
    />
  );
}

export function PopoverDescription({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BasePopover.Description>) {
  return (
    <BasePopover.Description
      className={mergeBaseClassName(
        "px-2 pb-1 text-[12px] text-secondary",
        className,
      )}
      {...rest}
    />
  );
}
