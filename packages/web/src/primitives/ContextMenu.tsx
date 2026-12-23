import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { cn, mergeBaseClassName } from "./cn.js";

const MENU_POPUP_CLASSES = cn(
  "cds-popover min-w-[168px] rounded-[10px] bg-surface-popover p-1 text-primary shadow-popover-ring outline-none",
  "origin-[var(--transform-origin)] transition-[transform,opacity] duration-[var(--cds-dur-snap,120ms)] ease-[var(--cds-ease-snap)] motion-reduce:transition-none",
  "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0",
);

const MENU_ITEM_CLASSES = cn(
  "flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-[12.5px] leading-[16px] text-primary select-none outline-none transition-colors",
  "data-[highlighted]:bg-fill-ghost-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
);

const MENU_DANGER_ITEM_CLASSES =
  "!text-[var(--cds-text-danger,#d03b3b)] data-[highlighted]:bg-[var(--cds-bg-danger)] data-[highlighted]:!text-[var(--cds-text-danger,#d03b3b)]";

/* --------------------------------------------------------------------------
 * Right-click ContextMenu
 * -------------------------------------------------------------------------- */
export const ContextMenu = BaseContextMenu.Root;
export const ContextMenuTrigger = BaseContextMenu.Trigger;
export const ContextMenuGroup = BaseContextMenu.Group;

export interface ContextMenuContentProps {
  children: ReactNode;
  className?: string;
}

export function ContextMenuContent({
  children,
  className,
}: ContextMenuContentProps) {
  return (
    <BaseContextMenu.Portal>
      <BaseContextMenu.Positioner className="z-50">
        <BaseContextMenu.Popup
          data-cds="ContextMenu"
          className={cn(MENU_POPUP_CLASSES, className)}
        >
          {children}
        </BaseContextMenu.Popup>
      </BaseContextMenu.Positioner>
    </BaseContextMenu.Portal>
  );
}

export interface ContextMenuItemProps
  extends ComponentPropsWithoutRef<typeof BaseContextMenu.Item> {
  tone?: "default" | "danger";
}

export function ContextMenuItem({
  tone = "default",
  className,
  ...rest
}: ContextMenuItemProps) {
  return (
    <BaseContextMenu.Item
      className={mergeBaseClassName(
        cn(MENU_ITEM_CLASSES, tone === "danger" && MENU_DANGER_ITEM_CLASSES),
        className,
      )}
      {...rest}
    />
  );
}

export function ContextMenuSeparator({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseContextMenu.Separator>) {
  return (
    <BaseContextMenu.Separator
      className={mergeBaseClassName("my-1 h-[0.5px] bg-border", className)}
      {...rest}
    />
  );
}

export function ContextMenuGroupLabel({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseContextMenu.GroupLabel>) {
  return (
    <BaseContextMenu.GroupLabel
      className={mergeBaseClassName(
        "px-2 py-1 text-[11px] font-medium text-muted select-none",
        className,
      )}
      {...rest}
    />
  );
}

/* --------------------------------------------------------------------------
 * Click-triggered DropdownMenu (shares exact CDS menu styling)
 * -------------------------------------------------------------------------- */
export const DropdownMenu = BaseMenu.Root;
export const DropdownMenuTrigger = BaseMenu.Trigger;
export const DropdownMenuGroup = BaseMenu.Group;

export interface DropdownMenuContentProps {
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  className?: string;
}

export function DropdownMenuContent({
  children,
  side = "bottom",
  align = "end",
  sideOffset = 4,
  className,
}: DropdownMenuContentProps) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        className="z-50"
      >
        <BaseMenu.Popup
          data-cds="DropdownMenu"
          className={cn(MENU_POPUP_CLASSES, className)}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export interface DropdownMenuItemProps
  extends ComponentPropsWithoutRef<typeof BaseMenu.Item> {
  tone?: "default" | "danger";
}

export function DropdownMenuItem({
  tone = "default",
  className,
  ...rest
}: DropdownMenuItemProps) {
  return (
    <BaseMenu.Item
      className={mergeBaseClassName(
        cn(MENU_ITEM_CLASSES, tone === "danger" && MENU_DANGER_ITEM_CLASSES),
        className,
      )}
      {...rest}
    />
  );
}

export function DropdownMenuSeparator({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseMenu.Separator>) {
  return (
    <BaseMenu.Separator
      className={mergeBaseClassName("my-1 h-[0.5px] bg-border", className)}
      {...rest}
    />
  );
}

export function DropdownMenuGroupLabel({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseMenu.GroupLabel>) {
  return (
    <BaseMenu.GroupLabel
      className={mergeBaseClassName(
        "px-2 py-1 text-[11px] font-medium text-muted select-none",
        className,
      )}
      {...rest}
    />
  );
}

export const DropdownMenuSub = BaseMenu.SubmenuRoot;

export function DropdownMenuSubTrigger({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseMenu.SubmenuTrigger>) {
  return (
    <BaseMenu.SubmenuTrigger
      className={mergeBaseClassName(
        cn(MENU_ITEM_CLASSES, "justify-between"),
        className,
      )}
      {...rest}
    />
  );
}

export function DropdownMenuSubContent({
  children,
  sideOffset = 6,
  className,
}: {
  children: ReactNode;
  sideOffset?: number;
  className?: string;
}) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner
        side="right"
        align="start"
        sideOffset={sideOffset}
        className="z-50"
      >
        <BaseMenu.Popup
          data-cds="DropdownMenuSub"
          className={cn(MENU_POPUP_CLASSES, "min-w-[152px]", className)}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}
