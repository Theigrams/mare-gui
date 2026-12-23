import type { ComponentPropsWithoutRef } from "react";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import { cn, mergeBaseClassName } from "./cn.js";

export const Tabs = BaseTabs.Root;

export function TabsList({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseTabs.List>) {
  return (
    <BaseTabs.List
      data-cds="TabsList"
      className={mergeBaseClassName(
        "relative inline-flex items-center gap-0.5 rounded-[var(--cds-radius)] bg-[var(--cds-segmented-track)] p-0.5",
        className,
      )}
      {...rest}
    />
  );
}

export function TabsTab({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseTabs.Tab>) {
  return (
    <BaseTabs.Tab
      data-cds="TabsTab"
      className={mergeBaseClassName(
        cn(
          "cds-focus-ring relative z-10 inline-flex h-[var(--cds-h-control-xs)] cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--cds-radius)-2px)] px-2.5 text-[12px] font-medium text-secondary select-none transition-colors cds-weight-medium",
          "hover:text-primary data-[active]:text-primary",
        ),
        className,
      )}
      {...rest}
    />
  );
}

export function TabsIndicator({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseTabs.Indicator>) {
  return (
    <BaseTabs.Indicator
      data-cds="TabsIndicator"
      className={mergeBaseClassName(
        cn(
          "absolute top-0.5 left-0 z-0 h-[calc(100%-4px)] rounded-[calc(var(--cds-radius)-2px)] bg-[var(--cds-segmented-thumb)] shadow-segmented-thumb",
          "w-[var(--active-tab-width)] translate-x-[var(--active-tab-left)] transition-[transform,width] duration-[180ms] ease-[var(--cds-ease-snap)]",
        ),
        className,
      )}
      {...rest}
    />
  );
}

export function TabsPanel({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseTabs.Panel>) {
  return (
    <BaseTabs.Panel
      data-cds="TabsPanel"
      className={mergeBaseClassName("outline-none", className)}
      {...rest}
    />
  );
}
